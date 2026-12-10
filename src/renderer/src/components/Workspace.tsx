import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type {
  DatabaseInfo,
  DatabaseType,
  ExplainMode,
  QueryCell,
  ShortcutMap,
  SqlSnippet,
  TableMeta,
} from '@shared/ipc-contract';
import type {
  ExplainRuntime,
  PlanView,
  QueryTab,
  ResultView,
  RunState,
  RunStatement,
  SessionRuntime,
  SessionStatus,
  TransactionRuntime,
} from '../types';
import { EMPTY_TAB } from '../types';
import type {
  CompletionCandidate,
  CompletionContext,
  CompletionGroups,
} from '../utils/sql-completion';
import type { DefinitionTarget } from '../utils/sql-definition';
import { isDatabaseSelectable } from '@shared/dialect/database-state';
import type { TableFilter, TableFilterOperator } from '@shared/dialect/identifiers';
import { SqlEditor } from '../features/editor/SqlEditor';
import { ResultGrid, type GridPastePayload } from '../features/grid/ResultGrid';
import { matchesShortcut } from '../utils/shortcuts';
import { ContextMenu } from './ContextMenu';
import { ExplainPlanView } from './ExplainPlanView';
import { Icon } from './Icon';
import { PlanIcon } from './PlanIcon';
import { TableDesignTab } from './TableDesignTab';

const DIALECT_LABELS: Record<DatabaseType, string> = {
  sqlite: 'SQLite',
  mysql: 'MySQL',
  percona: 'Percona',
  mariadb: 'MariaDB',
  mssql: 'T-SQL',
};

/** 编辑器 / 结果分栏比例：默认 38%，拖动后记在 localStorage。 */
const EDITOR_RATIO_KEY = 'dbcraft.editorRatio';
const DEFAULT_EDITOR_RATIO = 0.38;
/** 拖动时两侧至少保留的像素高度，避免把某一侧拖没。 */
const MIN_PANE_HEIGHT = 120;
/** 编辑器面板在 CSS 里的 min-height；比例下限必须按它计算，否则实际高度会被 CSS 兜底。 */
const MIN_EDITOR_PANE_HEIGHT = 170;

function readEditorRatio(): number {
  try {
    const value = Number(window.localStorage.getItem(EDITOR_RATIO_KEY));
    if (Number.isFinite(value) && value > 0 && value < 1) {
      return Math.min(0.9, Math.max(0.1, value));
    }
  } catch {
    // localStorage 不可用（隐私模式等）时退回默认值。
  }
  return DEFAULT_EDITOR_RATIO;
}

/**
 * 多语句结果的每个网格高度：按行数自适应，超过上限后由网格内部滚动，
 * 避免几十个结果叠在一起时整页被单个大结果集撑爆。
 */
function scriptGridHeight(rowCount: number): number {
  return Math.min(460, Math.max(180, rowCount * 28 + 56));
}

/** 拖动结果框时的最小/最大高度。 */
const MIN_SCRIPT_RESULT_HEIGHT = 120;
const MAX_SCRIPT_RESULT_HEIGHT = 1600;

function clampScriptResultHeight(height: number): number {
  return Math.max(
    MIN_SCRIPT_RESULT_HEIGHT,
    Math.min(MAX_SCRIPT_RESULT_HEIGHT, height),
  );
}

/** 按容器高度把拖动位置限制在上下两侧最小高度之间。 */
function clampEditorRatio(ratio: number, containerHeight: number): number {
  if (containerHeight <= 0) return DEFAULT_EDITOR_RATIO;
  const minRatio = Math.min(
    0.8,
    Math.max(
      0.1,
      Math.max(MIN_PANE_HEIGHT, MIN_EDITOR_PANE_HEIGHT) / containerHeight,
    ),
  );
  const maxRatio = Math.max(0.2, Math.min(0.9, 1 - MIN_PANE_HEIGHT / containerHeight));
  if (minRatio >= maxRatio) return 0.5;
  return Math.min(maxRatio, Math.max(minRatio, ratio));
}

interface FilterOperatorOption {
  value: TableFilterOperator;
  label: string;
}

const TEXT_OPERATORS: FilterOperatorOption[] = [
  { value: 'contains', label: '包含' },
  { value: 'equals', label: '等于' },
  { value: 'notEquals', label: '不等于' },
  { value: 'startsWith', label: '开头是' },
  { value: 'endsWith', label: '结尾是' },
  { value: 'isNull', label: '为 NULL' },
  { value: 'isNotNull', label: '不为 NULL' },
];

const ORDERED_OPERATORS: FilterOperatorOption[] = [
  { value: 'equals', label: '等于' },
  { value: 'notEquals', label: '不等于' },
  { value: 'gt', label: '大于' },
  { value: 'gte', label: '大于等于' },
  { value: 'lt', label: '小于' },
  { value: 'lte', label: '小于等于' },
  { value: 'isNull', label: '为 NULL' },
  { value: 'isNotNull', label: '不为 NULL' },
];

const BOOLEAN_OPERATORS: FilterOperatorOption[] = [
  { value: 'equals', label: '等于' },
  { value: 'notEquals', label: '不等于' },
  { value: 'isNull', label: '为 NULL' },
  { value: 'isNotNull', label: '不为 NULL' },
];

/** 按数据库返回的声明类型给出可用操作符；类型未知时按文本处理。 */
function filterOperators(declaredType: string | null | undefined): FilterOperatorOption[] {
  const type = declaredType ?? '';
  if (/bit|bool|boolean/i.test(type)) return BOOLEAN_OPERATORS;
  if (/int|numeric|decimal|number|real|float|double|money|serial/i.test(type)) {
    return ORDERED_OPERATORS;
  }
  if (/date|time|year/i.test(type)) return ORDERED_OPERATORS;
  return TEXT_OPERATORS;
}

function filterOperatorLabel(operator: TableFilterOperator | undefined): string {
  return (
    [...TEXT_OPERATORS, ...ORDERED_OPERATORS, ...BOOLEAN_OPERATORS].find(
      (item) => item.value === operator,
    )?.label ?? '包含'
  );
}

function backendFilters(table: QueryTab['table'] | undefined): TableFilter[] {
  if (!table) return [];
  if (table.filters && table.filters.length > 0) return table.filters;
  return table.filter ? [table.filter] : [];
}

function runtimeBadge(
  runtime: SessionRuntime | null,
  connectionType: DatabaseType | null,
): { text: string; tone: string } {
  if (!runtime || runtime.status === 'idle') return { text: '无会话', tone: 'badge-warn' };
  if (runtime.status === 'opening') return { text: '打开会话…', tone: 'badge-warn' };
  if (runtime.status === 'error') return { text: '会话失败', tone: 'badge-danger' };
  return {
    text: `${connectionType ? DIALECT_LABELS[connectionType] : 'SQL'} 会话`,
    tone: 'badge-ok',
  };
}

interface WorkspaceProps {
  tabs: QueryTab[];
  activeTabId: string;
  /** 自动标题：连接/库 + 标签标题。 */
  tabLabels: Record<string, string>;
  /** `connection` 是该标签会话状态：连接点是常驻的绿（已连接）/ 琥珀（未连接）。 */
  tabStatuses: Record<
    string,
    { running: boolean; error: boolean; dirty: boolean; connection: SessionStatus }
  >;
  /** 每个标签的数据库方言，用于标签栏颜色区分。 */
  tabDialects: Record<string, DatabaseType | null>;
  run: RunState;
  explainRun: ExplainRuntime | null;
  resultView: ResultView;
  planView: PlanView;
  onResultViewChange: (view: ResultView) => void;
  onPlanViewChange: (view: PlanView) => void;
  explainMode: ExplainMode;
  onExplainModeChange: (mode: ExplainMode) => void;
  onExplain: (sql?: string, mode?: ExplainMode) => void;
  running: boolean;
  connectionType: DatabaseType | null;
  /** SQL 片段；补全弹层与直接 Tab 展开共用。 */
  snippets: SqlSnippet[];
  sessionRuntime: SessionRuntime | null;
  transaction: TransactionRuntime;
  onBeginTransaction: () => void;
  onCommitTransaction: () => void;
  onRollbackTransaction: () => void;
  theme: 'dark' | 'light';
  tableMeta: TableMeta | null;
  tableEditable: boolean;
  canEnableNoPk: boolean;
  noPkMode: boolean;
  allowPrimaryKeyEdit: boolean;
  onTogglePrimaryKeyEdit: (next: boolean) => void;
  canEnableIdentityInsert: boolean;
  allowIdentityInsert: boolean;
  onToggleIdentityInsert: (next: boolean) => void;
  editableFromRow?: number;
  onToggleNoPk: (next: boolean) => void;
  pendingEdits: number;
  committing: boolean;
  autoCommit: boolean;
  confirmCommit: boolean;
  skipConflicts: boolean;
  onToggleAutoCommit: (next: boolean) => void;
  onToggleConfirmCommit: (next: boolean) => void;
  onToggleSkipConflicts: (next: boolean) => void;
  selectedRow: number | null;
  selectedRowRange?: { start: number; end: number } | null;
  onRowRangeChange: (start: number, end: number) => void;
  canUndo: boolean;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseOtherTabs: (id: string) => void;
  onCloseTabsToRight: (id: string) => void;
  onCloseAllTabs: () => void;
  onDuplicateTab: (id: string) => void;
  onRenameTab: (id: string) => void;
  onCancelTab: (id: string) => void;
  onReconnectTab: (id: string) => void;
  onAddTab: () => void;
  onSqlChange: (value: string) => void;
  onRun: (sql?: string) => void;
  onOpenSqlFile: () => void;
  onSaveSqlFile: () => void;
  onNewSqlFile: () => void;
  onSaveSqlFileAs: () => void;
  recentSqlFiles: string[];
  onOpenRecentSqlFile: (path: string) => void;
  onFormatSql: () => void;
  /** 纯文本格式化，用于只格式化编辑器选区。 */
  formatSql: (sql: string) => string;
  /** 选区格式化结果提示。 */
  onFormatNotice: (kind: 'info' | 'error', message: string) => void;
  /** 编辑器右键「从历史插入」。 */
  onOpenHistory: () => void;
  completionGroups: CompletionGroups;
  completionEnabled: boolean;
  completionAutoTrigger: boolean;
  completionDelayMs: number;
  /** 编辑器 Tab 宽度（设置面板）。 */
  editorTabSize: number;
  shortcuts: ShortcutMap;
  onRequestCompletion: (context: CompletionContext) => Promise<CompletionCandidate[]>;
  /** 编辑器 F12「转到定义」；target 为 null 表示光标不在对象名上。 */
  onOpenDefinition: (target: DefinitionTarget | null) => void;
  onCancel: () => void;
  onReconnect: () => void;
  focusedCell: { rowIndex: number; columnIndex: number } | null;
  /** 待新增行号，用于右键「使用默认值」。 */
  insertRows?: number[];
  onSetCellNull: (rowIndex: number, columnIndex: number) => void;
  onSetCellDefault: (rowIndex: number, columnIndex: number) => void;
  onExportRange: (columns: import('@shared/ipc-contract').QueryColumn[], rows: QueryCell[][]) => void;
  onCellFocus: (rowIndex: number, columnIndex: number) => void;
  onViewCell: (rowIndex: number, columnIndex: number) => void;
  /** 多语句结果：每个网格用自己的结果集查看单元格。 */
  onViewScriptCell: (statement: RunStatement, rowIndex: number, columnIndex: number) => void;
  onTablePageChange: (page: number) => void;
  onTablePageSizeChange: (pageSize: number) => void;
  /** 表数据页不再显示 SQL 编辑器，用这个按钮重新执行当前表查询。 */
  onRefreshTable: () => void;
  onTableSortChange: (column: string, direction: 'asc' | 'desc', additive?: boolean) => void;
  onTableFilterChange: (filters: TableFilter[]) => void;
  onCellChange: (rowIndex: number, columnIndex: number, value: QueryCell) => void;
  onCellsChange: (
    changes: Array<{ rowIndex: number; columnIndex: number; value: QueryCell }>,
  ) => void;
  /** Excel / TSV 粘贴（Ctrl+V 或工具栏），可能追加待提交新增行。 */
  onPasteCells: (paste: GridPastePayload) => void;
  /** 工具栏「粘贴」：从系统剪贴板读取。 */
  onPasteClipboard: () => void;
  /** 粘贴后类型校验失败的单元格。 */
  invalidCells: Record<string, string>;
  onRowFocus: (rowIndex: number) => void;
  onAddRow: () => void;
  onDeleteRow: () => void;
  onUndo: () => void;
  onCommitEdits: () => void;
  onRollbackEdits: () => void;
  /** Agent 作业列表/详情页签内容；由 App 注入，避免 Workspace 了解 IPC 细节。 */
  agentContent?: ReactNode;
  /** 对象搜索页签内容；同样由 App 注入。 */
  objectSearchContent?: ReactNode;
  onExecuteTableDesign: (
    statements: string[],
    options?: { sqliteForeignKeysOff?: boolean },
  ) => Promise<{ ok: boolean; message: string }>;
  onTableDesignSaved: () => void;
  /** 设计页签可选的数据库（SQLite 为空）。 */
  databases: DatabaseInfo[];
  currentDatabase: string | null;
  onTableDesignDatabaseChange: (database: string) => Promise<boolean> | void;
  /** SQL 标签执行按钮旁的数据库下拉。 */
  showDatabaseSelect: boolean;
  onDatabaseChange: (database: string) => Promise<boolean> | void;
}

export function Workspace({
  tabs,
  activeTabId,
  tabLabels,
  tabStatuses,
  tabDialects,
  run,
  explainRun,
  resultView,
  planView,
  onResultViewChange,
  onPlanViewChange,
  explainMode,
  onExplainModeChange,
  onExplain,
  running,
  connectionType,
  snippets,
  sessionRuntime,
  transaction,
  onBeginTransaction,
  onCommitTransaction,
  onRollbackTransaction,
  theme,
  tableMeta,
  tableEditable,
  canEnableNoPk,
  noPkMode,
  allowPrimaryKeyEdit,
  onTogglePrimaryKeyEdit,
  canEnableIdentityInsert,
  allowIdentityInsert,
  onToggleIdentityInsert,
  editableFromRow,
  onToggleNoPk,
  pendingEdits,
  committing,
  autoCommit,
  confirmCommit,
  skipConflicts,
  onToggleAutoCommit,
  onToggleConfirmCommit,
  onToggleSkipConflicts,
  selectedRow,
  selectedRowRange,
  onRowRangeChange,
  canUndo,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onCloseAllTabs,
  onDuplicateTab,
  onRenameTab,
  onCancelTab,
  onReconnectTab,
  onAddTab,
  onSqlChange,
  onRun,
  onOpenSqlFile,
  onSaveSqlFile,
  onNewSqlFile,
  onSaveSqlFileAs,
  recentSqlFiles,
  onOpenRecentSqlFile,
  onFormatSql,
  formatSql,
  onFormatNotice,
  onOpenHistory,
  completionGroups,
  completionEnabled,
  completionAutoTrigger,
  completionDelayMs,
  editorTabSize,
  shortcuts,
  onRequestCompletion,
  onOpenDefinition,
  onCancel,
  onReconnect,
  focusedCell,
  insertRows,
  onSetCellNull,
  onSetCellDefault,
  onExportRange,
  onCellFocus,
  onViewCell,
  onViewScriptCell,
  onTablePageChange,
  onTablePageSizeChange,
  onRefreshTable,
  onTableSortChange,
  onTableFilterChange,
  onCellChange,
  onCellsChange,
  onPasteCells,
  onPasteClipboard,
  invalidCells,
  onRowFocus,
  onAddRow,
  onDeleteRow,
  onUndo,
  onCommitEdits,
  onRollbackEdits,
  agentContent,
  objectSearchContent,
  onExecuteTableDesign,
  onTableDesignSaved,
  databases,
  currentDatabase,
  onTableDesignDatabaseChange,
  showDatabaseSelect,
  onDatabaseChange,
}: WorkspaceProps) {
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? EMPTY_TAB;
  const isAgentTab = activeTab.kind === 'agent-detail';
  // 恢复中/镜像 secondary 等库不能被 USE，数据库下拉只列可选择的库。
  const selectableDatabases = databases.filter(isDatabaseSelectable);
  const currentDatabaseInfo = databases.find(
    (database) => database.name === currentDatabase,
  );
  const currentDatabaseSelectable =
    !currentDatabaseInfo || isDatabaseSelectable(currentDatabaseInfo);
  const isTableDesignTab = activeTab.kind === 'table-design';
  const isObjectSearchTab = activeTab.kind === 'object-search';
  const isSqlTab = !activeTab.kind && !activeTab.table;
  const transactionActive = transaction.state === 'active';
  const ready = sessionRuntime?.status === 'ready';
  const badge = runtimeBadge(sessionRuntime, connectionType);
  const sessionMessage = sessionRuntime?.message ?? null;
  const editable = Boolean(activeTab.table && tableEditable && !running);
  const tableReason = activeTab.table
    ? tableMeta
      ? tableMeta.editable
        ? null
        : (tableMeta.reason ?? null)
      : '正在读取表结构…'
    : null;
  const lockedByEdits = pendingEdits > 0;
  const scriptStatements =
    run.statements && run.statements.length > 0 ? run.statements : null;
  const showPlan = isSqlTab && resultView === 'plan';
  const explainStatements = explainRun?.result?.statements ?? [];
  const explainSuccessCount = explainStatements.filter(
    (statement) => statement.ok,
  ).length;
  const scriptErrorCount =
    scriptStatements?.filter((statement) => Boolean(statement.error)).length ?? 0;
  const scriptSuccessCount = scriptStatements
    ? scriptStatements.length - scriptErrorCount
    : 0;
  const [filterDraft, setFilterDraft] = useState<{
    column: string;
    operator: TableFilterOperator;
    value: string;
  }>({ column: '', operator: 'contains', value: '' });
  /** 编辑器当前选区；执行/格式化按钮据此决定只处理选中内容。 */
  const [selectedSql, setSelectedSql] = useState('');
  /** 工具栏「格式化」请求序号；由编辑器按当前选区/全文处理。 */
  const [formatRequestToken, setFormatRequestToken] = useState(0);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tabId: string } | null>(
    null,
  );
  const [planMenu, setPlanMenu] = useState<{ x: number; y: number } | null>(null);
  /** 编辑器占分栏的比例（0～1）；拖动分隔条时更新。 */
  const [editorRatio, setEditorRatio] = useState(readEditorRatio);
  /** 按标签记录结果面板是否被 Ctrl+R 关闭。 */
  const [closedResults, setClosedResults] = useState<Record<string, boolean>>({});
  /** 多语句结果：按「标签 id + 语句序号」记录拖动后的网格高度。 */
  const [scriptResultHeights, setScriptResultHeights] = useState<Record<string, number>>(
    {},
  );
  const splitAreaRef = useRef<HTMLDivElement | null>(null);
  const resizingRef = useRef(false);
  const scriptResizingRef = useRef<{
    mode: 'top' | 'bottom';
    /** 结果序号；第一条结果的上沿通过调整编辑器/结果分栏实现。 */
    index: number;
    key: string;
    /** 拖动上沿时同时调整的上一结果键；下沿或第一条结果上沿时为 null。 */
    prevKey: string | null;
    startY: number;
    startHeight: number;
    startPrevHeight?: number;
    /** 第一条结果上沿拖动时，起始的编辑器比例与分栏容器高度。 */
    startRatio?: number;
    areaHeight?: number;
  } | null>(null);
  /** 第一条结果上沿拖动前的分栏比例，双击复位时恢复；按标签记录。 */
  const scriptTopBaselineRef = useRef<Record<string, number>>({});
  /** 记录上次执行的 executedAt，用于执行新查询时自动重新展开结果。 */
  const lastExecutionRef = useRef<{ tabId: string; executedAt: number | null }>({
    tabId: '',
    executedAt: null,
  });
  const resultsClosed = isSqlTab && closedResults[activeTab.id] === true;
  const activeSorts =
    activeTab.table?.sorts ?? (activeTab.table?.sort ? [activeTab.table.sort] : []);
  const primarySort = activeSorts[0];
  const activeFilters = backendFilters(activeTab.table);
  const draftColumn = run.columns.find((column) => column.name === filterDraft.column);
  const draftOperators = filterOperators(draftColumn?.declaredType);
  const draftNeedsValue =
    filterDraft.operator !== 'isNull' && filterDraft.operator !== 'isNotNull';
  const draftBoolean = /bit|bool|boolean/i.test(draftColumn?.declaredType ?? '');
  const draftDate = /date|time|year/i.test(draftColumn?.declaredType ?? '');
  const draftNumber = /int|numeric|decimal|number|real|float|double|money|serial/i.test(
    draftColumn?.declaredType ?? '',
  );

  useEffect(() => {
    setFilterDraft({ column: '', operator: 'contains', value: '' });
    setSelectedSql('');
  }, [activeTab.id]);

  // 拖动分隔条后记住编辑器高度，下次打开沿用。
  useEffect(() => {
    try {
      window.localStorage.setItem(EDITOR_RATIO_KEY, String(editorRatio));
    } catch {
      // 存不下也不影响本次拖动。
    }
  }, [editorRatio]);

  // 快捷键默认 Ctrl+R：显示 / 隐藏当前 SQL 标签的结果面板。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchesShortcut(event, shortcuts.toggleResults || 'Ctrl+R')) return;
      if (event.defaultPrevented) return;
      if (document.querySelector('.modal-backdrop')) return;
      if (!isSqlTab) return;
      event.preventDefault();
      event.stopPropagation();
      setClosedResults((current) => ({
        ...current,
        [activeTab.id]: !current[activeTab.id],
      }));
    };
    // 捕获阶段监听：结果网格内部可能拦截按键，不能依赖冒泡。
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeTab.id, isSqlTab, shortcuts.toggleResults]);

  // 同一标签执行了新查询时自动展开结果；切换标签不改变其他标签的隐藏状态。
  useEffect(() => {
    const previous = lastExecutionRef.current;
    lastExecutionRef.current = { tabId: activeTab.id, executedAt: run.executedAt };
    if (previous.tabId !== activeTab.id) return;
    if (run.executedAt === null || run.executedAt === previous.executedAt) return;
    setClosedResults((current) =>
      current[activeTab.id] ? { ...current, [activeTab.id]: false } : current,
    );
    // 重新执行后结果集可能变化，清掉该标签拖过的网格高度，回到按行数自适应。
    setScriptResultHeights((current) => {
      const prefix = `${activeTab.id}:`;
      const keys = Object.keys(current).filter((key) => key.startsWith(prefix));
      if (keys.length === 0) return current;
      const next = { ...current };
      for (const key of keys) delete next[key];
      return next;
    });
    delete scriptTopBaselineRef.current[`${activeTab.id}:0`];
  }, [activeTab.id, run.executedAt]);

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // 用户手动调过分栏后，第一条结果上沿拖动前记住的旧比例不再有意义。
    scriptTopBaselineRef.current = {};
    event.currentTarget.setPointerCapture(event.pointerId);
    resizingRef.current = true;
    document.body.classList.add('is-resizing-panes');
  };

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizingRef.current) return;
    const area = splitAreaRef.current;
    if (!area) return;
    const rect = area.getBoundingClientRect();
    if (rect.height <= 0) return;
    setEditorRatio(clampEditorRatio((event.clientY - rect.top) / rect.height, rect.height));
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizingRef.current) return;
    resizingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.classList.remove('is-resizing-panes');
  };

  const resetResize = () => setEditorRatio(DEFAULT_EDITOR_RATIO);

  /** 多语句结果的网格高度：用户拖动过就用记住的值，否则按行数自适应。 */
  const scriptResultHeight = (statement: RunStatement, index: number) =>
    scriptResultHeights[`${activeTab.id}:${index}`] ??
    scriptGridHeight(statement.rows.length);

  /** 有结果网格的语句才能拖动改高（错误/非查询块按内容高度）。 */
  const isResizableScriptResult = (index: number) => {
    const statement = index >= 0 ? scriptStatements?.[index] : undefined;
    return Boolean(
      statement &&
        !statement.error &&
        statement.statementType === 'select' &&
        statement.columns.length > 0,
    );
  };

  const beginScriptResultResize = (
    index: number,
    mode: 'top' | 'bottom',
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0) return;
    const statement = index >= 0 ? scriptStatements?.[index] : undefined;
    if (!statement) return;
    const prevStatement =
      mode === 'top' && index > 0 ? scriptStatements?.[index - 1] : undefined;
    if (
      mode === 'top' &&
      index > 0 &&
      (!prevStatement || !isResizableScriptResult(index - 1))
    ) {
      return;
    }
    let startRatio: number | undefined;
    let areaHeight: number | undefined;
    if (mode === 'top' && index === 0) {
      // 第一条结果上方没有其他结果：上沿向上拖动时压缩编辑器、放大结果区，
      // 下方的结果区内容整体上移，因此这条边界也能跟随鼠标。
      areaHeight = splitAreaRef.current?.getBoundingClientRect().height ?? 0;
      if (areaHeight <= 0) return;
      startRatio = editorRatio;
      const baselineKey = `${activeTab.id}:0`;
      if (!(baselineKey in scriptTopBaselineRef.current)) {
        scriptTopBaselineRef.current[baselineKey] = editorRatio;
      }
    }
    event.preventDefault();
    scriptResizingRef.current = {
      mode,
      index,
      key: `${activeTab.id}:${index}`,
      prevKey:
        mode === 'top' && index > 0 ? `${activeTab.id}:${index - 1}` : null,
      startY: event.clientY,
      startHeight: scriptResultHeight(statement, index),
      startPrevHeight:
        mode === 'top' && prevStatement
          ? scriptResultHeight(prevStatement, index - 1)
          : undefined,
      startRatio,
      areaHeight,
    };
    document.body.classList.add('is-resizing-rows');
  };

  // 拖动结果框手柄：用 window 级指针监听，不依赖 pointer capture。
  // 网格内部/卡片重渲染都不会中断拖动；未按下手柄时这两个监听不做任何事。
  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = scriptResizingRef.current;
      if (!drag) return;
      const delta = event.clientY - drag.startY;
      let height: number;
      let prevHeight: number | undefined;
      if (drag.mode === 'top' && drag.index === 0) {
        const area = drag.areaHeight ?? 0;
        if (area <= 0 || drag.startRatio === undefined) return;
        // 上沿向上拖（d > 0）= 结果变高、编辑器比例变小；两条边界都做钳制。
        const minRatio = clampEditorRatio(0, area);
        const maxRatio = clampEditorRatio(1, area);
        const minD = Math.max(
          MIN_SCRIPT_RESULT_HEIGHT - drag.startHeight,
          (drag.startRatio - maxRatio) * area,
        );
        const maxD = Math.min(
          MAX_SCRIPT_RESULT_HEIGHT - drag.startHeight,
          (drag.startRatio - minRatio) * area,
        );
        if (minD > maxD) return;
        const d = Math.max(minD, Math.min(maxD, drag.startY - event.clientY));
        height = clampScriptResultHeight(drag.startHeight + d);
        const ratio = clampEditorRatio(drag.startRatio - d / area, area);
        setEditorRatio(ratio);
        setScriptResultHeights((current) =>
          current[drag.key] === height ? current : { ...current, [drag.key]: height },
        );
        return;
      }
      if (
        drag.mode === 'top' &&
        drag.prevKey !== null &&
        drag.startPrevHeight !== undefined
      ) {
        // 拖动上沿：鼠标上移（delta < 0）时当前结果变高、上方结果变矮，
        // 两者高度互补，当前结果的下沿保持不动。
        height = clampScriptResultHeight(drag.startHeight - delta);
        let applied = drag.startHeight - height;
        prevHeight = clampScriptResultHeight(drag.startPrevHeight + applied);
        applied = prevHeight - drag.startPrevHeight;
        height = clampScriptResultHeight(drag.startHeight - applied);
      } else {
        height = clampScriptResultHeight(drag.startHeight + delta);
      }
      setScriptResultHeights((current) => {
        if (
          current[drag.key] === height &&
          (drag.prevKey === null || current[drag.prevKey] === prevHeight)
        ) {
          return current;
        }
        const next = { ...current };
        next[drag.key] = height;
        if (drag.prevKey !== null && prevHeight !== undefined) {
          next[drag.prevKey] = prevHeight;
        }
        return next;
      });
    };
    const onEnd = () => {
      if (!scriptResizingRef.current) return;
      scriptResizingRef.current = null;
      document.body.classList.remove('is-resizing-rows');
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      document.body.classList.remove('is-resizing-rows');
    };
  }, []);

  /** 双击恢复这些结果集按行数计算的自适应高度。 */
  const resetScriptResultHeights = (...indexes: number[]) => {
    setScriptResultHeights((current) => {
      const keys = indexes.map((index) => `${activeTab.id}:${index}`);
      if (!keys.some((key) => key in current)) return current;
      const next = { ...current };
      for (const key of keys) delete next[key];
      return next;
    });
  };

  /** 双击上沿：恢复当前/上方结果的高度；第一条结果同时恢复拖动前的分栏比例。 */
  const resetScriptResultTop = (index: number) => {
    resetScriptResultHeights(...(index > 0 ? [index, index - 1] : [index]));
    if (index !== 0) return;
    const baselineKey = `${activeTab.id}:0`;
    const baseline = scriptTopBaselineRef.current[baselineKey];
    if (baseline === undefined) return;
    delete scriptTopBaselineRef.current[baselineKey];
    setEditorRatio(baseline);
  };

  const addFilter = () => {
    if (!filterDraft.column) return;
    const operator = filterDraft.operator;
    const needsValue = operator !== 'isNull' && operator !== 'isNotNull';
    if (needsValue && filterDraft.value === '') return;
    onTableFilterChange([
      ...activeFilters,
      {
        column: filterDraft.column,
        operator,
        value: needsValue ? filterDraft.value : '',
      },
    ]);
    setFilterDraft((current) => ({ ...current, value: '' }));
  };
  const tlsFallback =
    sessionRuntime?.status === 'ready' && sessionMessage !== null && /TLS|回退/.test(sessionMessage);
  const menuTab = tabMenu ? tabs.find((tab) => tab.id === tabMenu.tabId) ?? null : null;
  const menuStatus = menuTab ? tabStatuses[menuTab.id] : null;
  const menuIndex = menuTab ? tabs.findIndex((tab) => tab.id === menuTab.id) : -1;

  if (tabs.length === 0) {
    return (
      <section className="workspace">
        <div className="tabbar" role="tablist" aria-label="查询标签页">
          <button type="button" className="tab-add" title="新建查询" onClick={() => onAddTab()}>
            <Icon name="plus" size={14} />
          </button>
        </div>
        <div className="workspace-empty">
          <p>没有打开的标签</p>
          <button type="button" className="btn btn-primary" onClick={() => onAddTab()}>
            新建查询
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="workspace">
      <div className="tabbar" role="tablist" aria-label="查询标签页">
        {tabs.map((tab) => {
          const status = tabStatuses[tab.id];
          const dialect = tabDialects[tab.id];
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={tab.id === activeTabId}
              tabIndex={0}
              className={`tab ${tab.id === activeTabId ? 'is-active' : ''} ${
                dialect ? `tab-dialect-${dialect}` : ''
              }`}
              onClick={() => onSelectTab(tab.id)}
              onContextMenu={(event) => {
                event.preventDefault();
                // 菜单挂载后会监听 window 的 contextmenu 做关闭；不拦住冒泡会被自己立即关掉。
                event.stopPropagation();
                setTabMenu({ x: event.clientX, y: event.clientY, tabId: tab.id });
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelectTab(tab.id);
                }
              }}
            >
              {status?.running ? (
                <span className="tab-state is-running" title="查询运行中" />
              ) : status?.error ? (
                <span className="tab-state is-error" title="标签会话失败" />
              ) : (
                <span
                  className={`tab-state ${
                    status?.connection === 'ready'
                      ? 'is-connected'
                      : status?.connection === 'opening'
                        ? 'is-opening'
                        : 'is-disconnected'
                  }`}
                  title={
                    status?.connection === 'ready'
                      ? '会话已连接'
                      : status?.connection === 'opening'
                        ? '正在打开会话…'
                        : '未连接'
                  }
                />
              )}
              <span>{tabLabels[tab.id] ?? tab.title}</span>
              <button
                type="button"
                className={`tab-close ${status?.dirty ? 'is-dirty' : ''}`}
                aria-label={`关闭 ${tabLabels[tab.id] ?? tab.title}${
                  status?.dirty ? '（有未保存的 SQL）' : ''
                }`}
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseTab(tab.id);
                }}
              >
                {status?.dirty && (
                  <span className="tab-close-dot" title="有未保存的 SQL 或未提交修改" />
                )}
                <Icon name="close" size={12} className="tab-close-icon" />
              </button>
            </div>
          );
        })}

        <button type="button" className="tab-add" title="新建查询" onClick={() => onAddTab()}>
          <Icon name="plus" size={14} />
        </button>
      </div>

      {tabMenu && menuTab && (
        <ContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          onClose={() => setTabMenu(null)}
          items={[
            {
              label: '关闭',
              onSelect: () => onCloseTab(menuTab.id),
            },
            {
              label: '关闭其他',
              disabled: tabs.length <= 1,
              onSelect: () => onCloseOtherTabs(menuTab.id),
            },
            {
              label: '关闭右侧',
              disabled: menuIndex < 0 || menuIndex >= tabs.length - 1,
              onSelect: () => onCloseTabsToRight(menuTab.id),
            },
            {
              label: '全部关闭',
              danger: true,
              onSelect: () => onCloseAllTabs(),
            },
            {
              label: '复制标签',
              disabled: Boolean(menuTab.kind || menuTab.table),
              onSelect: () => onDuplicateTab(menuTab.id),
            },
            {
              label: '重命名',
              onSelect: () => onRenameTab(menuTab.id),
            },
            ...(menuStatus?.running
              ? [
                  {
                    label: '取消查询',
                    danger: true,
                    onSelect: () => onCancelTab(menuTab.id),
                  },
                ]
              : []),
            // 标签不再随应用启动自动建连，这里提供显式「连接 / 重连」入口。
            ...(!menuTab.kind && menuTab.connectionId
              ? menuStatus?.connection === 'ready'
                ? []
                : menuStatus?.connection === 'error'
                  ? [
                      {
                        label: '重连',
                        onSelect: () => onReconnectTab(menuTab.id),
                      },
                    ]
                  : menuStatus?.connection === 'opening'
                    ? [
                        {
                          label: '连接中…',
                          disabled: true,
                          onSelect: () => undefined,
                        },
                      ]
                    : [
                        {
                          label: '连接',
                          onSelect: () => onReconnectTab(menuTab.id),
                        },
                      ]
              : []),
          ]}
        />
      )}

      {sessionRuntime?.status === 'error' && (
        <div className="session-alert session-alert-error" role="alert">
          <span className="session-alert-text">
            {sessionMessage ?? '会话已断开，请重新连接。'}
          </span>
          <button type="button" className="btn" onClick={onReconnect}>
            <Icon name="refresh" size={13} />
            重连
          </button>
        </div>
      )}

      {tlsFallback && (
        <div className="session-alert session-alert-warn" role="status">
          <span className="session-alert-text">{sessionMessage}</span>
        </div>
      )}

      {sessionRuntime?.readonly && (
        <div className="session-alert session-alert-warn" role="status">
          <span className="session-alert-text">
            当前为只读模式：数据库文件被占用或不可写，写入操作会被拒绝。
          </span>
        </div>
      )}

      {activeTab.table && canEnableNoPk && (
        <div
          className={
            noPkMode ? 'session-alert session-alert-error' : 'session-alert session-alert-warn'
          }
          role="status"
        >
          <span className="session-alert-text">
            {noPkMode
              ? '高风险模式：无主键表只允许新增行；已有行保持只读，无法更新或删除。'
              : '该表没有主键，无法安全定位已有行，默认只读。'}
          </span>
          <button type="button" className="btn" onClick={() => onToggleNoPk(!noPkMode)}>
            {noPkMode ? '关闭高风险模式' : '允许新增行（高风险）'}
          </button>
        </div>
      )}

      {activeTab.table && tableMeta && !tableMeta.editable && !canEnableNoPk && tableReason && (
        <div className="session-alert session-alert-warn" role="status">
          <span className="session-alert-text">
            表数据只读：{tableReason}。可继续查询与导出，但不会写回数据库。
          </span>
        </div>
      )}

      {isAgentTab ? (
        <div className="agent-tab-pane">{agentContent}</div>
      ) : isObjectSearchTab ? (
        <div className="object-search-pane">{objectSearchContent}</div>
      ) : isTableDesignTab ? (
        <div className="table-design-pane">
          {activeTab.tableDesign &&
          (activeTab.tableDesign.mode === 'create' || activeTab.tableDesign.detail) ? (
            <TableDesignTab
              key={activeTab.id}
              dialect={connectionType ?? 'sqlite'}
              mode={activeTab.tableDesign.mode}
              initialName={activeTab.tableDesign.name}
              initialSchema={activeTab.tableDesign.schema}
              detail={activeTab.tableDesign.detail}
              sessionReady={ready}
              databases={databases}
              currentDatabase={currentDatabase}
              onDatabaseChange={onTableDesignDatabaseChange}
              onExecute={onExecuteTableDesign}
              onSaved={onTableDesignSaved}
              onCancel={() => onCloseTab(activeTab.id)}
            />
          ) : (
            <div className="tree-empty">正在读取表结构…</div>
          )}
        </div>
      ) : (
        <div className="split-area" ref={splitAreaRef}>
      {!activeTab.table && (
      <div
        className="editor-pane"
        style={
          resultsClosed
            ? { flex: '1 1 auto' }
            : { flexBasis: `${(editorRatio * 100).toFixed(2)}%` }
        }
      >
        <div className="pane-toolbar">
          {/* 执行与取消共用同一个按钮：执行中显示「取消」，查询结束（或取消完成）后回到「执行」。 */}
          <button
            type="button"
            className={running ? 'btn btn-danger' : 'btn btn-run'}
            onClick={() =>
              running ? onCancel() : onRun(selectedSql.trim() ? selectedSql : undefined)
            }
            disabled={!running && !ready && !connectionType}
            title={
              running
                ? '取消当前查询（F5）'
                : ready
                  ? '执行 SQL（F5 / Ctrl+Enter）'
                  : connectionType
                    ? '连接并执行 SQL（F5 / Ctrl+Enter）'
                    : '先连接数据库'
            }
          >
            <Icon name={running ? 'stop' : 'play'} size={running ? 13 : 14} />
            {running ? '取消' : '执行'}
          </button>
          <button
            type="button"
            className="btn btn-plan"
            onClick={(event) => {
              // 菜单挂载后会监听 window click；拦住冒泡避免同一次点击立即关闭。
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              setPlanMenu({ x: rect.left, y: rect.bottom + 4 });
            }}
            disabled={running || (!ready && !connectionType)}
            title="查看执行计划（估计 / 实际；Ctrl+Shift+E 使用上次模式）"
          >
            <PlanIcon size={13} />
            执行计划
            <span className={`plan-mode-chip ${explainMode === 'actual' ? 'is-actual' : ''}`}>
              {explainMode === 'actual' ? '实际' : '估计'}
            </span>
          </button>
          {planMenu && (
            <ContextMenu
              x={planMenu.x}
              y={planMenu.y}
              onClose={() => setPlanMenu(null)}
              items={[
                {
                  label: '估计执行计划（不执行）',
                  onSelect: () => {
                    setPlanMenu(null);
                    onExplainModeChange('estimated');
                    onExplain(
                      selectedSql.trim() ? selectedSql : undefined,
                      'estimated',
                    );
                  },
                },
                {
                  label:
                    connectionType === 'sqlite'
                      ? '实际执行计划（SQLite 不支持）'
                      : '实际执行计划（会执行 SELECT）',
                  danger: true,
                  disabled: connectionType === 'sqlite',
                  onSelect: () => {
                    setPlanMenu(null);
                    onExplainModeChange('actual');
                    onExplain(
                      selectedSql.trim() ? selectedSql : undefined,
                      'actual',
                    );
                  },
                },
              ]}
            />
          )}
          {showDatabaseSelect && (
            <label className="db-select-inline" title="切换当前标签的数据库">
              <select
                aria-label="当前数据库"
                value={currentDatabase ?? ''}
                disabled={!ready || !currentDatabaseSelectable}
                onChange={(event) => void onDatabaseChange(event.target.value)}
              >
                {!currentDatabase && <option value="">（未选择数据库）</option>}
                {/* 服务器/连接配置给出的当前库即使不在列表里也要能显示，避免下拉回落到占位项。 */}
                {currentDatabase &&
                  !selectableDatabases.some(
                    (database) => database.name === currentDatabase,
                  ) && (
                    <option
                      value={currentDatabase}
                      disabled={Boolean(currentDatabaseInfo)}
                    >
                      {currentDatabase}
                      {currentDatabaseInfo ? '（不可访问）' : ''}
                    </option>
                  )}
                {selectableDatabases.map((database) => (
                  <option key={database.name} value={database.name}>
                    {database.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            className="btn"
            onClick={onNewSqlFile}
            title="新建查询"
          >
            新建查询
          </button>
          <button
            type="button"
            className="btn"
            onClick={onOpenSqlFile}
            title="打开 SQL 文件"
          >
            打开 SQL
          </button>
          <button
            type="button"
            className="btn"
            onClick={onSaveSqlFile}
            title="保存 SQL 文件（Ctrl+S）"
          >
            保存 SQL
          </button>
          <button
            type="button"
            className="btn"
            onClick={onSaveSqlFileAs}
            title="另存为 SQL 文件"
          >
            另存为
          </button>
          {recentSqlFiles.length > 0 && (
            <select
              className="db-select-inline"
              aria-label="最近打开的 SQL 文件"
              value=""
              onChange={(event) => {
                if (event.target.value) onOpenRecentSqlFile(event.target.value);
              }}
            >
              <option value="">最近文件…</option>
              {recentSqlFiles.map((path) => (
                <option key={path} value={path}>
                  {path.split(/[\\/]/).pop() || path}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => setFormatRequestToken((token) => token + 1)}
            title="格式化 SQL（有选区只格式化选区；Shift+Alt+F）"
          >
            格式化
          </button>
          {isSqlTab && (
            <>
              <span
                className={`badge ${transactionActive ? 'badge-warn' : 'badge-ok'}`}
                title={
                  transactionActive && transaction.startedAt
                    ? `事务开始于 ${new Date(transaction.startedAt).toLocaleTimeString()}`
                    : undefined
                }
              >
                {transactionActive ? `事务中 · ${transaction.statements} 条` : '无事务'}
              </span>
              {transactionActive ? (
                <>
                  <button
                    type="button"
                    className="btn"
                    disabled={running}
                    onClick={onCommitTransaction}
                    title="提交当前事务"
                  >
                    提交
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={running}
                    onClick={onRollbackTransaction}
                    title="回滚当前事务"
                  >
                    回滚
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn"
                  disabled={running || !ready}
                  onClick={onBeginTransaction}
                  title="开始事务"
                >
                  开始事务
                </button>
              )}
            </>
          )}
          <span className="chip">{connectionType ? DIALECT_LABELS[connectionType] : 'SQL'}</span>
          <span className="spacer" />
          <span className={`badge ${badge.tone}`}>{badge.text}</span>
        </div>

        <SqlEditor
          editorId={activeTab.id}
          value={activeTab.sql}
          onChange={onSqlChange}
          onRun={onRun}
          onExplain={onExplain}
          onSelectionChange={setSelectedSql}
          running={running}
          onCancel={onCancel}
          onSave={onSaveSqlFile}
          onFormat={onFormatSql}
          formatSql={formatSql}
          onFormatNotice={onFormatNotice}
          formatRequest={formatRequestToken === 0 ? null : { token: formatRequestToken }}
          onOpenHistory={onOpenHistory}
          completionGroups={completionGroups}
          completionEnabled={completionEnabled}
          completionAutoTrigger={completionAutoTrigger}
          completionDelayMs={completionDelayMs}
          editorTabSize={editorTabSize}
          shortcuts={shortcuts}
          onRequestCompletion={onRequestCompletion}
          onOpenDefinition={onOpenDefinition}
          dialect={connectionType}
          snippets={snippets}
        />
      </div>
      )}

      {!activeTab.table && !resultsClosed && (
        <div
          className="pane-splitter"
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整编辑器与查询结果的高度"
          title="拖动调整编辑器与查询结果的高度；双击恢复默认"
          onPointerDown={beginResize}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
          onLostPointerCapture={endResize}
          onDoubleClick={resetResize}
        />
      )}

      {!resultsClosed && (
      <div className="result-pane">
        <div className="pane-toolbar result-pane-toolbar">
          {isSqlTab ? (
            <div className="result-view-tabs" role="tablist" aria-label="结果视图">
              <button
                type="button"
                role="tab"
                aria-selected={!showPlan}
                className={`result-view-tab ${!showPlan ? 'is-active' : ''}`}
                onClick={() => onResultViewChange('results')}
              >
                结果
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={showPlan}
                className={`result-view-tab ${showPlan ? 'is-active' : ''}`}
                onClick={() => onResultViewChange('plan')}
              >
                执行计划
              </button>
            </div>
          ) : (
            <strong>{activeTab.table ? '表数据' : '结果'}</strong>
          )}
          {showPlan ? (
            explainRun?.status === 'running' ? (
              <span className="pane-hint result-running-hint">
                <span className="result-running-spinner is-inline" aria-hidden="true" />
                正在分析执行计划…
              </span>
            ) : explainRun?.error ? (
              <span className="badge badge-danger">执行计划失败</span>
            ) : explainRun?.result ? (
              <span className="pane-hint">
                {explainStatements.length} / {explainRun.result.total} 条 · 成功{' '}
                {explainSuccessCount}
                {explainStatements.length - explainSuccessCount > 0
                  ? ` · 失败 ${explainStatements.length - explainSuccessCount}`
                  : ''}{' '}
                · {explainRun.result.elapsedMs} ms
              </span>
            ) : (
              <span className="pane-hint">尚未生成执行计划</span>
            )
          ) : running ? (
            <span className="pane-hint result-running-hint">
              <span className="result-running-spinner is-inline" aria-hidden="true" />
              执行中…
            </span>
          ) : scriptStatements ? (
            <span className="pane-hint">
              {scriptStatements.length} / {run.scriptTotal ?? scriptStatements.length} 条 · 成功{' '}
              {scriptSuccessCount}
              {scriptErrorCount > 0 ? ` · 失败 ${scriptErrorCount}` : ''} ·{' '}
              {scriptStatements.reduce((total, statement) => total + statement.elapsedMs, 0)} ms
            </span>
          ) : run.error ? (
            <span className="badge badge-danger">执行失败</span>
          ) : run.statementType === 'change' ? (
            <span className="pane-hint">
              执行成功 · {run.changes ?? 0} 行受影响 · {run.elapsedMs} ms
            </span>
          ) : run.executedAt ? (
            <span className="pane-hint">
              {run.rowCount} 行 · {run.elapsedMs} ms
            </span>
          ) : (
            <span className="pane-hint">尚未执行</span>
          )}
        </div>

        {showPlan && (
          <ExplainPlanView
            runtime={explainRun}
            view={planView}
            onViewChange={onPlanViewChange}
            onExplain={(sql) => onExplain(sql)}
            theme={theme}
          />
        )}

        {!showPlan && activeTab.table && (
          <div className="table-pager" data-table-sql={activeTab.sql}>
            <span className="pane-hint">表 {activeTab.table.name}</span>
            <button
              type="button"
              className="btn"
              disabled={running || lockedByEdits}
              title={lockedByEdits ? '先提交或回滚当前修改' : '重新执行当前表查询'}
              onClick={onRefreshTable}
            >
              刷新
            </button>
            <button
              type="button"
              className="btn"
              disabled={running || lockedByEdits || activeTab.table.page === 0}
              title={lockedByEdits ? '先提交或回滚当前修改' : '上一页'}
              onClick={() => onTablePageChange(activeTab.table!.page - 1)}
            >
              上一页
            </button>
            <span className="pane-hint">第 {activeTab.table.page + 1} 页</span>
            <button
              type="button"
              className="btn"
              disabled={
                running || lockedByEdits || run.rowCount < activeTab.table.pageSize
              }
              title={lockedByEdits ? '先提交或回滚当前修改' : '下一页'}
              onClick={() => onTablePageChange(activeTab.table!.page + 1)}
            >
              下一页
            </button>
            <span className="pane-hint">每页</span>
            <select
              className="page-size"
              value={activeTab.table.pageSize}
              disabled={running || lockedByEdits}
              aria-label="每页行数"
              onChange={(event) => onTablePageSizeChange(Number(event.target.value))}
            >
              {[50, 200, 500, 1000].map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>

            <span className="pane-hint">排序</span>
            <select
              className="page-size"
              aria-label="排序字段"
              value={primarySort?.column ?? ''}
              disabled={running || lockedByEdits || run.columns.length === 0}
              onChange={(event) =>
                onTableSortChange(
                  event.target.value,
                  primarySort?.direction ?? 'asc',
                )
              }
            >
              <option value="">不排序</option>
              {run.columns.map((column) => (
                <option key={column.name} value={column.name}>
                  {column.name}
                </option>
              ))}
            </select>

            {primarySort && (
              <button
                type="button"
                className="btn"
                disabled={running || lockedByEdits}
                onClick={() =>
                  onTableSortChange(
                    primarySort.column,
                    primarySort.direction === 'asc' ? 'desc' : 'asc',
                  )
                }
              >
                {primarySort.direction === 'asc' ? '升序' : '降序'}
              </button>
            )}
            {activeSorts.map((item, index) => (
              <span key={`sort-${item.column}`} className="badge badge-ok">
                {index + 1}. {item.column} {item.direction === 'asc' ? '↑' : '↓'}
              </span>
            ))}
            {activeSorts.length > 1 && (
              <span className="pane-hint">Shift+点击列头追加排序</span>
            )}
            {activeSorts.length > 0 && (
              <button
                type="button"
                className="btn"
                disabled={running || lockedByEdits}
                onClick={() => onTableSortChange('', 'asc')}
              >
                清除排序
              </button>
            )}

            <span className="pane-hint">过滤</span>
            <select
              className="page-size"
              aria-label="过滤列"
              value={filterDraft.column}
              disabled={running || lockedByEdits || run.columns.length === 0}
              onChange={(event) => {
                const column = event.target.value;
                const declaredType = run.columns.find((item) => item.name === column)
                  ?.declaredType;
                const operators = filterOperators(declaredType);
                setFilterDraft({
                  column,
                  operator: operators[0]?.value ?? 'contains',
                  value: '',
                });
              }}
            >
              <option value="">选择列</option>
              {run.columns.map((column) => (
                <option key={column.name} value={column.name}>
                  {column.name}
                </option>
              ))}
            </select>
            {filterDraft.column && (
              <select
                className="page-size"
                aria-label="过滤操作符"
                value={filterDraft.operator}
                disabled={running || lockedByEdits}
                onChange={(event) =>
                  setFilterDraft((current) => ({
                    ...current,
                    operator: event.target.value as TableFilterOperator,
                  }))
                }
              >
                {draftOperators.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            )}
            {filterDraft.column && draftNeedsValue && (
              draftBoolean ? (
                <select
                  className="page-size"
                  aria-label="过滤值"
                  value={filterDraft.value}
                  disabled={running || lockedByEdits}
                  onChange={(event) =>
                    setFilterDraft((current) => ({ ...current, value: event.target.value }))
                  }
                >
                  <option value="">选择</option>
                  <option value="1">true / 1</option>
                  <option value="0">false / 0</option>
                </select>
              ) : (
                <input
                  className="table-filter-input"
                  type={draftDate ? 'date' : draftNumber ? 'number' : 'text'}
                  aria-label="过滤值"
                  placeholder={draftDate ? '日期' : draftNumber ? '数值' : '包含内容'}
                  value={filterDraft.value}
                  disabled={running || lockedByEdits}
                  onChange={(event) =>
                    setFilterDraft((current) => ({ ...current, value: event.target.value }))
                  }
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      addFilter();
                    }
                  }}
                />
              )
            )}
            <button
              type="button"
              className="btn"
              disabled={
                !filterDraft.column ||
                running ||
                lockedByEdits ||
                (draftNeedsValue && filterDraft.value === '')
              }
              title="添加条件（多个条件之间是 AND）"
              onClick={addFilter}
            >
              添加条件
            </button>
            {activeFilters.map((item, index) => (
              <span
                key={`filter-${item.column}-${index}`}
                className="badge badge-ok"
                title={`${item.column} ${filterOperatorLabel(item.operator)} ${item.value}`}
              >
                {item.column} {filterOperatorLabel(item.operator)}
                {item.value ? ` ${item.value}` : ''}
                <button
                  type="button"
                  className="tab-close"
                  aria-label="移除条件"
                  disabled={running || lockedByEdits}
                  onClick={() =>
                    onTableFilterChange(
                      activeFilters.filter((_filter, filterIndex) => filterIndex !== index),
                    )
                  }
                >
                  <Icon name="close" size={10} />
                </button>
              </span>
            ))}
            {activeFilters.length > 0 && (
              <button
                type="button"
                className="btn"
                disabled={running || lockedByEdits}
                onClick={() => onTableFilterChange([])}
              >
                清除
              </button>
            )}

            <span className="spacer" />
            {editable && (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={running}
                  title="在结果末尾追加一行，提交时执行 INSERT"
                  onClick={onAddRow}
                >
                  新增行
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={running}
                  title="从 Excel / 剪贴板批量追加多行多列；在行尾新增待提交行，类型不匹配的单元格标红。按位置粘贴请用网格内 Ctrl+V"
                  onClick={onPasteClipboard}
                >
                  从 Excel 粘贴
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={running || !canUndo}
                  title="撤销最近一步本地编辑"
                  onClick={onUndo}
                >
                  撤销
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={
                    running ||
                    (selectedRow === null &&
                      (!selectedRowRange || selectedRowRange.end < selectedRowRange.start))
                  }
                  title={
                    selectedRowRange && selectedRowRange.end > selectedRowRange.start
                      ? `删除选中的 ${selectedRowRange.end - selectedRowRange.start + 1} 行，提交时执行 DELETE`
                      : selectedRow === null
                        ? '先点击要删除的行，或拖拽/Shift 选择多行'
                        : '删除当前选中行，提交时执行 DELETE'
                  }
                  onClick={onDeleteRow}
                >
                  删除选中行
                </button>
                <span className="pane-hint">
                  {allowPrimaryKeyEdit
                    ? '双击单元格编辑；主键修改会在提交前再次确认'
                    : '双击单元格编辑，主键列不可改'}
                </span>
                {tableMeta && tableMeta.primaryKey.length > 0 && (
                  <button
                    type="button"
                    className={allowPrimaryKeyEdit ? 'btn btn-danger' : 'btn'}
                    disabled={running}
                    title="允许修改主键列（提交时会再次确认）"
                    onClick={() => onTogglePrimaryKeyEdit(!allowPrimaryKeyEdit)}
                  >
                    {allowPrimaryKeyEdit ? '主键可改（谨慎）' : '允许修改主键'}
                  </button>
                )}
                {canEnableIdentityInsert && (
                  <button
                    type="button"
                    className={allowIdentityInsert ? 'btn btn-danger' : 'btn'}
                    disabled={running}
                    title="新增行可显式填写自增列；MSSQL 使用 IDENTITY_INSERT"
                    onClick={() => onToggleIdentityInsert(!allowIdentityInsert)}
                  >
                    {allowIdentityInsert ? '自增列可写（谨慎）' : '允许写自增列'}
                  </button>
                )}
              </>
            )}
            {lockedByEdits && (
              <span className="badge badge-warn">待提交 {pendingEdits} 项</span>
            )}
            <label className="pane-hint" title="编辑停止 800ms 后自动提交；新增行仍需手动提交">
              <input
                type="checkbox"
                checked={autoCommit}
                disabled={running}
                onChange={(event) => onToggleAutoCommit(event.target.checked)}
              />
              自动提交
            </label>
            <label className="pane-hint" title="提交前再次确认">
              <input
                type="checkbox"
                checked={confirmCommit}
                disabled={running}
                onChange={(event) => onToggleConfirmCommit(event.target.checked)}
              />
              提交前确认
            </label>
            <label className="pane-hint" title="冲突行跳过并继续提交其余修改；关闭时整体回滚">
              <input
                type="checkbox"
                checked={skipConflicts}
                disabled={running}
                onChange={(event) => onToggleSkipConflicts(event.target.checked)}
              />
              跳过冲突行
            </label>
            <button
              type="button"
              className="btn btn-run"
              disabled={!lockedByEdits || committing || running}
              title="在一个事务中提交全部修改"
              onClick={onCommitEdits}
            >
              {committing ? '提交中…' : '提交修改'}
            </button>
            <button
              type="button"
              className="btn"
              disabled={!lockedByEdits || committing || running}
              title="丢弃本次修改并重新加载"
              onClick={onRollbackEdits}
            >
              回滚
            </button>
          </div>
        )}

        {!showPlan && (running ? (
          <div className="result-running" role="status" aria-live="polite">
            <span className="result-running-spinner" aria-hidden="true" />
            <strong>执行中…</strong>
            <span>正在等待数据库返回结果</span>
          </div>
        ) : (
          <>
        {run.error && !scriptStatements && (
          <div className="result-error" role="alert">
            <span>{run.error}</span>
            {run.errorMeta && <span className="result-error-meta">{run.errorMeta}</span>}
            {run.errorHint && (
              <span className="result-error-hint">建议：{run.errorHint}</span>
            )}
          </div>
        )}

        {run.messages && run.messages.length > 0 && (
          <div className="result-messages" role="status" aria-label="驱动消息">
            {run.messages.map((message, index) => (
              <div
                key={`driver-message-${index}`}
                className={`result-message-note ${
                  message.level === 'error' ? 'is-error' : message.level === 'warn' ? 'is-warn' : ''
                }`}
              >
                {message.text}
              </div>
            ))}
          </div>
        )}

        {scriptStatements ? (
          <div className="script-results" role="region" aria-label="执行结果">
            {scriptStatements.map((statement, index) => {
              const failed = Boolean(statement.error);
              const resizable =
                !failed &&
                statement.statementType === 'select' &&
                statement.columns.length > 0;
              const status = statement.timedOut
                ? '超时'
                : statement.canceled
                  ? '已取消'
                  : failed
                    ? '失败'
                    : '成功';
              const tone = failed
                ? 'badge-danger'
                : statement.timedOut || statement.canceled
                  ? 'badge-warn'
                  : 'badge-ok';
              const meta =
                statement.statementType === 'change'
                  ? `${statement.changes ?? 0} 行受影响 · ${statement.elapsedMs} ms`
                  : statement.statementType === 'select'
                    ? `${statement.rowCount} 行 · ${statement.elapsedMs} ms`
                    : `${statement.elapsedMs} ms`;
              return (
                <section
                  key={`script-result-${index}`}
                  className={`script-result ${failed ? 'is-error' : ''}`}
                >
                  {resizable && (index === 0 || isResizableScriptResult(index - 1)) && (
                    <div
                      className="script-result-resizer is-top"
                      role="separator"
                      aria-orientation="horizontal"
                      aria-label={`调整结果 ${index + 1} 的上沿`}
                      title={
                        index === 0
                          ? '拖动调整上沿：向上拖动会压缩上方编辑器并让本结果长高；双击恢复自适应'
                          : '拖动调整上沿：本结果向下/向上伸缩，上方结果相应变矮/变高；双击恢复自适应'
                      }
                      onPointerDown={(event) =>
                        beginScriptResultResize(index, 'top', event)
                      }
                      onDoubleClick={() => resetScriptResultTop(index)}
                    />
                  )}
                  <div className="script-result-head">
                    <span className="script-result-index">结果 {index + 1}</span>
                    <span className={`badge ${tone}`}>{status}</span>
                    <span className="script-result-meta">{meta}</span>
                    <code className="script-result-sql" title={statement.sql}>
                      {statement.sql.replace(/\s+/g, ' ').trim().slice(0, 180)}
                    </code>
                  </div>
                  {failed && (
                    <div className="result-error script-result-error" role="alert">
                      <span>{statement.error}</span>
                      {statement.errorMeta && (
                        <span className="result-error-meta">{statement.errorMeta}</span>
                      )}
                      {statement.errorHint && (
                        <span className="result-error-hint">
                          建议：{statement.errorHint}
                        </span>
                      )}
                    </div>
                  )}
                  {resizable && (
                    <>
                      <ResultGrid
                        columns={statement.columns}
                        rows={statement.rows}
                        height={scriptResultHeight(statement, index)}
                        theme={theme}
                        onExportRange={onExportRange}
                        onViewCell={(rowIndex, columnIndex) =>
                          onViewScriptCell(statement, rowIndex, columnIndex)
                        }
                      />
                      <div
                        className="script-result-resizer"
                        role="separator"
                        aria-orientation="horizontal"
                        aria-label={`调整结果 ${index + 1} 的高度`}
                        title="拖动调整结果高度；双击恢复自适应"
                        onPointerDown={(event) =>
                          beginScriptResultResize(index, 'bottom', event)
                        }
                        onDoubleClick={() => resetScriptResultHeights(index)}
                      />
                    </>
                  )}
                </section>
              );
            })}
            {run.scriptTotal !== undefined &&
              scriptStatements.length < run.scriptTotal && (
                <div className="result-message-note">
                  已在第 {scriptStatements.length} 条后停止，后续{' '}
                  {run.scriptTotal - scriptStatements.length} 条未执行。
                </div>
              )}
          </div>
        ) : !run.error &&
          run.executedAt !== null &&
          run.statementType === 'change' &&
          run.columns.length === 0 ? (
          <div className="grid-host">
            <div className="grid-empty">
              <strong>执行成功</strong>
              <span>
                {run.changes ?? 0} 行受影响 · {run.elapsedMs} ms
              </span>
            </div>
          </div>
        ) : (
          <ResultGrid
            columns={run.columns}
            rows={run.rows}
            editable={editable}
            editableFromRow={editableFromRow}
            readOnlyColumns={
              tableMeta?.columns
                .filter(
                  (column) =>
                    column.readOnly &&
                    !(allowPrimaryKeyEdit && column.primaryKey) &&
                    !(allowIdentityInsert && column.autoIncrement),
                )
                .map((column) => column.name)
                .concat(tableMeta?.rowidAlias ? [tableMeta.rowidAlias] : []) ?? []
            }
            requiredColumns={
              tableMeta?.columns
                .filter((column) => column.notNull && !column.autoIncrement)
                .map((column) => column.name) ?? []
            }
            sorts={activeSorts}
            layoutKey={
              activeTab.table
                ? `${activeTab.connectionId ?? 'none'}:${activeTab.table.database ?? ''}:${activeTab.table.name}`
                : undefined
            }
            theme={theme}
            onCellChange={onCellChange}
            onCellsChange={onCellsChange}
            onPasteCells={onPasteCells}
            invalidCells={invalidCells}
            onRowFocus={(rowIndex) => {
              onRowFocus(rowIndex);
              onRowRangeChange(rowIndex, rowIndex);
            }}
            onCellFocus={onCellFocus}
            focusedCell={focusedCell}
            insertRows={insertRows}
            onSetCellNull={onSetCellNull}
            onSetCellDefault={onSetCellDefault}
            onExportRange={onExportRange}
            onViewCell={onViewCell}
            onRowRangeChange={onRowRangeChange}
            onDeleteRow={onDeleteRow}
            // 只有表数据页的列头用于服务端排序；普通查询结果不传，
            // ResultGrid 会把列头点击当成“选中整列”。
            onHeaderClick={
              activeTab.table
                ? (column, additive) => {
                    if (lockedByEdits) return;
                    const current = activeSorts.find((item) => item.column === column);
                    onTableSortChange(
                      column,
                      current
                        ? current.direction === 'asc'
                          ? 'desc'
                          : 'asc'
                        : 'asc',
                      additive,
                    );
                  }
                : undefined
            }
          />
        )}
          </>
        ))}
      </div>
      )}
        </div>
      )}
    </section>
  );
}
