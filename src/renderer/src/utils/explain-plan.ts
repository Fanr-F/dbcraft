import { XMLParser } from 'fast-xml-parser';
import type {
  ExplainResult,
  ExplainScriptResult,
  ExplainTable,
  QueryError,
} from '@shared/ipc-contract';

/** 统一后的计划节点；MSSQL Showplan 与 MySQL JSON 都归一化到这里。 */
export interface ExplainPlanNode {
  id: string;
  /** 物理操作，如 Nested Loops / Index Seek / Table Scan。 */
  operation: string;
  /** 逻辑操作，如 Inner Join / Aggregate。 */
  logicalOperation?: string;
  /** 对象描述，如 dbo.users 或 dbo.users.IX_users_email。 */
  object?: string;
  /** 估算行数。 */
  estimatedRows?: number;
  /** 估算子树代价。 */
  estimatedCost?: number;
  /** 代价占比 0～100，按根节点子树代价归一化。 */
  costPercent?: number;
  /** 实际计划的运行数据；估计计划为空。 */
  actualRows?: number;
  actualTimeMs?: number;
  /** MSSQL：该操作在并行分支中执行（Showplan `Parallel="1"`）。 */
  parallel?: boolean;
  /** 警告：隐式转换、无统计信息、溢出、并行等。 */
  warnings: string[];
  /** 详情面板使用的原始键值。 */
  details: Array<{ label: string; value: string }>;
  children: ExplainPlanNode[];
}

export interface ExplainIndexSuggestion {
  database?: string;
  schema?: string;
  table: string;
  /** SQL Server 估计的改善百分比。 */
  impact?: number;
  equality: string[];
  inequality: string[];
  include: string[];
  /** 生成的建议 SQL；仅供评估，不保证命名/存储参数与线上一致。 */
  suggestion: string;
}

export interface ExplainPlanTree {
  root: ExplainPlanNode;
  /** 展示用摘要，例如总代价、估算行数、警告数。 */
  summary: Array<{ label: string; value: string }>;
  /** MSSQL：计划中是否存在并行操作。其他方言不设置。 */
  parallel?: boolean;
  /** MSSQL 实际计划的并行度（QueryPlan `DegreeOfParallelism`）；估计计划通常没有。 */
  degreeOfParallelism?: number;
  /** MSSQL Showplan 的 MissingIndexes；其他方言为空。 */
  missingIndexes?: ExplainIndexSuggestion[];
  /** 无法归一化时的提示。 */
  parseError?: string;
}

/** 一条语句的展示数据：计划树或表格计划二选一。 */
export interface NormalizedExplainStatement {
  index: number;
  sql: string;
  ok: boolean;
  error?: QueryError;
  elapsedMs: number;
  canceled?: boolean;
  timedOut?: boolean;
  plan?: ExplainResult;
  tree?: ExplainPlanTree;
  table?: ExplainTable;
}

export function normalizeExplainScript(
  result: ExplainScriptResult,
): NormalizedExplainStatement[] {
  return result.statements.map((statement) => {
    const base: NormalizedExplainStatement = {
      index: statement.index,
      sql: statement.sql,
      ok: statement.ok,
      error: statement.error,
      elapsedMs: statement.elapsedMs,
      canceled: statement.canceled,
      timedOut: statement.timedOut,
      plan: statement.plan,
    };
    if (!statement.plan) return base;

    const plan = statement.plan;
    if (plan.format === 'explain-table' || plan.format === 'sqlite-query-plan') {
      return { ...base, table: plan.table };
    }
    if (!plan.text) {
      return {
        ...base,
        tree: {
          root: emptyNode('计划', '服务端未返回计划内容'),
          summary: [],
          parseError: '服务端未返回计划内容。',
        },
      };
    }
    try {
      return {
        ...base,
        tree:
          plan.format === 'mssql-showplan-xml'
            ? normalizeMssqlShowplan(plan.text)
            : plan.format === 'mysql-explain-analyze'
              ? normalizeMysqlAnalyzeText(plan.text)
              : normalizeMysqlExplainJson(plan.text),
      };
    } catch (error) {
      return {
        ...base,
        tree: {
          root: emptyNode('计划', '计划解析失败'),
          summary: [],
          parseError: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });
}

// ---------------------------------------------------------------------------
// MSSQL Showplan XML
// ---------------------------------------------------------------------------

type XmlNode = Record<string, unknown>;

const MSSQL_WARNING_LABELS: Record<string, string> = {
  NoJoinPredicate: '无连接谓词',
  ColumnsWithNoStatistics: '统计信息缺失',
  SpillToTempDb: '溢出到 tempdb',
  PlanAffectingConvert: '隐式转换影响计划',
  UnmatchedIndexes: '索引未匹配',
  Wait: '等待',
};

function isRecord(value: unknown): value is XmlNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (isRecord(value)) {
    const text = value['#text'];
    if (typeof text === 'string' || typeof text === 'number') return String(text);
  }
  return '';
}

function attr(node: XmlNode, name: string): string {
  return textValue(node[`@_${name}`]).trim();
}

function numAttr(node: XmlNode, name: string): number | undefined {
  const raw = attr(node, name);
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** Showplan 的布尔属性既有 `0/1` 也有 `false/true`。 */
function boolAttr(node: XmlNode, name: string): boolean {
  const raw = attr(node, name).toLowerCase();
  return raw === '1' || raw === 'true';
}

/** 找到子树里第一个指定元素；默认不穿过子 RelOp，避免把子节点的对象算到父节点。 */
function findFirst(
  node: unknown,
  name: string,
  stopAtRelOp = true,
  isRoot = true,
): XmlNode | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirst(item, name, stopAtRelOp, false);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(node)) return null;
  for (const [key, value] of Object.entries(node)) {
    if (key === `@_${name}`) continue;
    if (isRoot && key === name && isRecord(value)) return value;
    if (key === name) {
      if (Array.isArray(value) && isRecord(value[0])) return value[0];
      if (isRecord(value)) return value;
    }
    if (stopAtRelOp && !isRoot && key === 'RelOp') continue;
    const found = findFirst(value, name, stopAtRelOp, false);
    if (found) return found;
  }
  return null;
}

/** RelOp 的直接子节点：操作元素里的 RelOp；遇到 RelOp 就停止向下。 */
function childRelOps(relOp: XmlNode): XmlNode[] {
  const children: XmlNode[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'RelOp') {
        for (const item of asArray(child as XmlNode | XmlNode[])) {
          if (isRecord(item)) children.push(item);
        }
        continue;
      }
      if (key.startsWith('@_') || key === '#text') continue;
      visit(child);
    }
  };
  for (const [key, value] of Object.entries(relOp)) {
    if (key.startsWith('@_') || key === '#text' || key === 'RelOp') continue;
    visit(value);
  }
  return children;
}

function stripBrackets(value: string): string {
  return value.replace(/^\[(.*)\]$/, '$1');
}

function objectName(node: XmlNode): string | undefined {
  const object = findFirst(node, 'Object');
  if (!object) return undefined;
  const database = stripBrackets(attr(object, 'Database'));
  const schema = stripBrackets(attr(object, 'Schema'));
  const table = stripBrackets(attr(object, 'Table'));
  const index = stripBrackets(attr(object, 'Index'));
  const alias = stripBrackets(attr(object, 'Alias'));
  const parts = [database, schema, table].filter(Boolean);
  if (parts.length === 0 && alias) parts.push(alias);
  let name = parts.join('.');
  if (index) name = name ? `${name}.${index}` : index;
  return name || undefined;
}

function collectWarnings(node: XmlNode): string[] {
  const warnings: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'RelOp') continue;
      if (key === 'Warnings' && isRecord(child)) {
        for (const warningKey of Object.keys(child)) {
          if (warningKey.startsWith('@_') || warningKey === '#text') continue;
          const label = MSSQL_WARNING_LABELS[warningKey] ?? warningKey;
          if (!warnings.includes(label)) warnings.push(label);
        }
        continue;
      }
      visit(child);
    }
  };
  visit(node);
  return warnings;
}

function runTime(node: XmlNode): { rows?: number; timeMs?: number } {
  const info = findFirst(node, 'RunTimeInformation');
  if (!info) return {};
  const counters = asArray(
    (info['RunTimeCountersPerThread'] as XmlNode | XmlNode[] | undefined) ?? [],
  );
  let rows: number | undefined;
  let timeMs: number | undefined;
  for (const counter of counters) {
    if (!isRecord(counter)) continue;
    const actualRows = numAttr(counter, 'ActualRows');
    if (actualRows !== undefined) rows = (rows ?? 0) + actualRows;
    const elapsed = numAttr(counter, 'ActualElapsedms');
    if (elapsed !== undefined) timeMs = Math.max(timeMs ?? 0, elapsed);
  }
  return { rows, timeMs };
}

function mssqlNode(relOp: XmlNode, path: string): ExplainPlanNode {
  const physical = attr(relOp, 'PhysicalOp');
  const logical = attr(relOp, 'LogicalOp');
  const parallel =
    boolAttr(relOp, 'Parallel') || /parallelism/i.test(physical);
  const warnings = collectWarnings(relOp);
  const runtime = runTime(relOp);
  const details: Array<{ label: string; value: string }> = [];
  const add = (label: string, value: string | number | undefined) => {
    if (value === undefined || value === '') return;
    details.push({ label, value: String(value) });
  };
  add('Node ID', attr(relOp, 'NodeId'));
  add('估算 I/O', attr(relOp, 'EstimateIO'));
  add('估算 CPU', attr(relOp, 'EstimateCPU'));
  add('平均行宽', attr(relOp, 'AvgRowSize'));
  if (parallel) add('并行执行', '是');
  add('估算重新绑定', attr(relOp, 'EstimateRebinds'));
  add('估算重绕', attr(relOp, 'EstimateRewinds'));

  return {
    id: path,
    operation: physical || logical || 'Operator',
    ...(logical && logical !== physical ? { logicalOperation: logical } : {}),
    object: objectName(relOp),
    estimatedRows:
      numAttr(relOp, 'EstimateRows') ?? numAttr(relOp, 'EstimateRowsWithoutRowGoal'),
    estimatedCost: numAttr(relOp, 'EstimatedTotalSubtreeCost'),
    ...(runtime.rows !== undefined ? { actualRows: runtime.rows } : {}),
    ...(runtime.timeMs !== undefined ? { actualTimeMs: runtime.timeMs } : {}),
    ...(parallel ? { parallel: true } : {}),
    warnings,
    details,
    children: childRelOps(relOp).map((child, index) =>
      mssqlNode(child, `${path}.${index}`),
    ),
  };
}

function missingIndexSuggestions(queryPlan: XmlNode | null): ExplainIndexSuggestion[] {
  if (!queryPlan) return [];
  const container = queryPlan['MissingIndexes'];
  if (!isRecord(container)) return [];
  const groups = asArray(
    container['MissingIndexGroup'] as XmlNode | XmlNode[] | undefined,
  ).filter(isRecord);
  const result: ExplainIndexSuggestion[] = [];

  for (const group of groups) {
    const impact = numAttr(group, 'Impact');
    const missingRaw = group['MissingIndex'];
    const missing = Array.isArray(missingRaw) ? missingRaw[0] : missingRaw;
    if (!isRecord(missing)) continue;
    const table = stripBrackets(attr(missing, 'Table'));
    if (!table) continue;
    const database = stripBrackets(attr(missing, 'Database')) || undefined;
    const schema = stripBrackets(attr(missing, 'Schema')) || undefined;
    const equality: string[] = [];
    const inequality: string[] = [];
    const include: string[] = [];

    for (const columnGroup of asArray(
      missing['ColumnGroup'] as XmlNode | XmlNode[] | undefined,
    ).filter(isRecord)) {
      const usage = attr(columnGroup, 'Usage').toUpperCase();
      const columns = asArray(
        columnGroup['Column'] as XmlNode | XmlNode[] | undefined,
      )
        .filter(isRecord)
        .map((column) => stripBrackets(attr(column, 'Name')))
        .filter((name) => name.length > 0);
      if (usage === 'EQUALITY') equality.push(...columns);
      else if (usage === 'INEQUALITY') inequality.push(...columns);
      else if (usage === 'INCLUDE') include.push(...columns);
    }

    const keyColumns = [...equality, ...inequality];
    if (keyColumns.length === 0) continue;
    const includeColumns = include.filter(
      (column) => !keyColumns.includes(column),
    );
    const indexName = `IX_${table}_${keyColumns.join('_')}`
      .replace(/[^A-Za-z0-9_]/g, '_')
      .slice(0, 120);
    const target = schema ? `[${schema}].[${table}]` : `[${table}]`;
    const suggestion = `CREATE NONCLUSTERED INDEX [${indexName}] ON ${target} (${keyColumns
      .map((column) => `[${column}]`)
      .join(', ')})${includeColumns.length > 0 ? ` INCLUDE (${includeColumns.map((column) => `[${column}]`).join(', ')})` : ''};`;
    result.push({
      ...(database ? { database } : {}),
      ...(schema ? { schema } : {}),
      table,
      ...(impact !== undefined ? { impact } : {}),
      equality,
      inequality,
      include: includeColumns,
      suggestion,
    });
  }

  return result;
}

function dedupeIndexSuggestions(
  suggestions: ExplainIndexSuggestion[],
): ExplainIndexSuggestion[] {
  const seen = new Set<string>();
  return suggestions.filter((item) => {
    const key = `${item.schema ?? ''}.${item.table}|${item.equality.join(',')}|${item.inequality.join(',')}|${item.include.join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function emptyNode(operation: string, detail: string): ExplainPlanNode {
  return {
    id: 'empty',
    operation,
    warnings: [],
    details: detail ? [{ label: '说明', value: detail }] : [],
    children: [],
  };
}

function applyCostPercent(root: ExplainPlanNode): void {
  const total = root.estimatedCost;
  if (!total || total <= 0) return;
  const visit = (node: ExplainPlanNode) => {
    if (node.estimatedCost !== undefined) {
      node.costPercent = Math.max(
        0,
        Math.min(100, (node.estimatedCost / total) * 100),
      );
    }
    node.children.forEach(visit);
  };
  visit(root);
}

function countNodes(node: ExplainPlanNode): number {
  return 1 + node.children.reduce((total, child) => total + countNodes(child), 0);
}

/** 计划节点总数；用于大计划自动折叠。 */
export function countExplainPlanNodes(node: ExplainPlanNode): number {
  return countNodes(node);
}

/** 收集深度 >= minDepth 且有子节点的 id；用于大计划初始折叠。 */
export function deepPlanNodeIds(
  node: ExplainPlanNode,
  minDepth = 3,
  depth = 0,
): string[] {
  const result: string[] =
    depth >= minDepth && node.children.length > 0 ? [node.id] : [];
  for (const child of node.children) {
    result.push(...deepPlanNodeIds(child, minDepth, depth + 1));
  }
  return result;
}

/** 节点搜索：操作、逻辑操作、对象、警告与详情值。 */
export function explainNodeMatchesQuery(
  node: ExplainPlanNode,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    node.operation,
    node.logicalOperation ?? '',
    node.object ?? '',
    ...node.warnings,
    ...node.details.flatMap((detail) => [detail.label, detail.value]),
  ]
    .join('\n')
    .toLowerCase();
  return haystack.includes(needle);
}

function normalizeRoots(
  roots: ExplainPlanNode[],
  summary: Array<{ label: string; value: string }>,
): ExplainPlanTree {
  if (roots.length === 1) {
    applyCostPercent(roots[0]!);
    return {
      root: roots[0]!,
      summary: [
        ...summary,
        { label: '节点数', value: String(countNodes(roots[0]!)) },
      ],
    };
  }
  const batch: ExplainPlanNode = {
    id: 'batch',
    operation: 'Batch',
    warnings: [],
    details: [{ label: '计划数', value: String(roots.length) }],
    children: roots,
  };
  roots.forEach(applyCostPercent);
  return {
    root: batch,
    summary: [...summary, { label: '计划数', value: String(roots.length) }],
  };
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
  parseAttributeValue: false,
  isArray: (name) => name === 'RelOp' || name === 'StmtSimple',
});

function splitShowplanDocuments(text: string): string[] {
  const documents: string[] = [];
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf('<ShowPlanXML', index);
    if (start < 0) break;
    const end = text.indexOf('</ShowPlanXML>', start);
    if (end < 0) {
      documents.push(text.slice(start));
      break;
    }
    documents.push(text.slice(start, end + '</ShowPlanXML>'.length));
    index = end + 1;
  }
  return documents.length > 0 ? documents : [text];
}

export function normalizeMssqlShowplan(xml: string): ExplainPlanTree {
  const documents = splitShowplanDocuments(xml);
  const roots: ExplainPlanNode[] = [];
  const suggestions: ExplainIndexSuggestion[] = [];
  let statementType = '';
  let statementCost = '';
  let statementRows = '';
  let warnings = 0;
  let degreeOfParallelism: number | undefined;
  let nonParallelReason = '';

  try {
    for (const document of documents) {
      const parsed = xmlParser.parse(document) as XmlNode;
      const showPlan = parsed['ShowPlanXML'];
      const batches = asArray(
        (isRecord(showPlan) ? showPlan['BatchSequence'] : undefined) as
          | XmlNode
          | XmlNode[]
          | undefined,
      );
      const statements: XmlNode[] = [];
      for (const sequence of batches) {
        if (!isRecord(sequence)) continue;
        for (const batch of asArray(
          sequence['Batch'] as XmlNode | XmlNode[] | undefined,
        )) {
          if (!isRecord(batch)) continue;
          const statementsNode = batch['Statements'];
          if (!isRecord(statementsNode)) continue;
          statements.push(
            ...asArray(
              statementsNode['StmtSimple'] as XmlNode | XmlNode[] | undefined,
            ).filter(isRecord),
          );
        }
      }

      for (let statementIndex = 0; statementIndex < statements.length; statementIndex += 1) {
        const statement = statements[statementIndex]!;
        if (!statementType) statementType = attr(statement, 'StatementType');
        if (!statementCost) statementCost = attr(statement, 'StatementSubTreeCost');
        if (!statementRows) statementRows = attr(statement, 'StatementEstRows');
        const queryPlan = statement['QueryPlan'];
        if (!isRecord(queryPlan)) continue;
        // 实际计划的 QueryPlan 会带 DegreeOfParallelism；估计计划通常没有。
        const dop = numAttr(queryPlan, 'DegreeOfParallelism');
        if (dop !== undefined && dop > 1) {
          degreeOfParallelism = Math.max(degreeOfParallelism ?? 0, dop);
        }
        if (!nonParallelReason) {
          nonParallelReason = attr(queryPlan, 'NonParallelPlanReason');
        }
        suggestions.push(...missingIndexSuggestions(queryPlan));
        const relOps = asArray(
          queryPlan['RelOp'] as XmlNode | XmlNode[] | undefined,
        ).filter(isRecord);
        for (let index = 0; index < relOps.length; index += 1) {
          const root = mssqlNode(relOps[index]!, `stmt${statementIndex}.${index}`);
          warnings += countWarnings(root);
          roots.push(root);
        }
      }
    }
  } catch (error) {
    return {
      root: emptyNode('计划', 'Showplan XML 解析失败'),
      summary: [],
      parseError: error instanceof Error ? error.message : String(error),
    };
  }

  if (roots.length === 0) {
    return {
      root: emptyNode(statementType || 'Statement', '该语句没有返回执行计划'),
      summary: statementType ? [{ label: '语句类型', value: statementType }] : [],
      parseError: '该语句没有返回执行计划。',
    };
  }

  const parallelNodeCount = roots.reduce(
    (total, root) => total + countParallelNodes(root),
    0,
  );
  const parallel =
    parallelNodeCount > 0 ||
    (degreeOfParallelism !== undefined && degreeOfParallelism > 1);

  const summary: Array<{ label: string; value: string }> = [];
  if (statementType) summary.push({ label: '语句类型', value: statementType });
  if (statementCost) summary.push({ label: '总代价', value: statementCost });
  if (statementRows) summary.push({ label: '估算行数', value: statementRows });
  if (warnings > 0) summary.push({ label: '警告', value: String(warnings) });
  summary.push({ label: '并行计划', value: parallel ? '是' : '否' });
  if (parallel && degreeOfParallelism !== undefined) {
    summary.push({ label: '并行度', value: String(degreeOfParallelism) });
  }
  if (parallelNodeCount > 0) {
    summary.push({ label: '并行节点', value: String(parallelNodeCount) });
  }
  if (!parallel && nonParallelReason) {
    summary.push({ label: '未并行原因', value: nonParallelReason });
  }
  const tree = normalizeRoots(roots, summary);
  tree.parallel = parallel;
  if (degreeOfParallelism !== undefined && degreeOfParallelism > 1) {
    tree.degreeOfParallelism = degreeOfParallelism;
  }
  const uniqueSuggestions = dedupeIndexSuggestions(suggestions);
  if (uniqueSuggestions.length > 0) {
    tree.missingIndexes = uniqueSuggestions;
    tree.summary.push({
      label: '缺失索引',
      value: String(uniqueSuggestions.length),
    });
  }
  return tree;
}

function countWarnings(node: ExplainPlanNode): number {
  return (
    node.warnings.length +
    node.children.reduce((total, child) => total + countWarnings(child), 0)
  );
}

function countParallelNodes(node: ExplainPlanNode): number {
  return (
    (node.parallel ? 1 : 0) +
    node.children.reduce((total, child) => total + countParallelNodes(child), 0)
  );
}

// ---------------------------------------------------------------------------
// MySQL / MariaDB EXPLAIN FORMAT=JSON
// ---------------------------------------------------------------------------

const MYSQL_ACCESS_LABELS: Record<string, string> = {
  ALL: 'Table Scan',
  index: 'Index Scan',
  range: 'Index Range Scan',
  ref: 'Index Lookup',
  eq_ref: 'Unique Lookup',
  const: 'Constant',
  system: 'System',
  fulltext: 'Full Text',
  ref_or_null: 'Index Lookup',
  index_merge: 'Index Merge',
  unique_subquery: 'Unique Subquery',
  index_subquery: 'Index Subquery',
};

const MYSQL_CHILD_KEYS = [
  'query_block',
  'nested_loop',
  'table',
  'ordering_operation',
  'grouping_operation',
  'duplicates_removal',
  'union_result',
  'query_specifications',
  'subqueries',
  'materialized_from_subquery',
  'optimized_away_subqueries',
  'having_subqueries',
  'select_list_subqueries',
  'update_value_subqueries',
  'insert_from',
  'buffer_result',
  'window_functions',
] as const;

function humanizeKey(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function mysqlDetails(value: XmlNode): Array<{ label: string; value: string }> {
  const details: Array<{ label: string; value: string }> = [];
  const add = (label: string, raw: unknown) => {
    if (raw === undefined || raw === null || raw === '') return;
    if (Array.isArray(raw)) {
      if (raw.length === 0) return;
      details.push({ label, value: raw.map((item) => String(item)).join(', ') });
      return;
    }
    if (typeof raw === 'object') {
      if (label === 'cost_info') {
        for (const [costKey, costValue] of Object.entries(raw as XmlNode)) {
          if (typeof costValue === 'string' || typeof costValue === 'number') {
            details.push({ label: `代价 · ${humanizeKey(costKey)}`, value: String(costValue) });
          }
        }
      }
      return;
    }
    details.push({ label, value: String(raw) });
  };

  add('访问类型', (value as XmlNode).access_type);
  add('索引', (value as XmlNode).key);
  add('可选索引', (value as XmlNode).possible_keys);
  add('扫描行数', (value as XmlNode).rows_examined_per_scan);
  add('产出行数', (value as XmlNode).rows_produced_per_join);
  add('过滤比例', (value as XmlNode).filtered);
  add('附加条件', (value as XmlNode).attached_condition);
  add('使用临时表', (value as XmlNode).using_temporary_table);
  add('使用文件排序', (value as XmlNode).using_filesort);
  add('cost_info', (value as XmlNode).cost_info);
  return details;
}

function mysqlTableNode(value: XmlNode, path: string): ExplainPlanNode {
  const access = textValue(value['access_type']);
  const rows =
    Number(value['rows_examined_per_scan']) ||
    Number(value['rows_produced_per_join']) ||
    undefined;
  const costInfo = value['cost_info'];
  const cost =
    isRecord(costInfo) && Number(costInfo['read_cost']) > 0
      ? Number(costInfo['read_cost'])
      : isRecord(costInfo) && Number(costInfo['prefix_cost']) > 0
        ? Number(costInfo['prefix_cost'])
        : undefined;
  // MariaDB ANALYZE FORMAT=JSON 的实际运行字段。
  const actualRows = Number(value['r_rows']);
  const actualTimeMs = Number(value['r_total_time_ms']);
  const actualLoops = Number(value['r_loops']);
  const details = mysqlDetails(value);
  if (Number.isFinite(actualRows)) details.push({ label: '实际行数', value: String(actualRows) });
  if (Number.isFinite(actualTimeMs)) {
    details.push({ label: '实际耗时', value: `${actualTimeMs} ms` });
  }
  if (Number.isFinite(actualLoops)) details.push({ label: '实际循环', value: String(actualLoops) });
  return {
    id: path,
    operation: MYSQL_ACCESS_LABELS[access] ?? (access || 'Table'),
    object: textValue(value['table_name']) || undefined,
    estimatedRows: rows,
    estimatedCost: cost,
    ...(Number.isFinite(actualRows) ? { actualRows } : {}),
    ...(Number.isFinite(actualTimeMs) ? { actualTimeMs } : {}),
    warnings: [],
    details,
    children: [],
  };
}

function mysqlChildNodes(value: XmlNode, path: string): ExplainPlanNode[] {
  const children: ExplainPlanNode[] = [];
  for (const key of MYSQL_CHILD_KEYS) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (key === 'nested_loop' && Array.isArray(raw)) {
      const nested = raw
        .map((item, index) => {
          if (isRecord(item) && isRecord(item['table'])) {
            return mysqlTableNode(item['table'], `${path}.nested${index}.table`);
          }
          return mysqlItemNode(item, `${path}.nested${index}`);
        })
        .filter((item): item is ExplainPlanNode => item !== null);
      if (nested.length > 0) {
        children.push({
          id: `${path}.nested_loop`,
          operation: 'Nested Loop',
          warnings: [],
          details: [],
          children: nested,
        });
      }
      continue;
    }
    if (key === 'query_specifications' && Array.isArray(raw)) {
      const specs = raw
        .map((item, index) => mysqlItemNode(item, `${path}.spec${index}`))
        .filter((item): item is ExplainPlanNode => item !== null);
      if (specs.length > 0) {
        children.push({
          id: `${path}.union`,
          operation: 'Union Result',
          warnings: [],
          details: [],
          children: specs,
        });
      }
      continue;
    }
    if (key === 'subqueries' && isRecord(raw)) {
      const subqueries = Object.entries(raw)
        .map(([subKey, subValue], index) =>
          mysqlItemNode(subValue, `${path}.sub${index}.${subKey}`),
        )
        .filter((item): item is ExplainPlanNode => item !== null);
      if (subqueries.length > 0) {
        children.push({
          id: `${path}.subqueries`,
          operation: 'Subqueries',
          warnings: [],
          details: [],
          children: subqueries,
        });
      }
      continue;
    }
    if (key === 'table' && isRecord(raw)) {
      children.push(mysqlTableNode(raw, `${path}.table`));
      continue;
    }
    const node = mysqlItemNode(raw, `${path}.${key}`);
    if (node) children.push(node);
  }
  return children;
}

function mysqlItemNode(
  value: unknown,
  path: string,
  forceQueryBlock = false,
): ExplainPlanNode | null {
  if (Array.isArray(value)) {
    const children = value
      .map((item, index) => mysqlItemNode(item, `${path}.${index}`))
      .filter((item): item is ExplainPlanNode => item !== null);
    if (children.length === 0) return null;
    return {
      id: path,
      operation: 'Operation',
      warnings: [],
      details: [],
      children,
    };
  }
  if (!isRecord(value)) return null;

  if (value['table_name'] !== undefined) {
    return mysqlTableNode(value, path);
  }
  if (value['query_block'] !== undefined) {
    return mysqlItemNode(value['query_block'], path, true);
  }

  const children = mysqlChildNodes(value, path);
  const selectId = value['select_id'];
  const message = textValue(value['message']);
  const costInfo = value['cost_info'];
  const cost =
    isRecord(costInfo) && costInfo['query_cost'] !== undefined
      ? Number(costInfo['query_cost'])
      : undefined;
  const actualTimeMs = Number(value['r_total_time_ms']);
  const details = mysqlDetails(value);
  if (selectId !== undefined) {
    details.unshift({ label: 'Select ID', value: String(selectId) });
  }
  if (message) details.unshift({ label: '说明', value: message });
  return {
    id: path,
    operation:
      forceQueryBlock || selectId !== undefined
        ? 'Query Block'
        : humanizeKey(Object.keys(value)[0] ?? 'Operation'),
    estimatedCost: cost,
    ...(Number.isFinite(actualTimeMs) ? { actualTimeMs } : {}),
    warnings: [],
    details,
    children,
  };
}

/**
 * MySQL 8.0.18+ 的 `EXPLAIN ANALYZE` 输出是缩进树文本，不是 JSON。
 * 每行形如：
 *   -> Limit: 1 row(s)  (cost=0.65 rows=1) (actual time=1.31..1.31 rows=1 loops=1)
 *       -> Table scan on user  (cost=0.25 rows=1) (actual time=0.1..0.2 rows=1 loops=1)
 */
export function normalizeMysqlAnalyzeText(text: string): ExplainPlanTree {
  const lines = text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return {
      root: emptyNode('计划', 'MySQL EXPLAIN ANALYZE 未返回内容'),
      summary: [],
      parseError: 'MySQL EXPLAIN ANALYZE 未返回内容。',
    };
  }

  const roots: ExplainPlanNode[] = [];
  const stack: ExplainPlanNode[] = [];

  lines.forEach((raw, index) => {
    const trimmedLine = raw.trim();
    if (!trimmedLine.startsWith('->')) {
      // 长条件在终端里可能换行；把续行并到上一个节点的详情，避免生成伪节点。
      const last = stack[stack.length - 1];
      if (last) last.details.push({ label: '续行', value: trimmedLine });
      return;
    }
    const leading = raw.match(/^\s*/)?.[0].length ?? 0;
    const depth = Math.floor(leading / 4);
    const content = trimmedLine.replace(/^->\s*/, '');
    const metricStart = content.indexOf('  (');
    const operation =
      (metricStart >= 0 ? content.slice(0, metricStart) : content).trim() ||
      'Operation';
    const metrics = metricStart >= 0 ? content.slice(metricStart) : '';
    const costGroup = metrics.match(/\(cost=([^)]*)\)/i)?.[1] ?? '';
    const actualGroup = metrics.match(/\(actual time=([^)]*)\)/i)?.[1] ?? '';
    const estimatedCost = Number(costGroup.match(/(?:^|\s)cost=([\d.]+)/i)?.[1]);
    const estimatedRows = Number(costGroup.match(/(?:^|\s)rows=([\d.]+)/i)?.[1]);
    const actualTime = actualGroup.match(/([\d.]+)\.\.([\d.]+)/);
    const actualRows = Number(actualGroup.match(/(?:^|\s)rows=([\d.]+)/i)?.[1]);
    const loops = Number(actualGroup.match(/(?:^|\s)loops=(\d+)/i)?.[1]);
    const objectMatch = operation.match(/\bon\s+([^\s(]+)/i);
    const details: Array<{ label: string; value: string }> = [];
    if (Number.isFinite(loops)) {
      details.push({ label: '实际循环', value: String(loops) });
    }
    if (actualGroup && !actualTime) {
      details.push({ label: '实际执行', value: actualGroup });
    }
    const node: ExplainPlanNode = {
      id: `mysql-analyze.${index}`,
      operation,
      ...(objectMatch?.[1] ? { object: objectMatch[1] } : {}),
      ...(Number.isFinite(estimatedCost) ? { estimatedCost } : {}),
      ...(Number.isFinite(estimatedRows) ? { estimatedRows } : {}),
      ...(actualTime ? { actualTimeMs: Number(actualTime[2]) } : {}),
      ...(Number.isFinite(actualRows) ? { actualRows } : {}),
      warnings: [],
      details,
      children: [],
    };

    while (stack.length > depth) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
  });

  if (roots.length === 0) {
    return {
      root: emptyNode('计划', 'MySQL EXPLAIN ANALYZE 结构无法识别'),
      summary: [],
      parseError: 'MySQL EXPLAIN ANALYZE 结构无法识别。',
    };
  }
  return normalizeRoots(roots, [{ label: '计划类型', value: 'EXPLAIN ANALYZE' }]);
}

export function normalizeMysqlExplainJson(json: string): ExplainPlanTree {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    return {
      root: emptyNode('计划', 'MySQL JSON 解析失败'),
      summary: [],
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
  if (!isRecord(parsed)) {
    return {
      root: emptyNode('计划', 'MySQL JSON 结构未知'),
      summary: [],
      parseError: 'MySQL JSON 结构未知。',
    };
  }

  const rootValue = parsed['query_block'] ?? parsed;
  const root = mysqlItemNode(rootValue, 'mysql', true);
  if (!root) {
    return {
      root: emptyNode('计划', 'MySQL JSON 没有可展示的计划节点'),
      summary: [],
      parseError: 'MySQL JSON 没有可展示的计划节点。',
    };
  }

  applyCostPercent(root);
  const summary: Array<{ label: string; value: string }> = [];
  const queryBlock = isRecord(rootValue) ? rootValue : null;
  const costInfo = queryBlock?.['cost_info'];
  if (isRecord(costInfo) && costInfo['query_cost'] !== undefined) {
    summary.push({ label: '查询代价', value: String(costInfo['query_cost']) });
  }
  const message = queryBlock ? textValue(queryBlock['message']) : '';
  if (message) summary.push({ label: '说明', value: message });
  summary.push({ label: '节点数', value: String(countNodes(root)) });
  return { root, summary };
}
