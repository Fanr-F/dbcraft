import type { ExplainPlanNode } from './explain-plan';

export interface LayoutNode {
  /** 与 ExplainPlanNode.id 一致。 */
  id: string;
  node: ExplainPlanNode;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 是否有可展开的子节点（即使当前折叠）。 */
  hasChildren: boolean;
}

export interface LayoutEdge {
  /** 父节点 id。 */
  from: string;
  /** 子节点 id。 */
  to: string;
  /** 子节点行数，用于线宽。 */
  rows?: number;
  /** 线宽（像素）。 */
  width: number;
}

export interface PlanLayout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  width: number;
  height: number;
}

export interface PlanLayoutOptions {
  nodeWidth?: number;
  nodeHeight?: number;
  gapX?: number;
  gapY?: number;
  /** 已折叠的节点 id；折叠后其子树不参与布局。 */
  collapsed?: ReadonlySet<string>;
}

interface WorkNode {
  node: ExplainPlanNode;
  depth: number;
  children: WorkNode[];
  subtreeHeight: number;
}

/**
 * 连线粗细：1.25～4px。
 * 用同计划内的大对数比例区分数据量，再按绝对行数阻尼——
 * 结果集很小时不要把所有线都画成最粗，避免图形变成一团粗线。
 */
function edgeWidth(rows: number | undefined, maxRows: number): number {
  if (rows === undefined || rows <= 0 || maxRows <= 0) return 1.25;
  const relative = Math.log1p(rows) / Math.log1p(maxRows);
  const absolute = Math.min(1, Math.log1p(maxRows) / Math.log1p(1_000_000));
  return Math.round((1.25 + 2.75 * relative * absolute) * 100) / 100;
}

/**
 * 从左到右的 tidy tree 布局：根在左、叶子在右，同父多子上下排列。
 *
 * - 复杂度 O(n)；
 * - 用 visited 去重，异常计划出现共享子树/环时不会死循环；
 * - 共享子树只布局一次，第二条父边不重复展开（P0 的折中）。
 */
export function layoutExplainPlan(
  root: ExplainPlanNode,
  options: PlanLayoutOptions = {},
): PlanLayout {
  const nodeWidth = options.nodeWidth ?? 224;
  const nodeHeight = options.nodeHeight ?? 76;
  const gapX = options.gapX ?? 56;
  const gapY = options.gapY ?? 18;
  const collapsed = options.collapsed ?? new Set<string>();

  const visited = new Set<string>();

  const build = (node: ExplainPlanNode, depth: number): WorkNode | null => {
    if (visited.has(node.id)) return null;
    visited.add(node.id);
    const children = collapsed.has(node.id)
      ? []
      : node.children
          .map((child) => build(child, depth + 1))
          .filter((child): child is WorkNode => child !== null);
    const childrenHeight =
      children.reduce((total, child) => total + child.subtreeHeight, 0) +
      Math.max(0, children.length - 1) * gapY;
    return {
      node,
      depth,
      children,
      subtreeHeight: Math.max(nodeHeight, childrenHeight),
    };
  };

  const workRoot = build(root, 0);
  const nodes: LayoutNode[] = [];
  const edges: LayoutEdge[] = [];
  let maxDepth = 0;

  const place = (work: WorkNode, top: number) => {
    const x = work.depth * (nodeWidth + gapX);
    const y = top + (work.subtreeHeight - nodeHeight) / 2;
    maxDepth = Math.max(maxDepth, work.depth);
    nodes.push({
      id: work.node.id,
      node: work.node,
      depth: work.depth,
      x,
      y,
      width: nodeWidth,
      height: nodeHeight,
      hasChildren: work.node.children.length > 0,
    });

    let childTop = top;
    for (const child of work.children) {
      const rows = child.node.actualRows ?? child.node.estimatedRows;
      edges.push({
        from: work.node.id,
        to: child.node.id,
        ...(rows !== undefined ? { rows } : {}),
        width: 1.25,
      });
      place(child, childTop);
      childTop += child.subtreeHeight + gapY;
    }
  };

  if (workRoot) place(workRoot, 0);

  const maxRows = edges.reduce((max, edge) => Math.max(max, edge.rows ?? 0), 0);
  for (const edge of edges) {
    edge.width = edgeWidth(edge.rows, maxRows);
  }

  return {
    nodes,
    edges,
    width: (maxDepth + 1) * (nodeWidth + gapX) - gapX,
    height: workRoot?.subtreeHeight ?? 0,
  };
}
