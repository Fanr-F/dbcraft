import { useEffect, useMemo, useState } from 'react';
import type { ExplainFormat, QueryError } from '@shared/ipc-contract';
import { explainQueryError } from '@shared/errors';
import { toCsv } from '@shared/export/formats';
import { saveExportText } from '../utils/export-save';
import { Icon } from './Icon';
import { ResultGrid } from '../features/grid/ResultGrid';
import type { ExplainRuntime, PlanView } from '../types';
import {
  explainNodeMatchesQuery,
  normalizeExplainScript,
  type ExplainPlanNode,
  type ExplainPlanTree,
  type NormalizedExplainStatement,
} from '../utils/explain-plan';
import { layoutExplainPlan } from '../utils/plan-layout';
import { buildExplainPlanSvg } from '../utils/plan-svg';
import { ExplainPlanGraph } from './ExplainPlanGraph';
import { ParallelIcon } from './ParallelIcon';
import { PlanCompareView } from './PlanCompareView';

interface ExplainPlanViewProps {
  runtime: ExplainRuntime | null;
  view: PlanView;
  onViewChange: (view: PlanView) => void;
  onExplain: (sql?: string) => void;
  /** 在新标签页中以文本形式打开原始执行计划（XML / JSON / CSV / TXT）。 */
  onShowPlanText: (text: string, title: string) => void;
  theme: 'dark' | 'light';
}

function formatRows(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}K`;
  return Math.round(value).toLocaleString('en-US');
}

function findNode(root: ExplainPlanNode, id: string): ExplainPlanNode | null {
  if (root.id === id) return root;
  for (const child of root.children) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function errorMeta(error: QueryError): string | null {
  const parts: string[] = [];
  if (error.code) parts.push(error.code);
  if (error.sqlState) parts.push(`SQLSTATE ${error.sqlState}`);
  if (error.errno !== null) parts.push(`errno ${error.errno}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function StatementError({ error }: { error: QueryError }) {
  const hint = explainQueryError(error);
  const meta = errorMeta(error);
  return (
    <div className="result-error explain-block-error" role="alert">
      <span>{error.message}</span>
      {meta && <span className="result-error-meta">{meta}</span>}
      {hint && <span className="result-error-hint">建议：{hint}</span>}
    </div>
  );
}

function rawPlanExtension(format: ExplainFormat | undefined): string {
  if (format === 'mssql-showplan-xml') return 'sqlplan';
  if (format === 'mysql-explain-json') return 'json';
  return 'txt';
}

/**
 * 计划块标题「显示」的格式：按数据库实际返回格式决定。
 * MSSQL → XML，MySQL JSON / MariaDB → JSON，EXPLAIN ANALYZE → TXT，
 * 传统 EXPLAIN / SQLite 表格 → CSV。
 */
function rawPlanFormatLabel(
  statement: NormalizedExplainStatement,
): string | null {
  const plan = statement.plan;
  if (!plan) return null;
  if (plan.text) {
    if (plan.format === 'mssql-showplan-xml') return 'XML';
    if (plan.format === 'mysql-explain-json') return 'JSON';
    return 'TXT';
  }
  if (plan.table ?? statement.table) return 'CSV';
  return null;
}

function RawPlan({ text, format }: { text: string; format?: ExplainFormat }) {
  const [showAll, setShowAll] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const limit = 1_000_000;
  const truncated = text.length > limit;
  useEffect(() => {
    setShowAll(false);
    setStatus(null);
  }, [text]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('已复制到剪贴板');
    } catch {
      setStatus('复制失败');
    }
  };

  const save = async () => {
    const result = await saveExportText(
      text,
      `execution-plan-${Date.now()}.${rawPlanExtension(format)}`,
    );
    if (result.ok) setStatus(result.path ? `已保存：${result.path}` : '已保存');
    else if (!result.canceled) setStatus(result.message ?? '保存失败');
  };

  return (
    <div className="explain-raw-wrap">
      <div className="explain-raw-actions">
        <button type="button" className="btn" onClick={() => void copy()}>
          复制
        </button>
        <button type="button" className="btn" onClick={() => void save()}>
          保存为文件…
        </button>
        {status && <span className="pane-hint">{status}</span>}
      </div>
      <pre className="explain-raw">{showAll || !truncated ? text : text.slice(0, limit)}</pre>
      {truncated && !showAll && (
        <button type="button" className="btn" onClick={() => setShowAll(true)}>
          显示全部（{(text.length / 1024 / 1024).toFixed(1)} MB）
        </button>
      )}
    </div>
  );
}

interface PlanTreeViewProps {
  tree: ExplainPlanTree;
  selectedId: string | null;
  search: string;
  minCost: number;
  onSelect: (nodeId: string) => void;
}

function PlanTreeView({
  tree,
  selectedId,
  search,
  minCost,
  onSelect,
}: PlanTreeViewProps) {
  const query = search.trim();
  const renderNode = (node: ExplainPlanNode, depth: number) => {
    const rows = node.actualRows ?? node.estimatedRows;
    const matched = query.length > 0 && explainNodeMatchesQuery(node, query);
    const lowCost =
      minCost > 0 && (node.costPercent ?? 0) < minCost && selectedId !== node.id;
    return (
      <div key={node.id} role="treeitem" aria-level={depth + 1} aria-selected={selectedId === node.id}>
        <button
          type="button"
          className={`plan-tree-row ${selectedId === node.id ? 'is-selected' : ''} ${
            node.warnings.length > 0 ? 'has-warning' : ''
          } ${matched ? 'is-match' : ''} ${
            (query.length > 0 && !matched) || lowCost ? 'is-dimmed' : ''
          }`}
          onClick={() => onSelect(node.id)}
        >
          <span className="plan-tree-indent" style={{ width: depth * 18 }} />
          <span className="plan-tree-op">{node.operation}</span>
          {node.parallel && (
            <span className="plan-tree-parallel" title="并行执行">
              <ParallelIcon size={10} />
              并行
            </span>
          )}
          {node.logicalOperation && (
            <span className="plan-tree-logical">{node.logicalOperation}</span>
          )}
          {node.object && <code className="plan-tree-object">{node.object}</code>}
          {node.costPercent !== undefined && (
            <span className="plan-tree-cost">{Math.round(node.costPercent)}%</span>
          )}
          {rows !== undefined && (
            <span className="plan-tree-rows">{formatRows(rows)} 行</span>
          )}
          {node.warnings.length > 0 && (
            <span className="plan-warning-badge" title={node.warnings.join('、')}>
              !
            </span>
          )}
        </button>
        {node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div className="plan-tree" role="tree" aria-label="执行计划树">
      {renderNode(tree.root, 0)}
    </div>
  );
}

interface NodeDetailProps {
  node: ExplainPlanNode;
  onClose: () => void;
}

function NodeDetail({ node, onClose }: NodeDetailProps) {
  const rows = node.actualRows ?? node.estimatedRows;
  return (
    <aside className="explain-detail" aria-label="节点详情">
      <div className="explain-detail-head">
        <div>
          <strong>{node.operation}</strong>
          {node.logicalOperation && (
            <span className="explain-detail-logical">{node.logicalOperation}</span>
          )}
          {node.object && <code>{node.object}</code>}
        </div>
        <button type="button" className="btn" onClick={onClose} title="关闭详情">
          <Icon name="close" size={12} />
        </button>
      </div>
      <div className="explain-detail-stats">
        {rows !== undefined && (
          <span>
            行数 <strong>{formatRows(rows)}</strong>
          </span>
        )}
        {node.estimatedCost !== undefined && (
          <span>
            估算代价 <strong>{node.estimatedCost.toFixed(6)}</strong>
          </span>
        )}
        {node.costPercent !== undefined && (
          <span>
            占比 <strong>{Math.round(node.costPercent)}%</strong>
          </span>
        )}
        {node.actualTimeMs !== undefined && (
          <span>
            实际耗时 <strong>{node.actualTimeMs} ms</strong>
          </span>
        )}
        {node.parallel && (
          <span>
            并行执行 <strong>是</strong>
          </span>
        )}
      </div>
      {node.warnings.length > 0 && (
        <div className="explain-detail-warnings">
          {node.warnings.map((warning) => (
            <span key={warning} className="badge badge-warn">
              {warning}
            </span>
          ))}
        </div>
      )}
      {node.details.length > 0 && (
        <dl className="explain-detail-list">
          {node.details.slice(0, 120).map((detail, index) => (
            <div key={`${detail.label}-${index}`}>
              <dt>{detail.label}</dt>
              <dd>{detail.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </aside>
  );
}

function statementBadge(statement: NormalizedExplainStatement): {
  label: string;
  tone: string;
} {
  if (statement.canceled) return { label: '已取消', tone: 'badge-warn' };
  if (statement.timedOut) return { label: '超时', tone: 'badge-warn' };
  if (!statement.ok) return { label: '失败', tone: 'badge-danger' };
  return { label: '成功', tone: 'badge-ok' };
}

export function ExplainPlanView({
  runtime,
  view,
  onViewChange,
  onExplain,
  onShowPlanText,
  theme,
}: ExplainPlanViewProps) {
  const [selected, setSelected] = useState<{
    statementIndex: number;
    nodeId: string;
  } | null>(null);
  const [collapsedBlocks, setCollapsedBlocks] = useState<Set<number>>(new Set());
  const [compareOpen, setCompareOpen] = useState(false);
  const [nodeSearch, setNodeSearch] = useState('');
  const [minCost, setMinCost] = useState(0);
  const [exportStatus, setExportStatus] = useState<Record<number, string>>({});

  const normalized = useMemo(
    () => (runtime?.result ? normalizeExplainScript(runtime.result) : []),
    [runtime?.result],
  );
  const previousNormalized = useMemo(
    () =>
      runtime?.previousResult ? normalizeExplainScript(runtime.previousResult) : [],
    [runtime?.previousResult],
  );
  const searchMatchCount = useMemo(() => {
    if (!nodeSearch.trim()) return null;
    let count = 0;
    const visit = (node: ExplainPlanNode) => {
      if (explainNodeMatchesQuery(node, nodeSearch)) count += 1;
      node.children.forEach(visit);
    };
    for (const statement of normalized) {
      if (statement.tree) visit(statement.tree.root);
    }
    return count;
  }, [nodeSearch, normalized]);

  useEffect(() => {
    setSelected(null);
    setCollapsedBlocks(new Set());
    setNodeSearch('');
    setMinCost(0);
    setExportStatus({});
    if (!runtime?.previousResult) setCompareOpen(false);
  }, [runtime?.result, runtime?.previousResult]);

  const hasTree = normalized.some((item) => item.tree && !item.tree.parseError);
  const hasText = normalized.some((item) => Boolean(item.plan?.text));
  const hasTable = normalized.some((item) => Boolean(item.table));
  const activeView: PlanView =
    view === 'table' && hasTable
      ? 'table'
      : view === 'raw' && hasText
        ? 'raw'
        : view === 'graph' && hasTree
          ? 'graph'
          : view === 'tree' && hasTree
            ? 'tree'
            : hasTree
              ? 'graph'
              : hasTable
                ? 'table'
                : hasText
                  ? 'raw'
                  : view;

  const exportPlanSvg = async (statement: NormalizedExplainStatement) => {
    if (!statement.tree) return;
    try {
      const layout = layoutExplainPlan(statement.tree.root);
      const svg = buildExplainPlanSvg(layout, statement.tree, theme);
      const result = await saveExportText(
        svg,
        `execution-plan-${Date.now()}.svg`,
      );
      setExportStatus((current) => ({
        ...current,
        [statement.index]: result.ok
          ? '已导出 SVG'
          : result.canceled
            ? ''
            : result.message ?? '导出失败',
      }));
    } catch (error) {
      setExportStatus((current) => ({
        ...current,
        [statement.index]:
          error instanceof Error ? error.message : '导出失败',
      }));
    }
  };

  const showRawPlan = (statement: NormalizedExplainStatement) => {
    const label = rawPlanFormatLabel(statement);
    const plan = statement.plan;
    if (!label || !plan) return;
    const table = plan.table ?? statement.table;
    const content =
      plan.text && plan.text.length > 0
        ? plan.text
        : table
          ? toCsv(table.columns, table.rows)
          : '';
    onShowPlanText(
      content,
      `执行计划 ${label} · 语句 ${statement.index + 1}`,
    );
  };

  const firstTree = normalized.find((item) => item.tree)?.tree ?? null;
  const selectedStatement = selected
    ? normalized.find((item) => item.index === selected.statementIndex) ?? null
    : null;
  const selectedNode =
    selected && selectedStatement?.tree
      ? findNode(selectedStatement.tree.root, selected.nodeId)
      : null;

  const successCount = normalized.filter((item) => item.ok).length;
  const failureCount = normalized.length - successCount;
  const planMode = normalized.find((item) => item.plan)?.plan?.mode ?? null;
  const missingIndexes = useMemo(() => {
    const seen = new Set<string>();
    const result: NonNullable<
      NonNullable<NormalizedExplainStatement['tree']>['missingIndexes']
    > = [];
    for (const statement of normalized) {
      for (const suggestion of statement.tree?.missingIndexes ?? []) {
        if (seen.has(suggestion.suggestion)) continue;
        seen.add(suggestion.suggestion);
        result.push(suggestion);
      }
    }
    return result;
  }, [normalized]);

  if (!runtime || (!runtime.result && runtime.status !== 'running' && !runtime.error)) {
    return (
      <div className="explain-empty">
        <Icon name="plan" size={28} />
        <strong>尚未生成执行计划</strong>
        <span>在编辑器中点击「执行计划」，或在这里分析当前 SQL。</span>
        <button type="button" className="btn btn-primary" onClick={() => onExplain()}>
          查看执行计划
        </button>
      </div>
    );
  }

  if (runtime.status === 'running' && !runtime.result) {
    return (
      <div className="explain-empty">
        <span className="result-running-spinner" aria-hidden="true" />
        <strong>正在分析执行计划…</strong>
        <span>正在等待数据库返回计划</span>
      </div>
    );
  }

  if (runtime.status === 'error' && !runtime.result) {
    return (
      <div className="explain-empty">
        <strong>执行计划失败</strong>
        <span className="result-error">{runtime.error}</span>
        {runtime.errorMeta && (
          <span className="result-error-meta">{runtime.errorMeta}</span>
        )}
        {runtime.errorHint && (
          <span className="result-error-hint">建议：{runtime.errorHint}</span>
        )}
        <button type="button" className="btn" onClick={() => onExplain()}>
          重试
        </button>
      </div>
    );
  }

  return (
    <div className="explain-view">
      <div className="explain-toolbar">
        <div className="explain-subtabs" role="tablist" aria-label="执行计划视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeView === 'graph'}
            className={`explain-subtab ${activeView === 'graph' ? 'is-active' : ''}`}
            disabled={!hasTree}
            onClick={() => onViewChange('graph')}
          >
            图形
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeView === 'tree'}
            className={`explain-subtab ${activeView === 'tree' ? 'is-active' : ''}`}
            disabled={!hasTree}
            onClick={() => onViewChange('tree')}
          >
            树
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeView === 'raw'}
            className={`explain-subtab ${activeView === 'raw' ? 'is-active' : ''}`}
            disabled={!hasText}
            onClick={() => onViewChange('raw')}
          >
            原始
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeView === 'table'}
            className={`explain-subtab ${activeView === 'table' ? 'is-active' : ''}`}
            disabled={!hasTable}
            onClick={() => onViewChange('table')}
          >
            表格
          </button>
        </div>
        {(activeView === 'graph' || activeView === 'tree') && (
          <>
            <input
              className="explain-search"
              type="search"
              aria-label="搜索计划节点"
              placeholder="搜索节点 / 对象"
              value={nodeSearch}
              onChange={(event) => setNodeSearch(event.target.value)}
            />
            {searchMatchCount !== null && (
              <span className="pane-hint">{searchMatchCount} 个匹配</span>
            )}
            <select
              className="page-size"
              aria-label="按代价过滤节点"
              value={minCost}
              onChange={(event) => setMinCost(Number(event.target.value))}
            >
              <option value={0}>全部节点</option>
              <option value={5}>代价 ≥ 5%</option>
              <option value={10}>代价 ≥ 10%</option>
              <option value={25}>代价 ≥ 25%</option>
              <option value={50}>代价 ≥ 50%</option>
            </select>
          </>
        )}
        {runtime.previousResult && (
          <button
            type="button"
            className={`explain-subtab ${compareOpen ? 'is-active' : ''}`}
            onClick={() => setCompareOpen((value) => !value)}
          >
            对比上次
          </button>
        )}
        {planMode && (
          <span
            className={`badge ${planMode === 'actual' ? 'badge-warn' : 'badge-ok'}`}
            title={
              planMode === 'actual'
                ? '实际计划：SQL 已被真正执行，查询结果集不展示'
                : '估计计划：只编译，不执行 SQL'
            }
          >
            {planMode === 'actual' ? '实际计划 · 已执行 SQL' : '估计计划'}
          </span>
        )}
        <span className="pane-hint">
          {runtime.result
            ? `${normalized.length} / ${runtime.result.total} 条 · 成功 ${successCount}${
                failureCount > 0 ? ` · 失败 ${failureCount}` : ''
              } · ${runtime.result.elapsedMs} ms`
            : '分析中…'}
          {runtime.status === 'running' && runtime.result ? ' · 更新中…' : ''}
        </span>
      </div>

      {compareOpen && runtime.previousResult && (
        <PlanCompareView
          previous={previousNormalized}
          current={normalized}
          previousAt={runtime.previousRequestedAt}
          currentAt={runtime.requestedAt}
          onClose={() => setCompareOpen(false)}
        />
      )}

      {firstTree && firstTree.summary.length > 0 && (
        <div className="explain-summary-line">
          {firstTree.summary.map((item) => (
            <span key={item.label}>
              {item.label === '并行计划' && item.value === '是' && (
                <ParallelIcon size={11} className="explain-summary-parallel-icon" />
              )}
              {item.label} <strong>{item.value}</strong>
            </span>
          ))}
        </div>
      )}

      {runtime.error && (
        <div className="result-error explain-block-error" role="alert">
          <span>{runtime.error}</span>
          {runtime.errorMeta && (
            <span className="result-error-meta">{runtime.errorMeta}</span>
          )}
          {runtime.errorHint && (
            <span className="result-error-hint">建议：{runtime.errorHint}</span>
          )}
        </div>
      )}

      {missingIndexes.length > 0 && (
        <div className="explain-index-hints">
          <div className="explain-index-hints-head">
            <strong>缺失索引建议</strong>
            <span className="pane-hint">
              来自 SQL Server MissingIndexes，请在测试环境评估后再执行
            </span>
          </div>
          {missingIndexes.map((suggestion, index) => (
            <div
              className="explain-index-hint"
              key={`${suggestion.schema ?? ''}-${suggestion.table}-${index}`}
            >
              <div className="explain-index-hint-head">
                <code>
                  {suggestion.schema ? `${suggestion.schema}.` : ''}
                  {suggestion.table}
                </code>
                {suggestion.impact !== undefined && (
                  <span className="badge badge-warn">
                    影响 {suggestion.impact}%
                  </span>
                )}
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(suggestion.suggestion)
                      .catch(() => undefined);
                  }}
                >
                  复制 SQL
                </button>
              </div>
              <pre className="explain-index-sql">{suggestion.suggestion}</pre>
              <div className="explain-index-cols">
                {suggestion.equality.length > 0 && (
                  <span>EQUALITY: {suggestion.equality.join(', ')}</span>
                )}
                {suggestion.inequality.length > 0 && (
                  <span>INEQUALITY: {suggestion.inequality.join(', ')}</span>
                )}
                {suggestion.include.length > 0 && (
                  <span>INCLUDE: {suggestion.include.join(', ')}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="explain-main">
        <div className="explain-blocks">
        {normalized.map((statement) => {
          const badge = statementBadge(statement);
          const collapsed = collapsedBlocks.has(statement.index);
          const rawLabel = rawPlanFormatLabel(statement);
          return (
            <section
              key={`${statement.index}-${statement.sql.slice(0, 24)}`}
              className={`explain-block ${collapsed ? 'is-collapsed' : ''}`}
            >
              <header className="explain-block-head">
                <button
                  type="button"
                  className="explain-block-toggle"
                  aria-label={collapsed ? '展开计划块' : '折叠计划块'}
                  onClick={() =>
                    setCollapsedBlocks((current) => {
                      const next = new Set(current);
                      if (next.has(statement.index)) next.delete(statement.index);
                      else next.add(statement.index);
                      return next;
                    })
                  }
                >
                  <span className={`tab-chevron ${collapsed ? '' : 'is-open'}`}>›</span>
                </button>
                <span className="explain-block-index">语句 {statement.index + 1}</span>
                <span className={`badge ${badge.tone}`}>{badge.label}</span>
                {statement.tree?.parallel && (
                  <span
                    className="badge badge-info"
                    title={
                      statement.tree.degreeOfParallelism
                        ? `并行执行计划（DOP ${statement.tree.degreeOfParallelism}）`
                        : '并行执行计划；估计计划通常不返回并行度（DOP）'
                    }
                  >
                    <ParallelIcon size={10} />
                    并行
                    {statement.tree.degreeOfParallelism
                      ? ` ×${statement.tree.degreeOfParallelism}`
                      : ''}
                  </span>
                )}
                <span className="explain-block-meta">{statement.elapsedMs} ms</span>
                {statement.plan?.note && (
                  <span className="badge badge-warn" title={statement.plan.note}>
                    已降级
                  </span>
                )}
                <code className="explain-block-sql" title={statement.sql}>
                  {statement.sql.replace(/\s+/g, ' ').trim().slice(0, 180)}
                </code>
                {statement.tree && (
                  <button
                    type="button"
                    className="btn explain-block-export"
                    title="导出当前计划为 SVG"
                    onClick={() => void exportPlanSvg(statement)}
                  >
                    导出 SVG
                  </button>
                )}
                {rawLabel && (
                  <button
                    type="button"
                    className="btn explain-block-export"
                    title={`在标签页中显示原始计划（${rawLabel}）`}
                    onClick={() => showRawPlan(statement)}
                  >
                    显示
                  </button>
                )}
                {exportStatus[statement.index] && (
                  <span className="pane-hint">
                    {exportStatus[statement.index]}
                  </span>
                )}
              </header>

              {!collapsed && (
                <div className="explain-block-body">
                  {statement.error ? (
                    <StatementError error={statement.error} />
                  ) : statement.tree?.parseError && activeView !== 'raw' ? (
                    <div className="explain-parse-error">
                      <span>
                        计划已返回，但结构解析失败：{statement.tree.parseError}
                      </span>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => onViewChange('raw')}
                      >
                        查看原始计划
                      </button>
                    </div>
                  ) : activeView === 'raw' && statement.plan?.text ? (
                    <RawPlan
                      text={statement.plan.text}
                      format={statement.plan.format}
                    />
                  ) : statement.table ? (
                    <div className="explain-table">
                      <ResultGrid
                        columns={statement.table.columns}
                        rows={statement.table.rows}
                        theme={theme}
                        height={320}
                      />
                    </div>
                  ) : activeView === 'tree' && statement.tree ? (
                    <PlanTreeView
                      tree={statement.tree}
                      selectedId={
                        selected?.statementIndex === statement.index
                          ? selected.nodeId
                          : null
                      }
                      search={nodeSearch}
                      minCost={minCost}
                      onSelect={(nodeId) =>
                        setSelected({
                          statementIndex: statement.index,
                          nodeId,
                        })
                      }
                    />
                  ) : activeView === 'graph' && statement.tree ? (
                    <ExplainPlanGraph
                      tree={statement.tree}
                      selectedId={
                        selected?.statementIndex === statement.index
                          ? selected.nodeId
                          : null
                      }
                      search={nodeSearch}
                      minCost={minCost}
                      onSelect={(nodeId) =>
                        setSelected({
                          statementIndex: statement.index,
                          nodeId,
                        })
                      }
                      theme={theme}
                    />
                  ) : (
                    <div className="explain-empty-inline">
                      数据库没有返回可展示的计划。
                    </div>
                  )}
                </div>
              )}
            </section>
          );
        })}
        </div>

        {selectedNode && (
          <NodeDetail node={selectedNode} onClose={() => setSelected(null)} />
        )}
      </div>
    </div>
  );
}
