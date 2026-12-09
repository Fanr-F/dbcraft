import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RevoGrid } from '@revolist/react-datagrid';
import type { QueryCell, QueryColumn } from '@shared/ipc-contract';
import { normalizePastedValue, parseClipboardTsv } from '@shared/table-paste';
import { Icon } from '../../components/Icon';
import { ContextMenu } from '../../components/ContextMenu';
import { typedEditor } from './typed-editor';

interface ResultGridProps {
  columns: QueryColumn[];
  rows: QueryCell[][];
  /** 表数据页且存在主键时开启单元格编辑。 */
  editable?: boolean;
  /** 主键 / 生成列等不允许编辑的列名。 */
  readOnlyColumns?: string[];
  /** 非空且无自增的必填列名，用于列头标记。 */
  requiredColumns?: string[];
  /** 无主键高风险模式：小于该行号的行保持只读。 */
  editableFromRow?: number;
  sorts?: Array<{ column: string; direction: 'asc' | 'desc' }>;
  theme?: 'dark' | 'light';
  onCellChange?: (rowIndex: number, columnIndex: number, value: QueryCell) => void;
  onCellsChange?: (changes: GridCellChange[]) => void;
  onHeaderClick?: (columnName: string, additive: boolean) => void;
  onRowFocus?: (rowIndex: number) => void;
  onCellFocus?: (rowIndex: number, columnIndex: number) => void;
  /** 当前聚焦单元格；右键菜单据此定位。 */
  focusedCell?: { rowIndex: number; columnIndex: number } | null;
  /** 待新增的行号集合；这些行可使用数据库默认值。 */
  insertRows?: number[];
  onSetCellNull?: (rowIndex: number, columnIndex: number) => void;
  onSetCellDefault?: (rowIndex: number, columnIndex: number) => void;
  /** 拖拽/Shift 选择的行区间（含端点）。 */
  onRowRangeChange?: (start: number, end: number) => void;
  /** Delete 键删除当前选中行。 */
  onDeleteRow?: () => void;
  /** 把当前选中区域交给上层打开导出对话框。 */
  onExportRange?: (columns: QueryColumn[], rows: QueryCell[][]) => void;
  /** 右键「查看单元格」：打开完整值查看器。 */
  onViewCell?: (rowIndex: number, columnIndex: number) => void;
  /** 表数据页的布局记忆键；为空时不做持久化（普通查询结果）。 */
  layoutKey?: string;
  /**
   * 固定网格高度（像素）。多语句结果纵向堆叠时每个网格单独限高，
   * 超出后由网格内部滚动；不传时沿用 `.grid-host { flex: 1 }` 填满结果面板。
   */
  height?: number;
  /** Excel / TSV 粘贴：行号 + 每个矩阵列对应的实际列下标。 */
  onPasteCells?: (paste: GridPastePayload) => void;
  /** 按 `${rowIndex}:${columnIndex}` 索引的粘贴校验错误，用于把单元格标红。 */
  invalidCells?: Record<string, string>;
}

export interface GridPastePayload {
  startRow: number;
  /** 矩阵第 N 列要写入的实际列下标（已排除隐藏列）。 */
  columnIndexes: number[];
  values: QueryCell[][];
}

/** 按表记忆的列布局：拖动后的宽度、隐藏列、固定前 N 列。 */
interface GridColumnLayout {
  widths: Record<string, number>;
  hidden: string[];
  pinned: number;
}

function emptyLayout(): GridColumnLayout {
  // 默认不固定列：RevoGrid 的固定列是独立视口，鼠标拖选无法越过固定区边界，
  // 默认把第一列固定住会让“从 id 拖选到其他列”直接失效。需要时由「列」面板显式固定。
  return { widths: {}, hidden: [], pinned: 0 };
}

function readLayout(key: string | undefined): GridColumnLayout {
  if (!key) return emptyLayout();
  try {
    const raw = window.localStorage.getItem(`dbcraft.gridLayout.${key}`);
    if (!raw) return emptyLayout();
    const parsed = JSON.parse(raw) as Partial<GridColumnLayout>;
    return {
      widths:
        parsed.widths && typeof parsed.widths === 'object' ? parsed.widths : {},
      hidden: Array.isArray(parsed.hidden)
        ? parsed.hidden.filter((item): item is string => typeof item === 'string')
        : [],
      pinned:
        typeof parsed.pinned === 'number' && parsed.pinned >= 0
          ? Math.floor(parsed.pinned)
          : 1,
    };
  } catch {
    return emptyLayout();
  }
}

function writeLayout(key: string | undefined, layout: GridColumnLayout): void {
  if (!key) return;
  try {
    window.localStorage.setItem(`dbcraft.gridLayout.${key}`, JSON.stringify(layout));
  } catch {
    // localStorage 不可用时只影响记忆，不影响本次布局。
  }
}

interface AfterEditDetail {
  rowIndex?: number;
  prop?: string;
  val?: unknown;
  /** 范围编辑（多行粘贴）时携带按行号组织的模型。 */
  data?: Record<string, Record<string, unknown> | undefined>;
}

export interface GridCellChange {
  rowIndex: number;
  columnIndex: number;
  value: QueryCell;
}

function normalizeValue(value: unknown): QueryCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return String(value);
}

/** 双击列头右边界自适应列宽：最短 60px，上限参考 Excel 的 255 字符列宽（约 1800px）。 */
const AUTO_FIT_MIN_WIDTH = 60;
const AUTO_FIT_MAX_WIDTH = 1800;

let measureContext: CanvasRenderingContext2D | null | undefined;

/** 用 canvas 按单元格实际字体测量文本宽度，避免按字符数估算导致中文/长文本仍被省略。 */
function measureTextWidth(text: string, font: string): number {
  if (measureContext === undefined) {
    measureContext = document.createElement('canvas').getContext('2d');
  }
  if (!measureContext) return text.length * 8;
  measureContext.font = font;
  return measureContext.measureText(text).width;
}

function cssFont(style: CSSStyleDeclaration | null): string {
  if (!style) return '12px system-ui, sans-serif';
  return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
}

function horizontalPadding(style: CSSStyleDeclaration | null): number {
  if (!style) return 0;
  return (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
}

/** 单元格展示：NULL 灰斜体、数字右对齐、长文本悬停查看完整值。 */
function cellProperties(
  props: { model?: Record<string, unknown>; prop?: string },
  rightAlign = false,
  canViewFullValue = false,
): Record<string, unknown> | undefined {
  const value = props.prop ? props.model?.[props.prop] : undefined;

  if (value === null || value === undefined) {
    return {
      class: 'grid-cell-null',
      style: { color: '#64748b', fontStyle: 'italic' },
      title: 'NULL',
    };
  }
  if (typeof value === 'number') {
    return { class: 'grid-cell-number', style: { textAlign: 'right' } };
  }
  if (rightAlign) {
    return { class: 'grid-cell-date', style: { textAlign: 'right' } };
  }
  if (typeof value === 'string' && value.length > 120) {
    const preview = value.length > 4096 ? `${value.slice(0, 4096)}…` : value;
    if (!canViewFullValue) return { title: preview };
    return {
      class: 'grid-cell-long',
      title: `${preview}\n\n双击查看完整内容`,
    };
  }
  return undefined;
}

/**
 * 从鼠标落点定位单元格。列头点选整列后网格内部焦点可能为空，
 * 所以右键菜单和双击查看都必须按 data-rgrow/data-rgcol 计算。
 */
function cellFromPointer(
  target: EventTarget | null,
  visibleIndexes: number[],
  pinnedVisibleCount: number,
): { rowIndex: number; columnIndex: number } | null {
  const cellElement = (target as HTMLElement | null)?.closest?.(
    '[data-rgrow][data-rgcol]',
  ) as HTMLElement | null;
  if (!cellElement) return null;
  const viewport = cellElement.closest('revogr-viewport-scroll');
  const colType = viewport?.querySelector('revogr-data')?.getAttribute('col-type');
  const row = Number(cellElement.getAttribute('data-rgrow'));
  const visible = Number(cellElement.getAttribute('data-rgcol'));
  const columnIndex =
    colType && colType !== 'rowHeaders'
      ? visibleIndexes[colType === 'colPinStart' ? 0 : pinnedVisibleCount + visible]
      : undefined;
  if (!Number.isInteger(row) || row < 0 || columnIndex === undefined) return null;
  return { rowIndex: row, columnIndex };
}

export function ResultGrid({
  columns,
  rows,
  editable = false,
  readOnlyColumns = [],
  requiredColumns = [],
  editableFromRow,
  sorts = [],
  theme = 'dark',
  onCellChange,
  onCellsChange,
  onHeaderClick,
  onRowFocus,
  onCellFocus,
  focusedCell,
  insertRows = [],
  onSetCellNull,
  onSetCellDefault,
  onRowRangeChange,
  onDeleteRow,
  onExportRange,
  onViewCell,
  layoutKey,
  height,
  onPasteCells,
  invalidCells,
}: ResultGridProps) {
  const gridRef = useRef<HTMLElement | null>(null);
  const readOnlySet = useMemo(() => new Set(readOnlyColumns), [readOnlyColumns]);
  const requiredSet = useMemo(() => new Set(requiredColumns), [requiredColumns]);
  const [layout, setLayout] = useState<GridColumnLayout>(() => readLayout(layoutKey));
  /** 可见列的实际下标（按表格顺序）。RevoGrid 的坐标只统计可见列。 */
  const visibleIndexes = useMemo(
    () =>
      columns
        .map((_, index) => index)
        .filter((index) => !layout.hidden.includes(columns[index]!.name)),
    [columns, layout.hidden],
  );
  /** 被固定的可见列数量。 */
  const pinnedVisibleCount = Math.min(Math.max(layout.pinned, 0), visibleIndexes.length);
  // RevoGrid 的焦点/选区 x 是“视口内坐标”：colPinStart 从 0 开始，
  // rgCol 从固定列之后开始。换算成可见列下标时要补上这个偏移。
  const viewportOffset = (colType: string | null | undefined): number =>
    colType === 'colPinStart' ? 0 : pinnedVisibleCount;
  const [cellMenu, setCellMenu] = useState<{
    x: number;
    y: number;
    rowIndex: number;
    columnIndex: number;
  } | null>(null);
  const [selectedRange, setSelectedRange] = useState<{
    x: number;
    y: number;
    x1: number;
    y1: number;
  } | null>(null);
  const selectedRangeRef = useRef(selectedRange);
  selectedRangeRef.current = selectedRange;
  /** 全选时忽略 RevoGrid 按单个视口回传的 setrange，避免覆盖整表逻辑选区。 */
  const selectingAllRef = useRef(false);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  /** 当前按下的是右键：RevoGrid 的右键 mousedown 会把选区收缩成单元格，需要保留原选区。 */
  const rightClickRef = useRef(false);
  /** 点击左上角行号表头空白角落 = 全选整表（Excel 习惯）。 */
  const selectAllCells = useCallback(() => {
    const element = gridRef.current;
    if (!element || rows.length === 0 || visibleIndexes.length === 0) return;
    const api = element as unknown as {
      setCellsFocus?: (
        start: { x: number; y: number },
        end: { x: number; y: number },
        colType?: string,
      ) => Promise<void>;
    };
    const lastRow = rows.length - 1;
    const calls: Array<Promise<void> | undefined> = [];
    selectingAllRef.current = true;
    // 固定列是独立视口，需要分别设置选区，否则只会选中其中一侧。
    if (pinnedVisibleCount > 0) {
      calls.push(
        api.setCellsFocus?.(
          { x: 0, y: 0 },
          { x: pinnedVisibleCount - 1, y: lastRow },
          'colPinStart',
        ),
      );
    }
    const mainCount = visibleIndexes.length - pinnedVisibleCount;
    if (mainCount > 0) {
      calls.push(
        api.setCellsFocus?.({ x: 0, y: 0 }, { x: mainCount - 1, y: lastRow }, 'rgCol'),
      );
    }
    // setrange 只带单个视口的坐标；等各视口设置完成后再同步整表的逻辑选区，
    // 供右键复制/导出使用。忽略期间单个视口回传的 setrange。
    const first = visibleIndexes[0]!;
    const last = visibleIndexes[visibleIndexes.length - 1]!;
    void Promise.allSettled(calls).then(() => {
      setSelectedRange({ x: first, y: 0, x1: last, y1: lastRow });
      onRowRangeChange?.(0, lastRow);
      window.setTimeout(() => {
        selectingAllRef.current = false;
      }, 0);
    });
  }, [rows.length, visibleIndexes, pinnedVisibleCount, onRowRangeChange]);

  /** 点击列头选中整列（普通查询结果；表数据页列头仍用于排序）。 */
  const selectColumn = useCallback(
    (columnIndex: number) => {
      const element = gridRef.current;
      if (!element || rows.length === 0) return;
      const visible = visibleIndexes.indexOf(columnIndex);
      if (visible < 0) return;
      const colType = visible < pinnedVisibleCount ? 'colPinStart' : 'rgCol';
      const x = visible - viewportOffset(colType);
      const api = element as unknown as {
        setCellsFocus?: (
          start: { x: number; y: number },
          end: { x: number; y: number },
          colType?: string,
        ) => Promise<void>;
      };
      void api
        .setCellsFocus?.({ x, y: 0 }, { x, y: rows.length - 1 }, colType)
        .catch(() => undefined);
      setSelectedRange({ x: columnIndex, y: 0, x1: columnIndex, y1: rows.length - 1 });
    },
    [rows.length, visibleIndexes, pinnedVisibleCount],
  );

  useEffect(() => {
    setLayout(readLayout(layoutKey));
  }, [layoutKey]);

  // 表数据页刚打开时，让网格拿到焦点再聚焦第一个可写单元格：
  // 用户从对象树双击表后直接按 Ctrl+V 也能粘贴，而不是因为焦点还在树上被忽略。
  // 只在首次加载/换表时执行，不抢 SQL 编辑器或弹窗输入框的焦点。
  const autoFocused = useRef(false);
  /** 打开表页后自动聚焦的焦点还没被用户改过：此时粘贴按“行尾追加”处理。 */
  const autoPasteAtEnd = useRef(false);
  const rowsLengthRef = useRef(rows.length);
  rowsLengthRef.current = rows.length;
  useEffect(() => {
    autoFocused.current = false;
    autoPasteAtEnd.current = false;
  }, [layoutKey]);
  useEffect(() => {
    const element = gridRef.current;
    if (!element || autoFocused.current || !editable) return;
    const firstWritable = visibleIndexes.findIndex(
      (index) => !readOnlySet.has(columns[index]!.name),
    );
    if (firstWritable < 0) return;
    const focusColType = firstWritable < pinnedVisibleCount ? 'colPinStart' : 'rgCol';
    const focusVisibleX = firstWritable - viewportOffset(focusColType);
    // 自动聚焦/数据刷新后的焦点不是用户选的，粘贴按行尾追加。
    autoPasteAtEnd.current = true;

    let cancelled = false;
    let retry: number | null = null;
    // 用户在打开后已经点了别处（例如继续浏览对象树）就不再抢焦点。
    const interacted = () => {
      cancelled = true;
    };
    document.addEventListener('pointerdown', interacted, { capture: true, once: true });
    const focusGrid = () => {
      if (cancelled || autoFocused.current || !element.isConnected) return;
      const active = document.activeElement as HTMLElement | null;
      if (active?.isContentEditable) return;
      autoFocused.current = true;
      autoPasteAtEnd.current = true;
      element.focus();
      const api = element as unknown as {
        setCellsFocus?: (
          start: { x: number; y: number },
          end: { x: number; y: number },
          colType?: string,
        ) => Promise<void>;
      };
      const focusCell = () => {
        // 空表没有可聚焦的行；宿主焦点已足够让 Ctrl+V 的 paste 事件落到我们手里。
        if (rowsLengthRef.current <= 0) return;
        void api
          .setCellsFocus?.(
            { x: focusVisibleX, y: 0 },
            { x: focusVisibleX, y: 0 },
            focusColType,
          )
          .catch(() => undefined);
      };
      focusCell();
      // Stencil 初次渲染/数据到达后再确认一次焦点和单元格。
      retry = window.setTimeout(() => {
        if (cancelled || !element.isConnected) return;
        focusCell();
        if (document.activeElement !== element) {
          const now = document.activeElement as HTMLElement | null;
          if (!now?.isContentEditable) element.focus();
        }
      }, 300);
    };
    // 等表格数据和 Stencil 渲染稳定后再聚焦；过早 focus 会被后续渲染覆盖。
    const timer = window.setTimeout(focusGrid, 200);
    return () => {
      cancelled = true;
      document.removeEventListener('pointerdown', interacted, { capture: true });
      window.clearTimeout(timer);
      if (retry !== null) window.clearTimeout(retry);
    };
  }, [
    editable,
    rows.length,
    columns,
    layout.hidden,
    readOnlySet,
    visibleIndexes,
    pinnedVisibleCount,
  ]);

  // 用户一旦在网格里点选或键盘移动到别的单元格，粘贴就按当前焦点改写，
  // 而不是继续使用“打开页签时的行尾追加”语义。
  useEffect(() => {
    const element = gridRef.current;
    if (!element) return;
    const clear = () => {
      autoPasteAtEnd.current = false;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (
        [
          'ArrowUp',
          'ArrowDown',
          'ArrowLeft',
          'ArrowRight',
          'Tab',
          'Enter',
          'Home',
          'End',
          'PageUp',
          'PageDown',
        ].includes(event.key)
      ) {
        clear();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      rightClickRef.current = event.button === 2;
    };
    const onPointerUp = () => {
      rightClickRef.current = false;
    };
    // 左上角行号表头（第一行上方、第一列左侧的空白单元格）：点击整表全选，
    // 与 Excel 的习惯一致；只响应这一个表头单元格，不影响行号单元格和列头。
    const onCornerClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest?.('.rowHeaders .rgHeaderCell')) return;
      event.preventDefault();
      event.stopPropagation();
      selectAllCells();
    };
    // 右键只用于打开菜单：拦掉网格自己的 mousedown，避免把它当成一次选区，
    // 把拖选/整列高亮收缩成单个单元格。目标单元格由 contextmenu 落点计算。
    const onMouseDown = (event: MouseEvent) => {
      if (event.button === 2) event.stopPropagation();
    };
    element.addEventListener('pointerdown', clear, true);
    element.addEventListener('pointerdown', onPointerDown, true);
    element.addEventListener('mousedown', onMouseDown, true);
    element.addEventListener('click', onCornerClick, true);
    element.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    return () => {
      element.removeEventListener('pointerdown', clear, true);
      element.removeEventListener('pointerdown', onPointerDown, true);
      element.removeEventListener('mousedown', onMouseDown, true);
      element.removeEventListener('click', onCornerClick, true);
      element.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
    };
    // 空结果时组件只渲染占位、没有 revo-grid；等列出现后要重新绑定。
  }, [columns, selectAllCells]);

  // 表数据页的粘贴统一在 workspace 捕获阶段处理。RevoGrid 的 clipboard 组件只在
  // overlay 挂载时存在（空表、翻页/排序后没有内部焦点时会卸载），不能依赖它；
  // 编辑器/输入框保留原生粘贴，其余区域全部按 Excel/TSV 交给上层。
  useEffect(() => {
    const element = gridRef.current;
    if (!element || !editable || !onPasteCells) return;
    const workspace = element.closest('.workspace');
    if (!workspace) return;

    const handler = (nativeEvent: Event) => {
      const event = nativeEvent as ClipboardEvent;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const text = event.clipboardData?.getData('text/plain') ?? '';
      if (!text) return;
      const values = parseClipboardTsv(text).map((row) => row.map(normalizePastedValue));
      // Excel 区域末尾常带空行；整行为空不生成新增行。
      while (
        values.length > 0 &&
        values[values.length - 1]!.every((value) => value === null)
      ) {
        values.pop();
      }
      if (values.length === 0) return;

      const firstWritable = visibleIndexes.findIndex(
        (index) => !readOnlySet.has(columns[index]!.name),
      );
      if (firstWritable < 0) return;
      const width = Math.max(...values.map((row) => row.length));

      // 阻止 RevoGrid 自己的 clipboard 组件再写一遍网格。
      event.preventDefault();
      event.stopPropagation();

      const api = element as unknown as {
        getFocused?: () => Promise<{
          cell?: { x: number; y: number };
          colType?: string;
        } | null>;
      };
      void (async () => {
        const live = await api.getFocused?.().catch(() => null);
        // 自动焦点/数据刷新后的焦点不是用户选的，按行尾追加；
        // 只有网格当前确实有内部焦点（用户点过单元格）才按该位置改写。
        // 不读 React 的 focusedCell：翻页/排序后它可能是上一页的旧坐标。
        const liveCell = live?.cell;
        const pasteAtEnd = autoPasteAtEnd.current || !liveCell;
        const startRow = pasteAtEnd || !liveCell ? rows.length : liveCell.y;
        // getFocused 的 x 是视口内坐标，固定列会把主区整体右移，需要补偏移。
        const startVisible =
          pasteAtEnd || !liveCell
            ? firstWritable
            : viewportOffset(live?.colType) + liveCell.x;
        if (startVisible < 0) return;

        const columnIndexes = visibleIndexes.slice(startVisible, startVisible + width);
        if (columnIndexes.length === 0) return;
        onPasteCells({
          startRow,
          columnIndexes,
          values: values.map((row) => row.slice(0, columnIndexes.length)),
        });
      })();
    };

    workspace.addEventListener('paste', handler, true);
    return () => workspace.removeEventListener('paste', handler, true);
  }, [
    editable,
    onPasteCells,
    columns,
    rows,
    layout.hidden,
    readOnlySet,
    visibleIndexes,
    pinnedVisibleCount,
  ]);

  // 追加待提交行（粘贴/新增行）后滚动到新行；否则数据在 200 行之外，
  // 用户看不到任何变化，容易以为粘贴失败。
  const previousInsertCount = useRef(0);
  useEffect(() => {
    const element = gridRef.current;
    const count = insertRows.length;
    if (!element || count <= previousInsertCount.current) {
      previousInsertCount.current = count;
      return;
    }
    previousInsertCount.current = count;
    const target = Math.max(...insertRows);
    const api = element as unknown as {
      scrollToRow?: (row: number) => Promise<void>;
    };
    // RevoGrid 的 source 更新是异步的，立即滚动可能被新数据覆盖；稍后补一次。
    const timers = [120, 500].map((delay) =>
      window.setTimeout(() => {
        void api.scrollToRow?.(target).catch(() => undefined);
      }, delay),
    );
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [insertRows]);

  const updateLayout = (next: GridColumnLayout) => {
    setLayout(next);
    writeLayout(layoutKey, next);
  };

  const toggleColumn = (name: string) => {
    const visible = columns.filter((column) => !layout.hidden.includes(column.name));
    if (!layout.hidden.includes(name) && visible.length <= 1) return;
    const hidden = layout.hidden.includes(name)
      ? layout.hidden.filter((item) => item !== name)
      : [...layout.hidden, name];
    updateLayout({ ...layout, hidden });
  };

  /** 列头排序标记（表数据页服务端排序时显示）。 */
  const sortLabelByColumn = useMemo(() => {
    const labels = new Map<string, string>();
    sorts.forEach((item, index) => {
      labels.set(
        item.column,
        `${item.direction === 'desc' ? '↓' : '↑'}${sorts.length > 1 ? String(index + 1) : ''}`,
      );
    });
    return labels;
  }, [sorts]);

  /** 与网格列头完全一致的显示文案（排序箭头、必填星号）。 */
  const headerLabelFor = useCallback(
    (column: QueryColumn) => {
      const sortLabel = sortLabelByColumn.get(column.name);
      return `${sortLabel ? `${column.name} ${sortLabel}` : column.name}${
        requiredSet.has(column.name) ? ' *' : ''
      }`;
    },
    [sortLabelByColumn, requiredSet],
  );

  const gridColumns = useMemo(() => {
    const sample = rows.slice(0, 50);
    let visibleIndex = 0;

    return columns.flatMap((column, index) => {
      if (layout.hidden.includes(column.name)) return [];
      const contentWidth = sample.reduce(
        (width, row) => Math.max(width, String(row[index] ?? '').length * 8 + 28),
        0,
      );
      const autoSize = Math.min(360, Math.max(120, column.name.length * 9 + 56, contentWidth));
      const size = layout.widths[column.name] ?? autoSize;
      const label = headerLabelFor(column);
      const dateLike = /date|time|year/i.test(column.declaredType ?? '');
      const pinned = visibleIndex < layout.pinned;
      const editor = typedEditor(column.declaredType);
      visibleIndex += 1;

      return [
        {
          prop: `c${index}`,
          name: label,
          size,
          ...(pinned ? { pin: 'colPinStart' } : {}),
          filter: 'string',
          ...(editor ? { editor } : {}),
          // 排序统一由外部处理（表数据页点列头 → 服务端 ORDER BY）；
          // 普通查询结果点列头用于选中整列，不启用 RevoGrid 本地排序。
          sortable: false,
          cellProperties: ((props: {
            rowIndex?: number;
            model?: Record<string, unknown>;
            prop?: string;
          }) => {
            const base: Record<string, unknown> =
              cellProperties(props, dateLike, !editable && Boolean(onViewCell)) ?? {};
            const reason =
              props.rowIndex === undefined
                ? undefined
                : invalidCells?.[`${props.rowIndex}:${index}`];
            if (!reason) return base;
            return {
              ...base,
              class: [base.class, 'grid-cell-invalid'].filter(Boolean).join(' '),
              style: { ...(base.style as Record<string, unknown> | undefined), color: 'var(--danger)' },
              title: reason,
            };
          }) as never,
          readonly:
            !editable || readOnlySet.has(column.name)
              ? true
              : typeof editableFromRow === 'number'
                ? (params: { rowIndex: number }) => params.rowIndex < editableFromRow
                : false,
          // 列头悬停展示数据库返回的类型（没有不伪造）；普通查询结果提示可点选整列。
          columnProperties: () => {
            const title = [column.name];
            if (column.declaredType) title.push(column.declaredType);
            if (requiredSet.has(column.name)) title.push('必填');
            if (!layoutKey) title.push('点击列头选中整列');
            return { title: title.join(' · ') };
          },
        },
      ];
    }) as any[];
  }, [
    columns,
    rows,
    editable,
    onViewCell,
    readOnlySet,
    editableFromRow,
    headerLabelFor,
    layout.hidden,
    layout.widths,
    layout.pinned,
    requiredSet,
    invalidCells,
    layoutKey,
  ]);

  const source = useMemo(
    () =>
      rows.map((row) => {
        const record: Record<string, QueryCell> = {};
        row.forEach((value, index) => {
          record[`c${index}`] = value;
        });
        return record;
      }),
    [rows],
  );

  // RevoGrid 是 Web Component，事件通过 addEventListener 监听更可靠。
  useEffect(() => {
    const element = gridRef.current;
    if (!element || !editable || (!onCellChange && !onCellsChange)) return;

    const handler = (event: Event) => {
      const detail = (event as CustomEvent<AfterEditDetail>).detail;
      if (!detail) return;

      // 多行粘贴：按行号回传所有变化的单元格。
      if (detail.data && typeof detail.data === 'object' && onCellsChange) {
        const changes: GridCellChange[] = [];
        for (const [rowKey, model] of Object.entries(detail.data)) {
          const rowIndex = Number(rowKey);
          if (!Number.isInteger(rowIndex) || !model) continue;
          for (const [prop, value] of Object.entries(model)) {
            if (!prop.startsWith('c')) continue;
            const columnIndex = Number(prop.slice(1));
            if (!Number.isInteger(columnIndex) || columnIndex < 0) continue;
            changes.push({ rowIndex, columnIndex, value: normalizeValue(value) });
          }
        }
        if (changes.length > 0) onCellsChange(changes);
        return;
      }

      if (typeof detail.rowIndex !== 'number' || typeof detail.prop !== 'string') {
        return;
      }
      if (!detail.prop.startsWith('c')) return;

      const columnIndex = Number(detail.prop.slice(1));
      if (!Number.isInteger(columnIndex) || columnIndex < 0) return;
      onCellChange?.(detail.rowIndex, columnIndex, normalizeValue(detail.val));
    };

    element.addEventListener('afteredit', handler);
    return () => element.removeEventListener('afteredit', handler);
  }, [editable, onCellChange, onCellsChange]);

  // 列头点击：表数据页交给上层生成 ORDER BY（服务端排序）；普通查询结果
  // 没有 onHeaderClick，点击列头改为选中整列（不再做 RevoGrid 本地排序）。
  useEffect(() => {
    const element = gridRef.current;
    if (!element) return;

    const handler = (event: Event) => {
      const column = (
        event as CustomEvent<{ prop?: string; originalEvent?: MouseEvent }>
      ).detail;
      if (!column || typeof column.prop !== 'string' || !column.prop.startsWith('c')) return;
      // 过滤按钮和列宽拖拽手柄都不是列头点击。
      const origin = column.originalEvent?.target;
      if (
        origin instanceof Element &&
        origin.closest('.rv-filter, .filter-button-wrapper, .resizable')
      ) {
        return;
      }

      const index = Number(column.prop.slice(1));
      const target = columns[index];
      if (!target) return;
      if (onHeaderClick) {
        onHeaderClick(target.name, Boolean(column.originalEvent?.shiftKey));
        return;
      }
      selectColumn(index);
    };

    element.addEventListener('headerclick', handler);
    return () => element.removeEventListener('headerclick', handler);
  }, [columns, onHeaderClick, selectColumn]);

  // 记录当前聚焦单元格，供「查看单元格」与「删除选中行」使用。
  useEffect(() => {
    const element = gridRef.current;
    if (!element || (!onRowFocus && !onCellFocus)) return;

    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ rowIndex?: number; prop?: string }>).detail;
      if (!detail || typeof detail.rowIndex !== 'number') return;
      if (typeof detail.prop === 'string' && detail.prop.startsWith('c')) {
        onRowFocus?.(detail.rowIndex);
        const columnIndex = Number(detail.prop.slice(1));
        if (Number.isInteger(columnIndex) && columnIndex >= 0) {
          onCellFocus?.(detail.rowIndex, columnIndex);
          // 右键点在已选区域里时保留多格选区，否则右键菜单的“复制区域/导出”
          // 只能拿到被收缩后的单个单元格。
          const current = selectedRangeRef.current;
          const keepRange =
            rightClickRef.current &&
            current !== null &&
            columnIndex >= Math.min(current.x, current.x1) &&
            columnIndex <= Math.max(current.x, current.x1) &&
            detail.rowIndex >= Math.min(current.y, current.y1) &&
            detail.rowIndex <= Math.max(current.y, current.y1);
          if (!keepRange) {
            setSelectedRange({
              x: columnIndex,
              y: detail.rowIndex,
              x1: columnIndex,
              y1: detail.rowIndex,
            });
          }
        }
      }
    };

    element.addEventListener('beforecellfocus', handler);
    return () => element.removeEventListener('beforecellfocus', handler);
  }, [onRowFocus, onCellFocus]);

  // 右键菜单：复制区域，以及可编辑时的 NULL/默认值操作。
  useEffect(() => {
    const element = gridRef.current;
    if (!element) return;

    const handler = (event: MouseEvent) => {
      // 以右键落点为准：表头点选整列后网格内部焦点可能已经清空，
      // 只靠 focusedCell 会导致右键菜单打不开、或定位到旧单元格。
      let target = cellFromPointer(event.target, visibleIndexes, pinnedVisibleCount);
      if (!target) {
        if (!focusedCell) return;
        target = focusedCell;
      }
      event.preventDefault();
      // 菜单挂载后会监听 window 的 contextmenu 关闭自己；不阻断冒泡，
      // 会被同一个事件立即关掉（Workspace 的标签菜单同理）。
      event.stopPropagation();
      setCellMenu({
        x: event.clientX,
        y: event.clientY,
        rowIndex: target.rowIndex,
        columnIndex: target.columnIndex,
      });
    };

    element.addEventListener('contextmenu', handler);
    return () => element.removeEventListener('contextmenu', handler);
  }, [focusedCell, visibleIndexes, pinnedVisibleCount]);

  // 只读结果中双击被截断的长文本，直接打开完整值查看器（例如 EXPLAIN JSON）。
  useEffect(() => {
    const element = gridRef.current;
    if (!element || !onViewCell || editable) return;

    const handler = (event: MouseEvent) => {
      const cell = cellFromPointer(event.target, visibleIndexes, pinnedVisibleCount);
      if (!cell) return;
      const value = rows[cell.rowIndex]?.[cell.columnIndex];
      if (typeof value !== 'string' || value.length <= 120) return;
      event.preventDefault();
      event.stopPropagation();
      onViewCell(cell.rowIndex, cell.columnIndex);
    };

    element.addEventListener('dblclick', handler);
    return () => element.removeEventListener('dblclick', handler);
  }, [editable, onViewCell, rows, visibleIndexes, pinnedVisibleCount]);

  const copySelection = async () => {
    const range =
      selectedRange ??
      (focusedCell
        ? {
            x: focusedCell.columnIndex,
            y: focusedCell.rowIndex,
            x1: focusedCell.columnIndex,
            y1: focusedCell.rowIndex,
          }
        : null);
    if (!range) return;
    const x = Math.min(range.x, range.x1);
    const x1 = Math.max(range.x, range.x1);
    const y = Math.min(range.y, range.y1);
    const y1 = Math.max(range.y, range.y1);
    const text = rows
      .slice(y, y1 + 1)
      .map((row) =>
        row
          .slice(x, x1 + 1)
          .map((value) =>
            value === null || value === undefined
              ? ''
              : String(value).replace(/\t/g, ' ').replace(/\r?\n/g, ' '),
          )
          .join('\t'),
      )
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopyNotice(`已复制 ${y1 - y + 1} 行 × ${x1 - x + 1} 列`);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopyNotice(copied ? '已复制到剪贴板' : '复制失败');
    }
    window.setTimeout(() => setCopyNotice(null), 1600);
  };

  const exportSelection = () => {
    const range =
      selectedRange ??
      (focusedCell
        ? {
            x: focusedCell.columnIndex,
            y: focusedCell.rowIndex,
            x1: focusedCell.columnIndex,
            y1: focusedCell.rowIndex,
          }
        : null);
    if (!range || !onExportRange) return;
    const x = Math.min(range.x, range.x1);
    const x1 = Math.max(range.x, range.x1);
    const y = Math.min(range.y, range.y1);
    const y1 = Math.max(range.y, range.y1);
    onExportRange(
      columns.slice(x, x1 + 1),
      rows.slice(y, y1 + 1).map((row) => row.slice(x, x1 + 1)),
    );
  };

  const menuColumn = cellMenu ? columns[cellMenu.columnIndex] : undefined;
  const menuReadOnly = menuColumn ? readOnlySet.has(menuColumn.name) : true;
  const menuIsInsert = cellMenu ? insertRows.includes(cellMenu.rowIndex) : false;

  // 记录拖拽/Shift 选择的区域：RevoGrid 的拖选不会触发 `beforerange`
  // （该事件只在自动填充路径发出），但每个视口 overlay 都会冒泡 `setrange`。
  // 坐标是视口内坐标，固定列会让主区 x 从 0 重新计数，必须按 colType 补偏移。
  useEffect(() => {
    const element = gridRef.current;
    if (!element) return;

    const handler = (event: Event) => {
      // 全选期间 RevoGrid 会按固定列/主区分别回传 setrange，
      // 这里跳过，避免把整表逻辑选区覆盖成单个视口。
      if (selectingAllRef.current) return;
      const target = event.target as HTMLElement | null;
      const viewport = target?.closest?.('revogr-viewport-scroll');
      const colType = viewport
        ?.querySelector?.('revogr-data')
        ?.getAttribute('col-type');
      // 行号列不是数据区域，忽略。
      if (!colType || colType === 'rowHeaders') return;
      const detail = (
        event as CustomEvent<{ x?: number; y?: number; x1?: number; y1?: number }>
      ).detail;
      if (
        !detail ||
        typeof detail.x !== 'number' ||
        typeof detail.x1 !== 'number' ||
        typeof detail.y !== 'number' ||
        typeof detail.y1 !== 'number'
      ) {
        return;
      }
      const offset = viewportOffset(colType);
      const x = visibleIndexes[offset + detail.x];
      const x1 = visibleIndexes[offset + detail.x1];
      if (x === undefined || x1 === undefined) return;
      setSelectedRange({ x, y: detail.y, x1, y1: detail.y1 });
      onRowRangeChange?.(Math.min(detail.y, detail.y1), Math.max(detail.y, detail.y1));
    };

    element.addEventListener('setrange', handler);
    return () => element.removeEventListener('setrange', handler);
  }, [onRowRangeChange, visibleIndexes, pinnedVisibleCount]);

  // F2 进入编辑、Delete 删除选中行（PRD §3.2）；编辑器内不拦截。
  useEffect(() => {
    const element = gridRef.current;
    if (!element || !editable) return;

    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], .revogr-edit',
        )
      ) {
        return;
      }
      if (event.key === 'F2') {
        event.preventDefault();
        const fallback =
          focusedCell ??
          (selectedRangeRef.current
            ? {
                rowIndex: selectedRangeRef.current.y,
                columnIndex: selectedRangeRef.current.x,
              }
            : null);
        const gridApi = element as unknown as {
          getFocused?: () => Promise<{
            cell?: { x: number; y: number };
            column?: { prop?: string };
          } | null>;
          setCellEdit: (row: number, prop: string) => Promise<void>;
        };
        void (async () => {
          // 焦点状态可能还没同步到 React；优先读 RevoGrid 自己的当前焦点。
          // cell.x 是视口内坐标（固定列会错位），有列 prop 时直接用 prop。
          const live = await gridApi.getFocused?.().catch(() => null);
          const liveProp = live?.column?.prop;
          if (liveProp && live?.cell) {
            await gridApi.setCellEdit(live.cell.y, liveProp);
            return;
          }
          if (!fallback) return;
          await gridApi.setCellEdit(fallback.rowIndex, `c${fallback.columnIndex}`);
        })();
        return;
      }
      if (event.key === 'Delete') {
        if (!onDeleteRow) return;
        event.preventDefault();
        onDeleteRow();
      }
    };

    element.addEventListener('keydown', handler);
    return () => element.removeEventListener('keydown', handler);
  }, [editable, focusedCell, onDeleteRow]);

  // Excel 习惯：双击列头右边界，按列头与当前数据内容自适应列宽。
  // RevoGrid 在 resize 手柄上派发 `headerdblclick`，这里自行计算宽度并写回布局，
  // 不启用内置 autoSizeColumn（它按字符数估算且不会写回我们的持久化布局）。
  const fitColumnWidth = useCallback(
    (columnIndex: number) => {
      const element = gridRef.current;
      const column = columns[columnIndex];
      if (!element || !column) return;

      // 字体与内边距直接取已渲染单元格的样式，避免与主题、字号设置不一致。
      // 排除行号列（.rowHeaders 的字号/内边距与数据单元格不同）。
      const dataCell =
        Array.from(element.querySelectorAll<HTMLElement>('revogr-data .rgCell')).find(
          (cell) => !cell.closest('.rowHeaders'),
        ) ?? null;
      const headerCell = element.querySelector<HTMLElement>('revogr-header .rgHeaderCell');
      // 列头文案的内边距在 `.header-content` 上（浅色/material 主题是 0 15px），
      // 深色主题才与 `.rgHeaderCell` 一致；按内容元素测量才不会少算。
      const headerContent = headerCell?.querySelector<HTMLElement>('.header-content') ?? null;
      const dataStyle = dataCell ? window.getComputedStyle(dataCell) : null;
      const headerStyle = headerCell ? window.getComputedStyle(headerCell) : null;
      const headerContentStyle = headerContent ? window.getComputedStyle(headerContent) : null;
      // 列头右侧的筛选按钮：悬停时展开为 24px，`.header-content` 同时让出 24px；
      // 未悬停时量到的 min-width 只有 15px，不能直接照搬，否则悬停后列名会被省略。
      const headerControlsWidth = Math.max(
        24,
        headerCell?.querySelector<HTMLElement>('.header-controls')?.getBoundingClientRect()
          .width ?? 0,
      );

      const rawLabel = headerLabelFor(column);
      // RevoGrid 的深色/默认主题对列头做了 text-transform: uppercase。
      const label =
        (headerContentStyle ?? headerStyle)?.textTransform === 'uppercase'
          ? rawLabel.toUpperCase()
          : rawLabel;
      let width =
        measureTextWidth(label, cssFont(headerStyle)) +
        horizontalPadding(headerContentStyle ?? headerStyle) +
        headerControlsWidth +
        4;

      const dataFont = cssFont(dataStyle);
      const dataPadding = horizontalPadding(dataStyle);
      for (const row of rows) {
        const value = row[columnIndex];
        if (value === null || value === undefined) continue;
        // 单元格按单行展示，制表符/换行显示时折叠为空格。
        const text = String(value).replace(/[\t\r\n]+/g, ' ');
        if (!text) continue;
        // +6 补偿 font-variant-numeric: tabular-nums 等 canvas 无法表达的字形差异。
        width = Math.max(width, measureTextWidth(text, dataFont) + dataPadding + 6);
      }

      const size = Math.min(
        AUTO_FIT_MAX_WIDTH,
        Math.max(AUTO_FIT_MIN_WIDTH, Math.ceil(width)),
      );
      updateLayout({
        ...layout,
        widths: { ...layout.widths, [column.name]: size },
      });
    },
    [columns, rows, layout, headerLabelFor],
  );

  useEffect(() => {
    const element = gridRef.current;
    if (!element) return;

    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ column?: { prop?: string } }>).detail;
      const prop = detail?.column?.prop;
      if (typeof prop !== 'string' || !prop.startsWith('c')) return;
      const columnIndex = Number(prop.slice(1));
      if (!Number.isInteger(columnIndex) || columnIndex < 0) return;
      fitColumnWidth(columnIndex);
    };

    element.addEventListener('headerdblclick', handler);
    return () => element.removeEventListener('headerdblclick', handler);
  }, [fitColumnWidth]);

  // 列宽拖动结束后按表记忆。
  useEffect(() => {
    const element = gridRef.current;
    if (!element || !layoutKey) return;

    const handler = (event: Event) => {
      const detail = (
        event as CustomEvent<Record<string, { prop?: string; size?: number }>>
      ).detail;
      if (!detail) return;
      const widths = { ...layout.widths };
      let changed = false;
      for (const item of Object.values(detail)) {
        if (!item || typeof item.prop !== 'string' || typeof item.size !== 'number') continue;
        const index = Number(item.prop.slice(1));
        const column = Number.isInteger(index) ? columns[index] : undefined;
        if (!column) continue;
        widths[column.name] = item.size;
        changed = true;
      }
      if (changed) updateLayout({ ...layout, widths });
    };

    element.addEventListener('aftercolumnresize', handler);
    return () => element.removeEventListener('aftercolumnresize', handler);
  }, [layoutKey, layout, columns]);

  // 多语句结果的网格各自限高，避免多个结果互相挤压；普通查询/表数据页仍填满面板。
  const hostStyle =
    height !== undefined ? { height, flex: '0 0 auto' as const } : undefined;

  if (columns.length === 0) {
    return (
      <div className="grid-host" style={hostStyle}>
        <div className="grid-empty">
          <Icon name="table" size={26} />
          <strong>还没有结果</strong>
          <span>连接 SQLite 后执行查询，结果会显示在这里。</span>
        </div>
      </div>
    );
  }

  return (
    <div className="grid-host" style={hostStyle}>
      {copyNotice && <div className="grid-copy-toast">{copyNotice}</div>}
      {cellMenu && (
        <ContextMenu
          x={cellMenu.x}
          y={cellMenu.y}
          onClose={() => setCellMenu(null)}
          items={[
            {
              label: '复制区域（TSV）',
              onSelect: () => void copySelection(),
            },
            {
              label: '复制单元格',
              onSelect: () => {
                const value = rows[cellMenu.rowIndex]?.[cellMenu.columnIndex];
                void navigator.clipboard
                  .writeText(value === null || value === undefined ? '' : String(value))
                  .catch(() => undefined);
              },
            },
            {
              label: '查看单元格…',
              disabled: !onViewCell,
              onSelect: () => onViewCell?.(cellMenu.rowIndex, cellMenu.columnIndex),
            },
            {
              label: '导出选中区域…',
              disabled: !onExportRange,
              onSelect: exportSelection,
            },
            {
              label: '设为 NULL',
              disabled: !editable || menuReadOnly,
              onSelect: () => onSetCellNull?.(cellMenu.rowIndex, cellMenu.columnIndex),
            },
            {
              label: '使用默认值',
              disabled: !editable || menuReadOnly || !menuIsInsert,
              onSelect: () =>
                onSetCellDefault?.(cellMenu.rowIndex, cellMenu.columnIndex),
            },
          ]}
        />
      )}
      {layoutKey && (
        <div className="grid-layout">
          <details>
            <summary>列</summary>
            <div className="grid-layout-panel">
              <label className="grid-layout-pin">
                固定前
                <select
                  value={layout.pinned}
                  aria-label="固定前几列"
                  onChange={(event) =>
                    updateLayout({ ...layout, pinned: Number(event.target.value) })
                  }
                >
                  {[0, 1, 2, 3, 4, 5].map((count) => (
                    <option key={count} value={count}>
                      {count}
                    </option>
                  ))}
                </select>
                列
              </label>
              <div className="grid-layout-columns">
                {columns.map((column) => (
                  <label key={column.name} title={column.declaredType ?? undefined}>
                    <input
                      type="checkbox"
                      checked={!layout.hidden.includes(column.name)}
                      onChange={() => toggleColumn(column.name)}
                    />
                    {column.name}
                  </label>
                ))}
              </div>
              <button
                type="button"
                className="btn"
                onClick={() => updateLayout(emptyLayout())}
              >
                重置列宽与隐藏
              </button>
            </div>
          </details>
        </div>
      )}
      <RevoGrid
        key={columns.map((column) => column.name).join('|')}
        ref={gridRef as never}
        theme={theme}
        columns={gridColumns}
        source={source}
        range={true}
        useClipboard={true}
        resize={true}
        readonly={!editable}
        rowHeaders={true}
        filter={true}
        style={{ height: '100%' }}
      />
    </div>
  );
}
