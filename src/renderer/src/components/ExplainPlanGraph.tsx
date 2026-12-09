import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  countExplainPlanNodes,
  deepPlanNodeIds,
  explainNodeMatchesQuery,
  type ExplainPlanTree,
} from '../utils/explain-plan';
import { layoutExplainPlan } from '../utils/plan-layout';
import { buildExplainPlanSvg } from '../utils/plan-svg';
import { saveExportText } from '../utils/export-save';
import { ParallelIcon } from './ParallelIcon';

interface ExplainPlanGraphProps {
  tree: ExplainPlanTree;
  selectedId: string | null;
  search: string;
  minCost: number;
  onSelect: (nodeId: string) => void;
  theme: 'dark' | 'light';
}

/** 画布四周留白；滚到边界时仍能看到节点阴影和箭头。 */
const PAD = 24;
const MIN_SCALE = 0.25;
const MAX_SCALE = 2;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function formatRows(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}K`;
  return Math.round(value).toLocaleString('en-US');
}

function operatorChip(operation: string): { code: string; kind: string } {
  const op = operation.toLowerCase();
  if (/scan/.test(op)) return { code: 'SCAN', kind: 'scan' };
  if (/(seek|lookup)/.test(op)) return { code: 'SEEK', kind: 'seek' };
  if (/(loop|join|merge|hash match)/.test(op)) return { code: 'JOIN', kind: 'join' };
  if (/sort/.test(op)) return { code: 'SORT', kind: 'sort' };
  if (/(aggregate|group)/.test(op)) return { code: 'AGG', kind: 'agg' };
  if (/(parallel|exchange)/.test(op)) return { code: 'PAR', kind: 'par' };
  if (/spool/.test(op)) return { code: 'SPOOL', kind: 'spool' };
  if (/(insert|update|delete|merge)/.test(op)) return { code: 'DML', kind: 'dml' };
  return { code: 'OP', kind: 'op' };
}

export function ExplainPlanGraph({
  tree,
  selectedId,
  search,
  minCost,
  onSelect,
  theme,
}: ExplainPlanGraphProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);
  /** 缩放后需要恢复的滚动位置，等 DOM 尺寸更新后再应用。 */
  const pendingScrollRef = useRef<{ left: number; top: number } | null>(null);
  const scaleRef = useRef(1);
  const lastFitRef = useRef<{ tree: ExplainPlanTree; dims: string } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [scale, setScale] = useState(1);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const markerId = `plan-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const layout = useMemo(
    () => layoutExplainPlan(tree.root, { collapsed }),
    [tree, collapsed],
  );
  const nodeMap = useMemo(
    () => new Map(layout.nodes.map((node) => [node.id, node] as const)),
    [layout.nodes],
  );
  const query = search.trim();
  const matchIds = useMemo(() => {
    if (!query) return null;
    return new Set(
      layout.nodes
        .filter((item) => explainNodeMatchesQuery(item.node, query))
        .map((item) => item.id),
    );
  }, [query, layout.nodes]);
  /** 选中节点的后代：用于「选中子树」高亮，避免低代价过滤把它一起压暗。 */
  const relatedIds = useMemo(() => {
    if (!selectedId) return null;
    const children = new Map<string, string[]>();
    for (const edge of layout.edges) {
      const list = children.get(edge.from) ?? [];
      list.push(edge.to);
      children.set(edge.from, list);
    }
    const result = new Set<string>();
    const stack = [...(children.get(selectedId) ?? [])];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (result.has(id)) continue;
      result.add(id);
      stack.push(...(children.get(id) ?? []));
    }
    return result;
  }, [layout.edges, selectedId]);

  const totalNodes = useMemo(
    () => countExplainPlanNodes(tree.root),
    [tree.root],
  );

  useEffect(() => {
    // 大计划默认折叠深层节点，避免一次渲染上千个 DOM 节点。
    setCollapsed(
      totalNodes > 1000
        ? new Set(deepPlanNodeIds(tree.root, 3))
        : new Set<string>(),
    );
  }, [tree, totalNodes]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      setSize({
        width: entry.contentRect.width,
        height: entry.contentRect.height,
      });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /**
   * 适配视图：按视口大小算缩放比例并居中。
   * 计划比视口更宽/更高时保留滚动条，不再用「无限平移」隐藏内容。
   */
  const fit = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || !layout.width || !layout.height) return;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (!width || !height) return;
    const next = clamp(
      Math.min(
        (width - PAD * 2) / layout.width,
        (height - PAD * 2) / layout.height,
        1,
      ),
      MIN_SCALE,
      MAX_SCALE,
    );
    const contentWidth = Math.max(width, layout.width * next + PAD * 2);
    const contentHeight = Math.max(height, layout.height * next + PAD * 2);
    scaleRef.current = next;
    setScale(next);
    pendingScrollRef.current = {
      left: Math.max(0, (contentWidth - width) / 2),
      top: Math.max(0, (contentHeight - height) / 2),
    };
  }, [layout.height, layout.width]);

  // 新计划或折叠状态变化后重新适配；仅容器尺寸变化时不重置用户缩放。
  useEffect(() => {
    if (!size.width || !size.height) return;
    const dims = `${layout.width}x${layout.height}`;
    const last = lastFitRef.current;
    if (last && last.tree === tree && last.dims === dims) return;
    lastFitRef.current = { tree, dims };
    fit();
  }, [fit, layout.height, layout.width, size.height, size.width, tree]);

  // 等画布按新比例排版后再恢复滚动位置，避免按旧尺寸被浏览器截断。
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const pending = pendingScrollRef.current;
    if (!viewport || !pending) return;
    pendingScrollRef.current = null;
    viewport.scrollLeft = pending.left;
    viewport.scrollTop = pending.top;
  }, [scale, size.height, size.width, layout.height, layout.width]);

  /** 以视口坐标 (clientX, clientY) 为锚点缩放，锚点下的节点保持不动。 */
  const zoomAt = useCallback(
    (factor: number, clientX: number, clientY: number) => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const current = scaleRef.current;
      const next = clamp(current * factor, MIN_SCALE, MAX_SCALE);
      if (Math.abs(next - current) < 0.0001) return;
      const rect = viewport.getBoundingClientRect();
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      const width = viewport.clientWidth;
      const height = viewport.clientHeight;
      const currentOffsetX = Math.max(PAD, (width - layout.width * current) / 2);
      const currentOffsetY = Math.max(PAD, (height - layout.height * current) / 2);
      const contentX = (viewport.scrollLeft + px - currentOffsetX) / current;
      const contentY = (viewport.scrollTop + py - currentOffsetY) / current;
      const nextOffsetX = Math.max(PAD, (width - layout.width * next) / 2);
      const nextOffsetY = Math.max(PAD, (height - layout.height * next) / 2);
      scaleRef.current = next;
      setScale(next);
      pendingScrollRef.current = {
        left: contentX * next + nextOffsetX - px,
        top: contentY * next + nextOffsetY - py,
      };
    },
    [layout.height, layout.width],
  );

  // 滚轮缩放必须在原生监听里 preventDefault；React 的 wheel 监听是被动的。
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const handler = (event: WheelEvent) => {
      event.preventDefault();
      zoomAt(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX, event.clientY);
    };
    viewport.addEventListener('wheel', handler, { passive: false });
    return () => viewport.removeEventListener('wheel', handler);
  }, [zoomAt]);

  const zoomBy = (factor: number) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    zoomAt(
      factor,
      rect.left + viewport.clientWidth / 2,
      rect.top + viewport.clientHeight / 2,
    );
  };

  const startPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    const viewport = event.currentTarget;
    const target = event.target as HTMLElement;
    if (target.closest('.plan-node')) return;
    // 点在原生滚动条上时交给浏览器处理，不启动平移。
    const rect = viewport.getBoundingClientRect();
    if (
      event.clientX - rect.left >= viewport.clientWidth ||
      event.clientY - rect.top >= viewport.clientHeight
    ) {
      return;
    }
    event.preventDefault();
    viewport.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
    };
  };

  const movePan = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const viewport = event.currentTarget;
    viewport.scrollLeft = drag.scrollLeft - (event.clientX - drag.startX);
    viewport.scrollTop = drag.scrollTop - (event.clientY - drag.startY);
  };

  const endPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 指针已经释放时忽略。
    }
  };

  const exportSvg = async () => {
    const svg = buildExplainPlanSvg(layout, tree, theme);
    const result = await saveExportText(
      svg,
      `execution-plan-${Date.now()}.svg`,
    );
    if (result.ok) setExportStatus('已导出 SVG');
    else if (!result.canceled) setExportStatus(result.message ?? '导出失败');
  };

  const toggleCollapse = (nodeId: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  if (layout.nodes.length === 0) {
    return <div className="plan-graph-empty">没有可展示的计划节点。</div>;
  }

  const scaledWidth = layout.width * scale;
  const scaledHeight = layout.height * scale;
  const offsetX = Math.max(PAD, (size.width - scaledWidth) / 2);
  const offsetY = Math.max(PAD, (size.height - scaledHeight) / 2);
  const contentWidth = Math.max(size.width, scaledWidth + offsetX * 2);
  const contentHeight = Math.max(size.height, scaledHeight + offsetY * 2);

  return (
    <div className={`plan-graph theme-${theme}`} role="region" aria-label="执行计划图形">
      <div
        ref={viewportRef}
        className="plan-graph-viewport"
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onLostPointerCapture={endPan}
      >
        <div
          className="plan-graph-scroll"
          style={{ width: contentWidth, height: contentHeight }}
        >
          <div
            className="plan-graph-canvas"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `translate(${offsetX}px, ${offsetY}px) scale(${scale})`,
            }}
          >
            <svg
              className="plan-graph-edges"
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
            >
              <defs>
                <marker
                  id={markerId}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" className="plan-arrow-head" />
                </marker>
              </defs>
              {layout.edges.map((edge) => {
                const parent = nodeMap.get(edge.from);
                const child = nodeMap.get(edge.to);
                if (!parent || !child) return null;
                const startX = child.x;
                const startY = child.y + child.height / 2;
                const endX = parent.x + parent.width;
                const endY = parent.y + parent.height / 2;
                const bend = Math.max(24, (startX - endX) / 2);
                const path = `M ${startX} ${startY} C ${startX - bend} ${startY}, ${
                  endX + bend
                } ${endY}, ${endX} ${endY}`;
                return (
                  <g key={`${edge.from}-${edge.to}`}>
                    <path
                      d={path}
                      className="plan-edge"
                      strokeWidth={edge.width}
                      markerEnd={`url(#${markerId})`}
                    />
                    {edge.rows !== undefined && (
                      <text
                        x={(startX + endX) / 2}
                        y={(startY + endY) / 2 - 6}
                        textAnchor="middle"
                        className="plan-edge-label"
                      >
                        {formatRows(edge.rows)}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>

            {layout.nodes.map((item) => {
              const chip = operatorChip(item.node.operation);
              const selected = item.id === selectedId;
              const hasWarnings = item.node.warnings.length > 0;
              const matched = matchIds?.has(item.id) ?? false;
              const related = relatedIds?.has(item.id) ?? false;
              const lowCost =
                minCost > 0 &&
                (item.node.costPercent ?? 0) < minCost &&
                !selected &&
                !related;
              const dimmed =
                (matchIds !== null && !matched && !related && !selected) || lowCost;
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  className={`plan-node ${selected ? 'is-selected' : ''} ${
                    item.node.parallel ? 'is-parallel' : ''
                  } ${hasWarnings ? 'has-warning' : ''} ${
                    matched ? 'is-match' : ''
                  } ${related ? 'is-related' : ''} ${dimmed ? 'is-dimmed' : ''}`}
                  style={{
                    left: item.x,
                    top: item.y,
                    width: item.width,
                    height: item.height,
                  }}
                  aria-label={`${item.node.operation}${
                    item.node.object ? ` ${item.node.object}` : ''
                  }`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelect(item.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelect(item.id);
                    }
                  }}
                >
                  <div className="plan-node-head">
                    <span className={`plan-op-chip is-${chip.kind}`}>{chip.code}</span>
                    <span className="plan-node-op" title={item.node.operation}>
                      {item.node.operation}
                    </span>
                    {item.node.parallel && (
                      <span
                        className="plan-node-parallel"
                        title="并行执行"
                        role="img"
                        aria-label="并行执行"
                      >
                        <ParallelIcon size={11} />
                      </span>
                    )}
                    {hasWarnings && (
                      <span
                        className="plan-warning-badge"
                        title={item.node.warnings.join('、')}
                      >
                        !
                      </span>
                    )}
                  </div>
                  <div className="plan-node-object" title={item.node.object ?? ''}>
                    {item.node.object ??
                      item.node.logicalOperation ??
                      (item.node.details.find((detail) => detail.label === '说明')?.value ??
                        '—')}
                  </div>
                  <div className="plan-node-meta">
                    {item.node.costPercent !== undefined && (
                      <span className="plan-node-cost">
                        {Math.round(item.node.costPercent)}%
                      </span>
                    )}
                    {(item.node.actualRows ?? item.node.estimatedRows) !== undefined && (
                      <span>
                        {formatRows(item.node.actualRows ?? item.node.estimatedRows)} 行
                      </span>
                    )}
                    <span className="plan-node-depth">L{item.depth}</span>
                  </div>
                  {item.hasChildren && (
                    <button
                      type="button"
                      className="plan-node-collapse"
                      title={collapsed.has(item.id) ? '展开子树' : '折叠子树'}
                      aria-label={collapsed.has(item.id) ? '展开子树' : '折叠子树'}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleCollapse(item.id);
                      }}
                    >
                      {collapsed.has(item.id) ? '+' : '−'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="plan-graph-controls">
        <button type="button" className="btn" onClick={() => zoomBy(1 / 1.2)} title="缩小">
          −
        </button>
        <button type="button" className="btn" onClick={() => zoomBy(1.2)} title="放大">
          +
        </button>
        <button type="button" className="btn" onClick={fit} title="适配视图">
          适配视图
        </button>
        {collapsed.size > 0 && (
          <button
            type="button"
            className="btn"
            onClick={() => setCollapsed(new Set())}
            title="展开全部折叠的子树"
          >
            展开全部
          </button>
        )}
        <button type="button" className="btn" onClick={() => void exportSvg()}>
          导出 SVG
        </button>
        <span className="plan-graph-hint">
          {exportStatus ??
            (totalNodes > 1000
              ? `计划较大（${totalNodes} 节点），已折叠深层节点`
              : '拖拽或滚动条平移 · 滚轮缩放')}
        </span>
      </div>

      {scale !== 1 && (
        <span className="plan-zoom-badge">{Math.round(scale * 100)}%</span>
      )}
    </div>
  );
}
