import type { ExplainPlanTree } from './explain-plan';
import type { PlanLayout } from './plan-layout';

type Theme = 'dark' | 'light';

const PALETTES: Record<
  Theme,
  {
    bg: string;
    node: string;
    border: string;
    text: string;
    muted: string;
    accent: string;
    warn: string;
    edge: string;
  }
> = {
  dark: {
    bg: '#0b1120',
    node: '#0f172a',
    border: '#334155',
    text: '#e2e8f0',
    muted: '#94a3b8',
    accent: '#38bdf8',
    warn: '#fbbf24',
    edge: '#475569',
  },
  light: {
    bg: '#f1f5f9',
    node: '#ffffff',
    border: '#94a3b8',
    text: '#0f172a',
    muted: '#475569',
    accent: '#0284c7',
    warn: '#b45309',
    edge: '#94a3b8',
  },
};

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncate(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatRows(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}K`;
  return Math.round(value).toLocaleString('en-US');
}

/**
 * 把当前布局导出为独立 SVG：节点用矩形 + 文本，边用 path + 箭头。
 * 不依赖 DOM 序列化，避免把应用样式/交互一起带进文件。
 */
export function buildExplainPlanSvg(
  layout: PlanLayout,
  tree: ExplainPlanTree,
  theme: Theme,
): string {
  const palette = PALETTES[theme];
  const nodeMap = new Map(layout.nodes.map((node) => [node.id, node] as const));
  const summary = tree.summary.map((item) => `${item.label} ${item.value}`).join(' · ');
  const parts: string[] = [];

  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">`,
  );
  parts.push(`<title>${escapeXml(summary || 'DBCraft 执行计划')}</title>`);
  parts.push(
    `<style>text{font-family:"Cascadia Code","JetBrains Mono",Consolas,"Microsoft YaHei",monospace}</style>`,
  );
  parts.push(`<rect width="100%" height="100%" fill="${palette.bg}" />`);
  parts.push(
    `<defs><marker id="plan-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${palette.edge}" /></marker></defs>`,
  );

  for (const edge of layout.edges) {
    const parent = nodeMap.get(edge.from);
    const child = nodeMap.get(edge.to);
    if (!parent || !child) continue;
    const startX = child.x;
    const startY = child.y + child.height / 2;
    const endX = parent.x + parent.width;
    const endY = parent.y + parent.height / 2;
    const bend = Math.max(24, (startX - endX) / 2);
    parts.push(
      `<path d="M ${startX} ${startY} C ${startX - bend} ${startY}, ${endX + bend} ${endY}, ${endX} ${endY}" fill="none" stroke="${palette.edge}" stroke-width="${edge.width}" stroke-linecap="round" marker-end="url(#plan-arrow)" />`,
    );
    if (edge.rows !== undefined) {
      parts.push(
        `<text x="${(startX + endX) / 2}" y="${(startY + endY) / 2 - 6}" text-anchor="middle" fill="${palette.muted}" font-size="9">${escapeXml(formatRows(edge.rows))}</text>`,
      );
    }
  }

  for (const item of layout.nodes) {
    const { node } = item;
    const border = node.warnings.length > 0 ? palette.warn : palette.border;
    parts.push(
      `<g><rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" rx="8" fill="${palette.node}" stroke="${border}" stroke-width="1" />`,
    );
    parts.push(
      `<text x="${item.x + 10}" y="${item.y + 21}" fill="${palette.text}" font-size="12" font-weight="600">${escapeXml(truncate(node.operation, 26))}</text>`,
    );
    const object = node.object ?? node.logicalOperation ?? '';
    if (object) {
      parts.push(
        `<text x="${item.x + 10}" y="${item.y + 40}" fill="${palette.muted}" font-size="10">${escapeXml(truncate(object, 34))}</text>`,
      );
    }
    const rows = node.actualRows ?? node.estimatedRows;
    const meta = [
      node.costPercent !== undefined ? `${Math.round(node.costPercent)}%` : '',
      rows !== undefined ? `${formatRows(rows)} 行` : '',
      node.parallel ? '并行' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    if (meta) {
      parts.push(
        `<text x="${item.x + 10}" y="${item.y + 60}" fill="${palette.accent}" font-size="10">${escapeXml(meta)}</text>`,
      );
    }
    parts.push('</g>');
  }

  parts.push('</svg>');
  return parts.join('\n');
}
