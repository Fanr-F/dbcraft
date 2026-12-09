import { useMemo, useState } from 'react';
import { Icon } from './Icon';
import {
  countExplainPlanNodes,
  type ExplainPlanNode,
  type NormalizedExplainStatement,
} from '../utils/explain-plan';

interface PlanCompareViewProps {
  previous: NormalizedExplainStatement[];
  current: NormalizedExplainStatement[];
  previousAt: number | null;
  currentAt: number | null;
  onClose: () => void;
}

interface MetricRow {
  label: string;
  previous: string;
  current: string;
  delta?: string;
  direction?: 'better' | 'worse' | 'same';
}

function formatNumber(value: number | undefined, digits = 0): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  return digits > 0 ? value.toFixed(digits) : Math.round(value).toLocaleString('en-US');
}

function formatDelta(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  return value > 0 ? `+${formatNumber(value)}` : formatNumber(value);
}

function directionForDelta(delta: number | undefined): MetricRow['direction'] {
  if (delta === undefined || !Number.isFinite(delta) || delta === 0) return 'same';
  return delta < 0 ? 'better' : 'worse';
}

function totalWarnings(node: ExplainPlanNode | undefined): number {
  if (!node) return 0;
  return (
    node.warnings.length +
    node.children.reduce((total, child) => total + totalWarnings(child), 0)
  );
}

function collectLabels(node: ExplainPlanNode, target: Map<string, number>): void {
  const label = node.object ? `${node.operation} · ${node.object}` : node.operation;
  target.set(label, (target.get(label) ?? 0) + 1);
  node.children.forEach((child) => collectLabels(child, target));
}

function labelDiff(
  previous: Map<string, number>,
  current: Map<string, number>,
): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const [label, count] of current) {
    const before = previous.get(label) ?? 0;
    if (count > before) added.push(`${label}${count - before > 1 ? ` ×${count - before}` : ''}`);
  }
  for (const [label, count] of previous) {
    const after = current.get(label) ?? 0;
    if (count > after) removed.push(`${label}${count - after > 1 ? ` ×${count - after}` : ''}`);
  }
  return { added, removed };
}

function numericRow(
  label: string,
  previous: number | undefined,
  current: number | undefined,
  digits = 0,
  lowerIsBetter = true,
): MetricRow {
  const delta =
    previous !== undefined && current !== undefined ? current - previous : undefined;
  return {
    label,
    previous: formatNumber(previous, digits),
    current: formatNumber(current, digits),
    delta: formatDelta(delta),
    direction: lowerIsBetter ? directionForDelta(delta) : 'same',
  };
}

export function PlanCompareView({
  previous,
  current,
  previousAt,
  currentAt,
  onClose,
}: PlanCompareViewProps) {
  const [index, setIndex] = useState(0);
  const max = Math.max(previous.length, current.length);
  const previousStatement = previous[index] ?? null;
  const currentStatement = current[index] ?? null;
  const previousRoot = previousStatement?.tree?.root;
  const currentRoot = currentStatement?.tree?.root;

  const rows = useMemo<MetricRow[]>(() => {
    const previousCount = previousRoot ? countExplainPlanNodes(previousRoot) : undefined;
    const currentCount = currentRoot ? countExplainPlanNodes(currentRoot) : undefined;
    return [
      numericRow('节点数', previousCount, currentCount),
      numericRow(
        '根估算代价',
        previousRoot?.estimatedCost,
        currentRoot?.estimatedCost,
        6,
      ),
      numericRow('根估算行数', previousRoot?.estimatedRows, currentRoot?.estimatedRows),
      numericRow('根实际行数', previousRoot?.actualRows, currentRoot?.actualRows, 0, false),
      numericRow(
        '根实际耗时 (ms)',
        previousRoot?.actualTimeMs,
        currentRoot?.actualTimeMs,
        2,
      ),
      numericRow(
        '警告数',
        previousRoot ? totalWarnings(previousRoot) : undefined,
        currentRoot ? totalWarnings(currentRoot) : undefined,
      ),
      numericRow(
        '缺失索引',
        previousStatement?.tree?.missingIndexes?.length,
        currentStatement?.tree?.missingIndexes?.length,
      ),
      numericRow('分析耗时 (ms)', previousStatement?.elapsedMs, currentStatement?.elapsedMs),
    ];
  }, [currentRoot, currentStatement, previousRoot, previousStatement]);

  const diff = useMemo(() => {
    const previousLabels = new Map<string, number>();
    const currentLabels = new Map<string, number>();
    if (previousRoot) collectLabels(previousRoot, previousLabels);
    if (currentRoot) collectLabels(currentRoot, currentLabels);
    return labelDiff(previousLabels, currentLabels);
  }, [currentRoot, previousRoot]);

  const sameSql =
    previousStatement?.sql != null &&
    currentStatement?.sql != null &&
    previousStatement.sql.trim() === currentStatement.sql.trim();

  return (
    <section className="explain-compare" aria-label="执行计划对比">
      <div className="explain-compare-head">
        <div>
          <strong>对比上次</strong>
          <span className="pane-hint">
            {previousAt ? new Date(previousAt).toLocaleString('zh-CN') : '上次'}
            {' → '}
            {currentAt ? new Date(currentAt).toLocaleString('zh-CN') : '当前'}
          </span>
        </div>
        <div className="explain-compare-actions">
          {max > 1 && (
            <select
              className="page-size"
              aria-label="选择对比语句"
              value={index}
              onChange={(event) => setIndex(Number(event.target.value))}
            >
              {Array.from({ length: max }, (_, item) => (
                <option key={item} value={item}>
                  语句 {item + 1}
                </option>
              ))}
            </select>
          )}
          <button type="button" className="btn" onClick={onClose} title="关闭对比">
            <Icon name="close" size={12} />
          </button>
        </div>
      </div>

      {!previousStatement || !currentStatement ? (
        <div className="explain-compare-empty">
          上次或当前没有第 {index + 1} 条语句，无法对比。
        </div>
      ) : (
        <>
          {!sameSql && (
            <div className="explain-compare-note">
              两次 SQL 不同，对比的是修改前后的计划；请确认差异来自本次改动。
            </div>
          )}
          <div className="explain-compare-sql">
            <code title={previousStatement.sql}>{previousStatement.sql.replace(/\s+/g, ' ').slice(0, 240)}</code>
            <code title={currentStatement.sql}>{currentStatement.sql.replace(/\s+/g, ' ').slice(0, 240)}</code>
          </div>
          <table className="explain-compare-table">
            <thead>
              <tr>
                <th>指标</th>
                <th>上次</th>
                <th>当前</th>
                <th>变化</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>模式</td>
                <td>{previousStatement.plan?.mode === 'actual' ? '实际' : '估计'}</td>
                <td>{currentStatement.plan?.mode === 'actual' ? '实际' : '估计'}</td>
                <td>—</td>
              </tr>
              <tr>
                <td>根节点</td>
                <td>{previousRoot?.operation ?? '—'}</td>
                <td>{currentRoot?.operation ?? '—'}</td>
                <td>—</td>
              </tr>
              {rows.map((row) => (
                <tr key={row.label}>
                  <td>{row.label}</td>
                  <td>{row.previous}</td>
                  <td>{row.current}</td>
                  <td
                    className={
                      row.direction === 'better'
                        ? 'is-better'
                        : row.direction === 'worse'
                          ? 'is-worse'
                          : undefined
                    }
                  >
                    {row.delta ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {(diff.added.length > 0 || diff.removed.length > 0) && (
            <div className="explain-compare-diff">
              {diff.added.length > 0 && (
                <div>
                  <span className="pane-hint">新增节点</span>
                  {diff.added.map((label) => (
                    <span key={`add-${label}`} className="badge badge-ok">
                      + {label}
                    </span>
                  ))}
                </div>
              )}
              {diff.removed.length > 0 && (
                <div>
                  <span className="pane-hint">移除节点</span>
                  {diff.removed.map((label) => (
                    <span key={`remove-${label}`} className="badge badge-warn">
                      − {label}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
