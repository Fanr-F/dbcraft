import assert from 'node:assert/strict';
import {
  countExplainPlanNodes,
  deepPlanNodeIds,
  explainNodeMatchesQuery,
  normalizeExplainScript,
  normalizeMssqlShowplan,
  normalizeMysqlAnalyzeText,
  normalizeMysqlExplainJson,
} from '../src/renderer/src/utils/explain-plan.ts';
import { layoutExplainPlan } from '../src/renderer/src/utils/plan-layout.ts';
import { buildExplainPlanSvg } from '../src/renderer/src/utils/plan-svg.ts';
import {
  isActualExplainStatement,
  isExplainJsonUnsupported,
  isExplainRewriteNote,
  isShowplanPermissionError,
  stripExplainSemicolon,
} from '../src/shared/dialect/explain.ts';

const mssqlXml = `<?xml version="1.0" encoding="utf-16"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.539" Build="16.0.1000.6">
  <BatchSequence>
    <Batch>
      <Statements>
        <StmtSimple StatementText="SELECT u.id, o.total FROM users u JOIN orders o ON o.user_id = u.id WHERE u.email = @email" StatementId="1" StatementCompId="1" StatementType="SELECT" StatementSubTreeCost="0.1133" StatementEstRows="42">
          <QueryPlan DegreeOfParallelism="1" CachedPlanSize="32" CompileTime="12" CompileCPU="12" CompileMemory="256">
            <MissingIndexes>
              <MissingIndexGroup Impact="91.5">
                <MissingIndex Database="[db]" Schema="[dbo]" Table="[orders]">
                  <ColumnGroup Usage="EQUALITY"><Column Name="[user_id]" ColumnId="2" /></ColumnGroup>
                  <ColumnGroup Usage="INEQUALITY"><Column Name="[created_at]" ColumnId="3" /></ColumnGroup>
                  <ColumnGroup Usage="INCLUDE"><Column Name="[total]" ColumnId="4" /></ColumnGroup>
                </MissingIndex>
              </MissingIndexGroup>
            </MissingIndexes>
            <RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="42" EstimateIO="0" EstimateCPU="0.0001" AvgRowSize="45" EstimatedTotalSubtreeCost="0.1133" Parallel="0" EstimateRebinds="0" EstimateRewinds="0">
              <OutputList><ColumnReference Database="[db]" Schema="[dbo]" Table="[users]" Column="id" /></OutputList>
              <NestedLoops Optimized="0">
                <RelOp NodeId="1" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="1" EstimateIO="0.003" EstimateCPU="0.0001" AvgRowSize="45" EstimatedTotalSubtreeCost="0.0031" Parallel="0">
                  <IndexScan Ordered="1" ScanDirection="FORWARD">
                    <Object Database="[db]" Schema="[dbo]" Table="[users]" Index="[IX_users_email]" Alias="[u]" />
                  </IndexScan>
                </RelOp>
                <RelOp NodeId="2" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="5000" EstimateIO="0.1" EstimateCPU="0.01" AvgRowSize="30" EstimatedTotalSubtreeCost="0.11" Parallel="0">
                  <TableScan Ordered="0" ForcedIndex="0">
                    <Object Database="[db]" Schema="[dbo]" Table="[orders]" Index="[PK_orders]" />
                  </TableScan>
                  <Warnings>
                    <ColumnsWithNoStatistics><ColumnReference Table="[orders]" Column="created_at" /></ColumnsWithNoStatistics>
                    <PlanAffectingConvert ConvertIssue="Cardinality Estimate" Expression="CONVERT_IMPLICIT(int,[o].[user_id],0)" />
                  </Warnings>
                </RelOp>
              </NestedLoops>
            </RelOp>
          </QueryPlan>
        </StmtSimple>
      </Statements>
    </Batch>
  </BatchSequence>
</ShowPlanXML>`;

const mssqlTree = normalizeMssqlShowplan(mssqlXml);
assert.equal(mssqlTree.parseError, undefined, 'MSSQL plan should parse');
assert.equal(mssqlTree.root.operation, 'Nested Loops');
assert.equal(mssqlTree.root.children.length, 2);
assert.equal(mssqlTree.root.children[0]?.object, 'db.dbo.users.IX_users_email');
assert.equal(mssqlTree.root.children[1]?.object, 'db.dbo.orders.PK_orders');
assert.ok(
  mssqlTree.root.children[1]?.warnings.includes('统计信息缺失'),
  'MSSQL warning should be translated',
);
assert.ok(
  mssqlTree.root.children[1]?.warnings.includes('隐式转换影响计划'),
  'MSSQL convert warning should be translated',
);
// MSSQL 成本占比按 SSMS 的方式计算：运算符自身代价 = 子树代价 − 子节点子树代价。
// Showplan 的 EstimateIO/EstimateCPU 是单次执行代价，内侧节点重复执行时会全部显示 0%。
assert.ok(
  Math.abs((mssqlTree.root.costPercent ?? 0) - 0.1765) < 0.01,
  `root cost percent should use subtree difference, got ${mssqlTree.root.costPercent}`,
);
assert.ok(
  Math.abs((mssqlTree.root.children[0]?.costPercent ?? 0) - 2.7361) < 0.01,
  `leaf cost percent should use subtree difference, got ${mssqlTree.root.children[0]?.costPercent}`,
);
assert.ok(
  Math.abs((mssqlTree.root.children[1]?.costPercent ?? 0) - 97.0874) < 0.01,
  `scan cost percent should use subtree difference, got ${mssqlTree.root.children[1]?.costPercent}`,
);
assert.equal(
  mssqlTree.root.details.find((item) => item.label === '估算运算代价')?.value,
  '0.0002',
  'operator cost detail should be present',
);
assert.ok(
  Math.abs((mssqlTree.root.operatorCost ?? 0) - 0.0002) < 1e-9,
  'root operator cost should be subtree difference',
);
assert.equal(mssqlTree.root.children.length, 2);
assert.ok(
  mssqlTree.summary.some((item) => item.label === '语句类型' && item.value === 'SELECT'),
);
assert.equal(mssqlTree.missingIndexes?.length, 1, 'missing index suggestion should parse');
assert.ok(
  mssqlTree.missingIndexes?.[0]?.suggestion.includes('CREATE NONCLUSTERED INDEX'),
  'missing index suggestion SQL missing',
);
assert.ok(
  mssqlTree.missingIndexes?.[0]?.suggestion.includes('[dbo].[orders]') &&
    mssqlTree.missingIndexes?.[0]?.suggestion.includes('[user_id]') &&
    mssqlTree.missingIndexes?.[0]?.suggestion.includes('[created_at]') &&
    mssqlTree.missingIndexes?.[0]?.suggestion.includes('INCLUDE ([total])'),
  'missing index columns wrong',
);
assert.equal(mssqlTree.missingIndexes?.[0]?.impact, 91.5);
assert.equal(mssqlTree.parallel, false, 'serial plan should not be parallel');
assert.ok(
  mssqlTree.summary.some((item) => item.label === '并行计划' && item.value === '否'),
  'serial plan summary should say 否',
);

const parallelXml = `<?xml version="1.0" encoding="utf-16"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.539" Build="16.0.1000.6">
  <BatchSequence><Batch><Statements>
    <StmtSimple StatementText="SELECT grp, COUNT_BIG(*) FROM t GROUP BY grp" StatementType="SELECT" StatementSubTreeCost="12.1" StatementEstRows="200">
      <QueryPlan CachedPlanSize="32">
        <RelOp NodeId="0" PhysicalOp="Parallelism" LogicalOp="Gather Streams" EstimateRows="200" EstimateIO="0" EstimateCPU="0.02" AvgRowSize="19" EstimatedTotalSubtreeCost="12.1" Parallel="1">
          <Parallel>
            <RelOp NodeId="1" PhysicalOp="Hash Match" LogicalOp="Aggregate" EstimateRows="200" EstimateIO="0" EstimateCPU="0.1" AvgRowSize="19" EstimatedTotalSubtreeCost="12" Parallel="1">
              <Hash>
                <RelOp NodeId="2" PhysicalOp="Table Scan" LogicalOp="Table Scan" EstimateRows="800000" EstimateIO="1" EstimateCPU="1" AvgRowSize="111" EstimatedTotalSubtreeCost="10" Parallel="1">
                  <TableScan Ordered="0"><Object Database="[db]" Schema="[dbo]" Table="[t]" /></TableScan>
                </RelOp>
              </Hash>
            </RelOp>
          </Parallel>
        </RelOp>
      </QueryPlan>
    </StmtSimple>
  </Statements></Batch></BatchSequence>
</ShowPlanXML>`;
const parallelTree = normalizeMssqlShowplan(parallelXml);
assert.equal(parallelTree.parallel, true, 'parallel plan should be detected');
assert.equal(parallelTree.root.parallel, true, 'parallel root should be marked');
assert.equal(parallelTree.root.children[0]?.parallel, true, 'parallel child should be marked');
assert.ok(
  parallelTree.summary.some((item) => item.label === '并行计划' && item.value === '是'),
  'parallel summary missing',
);
assert.ok(
  parallelTree.summary.some((item) => item.label === '并行节点' && item.value === '3'),
  'parallel node count wrong',
);
assert.equal(
  parallelTree.degreeOfParallelism,
  undefined,
  'estimated plans usually have no DegreeOfParallelism',
);
const actualParallelTree = normalizeMssqlShowplan(
  parallelXml.replace(
    '<QueryPlan CachedPlanSize="32">',
    '<QueryPlan DegreeOfParallelism="4" CachedPlanSize="32">',
  ),
);
assert.equal(actualParallelTree.degreeOfParallelism, 4);
assert.ok(
  actualParallelTree.summary.some(
    (item) => item.label === '并行度' && item.value === '4',
  ),
  'actual parallel DOP missing',
);

const mssqlActualXml = `<?xml version="1.0" encoding="utf-16"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.539" Build="16.0.1000.6">
  <BatchSequence><Batch><Statements>
    <StmtSimple StatementText="SELECT id, email FROM users WHERE email = @email AND active = 1" StatementType="SELECT" StatementSubTreeCost="0.0032" StatementEstRows="1">
      <QueryPlan DegreeOfParallelism="4" CachedPlanSize="32">
        <MemoryGrantInfo SerialRequiredMemory="0" SerialDesiredMemory="0" RequiredMemory="2048" DesiredMemory="2048" RequestedMemory="2048" GrantWaitTime="0" GrantedMemory="2048" MaxUsedMemory="1024" MaxQueryMemory="1684976" />
        <QueryTimeStats ElapsedTime="34" CpuTime="12" />
        <WaitStats><Wait WaitType="CXPACKET" WaitTimeMs="5" WaitCount="2" /></WaitStats>
        <RelOp NodeId="0" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="1" EstimatedRowsRead="1" EstimateIO="0.003" EstimateCPU="0.0001" AvgRowSize="45" EstimatedTotalSubtreeCost="0.0032" TableCardinality="100" Parallel="1" EstimateRebinds="0" EstimateRewinds="0" EstimatedExecutionMode="Row">
          <RunTimeInformation>
            <RunTimeCountersPerThread Thread="0" ActualRows="1" ActualRowsRead="1" ActualElapsedms="2" ActualCPUms="1" ActualExecutions="1" ActualLogicalReads="3" ActualPhysicalReads="1" Batches="0" />
            <RunTimeCountersPerThread Thread="1" ActualRows="2" ActualRowsRead="2" ActualElapsedms="3" ActualCPUms="2" ActualExecutions="1" ActualLogicalReads="4" ActualPhysicalReads="0" Batches="0" />
          </RunTimeInformation>
          <ThreadStat Branches="1" UsedThreads="2" />
          <IndexScan Ordered="1" ScanDirection="FORWARD">
            <Object Database="[db]" Schema="[dbo]" Table="[users]" Index="[IX_users_email]" Alias="[u]" IndexKind="NonClustered" Storage="RowStore" />
            <SeekPredicates><SeekPredicateNew><SeekKeys><Prefix ScanType="EQ"><RangeColumns><ColumnReference Database="[db]" Schema="[dbo]" Table="[users]" Alias="[u]" Column="email" /></RangeColumns><RangeExpressions><ScalarOperator ScalarString="[@email]" /></RangeExpressions></Prefix></SeekKeys></SeekPredicateNew></SeekPredicates>
            <Predicate><ScalarOperator ScalarString="[u].[active]=(1)" /></Predicate>
          </IndexScan>
          <OutputList><ColumnReference Database="[db]" Schema="[dbo]" Table="[users]" Alias="[u]" Column="id" /><ColumnReference Database="[db]" Schema="[dbo]" Table="[users]" Alias="[u]" Column="email" /></OutputList>
          <OuterReferences><ColumnReference Database="[db]" Schema="[dbo]" Table="[users]" Alias="[u]" Column="user_id" /></OuterReferences>
          <DefinedValues><DefinedValue><ColumnReference Database="[db]" Schema="[dbo]" Table="[users]" Alias="[u]" Column="computed" /><ScalarOperator ScalarString="[u].[salary]*(2)" /></DefinedValue></DefinedValues>
        </RelOp>
      </QueryPlan>
    </StmtSimple>
  </Statements></Batch></BatchSequence>
</ShowPlanXML>`;
const actualMssqlTree = normalizeMssqlShowplan(mssqlActualXml);
assert.equal(actualMssqlTree.parseError, undefined, 'actual MSSQL plan should parse');
assert.equal(actualMssqlTree.root.actualRows, 3, 'actual rows should sum threads');
assert.equal(actualMssqlTree.root.actualTimeMs, 3, 'actual time should max threads');
const actualDetails = new Map(
  actualMssqlTree.root.details.map((item) => [item.label, item.value]),
);
assert.equal(actualDetails.get('谓词'), '[u].[active]=(1)');
assert.equal(actualDetails.get('Seek 列'), 'u.email');
assert.equal(actualDetails.get('Seek 值'), '[@email]');
assert.equal(actualDetails.get('输出列'), 'u.id, u.email');
assert.equal(actualDetails.get('外部引用'), 'u.user_id');
assert.ok(
  actualDetails.get('计算/定义')?.includes('[u].[salary]*(2)'),
  'defined value expression missing',
);
assert.equal(actualDetails.get('索引类型'), 'NonClustered');
assert.equal(actualDetails.get('存储引擎'), 'RowStore');
assert.equal(actualDetails.get('有序扫描'), '是');
assert.equal(actualDetails.get('扫描方向'), '向前');
assert.equal(actualDetails.get('执行模式'), 'Row');
assert.equal(actualDetails.get('实际 CPU'), '3 ms');
assert.equal(actualDetails.get('实际读取行数'), '3');
assert.equal(actualDetails.get('实际逻辑读'), '7');
assert.equal(actualDetails.get('实际物理读'), '1');
assert.equal(actualDetails.get('实际线程'), '2');
assert.equal(actualDetails.get('已用线程'), '2');
assert.ok(
  actualMssqlTree.summary.some(
    (item) => item.label === '执行耗时' && item.value === '34 ms',
  ),
  'query elapsed time missing',
);
assert.ok(
  actualMssqlTree.summary.some(
    (item) => item.label === '执行 CPU' && item.value === '12 ms',
  ),
  'query cpu time missing',
);
assert.ok(
  actualMssqlTree.summary.some(
    (item) => item.label === '内存授予' && item.value === '2.0 MB',
  ),
  'memory grant missing',
);
assert.ok(
  actualMssqlTree.summary.some(
    (item) => item.label === '内存峰值' && item.value === '1.0 MB',
  ),
  'memory used missing',
);
assert.ok(
  actualMssqlTree.summary.some(
    (item) => item.label === '等待' && item.value.includes('CXPACKET 5 ms ×2'),
  ),
  'wait stats missing',
);

const mysqlJson = JSON.stringify({
  query_block: {
    select_id: 1,
    cost_info: { query_cost: '0.35' },
    nested_loop: [
      {
        table: {
          table_name: 'users',
          access_type: 'ref',
          key: 'IX_users_email',
          possible_keys: ['IX_users_email'],
          rows_examined_per_scan: 1,
          rows_produced_per_join: 42,
          cost_info: { read_cost: '0.10', prefix_cost: '0.10' },
          attached_condition: "(`db`.`users`.`email` = 'a@b.c')",
        },
      },
      {
        table: {
          table_name: 'orders',
          access_type: 'ALL',
          rows_examined_per_scan: 5000,
          cost_info: { read_cost: '0.25', prefix_cost: '0.35' },
        },
      },
    ],
  },
});

const mysqlTree = normalizeMysqlExplainJson(mysqlJson);
assert.equal(mysqlTree.parseError, undefined, 'MySQL plan should parse');
assert.equal(mysqlTree.root.operation, 'Query Block');
assert.equal(mysqlTree.root.children[0]?.operation, 'Nested Loop');
assert.equal(mysqlTree.root.children[0]?.children.length, 2);
assert.equal(mysqlTree.root.children[0]?.children[0]?.object, 'users');
assert.equal(mysqlTree.root.children[0]?.children[1]?.object, 'orders');
assert.equal(mysqlTree.root.children[0]?.children[1]?.operation, 'Table Scan');
assert.ok(mysqlTree.root.costPercent === 100);

const badXml = normalizeMssqlShowplan('<ShowPlanXML><broken>');
assert.ok(badXml.parseError, 'invalid XML should return parseError');
const badJson = normalizeMysqlExplainJson('{ not json');
assert.ok(badJson.parseError, 'invalid JSON should return parseError');

// MySQL 8.0.18+ EXPLAIN ANALYZE 的缩进树文本
const analyzeText = `-> Limit: 1 row(s)  (cost=0.65 rows=1) (actual time=1.31..1.31 rows=1 loops=1)
    -> Table scan on users  (cost=0.25 rows=1) (actual time=0.10..0.20 rows=1 loops=1)`;
const analyzeTree = normalizeMysqlAnalyzeText(analyzeText);
assert.equal(analyzeTree.parseError, undefined, 'EXPLAIN ANALYZE tree should parse');
assert.equal(analyzeTree.root.operation.startsWith('Limit'), true);
assert.equal(analyzeTree.root.children[0]?.object, 'users');
assert.equal(analyzeTree.root.children[0]?.actualRows, 1);
assert.equal(analyzeTree.root.children[0]?.actualTimeMs, 0.2);
assert.equal(analyzeTree.root.children[0]?.estimatedRows, 1);
const badAnalyze = normalizeMysqlAnalyzeText('');
assert.ok(badAnalyze.parseError, 'empty EXPLAIN ANALYZE should return parseError');

// MariaDB ANALYZE FORMAT=JSON 的实际运行字段
const mariaActual = normalizeMysqlExplainJson(
  JSON.stringify({
    query_block: {
      select_id: 1,
      r_total_time_ms: 3.2,
      table: {
        table_name: 'items',
        access_type: 'ref',
        key: 'PRIMARY',
        rows_examined_per_scan: 1,
        r_rows: 2,
        r_total_time_ms: 1.5,
        r_loops: 1,
        cost_info: { read_cost: '0.10' },
      },
    },
  }),
);
assert.equal(mariaActual.parseError, undefined);
assert.equal(mariaActual.root.children[0]?.actualRows, 2);
assert.equal(mariaActual.root.children[0]?.actualTimeMs, 1.5);

const script = normalizeExplainScript({
  statements: [
    { index: 0, sql: 'SELECT 1', ok: true, elapsedMs: 3, plan: { dialect: 'mssql', mode: 'estimated', format: 'mssql-showplan-xml', text: mssqlXml, planCount: 1, elapsedMs: 3 } },
    { index: 1, sql: 'SELECT missing', ok: false, elapsedMs: 1, error: { message: "Invalid object name 'missing'.", code: '208', sqlState: null, errno: 208, retryable: false } },
    { index: 2, sql: 'SELECT * FROM users', ok: true, elapsedMs: 2, plan: { dialect: 'sqlite', mode: 'estimated', format: 'sqlite-query-plan', table: { columns: [{ name: 'detail', declaredType: 'TEXT' }], rows: [['SCAN users']] }, planCount: 1, elapsedMs: 2 } },
  ],
  total: 3,
  elapsedMs: 6,
  canceled: false,
  timedOut: false,
});
assert.equal(script.length, 3);
assert.ok(script[0]?.tree);
assert.equal(script[0]?.tree?.root.operation, 'Nested Loops');
assert.equal(script[1]?.error?.message, "Invalid object name 'missing'.");
assert.ok(script[2]?.table);
assert.equal(script[2]?.table?.rows[0]?.[0], 'SCAN users');

// ---- 布局 ----
const leaf = (id, rows = 10) => ({
  id,
  operation: id,
  estimatedRows: rows,
  warnings: [],
  details: [],
  children: [],
});
const tree = {
  id: 'root',
  operation: 'Nested Loops',
  estimatedRows: 42,
  warnings: [],
  details: [],
  children: [
    { ...leaf('seek', 1), operation: 'Index Seek' },
    { ...leaf('scan', 5000), operation: 'Clustered Index Scan' },
  ],
};

const layout = layoutExplainPlan(tree);
assert.equal(layout.nodes.length, 3);
assert.equal(layout.edges.length, 2);
assert.equal(layout.nodes.find((node) => node.id === 'root')?.x, 0);
assert.equal(layout.nodes.find((node) => node.id === 'seek')?.x, 280);
assert.ok(layout.width > 0 && layout.height > 0);
assert.ok(
  layout.edges.find((edge) => edge.to === 'scan')?.width > 1,
  'edge width should scale with rows',
);
const edgeWidths = layout.edges.map((edge) => edge.width);
assert.ok(
  edgeWidths.every((width) => width >= 1.25 && width <= 4),
  `edge widths should stay in the subtly visible range: ${edgeWidths.join(',')}`,
);

const collapsed = layoutExplainPlan(tree, { collapsed: new Set(['root']) });
assert.equal(collapsed.nodes.length, 1);
assert.equal(collapsed.edges.length, 0);

const svg = buildExplainPlanSvg(
  layout,
  { root: tree, summary: [{ label: '节点数', value: '3' }] },
  'dark',
);
assert.ok(svg.startsWith('<svg'), 'SVG export should start with svg root');
assert.ok(svg.includes('Nested Loops') && svg.includes('Index Seek'), 'SVG should contain node labels');
assert.ok(svg.includes('marker-end="url(#plan-arrow)"'), 'SVG should contain edges');
assert.ok(svg.includes('节点数 3'), 'SVG should include summary title');
const escapedSvg = buildExplainPlanSvg(
  layoutExplainPlan({
    id: 'x',
    operation: '<script>',
    warnings: [],
    details: [],
    children: [],
  }),
  { root: { id: 'x', operation: '<script>', warnings: [], details: [], children: [] }, summary: [] },
  'light',
);
assert.ok(escapedSvg.includes('&lt;script&gt;'), 'SVG text should be escaped');
assert.ok(!escapedSvg.includes('<script>'), 'SVG must not embed raw script tags');

// DAG / 环保护：共享节点和自引用都不应死循环。
const shared = leaf('shared');
const cyclic = {
  id: 'cycle-root',
  operation: 'Root',
  warnings: [],
  details: [],
  children: [
    {
      id: 'a',
      operation: 'A',
      warnings: [],
      details: [],
      children: [shared],
    },
    {
      id: 'b',
      operation: 'B',
      warnings: [],
      details: [],
      children: [shared],
    },
  ],
};
const dagLayout = layoutExplainPlan(cyclic);
assert.equal(dagLayout.nodes.length, 4, 'shared node should be laid out once');
cyclic.children[0].children.push(cyclic);
const cyclicLayout = layoutExplainPlan(cyclic);
assert.ok(cyclicLayout.nodes.length >= 4, 'cycle should not hang');

// ---- 搜索 / 大计划折叠 ----
assert.equal(countExplainPlanNodes(tree), 3);
const deepTree = {
  id: 'd0',
  operation: 'Root',
  estimatedRows: 1,
  warnings: [],
  details: [],
  children: [
    {
      id: 'd1',
      operation: 'Nested Loops',
      warnings: [],
      details: [],
      children: [
        {
          id: 'd2',
          operation: 'Index Seek',
          warnings: [],
          details: [],
          children: [
            {
              id: 'd3',
              operation: 'Table Scan',
              warnings: [],
              details: [],
              children: [leaf('d4')],
            },
          ],
        },
      ],
    },
  ],
};
assert.deepEqual(deepPlanNodeIds(deepTree, 3), ['d3']);
assert.ok(explainNodeMatchesQuery(deepTree.children[0], 'nested'));
assert.ok(explainNodeMatchesQuery(deepTree.children[0].children[0], 'index seek'));
assert.equal(explainNodeMatchesQuery(deepTree.children[0], 'missing'), false);

// ---- 字符串工具 ----
assert.equal(stripExplainSemicolon('SELECT 1;;;  '), 'SELECT 1');
assert.equal(
  stripExplainSemicolon('EXPLAIN QUERY PLAN SELECT * FROM t;'),
  'EXPLAIN QUERY PLAN SELECT * FROM t',
);
assert.equal(
  isExplainJsonUnsupported(
    "You have an error in your SQL syntax; check the manual ... near 'FORMAT=JSON SELECT 1'",
  ),
  true,
);
assert.equal(
  isExplainJsonUnsupported("Table 'db.missing' doesn't exist"),
  false,
  'normal SQL errors must not trigger JSON fallback',
);
assert.equal(
  isShowplanPermissionError(
    "SHOWPLAN permission denied in database 'db'.",
  ),
  true,
);
assert.equal(isShowplanPermissionError("Invalid object name 'x'."), false);

// EXPLAIN 后 MySQL 回显的改写语句 Note 1003 不展示
assert.equal(
  isExplainRewriteNote(1003, '/* select#1 */ select 1 AS `1`'),
  true,
);
assert.equal(isExplainRewriteNote(1003, 'Note: something else'), false);
assert.equal(isExplainRewriteNote(1265, '/* select#1 */ select 1'), false);

// 实际计划只允许只读 SELECT
assert.equal(isActualExplainStatement('SELECT * FROM users'), true);
assert.equal(isActualExplainStatement('  /* c */ SELECT 1'), true);
assert.equal(isActualExplainStatement("SELECT 'into the void' AS note"), true);
assert.equal(isActualExplainStatement('SELECT * INTO #tmp FROM users'), false);
assert.equal(isActualExplainStatement('SELECT * FROM users FOR UPDATE'), false);
assert.equal(isActualExplainStatement('SELECT * FROM users LOCK IN SHARE MODE'), false);
assert.equal(isActualExplainStatement('UPDATE users SET name = 1'), false);
assert.equal(isActualExplainStatement('WITH cte AS (SELECT 1) UPDATE users SET name = 1'), false);
assert.equal(isActualExplainStatement('DELETE FROM users'), false);

console.log('explain-plan tests passed');
