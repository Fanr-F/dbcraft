import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import type {
  AppInfo,
  AppSettings,
  AgentJobSummary,
  ConnectionInput,
  DatabaseInfo,
  DatabaseType,
  DdlObjectKind,
  DdlStatementResult,
  ExplainMode,
  HistoryRecord,
  ObjectSearchItem,
  ObjectSearchProgress,
  ObjectSearchType,
  QueryCell,
  QueryColumn,
  QueryError,
  QueryScriptStatement,
  QuerySource,
  SchemaObject,
  TableDetail,
  TableEdit,
  TableExtraKind,
  TableExtras,
  TableMeta,
} from '@shared/ipc-contract';
import { DEFAULT_APP_SETTINGS, EDITOR_FONT_FAMILIES } from '@shared/settings';
import { isDatabaseSelectable } from '@shared/dialect/database-state';
import { matchesShortcut } from './utils/shortcuts';
import {
  CompletionService,
  dialectProfile,
  extractAttachedDatabases,
  functionCompletions,
  keywordCompletions,
  type CompletionCandidate,
  type CompletionContext,
  type CompletionGroups,
  type CompletionMetadataProvider,
} from './utils/sql-completion';
import { analyzeStatement } from './utils/sql-analysis';
import { MetadataStore } from './utils/metadata-store';
import {
  chooseDefinitionCandidate,
  definitionObjectBaseName,
  qualifiedDefinitionName,
  resolveDefinitionQuery,
  type DefinitionTarget,
} from './utils/sql-definition';
import { splitSqlStatements } from './utils/sql-script';
import { saveExportText } from './utils/export-save';
import { formatSql } from './utils/sql-format';
import { buildTablePageQuery, buildTablePreviewSql, quoteIdent } from '@shared/dialect/identifiers';
import type { TableFilter, TableSort } from '@shared/dialect/identifiers';
import {
  buildNewTableExtraSql,
  type TableExtraFolder,
} from '@shared/dialect/table-extra-templates';
import { inspectDangerousSql, type DangerMatch } from '@shared/dialect/safety';
import { explainErrorText, explainQueryError } from '@shared/errors';
import {
  normalizePastedValue,
  parseClipboardTsv,
  pastedValueError,
} from '@shared/table-paste';
import { serializeConnections } from '@shared/connection-export';
import {
  normalizeObjectSearchTypes,
  objectSearchItemKey,
  supportedObjectSearchTypes,
} from '@shared/object-search';
import type { GridPastePayload } from './features/grid/ResultGrid';
import { ConnectionDialog } from './features/connections/ConnectionDialog';
import { DangerConfirmDialog } from './components/DangerConfirmDialog';
import { TableActionDialog, type TableActionMode } from './components/TableActionDialog';
import { TableStructureDialog } from './components/TableStructureDialog';
import { AgentTabPanel } from './components/AgentTabPanel';
import { CellViewerDialog } from './components/CellViewerDialog';
import { CreateViewDialog } from './components/CreateViewDialog';
import { IndexDialog, type IndexMode } from './components/IndexDialog';
import { ExportDialog } from './components/ExportDialog';
import { DatabaseExportDialog } from './components/DatabaseExportDialog';
import { HistoryDialog } from './components/HistoryDialog';
import { Icon } from './components/Icon';
import { ObjectSearchTab } from './components/ObjectSearchTab';
import { SettingsDialog } from './components/SettingsDialog';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { Toolbar } from './components/Toolbar';
import { Workspace } from './components/Workspace';
import type {
  BrowseConnectionView,
  ExplainRuntime,
  Notice,
  ObjectSearchRuntime,
  ObjectSearchState,
  PlanView,
  QueryTab,
  ResultView,
  RunState,
  RunStatement,
  SavedConnection,
  SessionRuntime,
  SessionStatus,
  TransactionRuntime,
} from './types';
import { EMPTY_TAB } from './types';

/** 判断语句是否 DDL（跳过开头的块注释/行注释）。 */
function isDdlSql(sql: string): boolean {
  const stripped = sql
    .replace(/^\s*(?:\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))\s*/g, '')
    .trimStart();
  return /^(CREATE|ALTER|DROP|TRUNCATE|RENAME|COMMENT)\b/i.test(stripped);
}

/** 新建查询标签一律空白，不再预填示例 SQL。 */
const INITIAL_TAB: QueryTab = {
  id: 'query-1',
  title: '查询 1',
  sql: '',
  connectionId: null,
};

const DRAFT_STORAGE_KEY = 'dbcraft:drafts:v1';
const DRAFT_VERSION = 1;
const MAX_DRAFT_TABS = 20;
const RECENT_SQL_KEY = 'dbcraft:recent-sql:v1';
const MAX_RECENT_SQL = 10;
const OBJECT_SEARCH_PREFS_KEY = 'dbcraft.objectSearch.prefs.v1';
/** 左侧对象树宽度（px）；拖动中间分隔条调整。 */
const SIDEBAR_WIDTH_KEY = 'dbcraft.sidebar.width.v1';
const DEFAULT_SIDEBAR_WIDTH = 260;
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 720;

function clampSidebarWidth(width: number, bodyWidth: number): number {
  // 最宽不超过容器一半，避免把查询区挤到无法使用。
  const upper = Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, bodyWidth * 0.5),
  );
  return Math.round(Math.min(Math.max(width, MIN_SIDEBAR_WIDTH), upper));
}

function readSidebarWidth(): number {
  let width = DEFAULT_SIDEBAR_WIDTH;
  try {
    const stored = Number(window.localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(stored) && stored > 0) width = stored;
  } catch {
    // 读不到就用默认宽度。
  }
  return clampSidebarWidth(width, document.body.clientWidth || window.innerWidth);
}
const OBJECT_SEARCH_DEFAULT_TYPES: ObjectSearchType[] = [
  'procedure',
  'function',
  'view',
  'trigger',
];

function defaultObjectSearchTypes(dialect: DatabaseType): ObjectSearchType[] {
  const supported = supportedObjectSearchTypes(dialect);
  return OBJECT_SEARCH_DEFAULT_TYPES.filter((type) => supported.includes(type));
}

interface ObjectSearchPrefs {
  scope?: ObjectSearchState['scope'];
  types?: ObjectSearchType[];
  match?: ObjectSearchState['match'];
  ignoreCase?: boolean;
  includeSystemObjects?: boolean;
  limit?: number;
}

function loadObjectSearchPrefs(connectionId: string): ObjectSearchPrefs {
  try {
    const raw = window.localStorage.getItem(OBJECT_SEARCH_PREFS_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const value = all[connectionId];
    if (!value || typeof value !== 'object') return {};
    return value as ObjectSearchPrefs;
  } catch {
    return {};
  }
}

function saveObjectSearchPrefs(connectionId: string, state: ObjectSearchState): void {
  try {
    const raw = window.localStorage.getItem(OBJECT_SEARCH_PREFS_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    all[connectionId] = {
      scope: state.scope,
      types: state.types,
      match: state.match,
      ignoreCase: state.ignoreCase,
      includeSystemObjects: state.includeSystemObjects,
      limit: state.limit,
    };
    window.localStorage.setItem(OBJECT_SEARCH_PREFS_KEY, JSON.stringify(all));
  } catch {
    // 搜索偏好属于尽力而为。
  }
}

function createObjectSearchState(
  dialect: DatabaseType,
  connectionId: string,
  prefill?: Partial<ObjectSearchState>,
): ObjectSearchState {
  const prefs = loadObjectSearchPrefs(connectionId);
  const prefsTypes = Array.isArray(prefs.types)
    ? (prefs.types as ObjectSearchType[])
    : [];
  const types = normalizeObjectSearchTypes(dialect, prefsTypes);
  const limit =
    typeof prefs.limit === 'number' && [100, 200, 500, 1000].includes(prefs.limit)
      ? prefs.limit
      : 200;
  return {
    query: '',
    scope: prefs.scope === 'all-databases' ? 'all-databases' : 'current-database',
    types: types.length > 0 ? types : defaultObjectSearchTypes(dialect),
    match:
      prefs.match === 'name' || prefs.match === 'name-and-definition'
        ? prefs.match
        : 'name-and-definition',
    ignoreCase: prefs.ignoreCase !== false,
    includeSystemObjects: prefs.includeSystemObjects === true,
    limit,
    ...prefill,
  };
}

function loadRecentSqlFiles(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_SQL_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string').slice(0, MAX_RECENT_SQL)
      : [];
  } catch {
    return [];
  }
}

interface DraftPayload {
  version: number;
  activeTabId: string;
  tabs: Array<{
    id: string;
    title: string;
    sql: string;
    connectionId: string | null;
    filePath?: string;
    /** 用户自定义标签名；重启后恢复。 */
    customTitle?: string;
    /** 表数据页上下文（分页/排序/过滤/所属库）。 */
    table?: QueryTab['table'];
    /** 保存连接被删除后，恢复时仍能识别原连接。 */
    connectionSnapshot?: SavedConnection;
  }>;
}

/** 读取上次会话的标签草稿；损坏或超限时回退到默认标签。 */
function loadDraftTabs(): { tabs: QueryTab[]; activeTabId: string } | null {
  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraftPayload>;
    if (parsed.version !== DRAFT_VERSION || !Array.isArray(parsed.tabs)) return null;

    const tabs: QueryTab[] = [];
    for (const item of parsed.tabs.slice(0, MAX_DRAFT_TABS)) {
      if (!item || typeof item.id !== 'string' || typeof item.sql !== 'string') continue;
      tabs.push({
        id: item.id.slice(0, 128),
        title: typeof item.title === 'string' ? item.title.slice(0, 80) : '查询',
        sql: item.sql.slice(0, 1_000_000),
        connectionId: typeof item.connectionId === 'string' ? item.connectionId : null,
        ...(typeof item.filePath === 'string' ? { filePath: item.filePath } : {}),
        ...(typeof item.customTitle === 'string' && item.customTitle.trim()
          ? { customTitle: item.customTitle.trim().slice(0, 80) }
          : {}),
        ...(item.table &&
        typeof item.table === 'object' &&
        typeof item.table.name === 'string' &&
        typeof item.table.page === 'number' &&
        typeof item.table.pageSize === 'number'
          ? { table: item.table }
          : {}),
        ...(item.connectionSnapshot &&
        typeof item.connectionSnapshot === 'object' &&
        typeof item.connectionSnapshot.id === 'string'
          ? { connectionSnapshot: item.connectionSnapshot as SavedConnection }
          : {}),
      });
    }
    if (tabs.length === 0) return { tabs: [], activeTabId: '' };

    const active =
      typeof parsed.activeTabId === 'string' &&
      tabs.some((tab) => tab.id === parsed.activeTabId)
        ? parsed.activeTabId
        : tabs[0].id;

    return { tabs, activeTabId: active };
  } catch {
    return null;
  }
}

/** 标签只持久化 SQL 与绑定关系；表数据页与 Agent 页签不跨会话恢复。 */
function persistDraftTabs(tabs: QueryTab[], activeTabId: string): boolean {
  try {
    const sqlTabs = tabs.filter((tab) => !tab.kind);
    const payload: DraftPayload = {
      version: DRAFT_VERSION,
      activeTabId: sqlTabs.some((tab) => tab.id === activeTabId)
        ? activeTabId
        : (sqlTabs[0]?.id ?? activeTabId),
      tabs: sqlTabs.slice(0, MAX_DRAFT_TABS).map((tab) => ({
        id: tab.id,
        title: tab.title,
        sql: tab.sql,
        connectionId: tab.connectionId,
        ...(tab.filePath ? { filePath: tab.filePath } : {}),
        ...(tab.customTitle ? { customTitle: tab.customTitle.slice(0, 80) } : {}),
        ...(tab.table ? { table: tab.table } : {}),
        ...(tab.connectionSnapshot
          ? { connectionSnapshot: tab.connectionSnapshot }
          : {}),
      })),
    };
    window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    // 草稿属于尽力而为；localStorage 不可用时不阻塞编辑。
    return false;
  }
}

const RESTORED_DRAFTS = loadDraftTabs();

function nextTabNumber(tabs: QueryTab[]): number {
  if (tabs.length === 0) return 1;
  let max = 1;
  for (const tab of tabs) {
    const match = /^query-(\d+)$/.exec(tab.id);
    if (match) max = Math.max(max, Number(match[1]));
    const titleMatch = /^查询 (\d+)$/.exec(tab.title);
    if (titleMatch) max = Math.max(max, Number(titleMatch[1]));
  }
  return max + 1;
}

const EMPTY_RUN: RunState = {
  columns: [],
  rows: [],
  rowCount: 0,
  elapsedMs: 0,
  statementType: null,
  changes: null,
  executedAt: null,
  error: null,
  errorMeta: null,
  errorHint: null,
};

/** 把主进程的脚本语句结果转成多结果堆叠/单结果视图共用的视图模型。 */
function toRunStatement(statement: QueryScriptStatement): RunStatement {
  if (statement.ok && statement.result) {
    return {
      sql: statement.sql,
      columns: statement.result.columns,
      rows: statement.result.rows,
      rowCount: statement.result.rowCount,
      elapsedMs: statement.result.elapsedMs,
      statementType: statement.result.statementType,
      changes: statement.result.changes,
      error: null,
      errorMeta: null,
      errorHint: null,
    };
  }

  const error = statement.error;
  return {
    sql: statement.sql,
    columns: [],
    rows: [],
    rowCount: 0,
    elapsedMs: statement.elapsedMs,
    statementType: null,
    changes: null,
    error: error?.message ?? '执行失败。',
    errorMeta: error ? formatErrorMeta(error) : null,
    errorHint: error ? explainQueryError(error) : null,
    canceled: statement.canceled,
    timedOut: statement.timedOut,
  };
}

interface ConnectionDialogState {
  mode: 'create' | 'edit';
  id?: string;
  initial?: ConnectionInput;
  passwordStored?: boolean;
}

/** 数据库导出弹窗：临时导出会话不进入标签区，关闭弹窗即关闭。 */
interface DatabaseExportState {
  connectionId: string;
  connectionName: string;
  dialect: DatabaseType;
  /** 连接级入口先选择库；选择步骤未完成时为空字符串。 */
  database: string;
  /** 连接级入口读取到的可见数据库；SQLite 与直接指定库的入口为空。 */
  databases: DatabaseInfo[];
  sessionId: string;
  status: 'opening' | 'selecting' | 'ready' | 'error';
  message?: string;
}

/** 表格编辑按行累积：values 是待写入的新值，original 是乐观锁用的数据库原值。 */
interface PendingUpdate {
  keys: Record<string, QueryCell>;
  values: Record<string, QueryCell>;
  original: Record<string, QueryCell>;
}

interface PendingTableEdits {
  updates: Record<number, PendingUpdate>;
  /** 新增行：行号 → 已填写的列值；未填写的列交给数据库默认值。 */
  inserts: Record<number, Record<string, QueryCell>>;
  /** 待删除行：行号 → 主键值。 */
  deletes: Record<number, Record<string, QueryCell>>;
}

interface EditSnapshot {
  rows: QueryCell[][];
  pending: PendingTableEdits;
  /** 粘贴校验标记；撤销时一并恢复。 */
  invalid: Record<string, string>;
}

function emptyPendingTableEdits(): PendingTableEdits {
  return { updates: {}, inserts: {}, deletes: {} };
}

function countPendingEdits(state: PendingTableEdits | undefined): number {
  if (!state) return 0;
  const updated = Object.values(state.updates).reduce(
    (total, update) => total + Object.keys(update.values).length,
    0,
  );
  return updated + Object.keys(state.inserts).length + Object.keys(state.deletes).length;
}

type TransactionAction = 'begin' | 'commit' | 'rollback' | null;

/** 只按语句首个关键字识别事务；不把它当作完整 SQL 解析。 */
function transactionAction(sql: string): TransactionAction {
  const cleaned = sql
    .replace(/^\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\s)+/g, '')
    .trim()
    // 事务面板下发的语句带分号（`COMMIT;` / `ROLLBACK;`），不剥掉会识别不到。
    .replace(/;+\s*$/, '')
    .trim();
  const words = cleaned.split(/\s+/);
  const first = words[0]?.toUpperCase() ?? '';
  if (first === 'BEGIN' && ['TRY', 'CATCH'].includes(words[1]?.toUpperCase() ?? '')) {
    return null;
  }
  if (first === 'BEGIN' || first === 'START') return 'begin';
  if (first === 'COMMIT') return 'commit';
  if (first === 'ROLLBACK') return 'rollback';
  return null;
}

function beginTransactionSql(dialect: DatabaseType): string {
  if (dialect === 'mssql') return 'BEGIN TRANSACTION;';
  if (dialect === 'sqlite') return 'BEGIN;';
  return 'START TRANSACTION;';
}

/** 主进程会话丢失时返回的提示；渲染层据此重连并重试一次。 */
function isSessionMissingMessage(message: string): boolean {
  return /会话未打开|会话已失效/.test(message);
}

const EMPTY_INVALID_CELLS: Record<string, string> = {};

const IDLE_TRANSACTION: TransactionRuntime = {
  state: 'idle',
  startedAt: null,
  statements: 0,
};

function browseSessionId(connectionId: string): string {
  return `browse-${connectionId}`;
}

/** 删除一行后，后面待提交编辑的行号整体前移。 */
function shiftPendingRows(state: PendingTableEdits, removedIndex: number): PendingTableEdits {
  const shift = <T,>(record: Record<number, T>): Record<number, T> => {
    const next: Record<number, T> = {};
    for (const [key, value] of Object.entries(record)) {
      const index = Number(key);
      if (index < removedIndex) next[index] = value;
      else if (index > removedIndex) next[index - 1] = value;
    }
    return next;
  };

  return {
    updates: shift(state.updates),
    inserts: shift(state.inserts),
    deletes: shift(state.deletes),
  };
}

/** 删除一行后，粘贴校验标记的行号整体前移。 */
function shiftInvalidCells(
  map: Record<string, string>,
  removedIndex: number,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, reason] of Object.entries(map)) {
    const separator = key.indexOf(':');
    const row = Number(key.slice(0, separator));
    const column = key.slice(separator + 1);
    if (!Number.isInteger(row) || separator < 0) continue;
    if (row < removedIndex) next[key] = reason;
    else if (row > removedIndex) next[`${row - 1}:${column}`] = reason;
  }
  return next;
}

/** 表数据页当前排序；sorts 优先，兼容旧草稿里的单列 sort。 */
function tableSorts(
  table: QueryTab['table'] | undefined,
): Array<{ column: string; direction: 'asc' | 'desc' }> {
  if (!table) return [];
  if (table.sorts && table.sorts.length > 0) return table.sorts;
  return table.sort ? [table.sort] : [];
}

/** 表数据页当前过滤；filters 优先，兼容旧草稿里的单条件 filter。 */
function tableFilters(table: QueryTab['table'] | undefined): TableFilter[] {
  if (!table) return [];
  if (table.filters && table.filters.length > 0) return table.filters;
  return table.filter ? [table.filter] : [];
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 表子对象缓存键：数据库名 + 表名，避免跨库同名表串数据。 */
function tableExtrasKey(database: string, table: string): string {
  return `${database}\u0000${table}`;
}

function formatErrorMeta(error: QueryError): string | null {
  const parts: string[] = [];
  if (error.code) parts.push(error.code);
  if (error.errno !== null) parts.push(`errno ${error.errno}`);
  if (error.sqlState) parts.push(`SQLSTATE ${error.sqlState}`);
  if (error.retryable) parts.push('可重试');
  return parts.length > 0 ? parts.join(' · ') : null;
}

export default function App() {
  const [connections, setConnections] = useState<SavedConnection[]>([]);
  const [tabs, setTabs] = useState<QueryTab[]>(
    () => RESTORED_DRAFTS?.tabs ?? [INITIAL_TAB],
  );
  const [activeTabId, setActiveTabId] = useState(
    () => RESTORED_DRAFTS?.activeTabId ?? INITIAL_TAB.id,
  );
  const [sessions, setSessions] = useState<Record<string, SessionRuntime>>({});
  const [schemas, setSchemas] = useState<Record<string, SchemaObject[]>>({});
  const [schemaLoadingId, setSchemaLoadingId] = useState<string | null>(null);
  const [databasesByTab, setDatabasesByTab] = useState<Record<string, DatabaseInfo[]>>({});
  const [dbObjectsByTab, setDbObjectsByTab] = useState<
    Record<string, Record<string, SchemaObject[]>>
  >({});
  const [currentDatabaseByTab, setCurrentDatabaseByTab] = useState<Record<string, string>>({});
  const [dbLoadingByTab, setDbLoadingByTab] = useState<Record<string, string | null>>({});
  const [tableExtrasByTab, setTableExtrasByTab] = useState<
    Record<string, Record<string, TableExtras>>
  >({});
  const [tableExtrasLoadingKey, setTableExtrasLoadingKey] = useState<string | null>(null);
  const [showSystemObjects, setShowSystemObjects] = useState<Record<string, boolean>>({});
  const [runs, setRuns] = useState<Record<string, RunState>>({});
  const [explainRuns, setExplainRuns] = useState<Record<string, ExplainRuntime>>({});
  const [resultViews, setResultViews] = useState<Record<string, ResultView>>({});
  const [planViews, setPlanViews] = useState<Record<string, PlanView>>({});
  const [explainMode, setExplainMode] = useState<ExplainMode>('estimated');
  const [objectSearchRuns, setObjectSearchRuns] = useState<
    Record<string, ObjectSearchRuntime>
  >({});
  const [runningTabs, setRunningTabs] = useState<Record<string, boolean>>({});
  const [tableMetas, setTableMetas] = useState<Record<string, TableMeta | null>>({});
  const [pendingTableEdits, setPendingTableEdits] = useState<Record<string, PendingTableEdits>>(
    {},
  );
  const [committingTabs, setCommittingTabs] = useState<Record<string, boolean>>({});
  const [tableSelection, setTableSelection] = useState<Record<string, number | null>>({});
  const [tableSelectionRange, setTableSelectionRange] = useState<
    Record<string, { start: number; end: number } | null>
  >({});
  /** 表格编辑自动提交；新增行不自动提交，避免半填行落库。 */
  const [autoCommitMode, setAutoCommitMode] = useState<Record<string, boolean>>({});
  /** 提交前二次确认（对自动提交尤其重要）。 */
  const [commitConfirmMode, setCommitConfirmMode] = useState<Record<string, boolean>>({});
  /** 冲突行跳过并继续提交，而不是整体回滚。 */
  const [skipConflictsMode, setSkipConflictsMode] = useState<Record<string, boolean>>({});
  const [closePrompt, setClosePrompt] = useState<{ tabId: string } | null>(null);
  const [exitPrompt, setExitPrompt] = useState<{
    pendingTabs: number;
    dirtySql: boolean;
    activeTransaction: boolean;
  } | null>(null);
  const [closingApp, setClosingApp] = useState(false);
  const [focusedCells, setFocusedCells] = useState<
    Record<string, { rowIndex: number; columnIndex: number } | null>
  >({});
  const [cellViewer, setCellViewer] = useState<{
    column: QueryColumn;
    value: QueryCell;
    rowIndex: number;
  } | null>(null);
  const [editHistory, setEditHistory] = useState<Record<string, EditSnapshot[]>>({});
  /** 粘贴后按 `${rowIndex}:${columnIndex}` 记录的类型校验错误，网格据此标红。 */
  const [invalidCellsByTab, setInvalidCellsByTab] = useState<
    Record<string, Record<string, string>>
  >({});
  const [noPkMode, setNoPkMode] = useState<Record<string, boolean>>({});
  /** 主键修改是高风险操作，必须为每个标签显式开启。 */
  const [pkEditMode, setPkEditMode] = useState<Record<string, boolean>>({});
  /** 允许 INSERT 显式写入自增列；MSSQL 会使用 IDENTITY_INSERT。 */
  const [identityInsertMode, setIdentityInsertMode] = useState<Record<string, boolean>>({});
  const [transactions, setTransactions] = useState<Record<string, TransactionRuntime>>({});
  const [browseConnectionId, setBrowseConnectionId] = useState<string | null>(null);
  const [connectionDialog, setConnectionDialog] = useState<ConnectionDialogState | null>(null);
  const [maintenance, setMaintenance] = useState<{
    tabId: string;
    startedAt: number;
    message: string;
  } | null>(null);
  const [recentSqlFiles, setRecentSqlFiles] = useState<string[]>(loadRecentSqlFiles);
  const [pendingDanger, setPendingDanger] = useState<{
    sql: string;
    match: DangerMatch;
  } | null>(null);
  const [createViewOpen, setCreateViewOpen] = useState(false);
  /** 新建视图弹窗执行 DDL 的目标标签与库（从对象树任意库发起时不能只看 activeTab）。 */
  const [createViewTarget, setCreateViewTarget] = useState<{
    tabId: string;
    database?: string;
  } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [databaseExport, setDatabaseExport] = useState<DatabaseExportState | null>(
    null,
  );
  const databaseExportRef = useRef<DatabaseExportState | null>(null);
  const canceledDatabaseExports = useRef<Set<string>>(new Set());
  const databaseExportCounter = useRef(0);
  const [exportOverride, setExportOverride] = useState<{
    columns: import('@shared/ipc-contract').QueryColumn[];
    rows: QueryCell[][];
    label: string;
  } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [tableAction, setTableAction] = useState<{
    mode: TableActionMode;
    name: string;
    /** 触发器所属表（启用/禁用触发器用）。 */
    tableName?: string;
  } | null>(null);
  const [tableStructure, setTableStructure] = useState<TableDetail | null>(null);
  const [indexAction, setIndexAction] = useState<{
    mode: IndexMode;
    table: string;
    /** 从索引节点右键删除时带入索引名。 */
    indexName?: string;
  } | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [agentRefreshKey, setAgentRefreshKey] = useState(0);
  /** 对象树里的 Agent 作业缓存，按保存连接 id 区分（走该连接的 browse 会话）。 */
  const [agentJobsByConnection, setAgentJobsByConnection] = useState<
    Record<string, { jobs: AgentJobSummary[]; error: string | null }>
  >({});
  const [agentJobsLoadingByConnection, setAgentJobsLoadingByConnection] = useState<
    Record<string, boolean>
  >({});
  /** 并发保护：状态更新前避免同一连接重复发起作业列表请求。 */
  const agentJobsLoadingRef = useRef<Record<string, boolean>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  /** 左侧对象树宽度；拖动对象树与查询区之间的分隔条调整。 */
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const appBodyRef = useRef<HTMLDivElement | null>(null);
  const sidebarResizingRef = useRef(false);

  const tabCounter = useRef(
    nextTabNumber(RESTORED_DRAFTS?.tabs ?? [INITIAL_TAB]),
  );
  const noticeTimer = useRef<number | null>(null);
  const runningRequests = useRef<Record<string, string>>({});
  /** 正在打开中的会话：并发按需建连时复用同一个 Promise，避免同一 id 重复建连。 */
  const openingSessions = useRef<Record<string, Promise<boolean>>>({});
  const metadataStores = useRef<Record<string, MetadataStore>>({});
  /** 正在按 F12 解析定义的标签，避免连按重复发起元数据查询。 */
  const definitionLookups = useRef<Set<string>>(new Set());
  const completionServices = useRef<
    Record<string, { dialect: DatabaseType; service: CompletionService }>
  >({});
  const metadataStoreFor = (tabId: string): MetadataStore => {
    let store = metadataStores.current[tabId];
    if (!store) {
      store = new MetadataStore();
      metadataStores.current[tabId] = store;
    }
    return store;
  };
  /**
   * 补全元数据 provider：把 IPC + MetadataStore 接到方言无关的补全引擎上。
   * 用户/系统分区、缓存、错误退避都在 store 里，方言过滤在引擎的 profile 里。
   */
  const completionProviderFor = (
    tabId: string,
    store: MetadataStore,
  ): CompletionMetadataProvider => {
    const api = window.dbcraft;
    if (!api) throw new Error('preload API 未就绪');
    return {
      loadUserObjects: async (database) => {
        const objects = await store.loadObjects('user', database, async () => {
          const result = await api.schema.get(tabId, {
            database,
            includeSystemObjects: false,
          });
          if (!result.ok) throw new Error(result.message);
          return result.objects;
        });
        return objects ?? [];
      },
      loadSystemObjects: async (database) => {
        const objects = await store.loadObjects('system', database, async () => {
          const result = await api.schema.get(tabId, {
            database,
            includeSystemObjects: true,
          });
          if (!result.ok) throw new Error(result.message);
          return result.objects;
        });
        return objects ?? [];
      },
      loadColumns: async (target, qualifiedName) => {
        const columns = await store.loadColumns(
          target.scope,
          target.database,
          target.schema,
          target.table,
          async () => {
            let result = await api.schema.table(tabId, qualifiedName, 'table');
            if (!result.ok) {
              result = await api.schema.table(tabId, qualifiedName, 'view');
            }
            if (!result.ok) throw new Error(result.message);
            return result.meta.columns.map((column) => ({
              name: column.name,
              type: column.declaredType,
              primaryKey: column.primaryKey,
            }));
          },
        );
        return columns ?? [];
      },
      loadForeignKeys: async (target, qualifiedName) => {
        const foreignKeys = await store.loadForeignKeys(
          target.database,
          target.table,
          async () => {
            const result = await api.schema.describe(tabId, qualifiedName);
            if (!result.ok) throw new Error(result.message);
            return result.detail.foreignKeys;
          },
        );
        return (foreignKeys ?? []).map((foreignKey) => ({
          table: target.table,
          columns: foreignKey.columns,
          referencedTable: foreignKey.referencedTable,
          referencedColumns: foreignKey.referencedColumns,
        }));
      },
    };
  };
  const completionServiceFor = (
    tabId: string,
    dialect: DatabaseType,
    store: MetadataStore,
  ): CompletionService => {
    const existing = completionServices.current[tabId];
    if (existing?.dialect === dialect) return existing.service;
    existing?.service.dispose();
    const service = new CompletionService(
      dialect,
      completionProviderFor(tabId, store),
    );
    completionServices.current[tabId] = { dialect, service };
    return service;
  };
  const invalidateUserMetadata = (tabId?: string) => {
    const ids = tabId ? [tabId] : Object.keys(metadataStores.current);
    for (const id of ids) {
      metadataStoreFor(id).invalidateUser();
      completionServices.current[id]?.service.dispose();
    }
  };
  const tabsRef = useRef(tabs);
  const connectionsRef = useRef(connections);
  const activeTabIdRef = useRef(activeTabId);
  /** 供异步流程读取最新会话状态（避免闭包里的旧快照）。 */
  const sessionsRef = useRef(sessions);

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  useEffect(() => {
    connectionsRef.current = connections;
  }, [connections]);

  useEffect(() => {
    activeTabIdRef.current = activeTabId;
  }, [activeTabId]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  // 记住左侧对象树宽度，下次启动沿用。
  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    } catch {
      // 存不下也不影响本次拖动。
    }
  }, [sidebarWidth]);

  // 窗口变窄时把对象树宽度收回上限内，避免把查询区挤坏。
  useEffect(() => {
    const onResize = () => {
      const bodyWidth =
        appBodyRef.current?.getBoundingClientRect().width ?? window.innerWidth;
      setSidebarWidth((current) => clampSidebarWidth(current, bodyWidth));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const beginSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    sidebarResizingRef.current = true;
    document.body.classList.add('is-resizing-sidebar');
  };

  const moveSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!sidebarResizingRef.current) return;
    const body = appBodyRef.current;
    if (!body) return;
    const rect = body.getBoundingClientRect();
    if (rect.width <= 0) return;
    setSidebarWidth(clampSidebarWidth(event.clientX - rect.left, rect.width));
  };

  const endSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!sidebarResizingRef.current) return;
    sidebarResizingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.classList.remove('is-resizing-sidebar');
  };

  const resetSidebarWidth = () => {
    const bodyWidth =
      appBodyRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    setSidebarWidth(clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH, bodyWidth));
  };

  // 每 30 秒把标签 SQL 写入 localStorage；退出前再保存一次，作为崩溃恢复草稿。
  useEffect(() => {
    const save = () => {
      if (!persistDraftTabs(tabsRef.current, activeTabIdRef.current)) return;
      setTabs((current) =>
        current.some((tab) => tab.dirty)
          ? current.map((tab) => (tab.dirty ? { ...tab, dirty: false } : tab))
          : current,
      );
    };

    const timer = window.setInterval(save, 30_000);
    window.addEventListener('beforeunload', save);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('beforeunload', save);
    };
  }, []);

  useEffect(() => {
    const api = window.dbcraft;
    if (!api) return;

    let cancelled = false;
    api.app
      .getInfo()
      .then((info) => {
        if (!cancelled) setAppInfo(info);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, []);

  // 启动时载入本地设置；失败时使用默认值，不阻塞应用。
  useEffect(() => {
    const api = window.dbcraft;
    if (!api) return;
    let cancelled = false;
    api.settings
      .get()
      .then((result) => {
        if (!cancelled && result.ok) setSettings(result.settings);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // 主题只影响渲染层样式与 RevoGrid 主题，不写数据库。
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true,
  );
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return;
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  const effectiveTheme =
    settings.theme === 'system' ? (systemDark ? 'dark' : 'light') : settings.theme;
  useEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme;
  }, [effectiveTheme]);

  // 编辑器字号/字体/Tab 宽度通过 CSS 变量生效，避免每个组件单独传参。
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty('--editor-font-size', `${settings.editorFontSize}px`);
    root.setProperty(
      '--sql-font-family',
      EDITOR_FONT_FAMILIES[
        settings.editorFontFamily as keyof typeof EDITOR_FONT_FAMILIES
      ] ?? EDITOR_FONT_FAMILIES.default,
    );
    root.setProperty('--sql-tab-size', String(settings.editorTabSize));
  }, [settings.editorFontSize, settings.editorFontFamily, settings.editorTabSize]);

  // 启动时从主进程元数据库载入已保存连接；密码不会回到渲染层。
  useEffect(() => {
    const api = window.dbcraft;
    if (!api) return;

    let cancelled = false;
    api.connection
      .list()
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setConnections(result.connections);
        } else {
          setNotice({ id: Date.now(), kind: 'error', text: result.message });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setNotice({ id: Date.now(), kind: 'error', text: '读取已保存连接失败。' });
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // 拖入 SQLite 文件时直接打开新建连接对话框。
  useEffect(() => {
    const api = window.dbcraft;
    if (!api) return;
    const onDragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      const file = event.dataTransfer?.files?.[0];
      if (!file) return;
      event.preventDefault();
      const path = api.file.getPathForFile(file);
      if (!path || !/\.(db|sqlite|sqlite3)$/i.test(path)) {
        showNotice('error', '只支持拖入 .db / .sqlite / .sqlite3 文件。');
        return;
      }
      setConnectionDialog({
        mode: 'create',
        initial: {
          type: 'sqlite',
          filePath: path,
          name: file.name.replace(/\.(db|sqlite|sqlite3)$/i, '') || 'SQLite',
          group: '',
          env: 'dev',
        },
      });
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  // 启动只恢复标签与 SQL，不自动建连：连接由标签右键「连接」或首次执行/操作按需建立，
  // 避免打开应用即静默连上（尤其是生产库）所有绑定连接。

  useEffect(() => {
    return () => {
      if (noticeTimer.current !== null) {
        window.clearTimeout(noticeTimer.current);
      }
    };
  }, []);

  // PRD 4.3.2：Ctrl/Cmd+E 打开查询历史；弹窗已打开时不叠加。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchesShortcut(event, settings.shortcuts.history)) return;
      if (event.defaultPrevented) return;
      if (document.querySelector('.modal-backdrop')) return;
      event.preventDefault();
      setHistoryOpen(true);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settings.shortcuts.history]);

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? EMPTY_TAB;
  const connectionForTab = (tab: QueryTab): SavedConnection | null =>
    connections.find((connection) => connection.id === tab.connectionId) ??
    tab.connectionSnapshot ??
    null;
  const activeConnection = connectionForTab(activeTab);
  const activeRuntime = sessions[activeTab.id] ?? null;
  // 对象搜索页签拥有自己的会话（sessionId 就是 tab id），
  // 不读取对象树 browse 会话的数据库/状态，避免与左侧树共享物理连接。
  const activeSearchSessionId =
    activeTab.kind === 'object-search' ? activeTab.id : '';
  const activeSearchSession = activeSearchSessionId
    ? sessions[activeSearchSessionId] ?? null
    : null;
  const activeSearchRuntime = objectSearchRuns[activeTab.id] ?? null;
  const activeSearchDatabases = activeSearchSessionId
    ? (databasesByTab[activeSearchSessionId] ?? []).filter(isDatabaseSelectable)
    : [];
  const activeSearchState =
    activeTab.kind === 'object-search'
      ? activeTab.objectSearch ??
        createObjectSearchState(
          activeConnection?.input.type ?? 'sqlite',
          activeTab.connectionId ?? '',
        )
      : null;
  // 单库搜索时优先显示用户在“范围”里选中的库。
  const activeSearchDatabase = activeSearchSessionId
    ? (activeSearchState?.scope === 'current-database'
        ? activeSearchState.database?.trim()
        : '') ||
      currentDatabaseByTab[activeSearchSessionId] ||
      activeSearchDatabases[0]?.name ||
      (activeConnection?.input.type === 'sqlite'
        ? 'main'
        : activeConnection?.input.database) ||
      null
    : null;
  const activeSearchConnectionDeleted = Boolean(
    activeTab.connectionId &&
      !connections.some((connection) => connection.id === activeTab.connectionId),
  );
  const activeSchema = schemas[activeTab.id] ?? [];
  const activeAgentJob =
    activeTab.kind === 'agent-detail' ? (activeTab.agentJob ?? null) : null;
  const activeRun = runs[activeTab.id] ?? EMPTY_RUN;
  const activeExplainRun = explainRuns[activeTab.id] ?? null;
  const activeResultView = resultViews[activeTab.id] ?? 'results';
  const activePlanView = planViews[activeTab.id] ?? 'graph';
  /** 保存连接对应的运行状态：同一保存连接可能被多个标签使用，browse 会话也计入。 */
  const connectionStates = useMemo(() => {
    const states: Record<string, SessionStatus> = {};
    const merge = (
      connectionId: string | null | undefined,
      runtime: SessionRuntime | undefined,
    ) => {
      if (!connectionId || !runtime || runtime.status === 'idle') return;
      const current = states[connectionId];
      if (runtime.status === 'ready' || current === undefined) {
        states[connectionId] = runtime.status;
      } else if (runtime.status === 'opening' && current !== 'ready') {
        states[connectionId] = 'opening';
      } else if (runtime.status === 'error' && current !== 'ready' && current !== 'opening') {
        states[connectionId] = 'error';
      }
    };
    for (const tab of tabs) merge(tab.connectionId, sessions[tab.id]);
    // 浏览连接独立持有 browse-<connectionId> 会话；切换浏览不再关闭旧会话，
    // 因此这里把仍然存活的 browse 会话也聚合到连接状态点上。
    for (const [sessionId, runtime] of Object.entries(sessions)) {
      if (sessionId.startsWith('browse-')) {
        merge(sessionId.slice('browse-'.length), runtime);
      }
    }
    return states;
  }, [tabs, sessions]);
  /** 每个连接最近一次会话失败原因；状态点悬停和树内错误都用它。 */
  const connectionErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    const record = (connectionId: string | null | undefined, runtime: SessionRuntime | undefined) => {
      if (!connectionId || !runtime || runtime.status !== 'error') return;
      errors[connectionId] ??= runtime.message ?? '连接失败';
    };
    for (const tab of tabs) record(tab.connectionId, sessions[tab.id]);
    for (const [sessionId, runtime] of Object.entries(sessions)) {
      if (sessionId.startsWith('browse-')) {
        record(sessionId.slice('browse-'.length), runtime);
      }
    }
    return errors;
  }, [tabs, sessions]);
  const activeDatabases = (databasesByTab[activeTab.id] ?? []).filter(
    isDatabaseSelectable,
  );
  const activeVersion = sessions[activeTab.id]?.version ?? '';
  const completionGroups = useMemo<CompletionGroups>(() => {
    const dialect = activeConnection?.input.type ?? null;
    const profile = dialect ? dialectProfile(dialect) : null;
    // 常规 FROM/JOIN 只给用户对象；sys/INFORMATION_SCHEMA 通过 schema 候选进入，
    // 避免系统对象（MSSQL 约 1,800 个）淹没用户表。
    const userSchema = activeSchema.filter(
      (object) => !profile?.isSystemSchemaObject(object),
    );
    const schemaNames = Array.from(
      new Set(
        userSchema
          .map((object) => object.schema)
          .filter((name): name is string => Boolean(name)),
      ),
    );
    if (dialect === 'mssql') {
      for (const schema of ['sys', 'INFORMATION_SCHEMA']) {
        if (!schemaNames.some((name) => name.toLowerCase() === schema.toLowerCase())) {
          schemaNames.push(schema);
        }
      }
    }
    return {
      keywords: keywordCompletions(dialect, activeVersion),
      functions: functionCompletions(dialect),
      objects: userSchema.map((object) => ({
        name: object.name,
        // 表值函数/DMF 在补全里按视图参与 FROM/JOIN；对象树暂不展示。
        kind: object.type === 'function' ? ('view' as const) : object.type,
        schema: object.schema,
      })),
      schemas: schemaNames,
      databases: [
        ...activeDatabases.map((database) => database.name),
        ...extractAttachedDatabases(activeTab.sql ?? ''),
      ],
    };
  }, [activeSchema, activeConnection?.input.type, activeDatabases, activeTab.sql, activeVersion]);

  const requestCompletion = async (
    context: CompletionContext,
  ): Promise<CompletionCandidate[]> => {
    const tab = activeTab;
    const connection = activeConnection;
    if (!connection || sessions[tab.id]?.status !== 'ready') return [];
    const api = window.dbcraft;
    if (!api) return [];
    const dialect = connection.input.type;
    const database =
      currentDatabaseByTab[tab.id] ??
      (dialect === 'sqlite' ? 'main' : connection.input.database);
    const store = metadataStoreFor(tab.id);
    const service = completionServiceFor(tab.id, dialect, store);
    return service.complete(context, {
      database,
      databases: (databasesByTab[tab.id] ?? [])
        .filter(isDatabaseSelectable)
        .map((item) => item.name),
      activeSchema,
      lowerCaseTableNames: sessions[tab.id]?.lowerCaseTableNames,
      completionTableAlias: settings.completionTableAlias,
      analyze: (statement, targetDialect) =>
        analyzeStatement(statement, targetDialect),
    });
  };

  const tabLabels = useMemo(() => {
    const labels: Record<string, string> = {};
    for (const tab of tabs) {
      const connection =
        connections.find((item) => item.id === tab.connectionId) ??
        tab.connectionSnapshot ??
        null;
      const browseId =
        tab.kind === 'object-search' && tab.connectionId
          ? browseSessionId(tab.connectionId)
          : tab.id;
      const database =
        tab.table?.database ??
        currentDatabaseByTab[browseId] ??
        (connection && connection.input.type !== 'sqlite' ? connection.input.database : '');
      const base =
        tab.customTitle ??
        (tab.kind === 'object-search' && tab.objectSearch?.query.trim()
          ? `搜索 · ${tab.objectSearch.query.trim().slice(0, 40)}`
          : tab.title);
      const prefix = connection
        ? `${connection.input.name}${database ? ` · ${database}` : ''} · `
        : '';
      labels[tab.id] = `${prefix}${base}`;
    }
    return labels;
  }, [tabs, connections, currentDatabaseByTab]);
  /** 每个标签对应的数据库方言，供标签栏用颜色区分 SQLite / MySQL 系 / MSSQL。 */
  const tabDialects = useMemo(() => {
    const dialects: Record<string, DatabaseType | null> = {};
    for (const tab of tabs) {
      const connection =
        connections.find((item) => item.id === tab.connectionId) ??
        tab.connectionSnapshot ??
        null;
      dialects[tab.id] = connection?.input.type ?? null;
    }
    return dialects;
  }, [tabs, connections]);
  const tabStatuses = useMemo(() => {
    const statuses: Record<
      string,
      { running: boolean; error: boolean; dirty: boolean; connection: SessionStatus }
    > = {};
    for (const tab of tabs) {
      // 每个页签（含对象搜索）都使用自己的会话；sessionId 就是 tab id。
      const runtime = sessions[tab.id];
      statuses[tab.id] = {
        running: Boolean(runningTabs[tab.id]),
        // 查询失败只在结果面板/状态栏提示，不把标签连接点染红：
        // 标签点保持连接状态（已连接为绿），只有会话本身失败才显示红点。
        error: runtime?.status === 'error',
        dirty: Boolean(tab.dirty) || countPendingEdits(pendingTableEdits[tab.id]) > 0,
        connection: runtime?.status ?? 'idle',
      };
    }
    return statuses;
  }, [tabs, sessions, runningTabs, runs, pendingTableEdits]);
  const activeSessionCount = Object.values(sessions).filter(
    (runtime) => runtime.status === 'ready' || runtime.status === 'opening',
  ).length;
  const browseViews = useMemo(() => {
    const views: Record<string, BrowseConnectionView> = {};
    for (const [sessionId, runtime] of Object.entries(sessions)) {
      if (!sessionId.startsWith('browse-')) continue;
      const connectionId = sessionId.slice('browse-'.length);
      views[connectionId] = {
        status: runtime.status,
        ...(runtime.message ? { message: runtime.message } : {}),
        schemaObjects: schemas[sessionId] ?? [],
        databases: databasesByTab[sessionId] ?? [],
        objectsByDatabase: dbObjectsByTab[sessionId] ?? {},
        currentDatabase: currentDatabaseByTab[sessionId] ?? null,
        databaseLoading: dbLoadingByTab[sessionId] ?? null,
        tableExtras: tableExtrasByTab[sessionId] ?? {},
        showSystemObjects: showSystemObjects[sessionId] ?? false,
        schemaLoading: schemaLoadingId === sessionId,
      };
    }
    return views;
  }, [
    sessions,
    schemas,
    databasesByTab,
    dbObjectsByTab,
    currentDatabaseByTab,
    dbLoadingByTab,
    tableExtrasByTab,
    showSystemObjects,
    schemaLoadingId,
  ]);
  const running = Boolean(runningTabs[activeTab.id]);
  const activeTransaction = transactions[activeTab.id] ?? IDLE_TRANSACTION;
  const activeTableMeta = tableMetas[activeTab.id] ?? null;
  const activeInvalidCells = invalidCellsByTab[activeTab.id] ?? EMPTY_INVALID_CELLS;
  const pendingEditCount = countPendingEdits(pendingTableEdits[activeTab.id]);
  const committing = Boolean(committingTabs[activeTab.id]);
  const canUndoEdit = (editHistory[activeTab.id]?.length ?? 0) > 0;
  const canEnableNoPk = activeTableMeta?.reasonCode === 'no-primary-key';
  const activeNoPkMode = canEnableNoPk && noPkMode[activeTab.id] === true;
  const activePkEditMode =
    (activeTableMeta?.primaryKey.length ?? 0) > 0 && pkEditMode[activeTab.id] === true;
  const canEnableIdentityInsert =
    activeTableMeta?.columns.some((column) => column.autoIncrement) ?? false;
  const activeIdentityInsert =
    canEnableIdentityInsert && identityInsertMode[activeTab.id] === true;
  const tableEditable = activeTableMeta?.editable === true || activeNoPkMode;
  const activeInsertCount = Object.keys(
    pendingTableEdits[activeTab.id]?.inserts ?? {},
  ).length;
  const editableFromRow = activeNoPkMode
    ? (runs[activeTab.id]?.rows.length ?? 0) - activeInsertCount
    : undefined;

  /** 每次修改前保存快照，撤销时恢复行数据与待提交状态（最多 30 步）。 */
  const snapshotTableEdit = (tabId: string) => {
    const run = runs[tabId];
    if (!run) return;
    const pending = pendingTableEdits[tabId] ?? emptyPendingTableEdits();
    setEditHistory((current) => {
      const list = [
        ...(current[tabId] ?? []),
        {
          rows: run.rows.map((row) => [...row]),
          pending: structuredClone(pending),
          invalid: { ...(invalidCellsByTab[tabId] ?? {}) },
        },
      ];
      return { ...current, [tabId]: list.slice(-30) };
    });
  };

  const clearEditHistory = (tabId: string) => {
    setEditHistory((current) => {
      if (!current[tabId]) return current;
      const next = { ...current };
      delete next[tabId];
      return next;
    });
  };

  const showNotice = (kind: Notice['kind'], text: string) => {
    setNotice({ id: Date.now(), kind, text });
    if (noticeTimer.current !== null) {
      window.clearTimeout(noticeTimer.current);
    }
    noticeTimer.current = window.setTimeout(() => setNotice(null), 6000);
  };

  const loadDatabaseObjects = async (
    tabId: string,
    database: string,
    options: { activate?: boolean; force?: boolean; includeSystemObjects?: boolean } = {},
  ) => {
    const api = window.dbcraft;
    if (!api) return;
    const cached = dbObjectsByTab[tabId]?.[database];
    if (cached && !options.force) {
      if (options.activate) {
        setCurrentDatabaseByTab((current) => ({ ...current, [tabId]: database }));
        setSchemas((current) => ({ ...current, [tabId]: cached }));
      }
      return;
    }

    setSchemaLoadingId(tabId);
    setDbLoadingByTab((current) => ({ ...current, [tabId]: database }));
    try {
      const result = await api.schema.get(tabId, {
        includeSystemObjects:
          options.includeSystemObjects ?? (showSystemObjects[tabId] ?? false),
        database,
      });
      if (!result.ok) {
        showNotice('error', result.message);
        return;
      }
      setDbObjectsByTab((current) => ({
        ...current,
        [tabId]: { ...(current[tabId] ?? {}), [database]: result.objects },
      }));
      if (options.activate || currentDatabaseByTab[tabId] === database) {
        setSchemas((current) => ({ ...current, [tabId]: result.objects }));
      }
      if (options.activate) {
        setCurrentDatabaseByTab((current) => ({ ...current, [tabId]: database }));
      }
    } catch (error) {
      showNotice('error', error instanceof Error ? error.message : '加载对象树失败。');
    } finally {
      setDbLoadingByTab((current) =>
        current[tabId] === database ? { ...current, [tabId]: null } : current,
      );
      setSchemaLoadingId((current) => (current === tabId ? null : current));
    }
  };

  /**
   * 刷新会话已经加载过的所有库对象，而不只刷新“当前库”。
   * 对象树可以同时展开多个库，可会话只有一个当前库；DDL（例如在非当前库新建视图）
   * 后如果只刷新当前库，其他展开的库会一直停在旧缓存，只能断开重连才显示新对象。
   */
  const reloadLoadedDatabases = async (
    tabId: string,
    databases: string[],
    includeSystemObjects: boolean,
  ) => {
    await Promise.all(
      databases.map((database) =>
        loadDatabaseObjects(tabId, database, {
          force: true,
          includeSystemObjects,
        }),
      ),
    );
  };

  const loadDatabases = async (tabId: string, includeSystemObjects?: boolean) => {
    const api = window.dbcraft;
    if (!api) return;
    const include = includeSystemObjects ?? (showSystemObjects[tabId] ?? false);
    // 刷新前记下已加载的库：刷新按钮/DDL 后自动刷新时要一并重载。
    const loadedDatabases = Object.keys(dbObjectsByTab[tabId] ?? {});
    setSchemaLoadingId(tabId);
    try {
      const result = await api.schema.databases(tabId);
      if (!result.ok) {
        setDatabasesByTab((current) => ({ ...current, [tabId]: [] }));
        setSchemas((current) => ({ ...current, [tabId]: [] }));
        showNotice('error', result.message);
        return;
      }
      const databases = result.databases;
      setDatabasesByTab((current) => ({ ...current, [tabId]: databases }));
      // 只刷新仍存在且可访问的库：恢复中/镜像 secondary 不能跨库读取。
      const accessibleNames = new Set(
        databases.filter(isDatabaseSelectable).map((database) => database.name),
      );
      const reloadOthers = (current: string) =>
        reloadLoadedDatabases(
          tabId,
          loadedDatabases.filter(
            (name) => name !== current && accessibleNames.has(name),
          ),
          include,
        );
      // 不把“第一个数据库”当成当前库：MySQL 会话没有 USE 过时 DATABASE() 为空，
      // 伪造当前库会让下拉框显示已选中，但服务器端仍报 1046。
      // 但连接配置里填了数据库时，会话就是用它连上的；服务器没回报当前库时用它兜底。
      const reported = databases.find((database) => database.current)?.name ?? '';
      // 新建标签时 setTabs 尚未落到闭包，用 ref 读取最新绑定关系，
      // 否则刚打开的对象搜索/查询标签拿不到连接配置里的默认库。
      const connectionId = tabId.startsWith('browse-')
        ? tabId.slice('browse-'.length)
        : tabsRef.current.find((tab) => tab.id === tabId)?.connectionId;
      const connection = connectionsRef.current.find(
        (item) => item.id === connectionId,
      );
      const configured =
        connection && connection.input.type !== 'sqlite'
          ? connection.input.database.trim()
          : '';
      const current = reported || configured;
      const currentInfo = current
        ? databases.find((database) => database.name === current)
        : undefined;
      if (!current || (currentInfo && !isDatabaseSelectable(currentInfo))) {
        // 当前库可能正在恢复/是镜像 secondary：保留名字用于展示，但不加载对象。
        setCurrentDatabaseByTab((currentDb) => ({ ...currentDb, [tabId]: current }));
        setSchemas((currentSchemas) => ({ ...currentSchemas, [tabId]: [] }));
        await reloadOthers('');
        return;
      }
      setCurrentDatabaseByTab((currentDb) => ({ ...currentDb, [tabId]: current }));
      await loadDatabaseObjects(tabId, current, {
        activate: true,
        force: true,
        includeSystemObjects: include,
      });
      await reloadOthers(current);
    } catch (error) {
      setSchemas((current) => ({ ...current, [tabId]: [] }));
      showNotice('error', error instanceof Error ? error.message : '加载对象树失败。');
    } finally {
      setSchemaLoadingId((current) => (current === tabId ? null : current));
    }
  };

  /** 兼容旧调用：刷新某个标签的数据库列表和当前库对象。 */
  const loadSchema = async (sessionId: string, includeSystemObjects: boolean) => {
    await loadDatabases(sessionId, includeSystemObjects);
  };

  const switchDatabase = async (tabId: string, database: string): Promise<boolean> => {
    const api = window.dbcraft;
    if (!api) return false;
    // SQLite 是单库（main/main 之外的 ATTACH 也不通过 USE 切换），直接当作已切换。
    // 用 ref 读取最新标签/连接：双击表打开表数据页时，新标签刚 setTabs，
    // 当前异步流程的闭包里还看不到它，否则跨库表页会被误判成“没有可用连接”。
    const tab = tabsRef.current.find((item) => item.id === tabId);
    const connectionId = tabId.startsWith('browse-')
      ? tabId.slice('browse-'.length)
      : tab?.connectionId;
    const connection = connectionsRef.current.find((item) => item.id === connectionId);
    if (connection?.input.type === 'sqlite') return true;
    const targetInfo = databasesByTab[tabId]?.find(
      (item) => item.name === database,
    );
    if (targetInfo && !isDatabaseSelectable(targetInfo)) {
      showNotice('error', `数据库「${database}」当前不可访问，无法切换。`);
      return false;
    }
    invalidateUserMetadata(tabId);
    // 启动恢复/手动断开后的标签可能还没有会话；直接 USE 会让主进程返回
    // 「会话未打开，请重新连接」，从左侧树删除视图等操作会因此失败。
    const sessionTab: QueryTab | null =
      tab ??
      (connection
        ? { id: tabId, title: '', sql: '', connectionId: connection.id }
        : null);
    const useDatabase = () => api.schema.useDatabase(tabId, database);
    const sessionConnectionId = sessionTab?.connectionId;
    try {
      if (!sessionTab || !sessionConnectionId) {
        showNotice('error', '当前标签没有可用连接，请先连接。');
        return false;
      }
      // 建连失败时 openTabSession 已展示具体原因，这里不再覆盖成通用提示。
      if (!(await ensureTabSession(sessionTab, sessionConnectionId))) return false;
      let result = await useDatabase();
      if (!result.ok && isSessionMissingMessage(result.message)) {
        // 渲染层状态可能滞后（主进程会话已失效）：强制重连后重试一次。
        const reopened = await ensureTabSession(sessionTab, sessionConnectionId, {
          force: true,
        });
        if (!reopened) {
          showNotice('error', result.message);
          return false;
        }
        result = await useDatabase();
      }
      if (!result.ok) {
        showNotice('error', result.message);
        return false;
      }
      setCurrentDatabaseByTab((current) => ({ ...current, [tabId]: database }));
      setDatabasesByTab((current) => ({
        ...current,
        [tabId]: (current[tabId] ?? []).map((item) => ({
          ...item,
          current: item.name === database,
        })),
      }));
      await loadDatabaseObjects(tabId, database, { activate: true });
      return true;
    } catch (error) {
      showNotice('error', error instanceof Error ? error.message : '切换数据库失败。');
      return false;
    }
  };

  /** 确保标签会话已切到目标数据库；用于跨库表格/DDL 操作。 */
  const ensureDatabase = async (tabId: string, database?: string): Promise<boolean> => {
    if (!database) return true;
    if (currentDatabaseByTab[tabId] === database) return true;
    return switchDatabase(tabId, database);
  };

  /** 在目标数据库中执行一个 UI 动作（切换失败则不动）。 */
  const withDatabase = async (
    database: string | undefined,
    action: () => void | Promise<void>,
  ) => {
    if (database && activeConnection && activeConnection.input.type !== 'sqlite') {
      const ok = await ensureDatabase(activeTab.id, database);
      if (!ok) return;
    }
    await action();
  };

  const loadTableExtras = async (
    database: string,
    table: string,
    sessionId: string = activeTab.id,
    force = false,
  ) => {
    const api = window.dbcraft;
    if (!api) return;
    const tabId = sessionId;
    const key = tableExtrasKey(database, table);
    if (!force && tableExtrasByTab[tabId]?.[key]) return;

    setTableExtrasLoadingKey(key);
    try {
      const result = await api.schema.tableExtras(tabId, database, table);
      if (!result.ok) {
        showNotice('error', result.message);
        return;
      }
      setTableExtrasByTab((current) => ({
        ...current,
        [tabId]: { ...(current[tabId] ?? {}), [key]: result.extras },
      }));
    } catch (error) {
      showNotice('error', error instanceof Error ? error.message : '加载表子对象失败。');
    } finally {
      setTableExtrasLoadingKey((current) => (current === key ? null : current));
    }
  };

  /** 表数据页需要主键/列信息才能开启编辑；视图或无主键表保持只读。 */
  const loadTableMeta = async (tab: QueryTab): Promise<TableMeta | null> => {
    const api = window.dbcraft;
    if (!api || !tab.table) return null;

    const tabConnection = connectionForTab(tab);
    if (tab.table.database && tabConnection?.input.type !== 'sqlite') {
      const switched = await ensureDatabase(tab.id, tab.table.database);
      if (!switched) return null;
    }

    try {
      const result = await api.schema.table(
        tab.id,
        tab.table.name,
        tab.table.kind ?? 'table',
      );
      setTableMetas((current) => ({ ...current, [tab.id]: result.ok ? result.meta : null }));
      if (!result.ok) {
        showNotice('error', `读取表结构失败：${result.message}`);
        return null;
      }
      return result.meta;
    } catch (error) {
      setTableMetas((current) => ({ ...current, [tab.id]: null }));
      showNotice(
        'error',
        error instanceof Error ? error.message : '读取表结构失败。',
      );
      return null;
    }
  };

  const closeTabSession = async (tabId: string) => {
    const api = window.dbcraft;
    setSessions((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    setSchemas((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    setDatabasesByTab((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    setDbObjectsByTab((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    setCurrentDatabaseByTab((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    setDbLoadingByTab((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    setTableExtrasByTab((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });
    if (tabId.startsWith('browse-')) {
      // browse 会话关闭后，该连接的 Agent 作业缓存也会过期。
      const connectionId = tabId.slice('browse-'.length);
      setAgentJobsByConnection((current) => {
        if (!(connectionId in current)) return current;
        const next = { ...current };
        delete next[connectionId];
        return next;
      });
    }
    setTransactions((current) => {
      const next = { ...current };
      delete next[tabId];
      return next;
    });

    if (!api) return;
    await api.session.close(tabId).catch(() => undefined);
  };

  const openTabSession = async (
    tab: QueryTab,
    connectionId: string,
    database?: string,
  ): Promise<boolean> => {
    const api = window.dbcraft;
    if (!api) {
      setSessions((current) => ({
        ...current,
        [tab.id]: { status: 'error', message: 'IPC 未就绪' },
      }));
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return false;
    }

    setSessions((current) => ({
      ...current,
      [tab.id]: { status: 'opening' },
    }));

    try {
      const result = await api.connection.open(tab.id, connectionId);
      if (result.ok) {
        setSessions((current) => ({
          ...current,
          [tab.id]: {
            status: 'ready',
            message: result.message,
            version: result.serverVersion,
            lowerCaseTableNames: result.lowerCaseTableNames,
            readonly: result.readonly === true,
          },
        }));
        setConnections((current) => {
          const target = current.find((item) => item.id === connectionId);
          if (!target) return current;
          return [target, ...current.filter((item) => item.id !== connectionId)];
        });
        // SQLite 没有 USE；即使调用方传了 main，也不能走切库 IPC。
        const connection = connections.find((item) => item.id === connectionId);
        const databaseToUse =
          connection?.input.type === 'sqlite' ? undefined : database;
        if (databaseToUse) {
          const used = await api.schema.useDatabase(tab.id, databaseToUse);
          if (!used.ok) {
            showNotice('error', used.message);
            return false;
          }
        }
        await loadSchema(tab.id, showSystemObjects[tab.id] ?? false);
        return true;
      }

      setSessions((current) => ({
        ...current,
        [tab.id]: { status: 'error', message: result.message },
      }));
      showNotice('error', result.message);
      return false;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSessions((current) => ({
        ...current,
        [tab.id]: { status: 'error', message },
      }));
      showNotice('error', message);
      return false;
    }
  };

  /**
   * 确保标签会话可用；没建连时按需建立，正在打开时等它结束。
   * `force` 用于主进程已丢失会话、但渲染层状态仍是 ready 的情况（强制重连）。
   */
  const ensureTabSession = async (
    tab: QueryTab,
    connectionId: string,
    options: { force?: boolean } = {},
  ): Promise<boolean> => {
    if (!options.force && sessionsRef.current[tab.id]?.status === 'ready') return true;
    const pending = openingSessions.current[tab.id];
    if (pending) return pending;
    if (!options.force && sessionsRef.current[tab.id]?.status === 'opening') {
      // 打开由别处发起（例如连接右键「查询」），等状态落定后再继续，避免重复建连。
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const status = sessionsRef.current[tab.id]?.status;
        if (status === 'ready') return true;
        if (status !== 'opening') return false;
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }
      return false;
    }
    const promise = openTabSession(tab, connectionId).finally(() => {
      delete openingSessions.current[tab.id];
    });
    openingSessions.current[tab.id] = promise;
    return promise;
  };

  const ensureBrowseSession = async (connectionId: string): Promise<boolean> => {
    const connection = connectionsRef.current.find((item) => item.id === connectionId);
    if (!connection) return false;
    const nextId = browseSessionId(connectionId);
    if (sessionsRef.current[nextId]?.status === 'ready') return true;
    const tab: QueryTab = {
      id: nextId,
      title: '',
      sql: '',
      connectionId,
    };
    return ensureTabSession(tab, connectionId);
  };

  const openBrowseConnection = async (connectionId: string) => {
    // 同一时间只内联一个连接的对象树，但已建立的 browse 会话保留：
    // 绿点继续表示“连接仍然打开”，切回时复用会话而不是重新建连。
    setBrowseConnectionId(connectionId);
    await ensureBrowseSession(connectionId);
  };

  /** 收起对象树只清“焦点”，不关闭 browse 会话；多个连接可同时保持展开。 */
  const collapseBrowseConnection = (connectionId: string) => {
    if (browseConnectionId === connectionId) setBrowseConnectionId(null);
  };

  const refreshBrowse = (connectionId: string) => {
    const id = browseSessionId(connectionId);
    if (sessions[id]?.status === 'ready') {
      // 刷新对象列表时必须同时丢掉表子对象缓存，否则约束/索引还是旧的。
      setTableExtrasByTab((current) => ({ ...current, [id]: {} }));
      void loadSchema(id, showSystemObjects[id] ?? false);
    }
    // 对象树顶部的刷新按钮同时刷新对应 MSSQL 连接的 Agent 作业。
    const connection = connections.find((item) => item.id === connectionId);
    if (connection?.input.type === 'mssql') {
      void loadAgentJobs(connectionId);
    }
  };

  /** 只刷新对象树里某个数据库，不动其他库的缓存与当前库。 */
  const refreshBrowseDatabase = (connectionId: string, database: string) => {
    const id = browseSessionId(connectionId);
    if (sessions[id]?.status !== 'ready') return;
    setTableExtrasByTab((current) => ({ ...current, [id]: {} }));
    void loadDatabaseObjects(id, database, { force: true });
  };

  /** 展开已加载过的库时强制重载该库对象；不清表子对象缓存，避免展开中的文件夹变空。 */
  const reloadBrowseDatabase = (connectionId: string, database: string) => {
    const id = browseSessionId(connectionId);
    if (sessions[id]?.status !== 'ready') return;
    void loadDatabaseObjects(id, database, { force: true });
  };

  const selectBrowseDatabase = async (
    connectionId: string,
    database: string,
  ): Promise<boolean> => {
    return switchDatabase(browseSessionId(connectionId), database);
  };

  const toggleBrowseSystemObjects = (connectionId: string, next: boolean) => {
    const id = browseSessionId(connectionId);
    setShowSystemObjects((current) => ({ ...current, [id]: next }));
    if (sessions[id]?.status === 'ready') {
      setDbObjectsByTab((current) => ({ ...current, [id]: {} }));
      void loadSchema(id, next);
    }
  };

  const loadBrowseTableExtras = (
    connectionId: string,
    database: string,
    table: string,
  ) => {
    void loadTableExtras(database, table, browseSessionId(connectionId));
  };

  /**
   * 从 browse 树打开查询：创建普通 tab，并给它独立 session。
   */
  const openQueryForConnection = async (
    connectionId: string,
    sql: string,
    title: string,
    database?: string,
  ) => {
    const connection = connections.find((item) => item.id === connectionId);
    if (!connection) return;
    const number = tabCounter.current;
    tabCounter.current += 1;
    const tab: QueryTab = {
      id: `query-${number}`,
      title,
      sql,
      connectionId,
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    await openTabSession(tab, connectionId, database);
  };

  const openTableFromBrowse = (connectionId: string, name: string, database?: string) => {
    const connection = connections.find((item) => item.id === connectionId);
    if (!connection) return;
    if (
      activeConnection?.id === connectionId &&
      !activeTab.kind &&
      !activeTab.table
    ) {
      if (database && connection.input.type !== 'sqlite') {
        const status = sessions[activeTab.id]?.status;
        if (status === 'ready') {
          void ensureDatabase(activeTab.id, database);
        } else if (status === 'idle' || status === 'error') {
          // 没有可用会话时直接按目标库打开，避免对未打开的会话执行 USE
          // 弹出「会话未打开」；opening 状态的在途打开已经带上了目标库。
          void openTabSession(activeTab, connection.id, database);
        }
      }
      updateSql(buildTablePreviewSql(connection.input.type, name));
      showNotice('info', `已填入 ${name} 查询，按 Ctrl+Enter 执行。`);
      return;
    }
    void openQueryForConnection(
      connectionId,
      buildTablePreviewSql(connection.input.type, name),
      `查询 · ${name}`,
      database,
    );
  };

  /**
   * 对象树单击视图/存储过程：读取 DDL 并打开「定义 · 名称」标签。
   * 与 F12 共用 qualifiedDefinitionName，避免 MSSQL dbo 短名跨库时把库名当 schema。
   */
  const openObjectDefinitionFromBrowse = async (
    connectionId: string,
    name: string,
    kind: DdlObjectKind,
    database?: string,
    schema?: string,
  ) => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }
    const connection = connections.find((item) => item.id === connectionId);
    if (!connection) {
      showNotice('error', '保存连接已删除，无法查看定义。');
      return;
    }
    const sessionId = browseSessionId(connectionId);
    if (sessions[sessionId]?.status !== 'ready') {
      showNotice('error', '对象树连接尚未就绪，请重新展开连接后再试。');
      return;
    }
    const objectName = qualifiedDefinitionName(connection.input.type, {
      name,
      schema,
    });
    const result = await api.ddl.get(
      sessionId,
      objectName,
      kind,
      database ? { database } : {},
    );
    if (!result.ok) {
      showNotice('error', result.message);
      return;
    }
    await openQueryForConnection(
      connectionId,
      result.ddl,
      `定义 · ${name}`,
      database,
    );
  };

  /** 对象树表子对象文件夹的「新建」：只打开模板，不自动执行。 */
  const openNewTableExtra = (
    connectionId: string,
    database: string,
    table: string,
    folder: TableExtraFolder,
  ) => {
    const connection = connections.find((item) => item.id === connectionId);
    if (!connection) {
      showNotice('error', '保存连接已删除，无法新建该对象。');
      return;
    }
    const label =
      folder === 'constraints' ? '约束' : folder === 'triggers' ? '触发器' : '索引';
    const sql = buildNewTableExtraSql(connection.input.type, database, table, folder);
    void openQueryForConnection(connectionId, sql, `新建${label} · ${table}`, database);
  };

  /** 对象树某个约束/触发器/索引的「查看 SQL」。 */
  const viewTableExtraSql = async (
    connectionId: string,
    database: string,
    table: string,
    kind: TableExtraKind,
    name: string,
  ) => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }
    const sessionId = browseSessionId(connectionId);
    if (sessions[sessionId]?.status !== 'ready') {
      showNotice('error', '对象树连接尚未就绪，请重新展开连接后再试。');
      return;
    }
    const result = await api.schema.tableExtraDdl(sessionId, database, table, kind, name);
    if (!result.ok) {
      showNotice('error', result.message);
      return;
    }
    const label =
      kind === 'constraint' ? '约束' : kind === 'trigger' ? '触发器' : '索引';
    await openQueryForConnection(connectionId, result.ddl, `${label} · ${name}`, database);
  };

  const openTableDataFromBrowse = async (
    connectionId: string,
    name: string,
    kind: 'table' | 'view',
    database?: string,
  ) => {
    const connection = connections.find((item) => item.id === connectionId);
    if (!connection) return;
    const tableDatabase = connection.input.type === 'sqlite' ? undefined : database;
    const pageSize = 200;
    const number = tabCounter.current;
    tabCounter.current += 1;
    const tab: QueryTab = {
      id: `query-${number}`,
      title: `表 · ${tableDatabase ? `${tableDatabase}.` : ''}${name}`,
      sql: '',
      connectionId,
      table: {
        name,
        kind,
        ...(tableDatabase ? { database: tableDatabase } : {}),
        page: 0,
        pageSize,
      },
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    setRuns((current) => {
      const next = { ...current };
      delete next[tab.id];
      return next;
    });
    const ready = await openTabSession(
      tab,
      connectionId,
      connection.input.type === 'sqlite' ? undefined : tableDatabase,
    );
    if (!ready) return;
    const meta = await loadTableMeta(tab);
    const query = buildTablePageQuery(
      connection.input.type,
      name,
      pageSize,
      0,
      null,
      null,
      meta?.rowidAlias ? { rowidAlias: meta.rowidAlias } : undefined,
    );
    const finalTab: QueryTab = {
      ...tab,
      sql: query.sql,
      table: { ...tab.table!, params: query.params },
    };
    setTabs((current) =>
      current.map((item) => (item.id === tab.id ? finalTab : item)),
    );
    await runQuery(query.sql, finalTab, query.params, { internal: true });
  };

  const searchRequestCounter = useRef(0);

  const openObjectSearch = async (
    connectionId: string,
    prefill?: Partial<ObjectSearchState>,
    database?: string,
  ) => {
    const connection = connectionsRef.current.find((item) => item.id === connectionId);
    if (!connection) {
      showNotice('error', '请先选择一个连接。');
      return;
    }
    const targetDatabase = database?.trim() || undefined;
    // 从树上的库发起搜索时只记录目标库：搜索请求本身带 database，
    // 不需要对搜索页签的会话执行 USE，也不改变会话当前库。
    const nextPrefill: Partial<ObjectSearchState> | undefined = targetDatabase
      ? { ...prefill, scope: 'current-database', database: targetDatabase }
      : prefill;

    const existing = tabsRef.current.find(
      (tab) => tab.kind === 'object-search' && tab.connectionId === connectionId,
    );
    if (existing) {
      const currentState =
        existing.objectSearch ??
        createObjectSearchState(connection.input.type, connectionId);
      setTabs((current) =>
        current.map((tab) =>
          tab.id === existing.id
            ? { ...tab, objectSearch: { ...currentState, ...nextPrefill } }
            : tab,
        ),
      );
      if (nextPrefill?.query !== undefined) {
        const runningRuntime = objectSearchRuns[existing.id];
        if (runningRuntime?.requestId) {
          void window.dbcraft?.search.cancel(runningRuntime.requestId).catch(() => undefined);
        }
        setObjectSearchRuns((current) => {
          const runtime = current[existing.id];
          if (!runtime) return current;
          return {
            ...current,
            [existing.id]: {
              ...runtime,
              status: 'idle',
              result: null,
              selectedKey: null,
              progress: null,
              requestId: null,
              error: null,
            },
          };
        });
      }
      setActiveTabId(existing.id);
      // 搜索页签复用自己上次的会话；目标库只记录在搜索状态里。
      await ensureTabSession(existing, connectionId);
      return;
    }

    const number = tabCounter.current;
    tabCounter.current += 1;
    const tab: QueryTab = {
      id: `search-${number}`,
      title: '对象搜索',
      sql: '',
      connectionId,
      kind: 'object-search',
      objectSearch: createObjectSearchState(
        connection.input.type,
        connectionId,
        nextPrefill,
      ),
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    // 对象搜索标签拥有独立物理连接，不占用/不打开对象树 browse 会话。
    await openTabSession(tab, connectionId);
  };

  const updateObjectSearchState = (
    tabId: string,
    patch: Partial<ObjectSearchState>,
  ) => {
    setTabs((current) =>
      current.map((tab) => {
        if (tab.id !== tabId || tab.kind !== 'object-search') return tab;
        const connection = connectionForTab(tab);
        const base =
          tab.objectSearch ??
          createObjectSearchState(connection?.input.type ?? 'sqlite', tab.connectionId ?? '');
        const next = { ...base, ...patch };
        // 选中的数据库不写进本地偏好：库可能已删除，重新打开时回退到会话当前库。
        const shouldPersist = Object.keys(patch).some(
          (key) => key !== 'query' && key !== 'database',
        );
        if (tab.connectionId && shouldPersist) {
          saveObjectSearchPrefs(tab.connectionId, next);
        }
        return { ...tab, objectSearch: next };
      }),
    );
  };

  const runObjectSearch = async (
    tabId: string,
    overrides?: Partial<ObjectSearchState>,
  ) => {
    const api = window.dbcraft;
    const tab = tabs.find((item) => item.id === tabId);
    if (!api || !tab || tab.kind !== 'object-search' || !tab.connectionId) return;
    const connection = connectionForTab(tab);
    if (!connection) {
      showNotice('error', '保存连接已删除，无法继续搜索。');
      return;
    }

    const connectionId = tab.connectionId;
    const state = {
      ...(tab.objectSearch ??
        createObjectSearchState(connection.input.type, connectionId)),
      ...overrides,
    };
    if (overrides) updateObjectSearchState(tabId, overrides);
    if (state.query.trim().length < 2) {
      showNotice('info', '请至少输入 2 个字符。');
      return;
    }
    if (state.types.length === 0) {
      showNotice('info', '请至少选择一种对象类型。');
      return;
    }

    // 搜索使用该页签自己的会话，和对象树 browse 会话完全独立。
    const sessionId = tab.id;
    // 单库搜索优先用用户在“范围”里指定的库；未指定时回退到会话当前库。
    const requestedDatabase =
      state.scope === 'current-database' ? state.database?.trim() ?? '' : '';
    const requestedInfo = requestedDatabase
      ? databasesByTab[sessionId]?.find(
          (database) => database.name === requestedDatabase,
        )
      : undefined;
    const selectedDatabase =
      requestedInfo && !isDatabaseSelectable(requestedInfo)
        ? ''
        : requestedDatabase;
    const knownCurrentDatabase = currentDatabaseByTab[sessionId] ?? '';
    const knownCurrentInfo = databasesByTab[sessionId]?.find(
      (database) => database.name === knownCurrentDatabase,
    );
    const safeCurrentDatabase =
      knownCurrentInfo && !isDatabaseSelectable(knownCurrentInfo)
        ? ''
        : knownCurrentDatabase;
    const targetDatabase =
      selectedDatabase ||
      safeCurrentDatabase ||
      databasesByTab[sessionId]?.find(isDatabaseSelectable)?.name ||
      (connection.input.type === 'sqlite' ? 'main' : connection.input.database) ||
      '';
    if (state.scope === 'current-database' && !targetDatabase) {
      showNotice('info', '请选择要搜索的数据库。');
      return;
    }

    if (sessionsRef.current[sessionId]?.status !== 'ready') {
      const ok = await ensureTabSession(tab, connectionId);
      if (!ok) {
        showNotice('error', '对象搜索会话未连接，请先重新连接。');
        return;
      }
    }

    const previous = objectSearchRuns[tabId];
    if (previous?.requestId) {
      void api.search.cancel(previous.requestId).catch(() => undefined);
    }

    const requestId = `search-${Date.now()}-${searchRequestCounter.current}`;
    searchRequestCounter.current += 1;
    setObjectSearchRuns((current) => ({
      ...current,
      [tabId]: {
        status: 'searching',
        result: null,
        selectedKey: null,
        progress: null,
        requestId,
        error: null,
      },
    }));

    try {
      const result = await api.search.objects({
        sessionId,
        requestId,
        query: state.query.trim(),
        scope: state.scope,
        types: state.types,
        match: state.match,
        ignoreCase: state.ignoreCase,
        includeSystemObjects: state.includeSystemObjects,
        ...(targetDatabase ? { currentDatabase: targetDatabase } : {}),
        limit: state.limit,
        connectionId: connection.id,
        connectionName: connection.input.name,
      });

      if (
        result.ok &&
        result.failures.some((failure) => failure.connectionClosed === true)
      ) {
        setSessions((current) => ({
          ...current,
          [sessionId]: {
            status: 'error',
            message: '搜索超时，对象搜索会话已失效，请重新连接。',
          },
        }));
      }
      setObjectSearchRuns((current) => {
        const runtime = current[tabId];
        // 旧请求的迟到结果不能覆盖新搜索。
        if (!runtime || runtime.requestId !== requestId) return current;
        const first = result.ok ? result.items[0] : null;
        return {
          ...current,
          [tabId]: {
            status: result.ok ? 'done' : 'error',
            result,
            selectedKey: first ? objectSearchItemKey(first) : null,
            progress: null,
            requestId: null,
            error: result.ok ? null : result.message,
          },
        };
      });
    } catch (error) {
      setObjectSearchRuns((current) => {
        const runtime = current[tabId];
        if (!runtime || runtime.requestId !== requestId) return current;
        return {
          ...current,
          [tabId]: {
            status: 'error',
            result: null,
            selectedKey: null,
            progress: null,
            requestId: null,
            error: error instanceof Error ? error.message : String(error),
          },
        };
      });
    }
  };

  const cancelObjectSearchTask = (tabId: string) => {
    const runtime = objectSearchRuns[tabId];
    if (!runtime?.requestId) return;
    void window.dbcraft?.search.cancel(runtime.requestId).catch(() => undefined);
  };

  const fetchSearchDefinition = async (
    connectionId: string,
    item: ObjectSearchItem,
    sessionId: string,
  ): Promise<{ ok: boolean; ddl?: string; message?: string }> => {
    const api = window.dbcraft;
    if (!api) return { ok: false, message: '未检测到 Electron IPC 桥接。' };
    // 搜索页签的读取动作也走它自己的会话，不借用对象树 browse 会话。
    if (sessionsRef.current[sessionId]?.status !== 'ready') {
      const tab = tabsRef.current.find((entry) => entry.id === sessionId) ?? {
        id: sessionId,
        title: '',
        sql: '',
        connectionId,
      };
      const ready = await ensureTabSession(tab, connectionId);
      if (!ready) return { ok: false, message: '对象搜索会话未连接，请重新连接。' };
    }
    const name = item.schema ? `${item.schema}.${item.name}` : item.name;
    const result = await api.ddl.get(sessionId, name, item.type, {
      database: item.database,
    });
    return result.ok
      ? { ok: true, ddl: result.ddl }
      : { ok: false, message: result.message };
  };

  const openSearchDefinition = async (
    connectionId: string,
    item: ObjectSearchItem,
    sessionId: string,
  ) => {
    const result = await fetchSearchDefinition(connectionId, item, sessionId);
    if (!result.ok || !result.ddl) {
      showNotice('error', result.message ?? '无法读取对象定义。');
      return;
    }
    await openQueryForConnection(
      connectionId,
      result.ddl,
      `定义 · ${item.name}`,
      item.database,
    );
  };

  const openSearchData = (connectionId: string, item: ObjectSearchItem) => {
    if (item.type !== 'table' && item.type !== 'view') return;
    const connection = connections.find((entry) => entry.id === connectionId);
    // SQLite 的表数据页只支持 main；附加库用带库名前缀的查询标签打开，避免查错库。
    if (
      connection?.input.type === 'sqlite' &&
      item.database &&
      item.database !== 'main'
    ) {
      const sql = `SELECT * FROM ${quoteIdent('sqlite', item.database)}.${quoteIdent(
        'sqlite',
        item.name,
      )} LIMIT 200;`;
      void openQueryForConnection(
        connectionId,
        sql,
        `查询 · ${item.database}.${item.name}`,
      );
      return;
    }
    void openTableDataFromBrowse(connectionId, item.name, item.type, item.database);
  };

  const generateSearchCall = async (connectionId: string, item: ObjectSearchItem) => {
    if (item.type !== 'procedure' && item.type !== 'function') return;
    const connection = connections.find((entry) => entry.id === connectionId);
    if (!connection) return;
    const dialect = connection.input.type;
    const target =
      dialect === 'mssql'
        ? item.schema
          ? `${quoteIdent('mssql', item.schema)}.${quoteIdent('mssql', item.name)}`
          : quoteIdent('mssql', item.name)
        : `${quoteIdent(dialect, item.database)}.${quoteIdent(dialect, item.name)}`;
    const sql =
      item.type === 'procedure'
        ? dialect === 'mssql'
          ? `EXEC ${target};`
          : `CALL ${target}();`
        : `SELECT ${target}();`;
    await openQueryForConnection(connectionId, sql, `调用 · ${item.name}`, item.database);
  };

  const copySearchDdl = async (
    connectionId: string,
    item: ObjectSearchItem,
    sessionId: string,
  ) => {
    const result = await fetchSearchDefinition(connectionId, item, sessionId);
    if (!result.ok || !result.ddl) {
      showNotice('error', result.message ?? '无法读取对象定义。');
      return;
    }
    try {
      await navigator.clipboard.writeText(result.ddl);
      showNotice('info', `已复制 ${item.qualifiedName} 的 DDL。`);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = result.ddl;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      showNotice(
        copied ? 'info' : 'error',
        copied
          ? `已复制 ${item.qualifiedName} 的 DDL。`
          : '复制失败，请打开定义后手动复制。',
      );
    }
  };

  const copySearchName = async (item: ObjectSearchItem) => {
    try {
      await navigator.clipboard.writeText(item.qualifiedName);
      showNotice('info', '已复制限定名。');
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = item.qualifiedName;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      showNotice(copied ? 'info' : 'error', copied ? '已复制限定名。' : '复制失败。');
    }
  };

  const searchInDatabase = async (connectionId: string, database: string) => {
    // 从树上的库发起搜索：打开/复用搜索页签，把目标库写入搜索状态。
    await openObjectSearch(connectionId, { scope: 'current-database' }, database);
  };

  useEffect(() => {
    const api = window.dbcraft;
    if (!api) return;
    return api.search.onProgress((progress: ObjectSearchProgress) => {
      setObjectSearchRuns((current) => {
        const match = Object.entries(current).find(
          ([, runtime]) => runtime.requestId === progress.requestId,
        );
        if (!match) return current;
        const [tabId, runtime] = match;
        return {
          ...current,
          [tabId]: { ...runtime, status: 'searching', progress },
        };
      });
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (!matchesShortcut(event, settings.shortcuts.objectSearch)) return;
      if (event.defaultPrevented) return;
      if (document.querySelector('.modal-backdrop')) return;
      event.preventDefault();
      if (!activeConnection) {
        showNotice('info', '请先选择一个连接。');
        return;
      }
      void openObjectSearch(activeConnection.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // openObjectSearch 依赖当前 tabs/connections，由 activeConnection 变化触发重新注册。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.shortcuts.objectSearch, activeConnection?.id]);

  /** 为 browse-only 连接的对象操作准备一个活动 tab；返回是否可用。 */
  /**
   * 找到/创建某个保存连接可用的查询标签，并返回它。
   * 树上的「新建视图」需要拿到具体 tab 才能先切库；其他调用只关心是否成功。
   */
  const ensureQueryTabForConnection = async (
    connectionId: string,
  ): Promise<QueryTab | null> => {
    const connection = connections.find((item) => item.id === connectionId);
    if (!connection) {
      showNotice('error', '保存连接已删除，无法执行该操作。');
      return null;
    }
    if (activeTab.connectionId === connectionId && !activeTab.kind) {
      if (sessions[activeTab.id]?.status !== 'ready') {
        const ok = await openTabSession(activeTab, connection.id);
        return ok ? activeTab : null;
      }
      return activeTab;
    }
    const bound = tabs.find(
      (tab) => tab.connectionId === connectionId && !tab.kind && !tab.table,
    );
    if (bound) {
      setActiveTabId(bound.id);
      if (sessions[bound.id]?.status !== 'ready') {
        const ok = await openTabSession(bound, connection.id);
        return ok ? bound : null;
      }
      return bound;
    }
    const number = tabCounter.current;
    tabCounter.current += 1;
    const tab: QueryTab = {
      id: `query-${number}`,
      title: `查询 ${number}`,
      sql: '',
      connectionId: connection.id,
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    const ok = await openTabSession(tab, connection.id);
    return ok ? tab : null;
  };

  const ensureConnectionTab = async (connectionId: string): Promise<boolean> =>
    (await ensureQueryTabForConnection(connectionId)) !== null;

  const runQuery = async (
    overrideSql?: string,
    targetTab?: QueryTab,
    overrideParams?: QueryCell[],
    options?: { internal?: boolean; skipDanger?: boolean; source?: QuerySource },
  ) => {
    const tab = targetTab ?? activeTab;
    if (runningTabs[tab.id]) return;
    const connection = connectionForTab(tab);
    if (!connection) {
      showNotice('error', '当前标签没有绑定连接，请先选择连接。');
      return;
    }

    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }

    if (tab.table?.database && connection.input.type !== 'sqlite') {
      const switched = await ensureDatabase(tab.id, tab.table.database);
      if (!switched) return;
    }

    const sql = (overrideSql ?? tab.sql).trim();
    if (!sql) {
      showNotice('error', 'SQL 不能为空。');
      return;
    }
    if (sql.length > 1_000_000) {
      showNotice('error', 'SQL 超过 1 MB，无法执行；请拆分语句或保存为 .sql 文件。');
      return;
    }

    // 表数据页有未提交修改时，直接执行会丢弃它们，先要求处理。
    if (
      !options?.internal &&
      tab.table &&
      countPendingEdits(pendingTableEdits[tab.id]) > 0
    ) {
      showNotice('error', '有未提交的表格修改，请先提交或回滚。');
      return;
    }

    const querySource: QuerySource =
      options?.source ?? (tab.table ? 'table-page' : 'editor');

    const parsedScript = options?.internal
      ? null
      : splitSqlStatements(sql, connection.input.type);
    if (parsedScript && !parsedScript.ok) {
      showNotice('error', parsedScript.message);
      return;
    }
    const statements =
      parsedScript && parsedScript.ok ? parsedScript.statements : [sql];
    const multiStatement =
      !options?.internal && !tab.table && !overrideParams && statements.length > 1;
    const executableSql = statements[0] ?? sql;

    // 生产连接：DROP/TRUNCATE/无 WHERE 的 UPDATE/DELETE 先弹确认。
    if (!options?.internal && !options?.skipDanger) {
      for (const statement of statements) {
        const danger = inspectDangerousSql(statement, connection.input.env);
        if (danger) {
          setPendingDanger({ sql, match: danger });
          return;
        }
      }
    }

    let ready = sessions[tab.id]?.status === 'ready';
    if (!ready) {
      // sessions 是本次渲染的快照；刚在同一个异步流程里打开的会话还没提交到 state，
      // 这里会再开一次连接。必须带上标签自己的目标库，否则会退回连接的默认库。
      ready = await openTabSession(
        tab,
        connection.id,
        tab.table?.database ??
          (connection.input.type === 'sqlite' ? undefined : currentDatabaseByTab[tab.id]),
      );
    }
    if (!ready) return;

    const requestId = createId('query');
    runningRequests.current[tab.id] = requestId;
    setRunningTabs((current) => ({ ...current, [tab.id]: true }));
    // 执行普通查询时回到结果视图；执行计划保留在它自己的页签里。
    setResultViews((current) => ({ ...current, [tab.id]: 'results' }));

    const applyStatementTransactions = (
      executed: Array<{ sql: string; ok: boolean }>,
    ) => {
      setTransactions((current) => {
        let state = current[tab.id] ?? IDLE_TRANSACTION;
        for (const statement of executed) {
          if (!statement.ok) break;
          const action = transactionAction(statement.sql);
          if (action === 'begin') {
            state = { state: 'active', startedAt: Date.now(), statements: 0 };
          } else if (action === 'commit' || action === 'rollback') {
            state = IDLE_TRANSACTION;
          } else if (state.state === 'active') {
            state = { ...state, statements: state.statements + 1 };
          }
        }
        return { ...current, [tab.id]: state };
      });
    };

    try {
      if (multiStatement) {
        const response = await api.query.executeScript({
          requestId,
          sessionId: tab.id,
          statements,
          timeoutMs: settings.queryTimeoutMs,
          connectionId: connection.id,
          connectionName: connection.input.name,
          dialect: connection.input.type,
          database:
            tab.table?.database ??
            currentDatabaseByTab[tab.id] ??
            (connection.input.type === 'sqlite' ? '' : connection.input.database),
          source: querySource,
        });

        if (!response.ok) {
          setRuns((current) => ({
            ...current,
            [tab.id]: {
              ...(current[tab.id] ?? EMPTY_RUN),
              elapsedMs: 0,
              executedAt: Date.now(),
              error: response.error.message,
              errorMeta: formatErrorMeta(response.error),
              errorHint: explainQueryError(response.error),
              statements: undefined,
              scriptTotal: undefined,
            },
          }));
          if (response.error.connectionClosed) {
            setSessions((current) => ({
              ...current,
              [tab.id]: { status: 'error', message: response.error.message },
            }));
          }
          showNotice('error', response.error.message);
          return;
        }

        const outcomes = response.result.statements.map(toRunStatement);
        const firstSelect = outcomes.findIndex(
          (outcome) => outcome.statementType === 'select' && !outcome.error,
        );
        // 多语句结果改为按语句顺序纵向堆叠，不再用结果页签选择单条；
        // 顶层字段只保留第一条可用的 SELECT 供状态栏等旧入口读取。
        const activeOutcome = firstSelect >= 0 ? outcomes[firstSelect] : null;
        const firstFailure = response.result.statements.find((statement) => !statement.ok);

        setRuns((current) => ({
          ...current,
          [tab.id]: {
            ...(activeOutcome ?? EMPTY_RUN),
            executedAt: Date.now(),
            error: firstFailure?.error?.message ?? null,
            errorMeta: firstFailure?.error ? formatErrorMeta(firstFailure.error) : null,
            errorHint: firstFailure?.error ? explainQueryError(firstFailure.error) : null,
            statements: outcomes,
            scriptTotal: response.result.total,
          },
        }));
        clearEditHistory(tab.id);
        applyStatementTransactions(
          response.result.statements.map((statement) => ({
            sql: statement.sql,
            ok: statement.ok,
          })),
        );

        if (response.result.canceled) {
          showNotice('info', '脚本已取消。');
        } else if (response.result.timedOut) {
          showNotice('error', '脚本执行超时，已停止后续语句。');
        }
        const firstError = firstFailure;
        if (firstError?.error) {
          showNotice('error', firstError.error.message);
          if (firstError.error.connectionClosed) {
            setSessions((current) => ({
              ...current,
              [tab.id]: { status: 'error', message: firstError.error!.message },
            }));
          }
        } else if (!response.result.canceled && !response.result.timedOut) {
          const ddlCount = response.result.statements.filter(
            (statement) => statement.ok && isDdlSql(statement.sql),
          ).length;
          if (ddlCount > 0) {
            showNotice('info', `DDL 执行成功 · ${ddlCount} 条语句`);
          }
        }
        return;
      }

      const response = await api.query.execute({
        requestId,
        sessionId: tab.id,
        sql: executableSql,
        params: overrideParams,
        timeoutMs: settings.queryTimeoutMs,
        connectionId: connection.id,
        connectionName: connection.input.name,
        dialect: connection.input.type,
        database:
          tab.table?.database ??
          currentDatabaseByTab[tab.id] ??
          (connection.input.type === 'sqlite' ? '' : connection.input.database),
        source: querySource,
      });

      if (response.ok) {
        const resultSets = response.result.resultSets;
        if (resultSets && resultSets.length > 1) {
          const outcomes = resultSets.map((set, index) => ({
            sql: executableSql,
            columns: set.columns,
            rows: set.rows,
            rowCount: set.rowCount,
            elapsedMs: index === 0 ? response.result.elapsedMs : 0,
            statementType: (set.columns.length > 0 ? 'select' : 'change') as
              | 'select'
              | 'change',
            changes: set.columns.length > 0 ? null : set.rowCount,
            error: null,
            errorMeta: null,
            errorHint: null,
          }));
          const firstSelect = outcomes.findIndex(
            (outcome) => outcome.statementType === 'select',
          );
          setRuns((current) => ({
            ...current,
            [tab.id]: {
              ...(outcomes[firstSelect] ?? EMPTY_RUN),
              executedAt: Date.now(),
              error: null,
              errorMeta: null,
              errorHint: null,
              statements: outcomes,
              scriptTotal: outcomes.length,
            },
          }));
          clearEditHistory(tab.id);
          return;
        }

        setRuns((current) => ({
          ...current,
          [tab.id]: {
            ...response.result,
            executedAt: Date.now(),
            error: null,
            errorMeta: null,
            errorHint: null,
            statements: undefined,
            scriptTotal: undefined,
          },
        }));
        if (isDdlSql(executableSql)) {
          showNotice('info', `DDL 执行成功 · ${response.result.elapsedMs} ms`);
        }
        clearEditHistory(tab.id);
        const action = transactionAction(executableSql);
        setTransactions((current) => {
          const previous = current[tab.id] ?? IDLE_TRANSACTION;
          if (action === 'begin') {
            return {
              ...current,
              [tab.id]: { state: 'active', startedAt: Date.now(), statements: 0 },
            };
          }
          if (action === 'commit' || action === 'rollback') {
            return { ...current, [tab.id]: IDLE_TRANSACTION };
          }
          if (previous.state === 'active') {
            return {
              ...current,
              [tab.id]: { ...previous, statements: previous.statements + 1 },
            };
          }
          return current;
        });
      } else {
        const action = transactionAction(executableSql);
        if (action === 'begin') {
          setTransactions((current) => ({ ...current, [tab.id]: IDLE_TRANSACTION }));
        }
        setRuns((current) => ({
          ...current,
          [tab.id]: {
            ...(current[tab.id] ?? EMPTY_RUN),
            elapsedMs: 0,
            executedAt: Date.now(),
            error: response.error.message,
            errorMeta: formatErrorMeta(response.error),
            errorHint: explainQueryError(response.error),
            statements: undefined,
            scriptTotal: undefined,
          },
        }));
        if (response.error.connectionClosed) {
          setSessions((current) => ({
            ...current,
            [tab.id]: { status: 'error', message: response.error.message },
          }));
        }
        showNotice('error', response.error.message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setRuns((current) => ({
        ...current,
        [tab.id]: {
          ...(current[tab.id] ?? EMPTY_RUN),
          elapsedMs: 0,
          executedAt: Date.now(),
          error: message,
          errorMeta: null,
          errorHint: explainErrorText(message),
          statements: undefined,
          scriptTotal: undefined,
        },
      }));
      showNotice('error', message);
    } finally {
      if (runningRequests.current[tab.id] === requestId) {
        delete runningRequests.current[tab.id];
      }
      setRunningTabs((current) => {
        const next = { ...current };
        delete next[tab.id];
        return next;
      });
    }
  };

  /** 执行计划：分析编辑器选区/全文中的每条语句，结果按语句顺序堆叠。 */
  const explainQuery = async (
    tab: QueryTab = activeTab,
    overrideSql?: string,
    mode: ExplainMode = explainMode,
  ) => {
    if (tab.kind || tab.table) return;
    if (runningTabs[tab.id]) return;

    const connection = connectionForTab(tab);
    if (!connection) {
      showNotice('error', '当前标签没有绑定连接，请先选择连接。');
      return;
    }
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }

    const sql = (overrideSql ?? tab.sql).trim();
    if (!sql) {
      showNotice('error', 'SQL 不能为空。');
      return;
    }
    if (sql.length > 1_000_000) {
      showNotice('error', 'SQL 超过 1 MB，无法分析；请拆分语句或保存为 .sql 文件。');
      return;
    }
    const parsed = splitSqlStatements(sql, connection.input.type);
    if (!parsed.ok) {
      showNotice('error', parsed.message);
      return;
    }
    const statements = parsed.statements;
    if (statements.length === 0) {
      showNotice('error', '没有可分析的语句。');
      return;
    }

    if (mode === 'actual') {
      if (connection.input.type === 'sqlite') {
        showNotice('error', 'SQLite 没有实际执行计划，请使用估计计划。');
        return;
      }
      if (connection.input.readOnly) {
        showNotice('error', '当前为只读连接，不支持实际执行计划。');
        return;
      }
      const confirmed = window.confirm(
        '实际执行计划会真正执行 SQL（仅支持 SELECT，结果集会丢弃，只显示计划）。继续吗？',
      );
      if (!confirmed) return;
    }

    let ready = sessions[tab.id]?.status === 'ready';
    if (!ready) {
      ready = await openTabSession(
        tab,
        connection.id,
        connection.input.type === 'sqlite'
          ? undefined
          : currentDatabaseByTab[tab.id],
      );
    }
    if (!ready) return;

    const requestId = createId('explain');
    runningRequests.current[tab.id] = requestId;
    setRunningTabs((current) => ({ ...current, [tab.id]: true }));
    setResultViews((current) => ({ ...current, [tab.id]: 'plan' }));
    setExplainRuns((current) => ({
      ...current,
      [tab.id]: {
        status: 'running',
        result: current[tab.id]?.result ?? null,
        previousResult: current[tab.id]?.result ?? null,
        previousRequestedAt: current[tab.id]?.requestedAt ?? null,
        error: null,
        errorMeta: null,
        errorHint: null,
        requestedAt: Date.now(),
      },
    }));

    const database =
      currentDatabaseByTab[tab.id] ??
      (connection.input.type === 'sqlite' ? '' : connection.input.database);

    try {
      const response = await api.query.explain({
        requestId,
        sessionId: tab.id,
        statements,
        mode,
        timeoutMs: settings.queryTimeoutMs,
        connectionId: connection.id,
        connectionName: connection.input.name,
        dialect: connection.input.type,
        ...(database ? { database } : {}),
      });

      if (response.ok) {
        setExplainRuns((current) => ({
          ...current,
          [tab.id]: {
            status: 'done',
            result: response.result,
            previousResult: current[tab.id]?.previousResult ?? null,
            previousRequestedAt: current[tab.id]?.previousRequestedAt ?? null,
            error: null,
            errorMeta: null,
            errorHint: null,
            requestedAt: Date.now(),
          },
        }));
        if (response.result.canceled) {
          showNotice('info', '执行计划分析已取消。');
        } else if (response.result.timedOut) {
          showNotice('error', '执行计划分析超时，已停止后续语句。');
        } else {
          const failed = response.result.statements.filter(
            (statement) => !statement.ok,
          ).length;
          if (failed > 0) {
            showNotice('error', `执行计划完成，${failed} 条语句失败。`);
          }
        }
      } else {
        setExplainRuns((current) => ({
          ...current,
          [tab.id]: {
            status: 'error',
            result: current[tab.id]?.result ?? null,
            previousResult: current[tab.id]?.previousResult ?? null,
            previousRequestedAt: current[tab.id]?.previousRequestedAt ?? null,
            error: response.error.message,
            errorMeta: formatErrorMeta(response.error),
            errorHint: explainQueryError(response.error),
            requestedAt: Date.now(),
          },
        }));
        if (response.error.connectionClosed) {
          setSessions((current) => ({
            ...current,
            [tab.id]: { status: 'error', message: response.error.message },
          }));
        }
        showNotice('error', response.error.message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setExplainRuns((current) => ({
        ...current,
        [tab.id]: {
          status: 'error',
          result: current[tab.id]?.result ?? null,
          previousResult: current[tab.id]?.previousResult ?? null,
          previousRequestedAt: current[tab.id]?.previousRequestedAt ?? null,
          error: message,
          errorMeta: null,
          errorHint: explainErrorText(message),
          requestedAt: Date.now(),
        },
      }));
      showNotice('error', message);
    } finally {
      if (runningRequests.current[tab.id] === requestId) {
        delete runningRequests.current[tab.id];
      }
      setRunningTabs((current) => {
        const next = { ...current };
        delete next[tab.id];
        return next;
      });
    }
  };

  /**
   * 历史记录「再次执行」：优先回到原连接与原库；原连接已删除时只插入编辑器，
   * 由用户选择目标连接，避免把 SQL 发到错误的数据库。
   */
  /** 点击历史记录：始终新建一个标签并填入 SQL，不覆盖当前编辑器。 */
  const openHistoryInNewTab = (record: HistoryRecord) => {
    const number = tabCounter.current;
    tabCounter.current += 1;
    const connection =
      connections.find((item) => item.id === record.connectionId) ?? null;
    const tab: QueryTab = {
      id: `query-${number}`,
      title: `查询 ${number}`,
      sql: record.sqlText,
      connectionId: connection?.id ?? null,
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    if (connection) {
      const database =
        connection.input.type === 'sqlite' ? undefined : record.databaseName || undefined;
      void openTabSession(tab, connection.id, database);
    }
    showNotice(
      'info',
      connection
        ? '已在新标签打开历史 SQL，按 Ctrl+Enter 执行。'
        : '已在新标签打开历史 SQL；原连接不可用，请重新选择连接。',
    );
  };

  /** 历史记录复用：回到原连接/原库，打开会话；失败返回 null。 */
  const prepareHistoryTab = async (
    record: HistoryRecord,
  ): Promise<QueryTab | null> => {
    const connection = connections.find((item) => item.id === record.connectionId);
    if (!connection) {
      openHistoryInNewTab(record);
      showNotice('error', '原连接已删除，已在新标签打开 SQL；请选择目标连接后重试。');
      return null;
    }

    // 只复用当前标签，避免静默覆盖其他标签里的 SQL；文件标签也不覆盖。
    const usable = (tab: QueryTab) =>
      tab.connectionId === connection.id && !tab.kind && !tab.table && !tab.filePath;
    const target = usable(activeTab) ? activeTab : null;

    let tab: QueryTab;
    if (target) {
      tab = target;
      setTabs((current) =>
        current.map((item) =>
          item.id === target.id ? { ...item, sql: record.sqlText, dirty: true } : item,
        ),
      );
      setActiveTabId(target.id);
    } else {
      const number = tabCounter.current;
      tabCounter.current += 1;
      tab = {
        id: `query-${number}`,
        title: `查询 ${number}`,
        sql: record.sqlText,
        connectionId: connection.id,
      };
      setTabs((current) => [...current, tab]);
      setActiveTabId(tab.id);
    }

    const database =
      connection.input.type === 'sqlite' ? undefined : record.databaseName || undefined;
    const ready =
      sessions[tab.id]?.status === 'ready' ||
      (await openTabSession(tab, connection.id, database));
    if (!ready) return null;

    if (database && currentDatabaseByTab[tab.id] !== database) {
      const switched = await switchDatabase(tab.id, database);
      if (!switched) return null;
    }

    return tab;
  };

  const runHistoryRecord = async (record: HistoryRecord) => {
    setHistoryOpen(false);
    const tab = await prepareHistoryTab(record);
    if (tab) await runQuery(record.sqlText, tab);
  };

  /** 历史记录「查看执行计划」：复用原连接/原库，按当前 SQL 生成估计计划。 */
  const planHistoryRecord = async (record: HistoryRecord) => {
    setHistoryOpen(false);
    const tab = await prepareHistoryTab(record);
    if (tab) await explainQuery(tab, record.sqlText, 'estimated');
  };

  const cancelQueryForTab = async (tabId: string, silent = false) => {
    const requestId = runningRequests.current[tabId];
    if (!requestId) return;

    const api = window.dbcraft;
    if (!api) return;

    const canceled = await api.query.cancel(requestId);
    if (silent) return;
    showNotice(
      canceled ? 'info' : 'error',
      canceled ? '已请求取消查询。' : '查询已结束或无法取消。',
    );
  };

  const cancelQuery = () => cancelQueryForTab(activeTab.id);

  const beginTransaction = () => {
    if (!activeConnection) return;
    void runQuery(beginTransactionSql(activeConnection.input.type), activeTab);
  };

  const commitTransaction = () => {
    void runQuery('COMMIT;', activeTab);
  };

  const rollbackTransaction = () => {
    if (!window.confirm('回滚当前事务？未提交的修改会丢失。')) return;
    void runQuery('ROLLBACK;', activeTab);
  };

  /** 把一组单元格变化写入 rows/state；aborted 表示整批应放弃（例如定位不到主键）。 */
  const applyChangeSet = (
    rows: QueryCell[][],
    state: PendingTableEdits,
    changes: Array<{ rowIndex: number; columnIndex: number; value: QueryCell }>,
  ): { changed: boolean; aborted: boolean } => {
    const tab = activeTab;
    const meta = tableMetas[tab.id];
    const run = runs[tab.id];
    if (!tab.table || !meta || !run || changes.length === 0 || !tableEditable) {
      return { changed: false, aborted: false };
    }

    let changed = false;

    for (const change of changes) {
      const { rowIndex, columnIndex } = change;
      const column = run.columns[columnIndex];
      const columnMeta = column
        ? meta.columns.find((item) => item.name === column.name)
        : undefined;
      const row = rows[rowIndex];
      const existing = state.updates[rowIndex];
      const isInsert = state.inserts[rowIndex] !== undefined;
      const identityEditable =
        activeIdentityInsert && columnMeta?.autoIncrement === true && isInsert;
      const readOnly =
        columnMeta !== undefined &&
        columnMeta.readOnly &&
        !(activePkEditMode && columnMeta.primaryKey) &&
        !identityEditable;
      if (!column || !columnMeta || readOnly || !row) continue;

      // 无主键高风险模式只允许新增行，已有行一律不可改。
      if (activeNoPkMode && !isInsert) continue;

      const previous = row[columnIndex] ?? null;
      // 编辑框把 NULL 显示为空串；原本就是 NULL 时不要把空串写回。
      const next: QueryCell = change.value === '' && previous === null ? null : change.value;
      if (previous === next) continue;

      const keys: Record<string, QueryCell> = existing ? { ...existing.keys } : {};
      if (!isInsert && !existing) {
        const keyIndexes = meta.primaryKey.map((name) =>
          run.columns.findIndex((item) => item.name === name),
        );
        if (keyIndexes.some((index) => index < 0)) {
          showNotice('error', '无法定位主键列，已取消本次编辑。');
          return { changed: false, aborted: true };
        }
        meta.primaryKey.forEach((name, index) => {
          keys[name] = row[keyIndexes[index]!] ?? null;
        });
      }

      row[columnIndex] = next;
      changed = true;

      if (isInsert) {
        // 新增行只有被实际编辑的列才写入 INSERT；显式 NULL 也会保留为列值。
        state.inserts[rowIndex] = { ...state.inserts[rowIndex], [columnMeta.name]: next };
        continue;
      }

      const original: Record<string, QueryCell> = { ...(existing?.original ?? {}) };
      if (!(columnMeta.name in original)) {
        original[columnMeta.name] = previous;
      }
      if (!existing) {
        const rowversion = meta.columns.find((item) => item.rowversion);
        const rowversionIndex = rowversion
          ? run.columns.findIndex((item) => item.name === rowversion.name)
          : -1;
        if (rowversion && rowversionIndex >= 0) {
          original[rowversion.name] = row[rowversionIndex] ?? null;
        }
      }
      const values: Record<string, QueryCell> = { ...(existing?.values ?? {}) };

      if (original[columnMeta.name] === next) {
        delete values[columnMeta.name];
        delete original[columnMeta.name];
      } else {
        values[columnMeta.name] = next;
      }

      if (Object.keys(values).length === 0) {
        delete state.updates[rowIndex];
      } else {
        state.updates[rowIndex] = { keys, values, original };
      }
    }

    return { changed, aborted: false };
  };

  /** 单格 / 原生多行编辑（非 Excel 粘贴路径），累积为待提交 UPDATE/INSERT。 */
  const applyCellChanges = (
    changes: Array<{ rowIndex: number; columnIndex: number; value: QueryCell }>,
  ) => {
    const tab = activeTab;
    const meta = tableMetas[tab.id];
    const run = runs[tab.id];
    if (!tab.table || !meta || !run || changes.length === 0 || !tableEditable) return;

    const state: PendingTableEdits = structuredClone(
      pendingTableEdits[tab.id] ?? emptyPendingTableEdits(),
    );
    const rows = run.rows.map((row) => [...row]);
    const result = applyChangeSet(rows, state, changes);
    if (result.aborted || !result.changed) return;

    snapshotTableEdit(tab.id);
    setRuns((current) => {
      const target = current[tab.id];
      if (!target) return current;
      return { ...current, [tab.id]: { ...target, rows } };
    });
    setPendingTableEdits((current) => ({ ...current, [tab.id]: state }));

    // 用户已经手动改过的单元格不再保留粘贴校验标记。
    setInvalidCellsByTab((current) => {
      const map = current[tab.id];
      if (!map) return current;
      const next = { ...map };
      let removed = false;
      for (const change of changes) {
        const key = `${change.rowIndex}:${change.columnIndex}`;
        if (key in next) {
          delete next[key];
          removed = true;
        }
      }
      return removed ? { ...current, [tab.id]: next } : current;
    });
  };

  /**
   * Excel / TSV 粘贴：从焦点单元格开始改写；超出当前行数时追加待提交新增行。
   * 空白单元格对新增行表示「使用默认值」，对已有行表示 NULL。
   */
  const pasteTableCells = (paste: GridPastePayload) => {
    const tab = activeTab;
    const meta = tableMetas[tab.id];
    const run = runs[tab.id];
    if (!tab.table || !meta || !run || !tableEditable || running || paste.values.length === 0) {
      return;
    }

    const startRow = Math.max(0, paste.startRow);
    const state: PendingTableEdits = structuredClone(
      pendingTableEdits[tab.id] ?? emptyPendingTableEdits(),
    );
    const rows = run.rows.map((row) => [...row]);
    const firstNewRow = rows.length;
    let appended = 0;
    const lastRow = startRow + paste.values.length - 1;
    while (rows.length <= lastRow) {
      const index = rows.length;
      rows.push(run.columns.map(() => null));
      state.inserts[index] = {};
      appended += 1;
    }

    const changes: Array<{ rowIndex: number; columnIndex: number; value: QueryCell }> = [];
    const invalid: Record<string, string> = {};
    for (let rowOffset = 0; rowOffset < paste.values.length; rowOffset += 1) {
      const rowIndex = startRow + rowOffset;
      const rowValues = paste.values[rowOffset] ?? [];
      // 无主键高风险模式只允许改动新增行。
      if (activeNoPkMode && rowIndex < (editableFromRow ?? firstNewRow)) continue;
      const isInsert = state.inserts[rowIndex] !== undefined;

      for (let columnOffset = 0; columnOffset < rowValues.length; columnOffset += 1) {
        const columnIndex = paste.columnIndexes[columnOffset];
        if (columnIndex === undefined) continue;
        const value = rowValues[columnOffset] ?? null;
        // 新增行留空 = 交给数据库默认值，不显式写 NULL。
        if (value === null && isInsert) continue;

        const column = run.columns[columnIndex];
        if (!column) continue;
        const columnMeta = meta.columns.find((item) => item.name === column.name);
        if (!columnMeta) continue;
        const identityEditable =
          activeIdentityInsert && columnMeta.autoIncrement && isInsert;
        const readOnly =
          columnMeta.readOnly &&
          !(activePkEditMode && columnMeta.primaryKey) &&
          !identityEditable;
        if (readOnly) continue;

        changes.push({ rowIndex, columnIndex, value });
        const reason = pastedValueError(columnMeta.declaredType, value);
        if (reason) invalid[`${rowIndex}:${columnIndex}`] = reason;
      }
    }

    const result = applyChangeSet(rows, state, changes);
    if (result.aborted) return;
    if (!result.changed && appended === 0) return;

    snapshotTableEdit(tab.id);
    setRuns((current) => {
      const target = current[tab.id];
      if (!target) return current;
      return {
        ...current,
        [tab.id]: { ...target, rows, rowCount: target.rowCount + appended },
      };
    });
    setPendingTableEdits((current) => ({ ...current, [tab.id]: state }));
    setInvalidCellsByTab((current) => ({ ...current, [tab.id]: invalid }));
    if (appended > 0) {
      setTableSelection((current) => ({ ...current, [tab.id]: firstNewRow }));
    }

    const invalidCount = Object.keys(invalid).length;
    showNotice(
      invalidCount > 0 ? 'error' : 'info',
      invalidCount > 0
        ? `已粘贴 ${paste.values.length} 行${appended > 0 ? `（新增 ${appended} 行）` : ''}，${invalidCount} 个单元格类型不匹配，已标红。`
        : `已粘贴 ${paste.values.length} 行${appended > 0 ? `，新增 ${appended} 行待提交` : '待提交修改'}。`,
    );
  };

  /** 工具栏「粘贴」：读取系统剪贴板；没有单元格焦点时从行尾第一列开始追加。 */
  const pasteFromClipboard = async () => {
    const tab = activeTab;
    const meta = tableMetas[tab.id];
    const run = runs[tab.id];
    if (!tab.table || !meta || !run || !tableEditable) return;

    let text = '';
    try {
      text = await navigator.clipboard.readText();
    } catch {
      showNotice('error', '无法读取剪贴板，请检查系统剪贴板权限。');
      return;
    }
    if (!text) {
      showNotice('info', '剪贴板没有可粘贴的文本。');
      return;
    }

    const values = parseClipboardTsv(text).map((row) => row.map(normalizePastedValue));
    // Excel 区域末尾常带空行；整行为空不生成新增行。
    while (
      values.length > 0 &&
      values[values.length - 1]!.every((value) => value === null)
    ) {
      values.pop();
    }
    if (values.length === 0) {
      showNotice('info', '剪贴板没有可粘贴的单元格。');
      return;
    }

    // 工具栏是批量导入入口：始终追加到行尾，避免自动焦点或当前选中行
    // 让 Excel 数据覆盖已有记录；按位置覆盖用网格内 Ctrl+V。
    const startRow = run.rows.length;
    const startColumn = Math.max(
      0,
      run.columns.findIndex((column) => {
        const columnMeta = meta.columns.find((item) => item.name === column.name);
        return columnMeta !== undefined && !columnMeta.readOnly;
      }),
    );
    const columnIndexes = run.columns
      .map((_, index) => index)
      .filter((index) => index >= startColumn);
    if (columnIndexes.length === 0) {
      showNotice('error', '当前列之后没有可写入的列。');
      return;
    }

    pasteTableCells({ startRow, columnIndexes, values });
  };

  const editTableCell = (rowIndex: number, columnIndex: number, value: QueryCell) => {
    applyCellChanges([{ rowIndex, columnIndex, value }]);
  };

  /** 右键「设为 NULL」/「使用默认值」：绕过编辑器的空串归一化。 */
  const setFocusedCellSpecial = (
    mode: 'null' | 'default',
    targetRow?: number,
    targetColumn?: number,
  ) => {
    const tab = activeTab;
    const meta = tableMetas[tab.id];
    const run = runs[tab.id];
    const focus =
      targetRow !== undefined && targetColumn !== undefined
        ? { rowIndex: targetRow, columnIndex: targetColumn }
        : focusedCells[tab.id];
    if (!tab.table || !meta || !run || !focus || !tableEditable) return;

    const { rowIndex, columnIndex } = focus;
    const column = run.columns[columnIndex];
    const columnMeta = column
      ? meta.columns.find((item) => item.name === column.name)
      : undefined;
    const row = run.rows[rowIndex];
    if (!column || !columnMeta || !row) return;

    const state: PendingTableEdits = structuredClone(
      pendingTableEdits[tab.id] ?? emptyPendingTableEdits(),
    );
    const isInsert = state.inserts[rowIndex] !== undefined;
    const identityEditable =
      activeIdentityInsert && columnMeta.autoIncrement && isInsert;
    const readOnly =
      columnMeta.readOnly &&
      !(activePkEditMode && columnMeta.primaryKey) &&
      !identityEditable;
    if (readOnly) {
      showNotice('error', `列「${columnMeta.name}」为只读列。`);
      return;
    }
    if (activeNoPkMode && !isInsert) {
      showNotice('error', '无主键表只能修改本次新增的行。');
      return;
    }
    if (mode === 'default' && !isInsert) {
      showNotice('error', '只有新增行可以使用数据库默认值。');
      return;
    }

    snapshotTableEdit(tab.id);
    const rows = run.rows.map((item) => [...item]);
    rows[rowIndex]![columnIndex] = null;

    if (isInsert) {
      const values = { ...state.inserts[rowIndex] };
      if (mode === 'null') values[columnMeta.name] = null;
      else delete values[columnMeta.name];
      state.inserts[rowIndex] = values;
    } else {
      const existing = state.updates[rowIndex];
      const keys: Record<string, QueryCell> = existing ? { ...existing.keys } : {};
      if (!existing) {
        const keyIndexes = meta.primaryKey.map((name) =>
          run.columns.findIndex((item) => item.name === name),
        );
        if (keyIndexes.some((index) => index < 0)) {
          showNotice('error', '无法定位主键列，已取消本次操作。');
          return;
        }
        meta.primaryKey.forEach((name, index) => {
          keys[name] = rows[rowIndex]?.[keyIndexes[index]!] ?? null;
        });
      }
      const previous = run.rows[rowIndex]?.[columnIndex] ?? null;
      const original: Record<string, QueryCell> = { ...(existing?.original ?? {}) };
      if (!(columnMeta.name in original)) original[columnMeta.name] = previous;
      if (!existing) {
        const rowversion = meta.columns.find((item) => item.rowversion);
        const rowversionIndex = rowversion
          ? run.columns.findIndex((item) => item.name === rowversion.name)
          : -1;
        if (rowversion && rowversionIndex >= 0) {
          original[rowversion.name] = run.rows[rowIndex]?.[rowversionIndex] ?? null;
        }
      }
      const values: Record<string, QueryCell> = { ...(existing?.values ?? {}) };
      if (mode === 'null' && previous === null) {
        // 原本就是 NULL，右键设为 NULL 不产生数据库写入。
        if (Object.keys(values).length === 0) return;
      } else if (mode === 'null' && previous !== null) {
        values[columnMeta.name] = null;
      }
      if (Object.keys(values).length === 0) {
        delete state.updates[rowIndex];
      } else {
        state.updates[rowIndex] = { keys, values, original };
      }
    }

    setRuns((current) => {
      const target = current[tab.id];
      if (!target) return current;
      return { ...current, [tab.id]: { ...target, rows } };
    });
    setPendingTableEdits((current) => ({ ...current, [tab.id]: state }));
  };

  const commitTableEdits = async (targetTabId: string = activeTab.id): Promise<boolean> => {
    const tab = tabs.find((item) => item.id === targetTabId) ?? activeTab;
    const state = pendingTableEdits[targetTabId];
    const connection = connectionForTab(tab);
    if (!tab.table || !state) return false;
    const meta = tableMetas[targetTabId];
    const targetNoPkMode =
      meta?.reasonCode === 'no-primary-key' && noPkMode[targetTabId] === true;
    const targetPkEdit =
      (meta?.primaryKey.length ?? 0) > 0 && pkEditMode[targetTabId] === true;
    const targetIdentityInsert =
      (meta?.columns.some((column) => column.autoIncrement) ?? false) &&
      identityInsertMode[targetTabId] === true;

    const edits: TableEdit[] = [
      ...Object.values(state.updates).map(
        (update): TableEdit => ({
          kind: 'update',
          keys: update.keys,
          values: update.values,
          original: update.original,
        }),
      ),
      ...Object.values(state.inserts).map(
        (values): TableEdit => ({ kind: 'insert', values }),
      ),
      ...Object.values(state.deletes).map(
        (keys): TableEdit => ({ kind: 'delete', keys }),
      ),
    ];
    if (edits.length === 0) return false;

    if (
      (commitConfirmMode[targetTabId] ?? settings.gridConfirmCommit) &&
      !window.confirm(`提交 ${edits.length} 项表格修改？`)
    ) {
      return false;
    }

    const primaryKeyChanged =
      meta != null &&
      edits.some(
        (edit) =>
          edit.kind !== 'delete' &&
          edit.values !== undefined &&
          meta.primaryKey.some((name) => name in edit.values!),
      );
    if (
      primaryKeyChanged &&
      !window.confirm(
        '本次提交会修改主键列。主键变化可能影响外键引用和已打开的其他标签，确定继续？',
      )
    ) {
      return false;
    }

    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return false;
    }

    if (tab.table.database && connection && connection.input.type !== 'sqlite') {
      const switched = await ensureDatabase(tab.id, tab.table.database);
      if (!switched) return false;
    }

    setCommittingTabs((current) => ({ ...current, [tab.id]: true }));
    try {
      const result = await api.table.apply({
        requestId: createId('edit'),
        sessionId: tab.id,
        table: tab.table.name,
        edits,
        allowNoPrimaryKeyInsert: targetNoPkMode,
        allowPrimaryKeyChange: targetPkEdit,
        allowIdentityInsert: targetIdentityInsert,
        skipConflicts: skipConflictsMode[targetTabId] === true,
        connectionId: connection?.id,
        connectionName: connection?.input.name,
        database:
          tab.table.database ??
          currentDatabaseByTab[targetTabId] ??
          (connection && connection.input.type !== 'sqlite' ? connection.input.database : ''),
      });

      if (!result.ok) {
        showNotice(
          'error',
          result.conflict
            ? `${result.message} 请回滚后重新加载数据。`
            : result.message,
        );
        return false;
      }

      setPendingTableEdits((current) => {
        const next = { ...current };
        delete next[tab.id];
        return next;
      });
      setInvalidCellsByTab((current) => {
        const next = { ...current };
        delete next[tab.id];
        return next;
      });
      showNotice(
        'info',
        result.skipped
          ? `已提交 ${result.applied} 行修改，跳过 ${result.skipped} 行冲突。`
          : `已提交 ${result.applied} 行修改。`,
      );
      await runQuery(tab.sql, tab, tab.table.params, { internal: true });
      return true;
    } catch (error) {
      showNotice('error', error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setCommittingTabs((current) => {
        const next = { ...current };
        delete next[tab.id];
        return next;
      });
    }
  };

  const rollbackTableEdits = async () => {
    const tab = activeTab;
    if (!tab.table) return;

    setPendingTableEdits((current) => {
      const next = { ...current };
      delete next[tab.id];
      return next;
    });
    setInvalidCellsByTab((current) => {
      const next = { ...current };
      delete next[tab.id];
      return next;
    });
    setTableSelection((current) => ({ ...current, [tab.id]: null }));
    showNotice('info', '已丢弃未提交的修改。');
    await runQuery(tab.sql, tab, tab.table.params, { internal: true });
  };

  // 自动提交：编辑停止 800ms 后提交；有新增行时等待用户手动提交。
  useEffect(() => {
    const tab = activeTab;
    const autoCommit = autoCommitMode[tab.id] ?? settings.gridAutoCommit;
    if (!tab.table || !autoCommit) return;
    const state = pendingTableEdits[tab.id];
    if (!state || countPendingEdits(state) === 0) return;
    if (Object.keys(state.inserts).length > 0) return;
    if (runningTabs[tab.id] || committingTabs[tab.id]) return;

    const timer = window.setTimeout(() => {
      void commitTableEdits();
    }, 800);
    return () => window.clearTimeout(timer);
  }, [
    activeTabId,
    autoCommitMode,
    settings.gridAutoCommit,
    pendingTableEdits,
    runningTabs,
    committingTabs,
  ]);

  const addTableRow = () => {
    const tab = activeTab;
    const meta = tableMetas[tab.id];
    const run = runs[tab.id];
    if (!tab.table || !meta || !run || running || !tableEditable) return;

    snapshotTableEdit(tab.id);
    const rowIndex = run.rows.length;
    setRuns((current) => {
      const target = current[tab.id];
      if (!target) return current;
      return {
        ...current,
        [tab.id]: {
          ...target,
          rows: [...target.rows, target.columns.map(() => null)],
          rowCount: target.rowCount + 1,
        },
      };
    });
    setPendingTableEdits((current) => {
      const state = current[tab.id] ?? emptyPendingTableEdits();
      return {
        ...current,
        [tab.id]: { ...state, inserts: { ...state.inserts, [rowIndex]: {} } },
      };
    });
    setTableSelection((current) => ({ ...current, [tab.id]: rowIndex }));
  };

  const deleteSelectedRow = () => {
    const tab = activeTab;
    const meta = tableMetas[tab.id];
    const run = runs[tab.id];
    if (!tab.table || !meta || !run || !tableEditable) return;

    const range = tableSelectionRange[tab.id];
    const single = tableSelection[tab.id];
    let start: number;
    let end: number;
    if (range) {
      start = range.start;
      end = range.end;
    } else if (single !== null && single !== undefined) {
      start = single;
      end = single;
    } else {
      return;
    }

    start = Math.max(0, start);
    end = Math.min(run.rows.length - 1, end);
    if (end < start) return;

    if (activeNoPkMode && start < (editableFromRow ?? 0)) {
      showNotice('error', '无主键表不能删除已有行，只能删除本次新增的行。');
      return;
    }

    const indices: number[] = [];
    for (let index = start; index <= end; index += 1) indices.push(index);
    if (indices.length === 0) return;
    if (
      indices.length > 1 &&
      !window.confirm(`删除选中的 ${indices.length} 行？提交后才会真正删除。`)
    ) {
      return;
    }

    const keyIndexes = meta.primaryKey.map((name) =>
      run.columns.findIndex((item) => item.name === name),
    );
    const needsKeys =
      meta.primaryKey.length > 0 && indices.some((index) => !pendingInsertAt(index));
    if (needsKeys && keyIndexes.some((index) => index < 0)) {
      showNotice('error', '无法定位主键列，已取消本次删除。');
      return;
    }

    function pendingInsertAt(index: number): boolean {
      return pendingTableEdits[tab.id]?.inserts[index] !== undefined;
    }

    snapshotTableEdit(tab.id);
    let state: PendingTableEdits = structuredClone(
      pendingTableEdits[tab.id] ?? emptyPendingTableEdits(),
    );
    const rows = run.rows.map((row) => [...row]);
    let invalid = { ...(invalidCellsByTab[tab.id] ?? {}) };

    for (const index of [...indices].sort((left, right) => right - left)) {
      const isInsert = state.inserts[index] !== undefined;
      let keys: Record<string, QueryCell> | null = null;
      if (!isInsert) {
        keys = {};
        meta.primaryKey.forEach((name, keyIndex) => {
          keys![name] = run.rows[index]?.[keyIndexes[keyIndex]!] ?? null;
        });
      }
      rows.splice(index, 1);
      state = shiftPendingRows(state, index);
      invalid = shiftInvalidCells(invalid, index);
      if (keys) state.deletes[index] = keys;
    }

    setRuns((current) => {
      const target = current[tab.id];
      if (!target) return current;
      return {
        ...current,
        [tab.id]: {
          ...target,
          rows,
          rowCount: Math.max(0, target.rowCount - indices.length),
        },
      };
    });
    setPendingTableEdits((current) => ({ ...current, [tab.id]: state }));
    setInvalidCellsByTab((current) => ({ ...current, [tab.id]: invalid }));
    setTableSelection((current) => ({ ...current, [tab.id]: null }));
    setTableSelectionRange((current) => ({ ...current, [tab.id]: null }));
  };

  /** 撤销最近一步本地编辑；提交/回滚/重新查询后历史清空。 */
  const undoTableEdit = () => {
    const tab = activeTab;
    const list = editHistory[tab.id] ?? [];
    const snapshot = list[list.length - 1];
    if (!snapshot) return;

    setEditHistory((current) => ({ ...current, [tab.id]: list.slice(0, -1) }));
    setRuns((current) => {
      const target = current[tab.id];
      if (!target) return current;
      return {
        ...current,
        [tab.id]: { ...target, rows: snapshot.rows, rowCount: snapshot.rows.length },
      };
    });
    setPendingTableEdits((current) => ({ ...current, [tab.id]: snapshot.pending }));
    setInvalidCellsByTab((current) => ({ ...current, [tab.id]: { ...snapshot.invalid } }));
    setTableSelection((current) => ({ ...current, [tab.id]: null }));
  };

  const toggleNoPkMode = (next: boolean) => {
    const tab = activeTab;
    if (countPendingEdits(pendingTableEdits[tab.id]) > 0) {
      showNotice('error', '请先提交或回滚当前修改，再切换无主键编辑模式。');
      return;
    }
    setNoPkMode((current) => ({ ...current, [tab.id]: next }));
    if (next) {
      showNotice(
        'info',
        '已开启高风险模式：无主键表只允许新增行，已有行保持只读。',
      );
    }
  };

  const togglePkEditMode = (next: boolean) => {
    const tab = activeTab;
    if (countPendingEdits(pendingTableEdits[tab.id]) > 0) {
      showNotice('error', '请先提交或回滚当前修改，再切换主键编辑模式。');
      return;
    }
    if (
      next &&
      !window.confirm(
        '允许修改主键列？主键变化可能破坏外键引用和依赖对象，提交时还会再次确认。',
      )
    ) {
      return;
    }
    setPkEditMode((current) => ({ ...current, [tab.id]: next }));
    showNotice(
      'info',
      next
        ? '已允许修改主键列；双击主键单元格可编辑，提交前会再次确认。'
        : '已恢复主键只读。',
    );
  };

  const toggleIdentityInsertMode = (next: boolean) => {
    const tab = activeTab;
    if (countPendingEdits(pendingTableEdits[tab.id]) > 0) {
      showNotice('error', '请先提交或回滚当前修改，再切换自增列写入模式。');
      return;
    }
    if (
      next &&
      !window.confirm(
        '允许在新增行中显式写入自增列？MSSQL 会临时开启 IDENTITY_INSERT，提交后自动关闭。',
      )
    ) {
      return;
    }
    setIdentityInsertMode((current) => ({ ...current, [tab.id]: next }));
    showNotice(
      'info',
      next ? '新增行现在可以填写自增列。' : '新增行将使用数据库自增值。',
    );
  };

  const addTab = (connectionId?: string, databaseOverride?: string) => {
    const number = tabCounter.current;
    tabCounter.current += 1;

    const connection =
      connections.find((item) => item.id === (connectionId ?? activeTab.connectionId)) ?? null;
    const tab: QueryTab = {
      id: `query-${number}`,
      title: `查询 ${number}`,
      sql: '',
      connectionId: connection?.id ?? null,
    };

    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);

    if (connection) {
      const database =
        databaseOverride ??
        (connection.id === activeTab.connectionId
          ? currentDatabaseByTab[activeTab.id]
          : undefined);
      void openTabSession(
        tab,
        connection.id,
        connection.input.type === 'sqlite' ? undefined : database,
      );
    }
  };

  /** 关闭标签时把 SQL 存入查询历史，避免未执行的草稿丢失。 */
  const rememberClosedTabSql = (tab: QueryTab) => {
    const api = window.dbcraft;
    if (!api) return;
    // 执行路径记录的是 trim 后的 SQL；这里保持一致，才能命中并覆盖同一条执行记录。
    const sql = tab.sql.trim();
    const connection = connectionForTab(tab);
    if (!sql || !connection) return;
    void api.history
      .record({
        sqlText: sql,
        connectionId: connection.id,
        connectionName: connection.input.name,
        dialect: connection.input.type,
        databaseName: tab.table?.database ?? currentDatabaseByTab[tab.id] ?? '',
      })
      .catch(() => undefined);
  };

  const closeTabNow = async (id: string) => {
    const closing = tabs.find((tab) => tab.id === id);
    if (!closing) return;
    if (transactions[id]?.state === 'active') {
      if (
        !window.confirm('该标签有未提交事务，关闭标签会回滚事务。继续吗？')
      ) {
        return;
      }
    }

    const index = tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;

    // 关闭前先取消该标签正在执行的查询，避免关闭后查询仍在后台占锁/写历史。
    await cancelQueryForTab(id, true);
    const searchRuntime = objectSearchRuns[id];
    if (searchRuntime?.requestId) {
      void window.dbcraft?.search.cancel(searchRuntime.requestId).catch(() => undefined);
    }
    setObjectSearchRuns((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    rememberClosedTabSql(closing);

    const next = tabs.filter((tab) => tab.id !== id);
    const fallback =
      next.length === 0
        ? ''
        : activeTabId === id
          ? (next[Math.max(0, index - 1)] ?? next[0]).id
          : activeTabId;
    setTabs(next);
    if (activeTabId === id) {
      setActiveTabId(fallback);
    }
    persistDraftTabs(next, fallback);
    metadataStores.current[id]?.dispose();
    delete metadataStores.current[id];
    completionServices.current[id]?.service.dispose();
    delete completionServices.current[id];
    void closeTabSession(id);
    setRuns((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setExplainRuns((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setResultViews((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setPlanViews((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setTableMetas((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setPendingTableEdits((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setInvalidCellsByTab((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setEditHistory((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setNoPkMode((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setShowSystemObjects((current) => {
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
  };

  const closeTab = async (id: string) => {
    const closing = tabs.find((tab) => tab.id === id);
    if (!closing) return;
    if (countPendingEdits(pendingTableEdits[id]) > 0) {
      setClosePrompt({ tabId: id });
      return;
    }
    await closeTabNow(id);
  };

  const closeTabWithCommit = async () => {
    if (!closePrompt) return;
    const ok = await commitTableEdits(closePrompt.tabId);
    if (!ok) {
      showNotice('error', '提交失败，标签保持打开。');
      return;
    }
    const id = closePrompt.tabId;
    setClosePrompt(null);
    await closeTabNow(id);
  };

  const closeTabWithDiscard = async () => {
    if (!closePrompt) return;
    const id = closePrompt.tabId;
    setPendingTableEdits((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setInvalidCellsByTab((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setClosePrompt(null);
    await closeTabNow(id);
  };

  // 主进程拦截窗口关闭；有未提交修改时由渲染层提供提交/丢弃/取消。
  useEffect(() => {
    const api = window.dbcraft;
    if (!api) return;
    return api.app.onCloseRequested(() => {
      const pendingTabs = tabs.filter(
        (tab) => countPendingEdits(pendingTableEdits[tab.id]) > 0,
      ).length;
      const dirtySql = tabs.some((tab) => Boolean(tab.dirty));
      const activeTransaction = Object.values(transactions).some(
        (item) => item.state === 'active',
      );
      if (!pendingTabs && !dirtySql && !activeTransaction) {
        void api.app.confirmClose();
        return;
      }
      setExitPrompt({ pendingTabs, dirtySql, activeTransaction });
    });
  }, [tabs, pendingTableEdits, transactions]);

  const commitAllAndExit = async () => {
    const api = window.dbcraft;
    if (!api) return;
    setClosingApp(true);
    try {
      const ids = tabs
        .filter((tab) => countPendingEdits(pendingTableEdits[tab.id]) > 0)
        .map((tab) => tab.id);
      for (const id of ids) {
        const ok = await commitTableEdits(id);
        if (!ok) {
          showNotice('error', '仍有未提交的修改，已取消退出。');
          setExitPrompt(null);
          return;
        }
      }
      setExitPrompt(null);
      await api.app.confirmClose();
    } finally {
      setClosingApp(false);
    }
  };

  const discardAllAndExit = async () => {
    setExitPrompt(null);
    await window.dbcraft?.app.confirmClose();
  };

  const clearTabRuntimeState = (id: string) => {
    metadataStores.current[id]?.dispose();
    delete metadataStores.current[id];
    completionServices.current[id]?.service.dispose();
    delete completionServices.current[id];
    setRuns((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setExplainRuns((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setResultViews((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setPlanViews((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setTableMetas((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setPendingTableEdits((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setInvalidCellsByTab((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setEditHistory((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setNoPkMode((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setShowSystemObjects((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setTableSelection((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setFocusedCells((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  /** 批量关闭标签；用于标签右键菜单。 */
  const closeTabsByIds = async (ids: string[]) => {
    const unique = Array.from(new Set(ids));
    const closing = tabs.filter((tab) => unique.includes(tab.id));
    if (closing.length === 0) return;

    const risky = closing.some(
      (tab) =>
        tab.dirty ||
        countPendingEdits(pendingTableEdits[tab.id]) > 0 ||
        transactions[tab.id]?.state === 'active',
    );
    if (
      risky &&
      !window.confirm(
        `将关闭 ${closing.length} 个标签；未保存的 SQL、未提交的表格修改或未提交事务会丢失。继续吗？`,
      )
    ) {
      return;
    }

    const next = tabs.filter((tab) => !unique.includes(tab.id));
    let nextActive = activeTabId;
    for (const tab of closing) {
      await cancelQueryForTab(tab.id, true);
      // 对象搜索页签现在有自己的会话，关闭前先取消在途搜索，避免关连接后还在查。
      const searchRuntime = objectSearchRuns[tab.id];
      if (searchRuntime?.requestId) {
        void window.dbcraft?.search.cancel(searchRuntime.requestId).catch(() => undefined);
      }
      rememberClosedTabSql(tab);
    }
    if (next.length === 0) {
      nextActive = '';
    } else if (!next.some((tab) => tab.id === activeTabId)) {
      const index = tabs.findIndex((tab) => tab.id === activeTabId);
      nextActive = next[Math.max(0, Math.min(index, next.length - 1))]?.id ?? next[0].id;
    }

    setTabs(next);
    setActiveTabId(nextActive);
    persistDraftTabs(next, nextActive);
    setObjectSearchRuns((current) => {
      const copy = { ...current };
      for (const tab of closing) delete copy[tab.id];
      return copy;
    });
    for (const tab of closing) {
      void closeTabSession(tab.id);
      clearTabRuntimeState(tab.id);
    }
  };

  const duplicateTab = (id: string) => {
    const source = tabs.find((tab) => tab.id === id);
    if (!source || source.kind || source.table) {
      showNotice('error', '只有普通 SQL 标签可以复制。');
      return;
    }
    const number = tabCounter.current;
    tabCounter.current += 1;
    const tab: QueryTab = {
      ...source,
      id: `query-${number}`,
      title: `查询 ${number}`,
      customTitle: `${source.customTitle ?? source.title} 副本`,
      dirty: false,
      filePath: undefined,
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    if (source.connectionId && connections.some((item) => item.id === source.connectionId)) {
      void openTabSession(tab, source.connectionId);
    }
  };

  const renameTab = (id: string) => {
    const tab = tabs.find((item) => item.id === id);
    if (!tab) return;
    const answer = window.prompt('标签名称（留空恢复自动标题）', tab.customTitle ?? tab.title);
    if (answer === null) return;
    const customTitle = answer.trim().slice(0, 80);
    setTabs((current) =>
      current.map((item) =>
        item.id === id ? { ...item, customTitle: customTitle || undefined } : item,
      ),
    );
  };

  const closeOtherTabs = (id: string) => {
    closeTabsByIds(tabs.filter((tab) => tab.id !== id).map((tab) => tab.id));
  };

  const closeTabsToRight = (id: string) => {
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    closeTabsByIds(tabs.slice(index + 1).map((tab) => tab.id));
  };

  const closeAllTabs = () => closeTabsByIds(tabs.map((tab) => tab.id));

  const updateSql = (value: string) => {
    setTabs((current) =>
      current.map((tab) =>
        tab.id === activeTabId ? { ...tab, sql: value, dirty: true } : tab,
      ),
    );
  };

  const refreshSchema = () => {
    invalidateUserMetadata(activeTab.id);
    setTableExtrasByTab((current) => ({ ...current, [activeTab.id]: {} }));
    if (sessions[activeTab.id]?.status === 'ready') {
      void loadSchema(activeTab.id, showSystemObjects[activeTab.id] ?? false);
    }
  };

  const refreshBrowseSchema = () => {
    // 可能同时展开多个连接：刷新所有仍存活的 browse 会话。
    for (const [id, runtime] of Object.entries(sessions)) {
      if (!id.startsWith('browse-')) continue;
      setTableExtrasByTab((current) => ({ ...current, [id]: {} }));
      if (runtime.status === 'ready') {
        void loadSchema(id, showSystemObjects[id] ?? false);
      }
    }
  };

  const toggleSystemObjects = (next: boolean) => {
    const tabId = activeTab.id;
    setShowSystemObjects((current) => ({ ...current, [tabId]: next }));
    if (sessions[tabId]?.status === 'ready') {
      // 其他库的对象可能是在旧开关下缓存的，切换后必须重新拉取。
      setDbObjectsByTab((current) => ({ ...current, [tabId]: {} }));
      void loadSchema(tabId, next);
    }
  };

  /** 会话失效后就地重连：关闭旧会话、清掉错误，再按当前连接和当前库重新打开。 */
  const reconnectTab = async (tab: QueryTab) => {
    const connection = connectionForTab(tab);
    if (!connection) {
      showNotice('error', '当前标签没有绑定连接，请先选择连接。');
      return;
    }
    if (!connections.some((item) => item.id === tab.connectionId)) {
      showNotice('error', '保存连接已删除，当前标签保留原会话；关闭后无法重连。');
      return;
    }

    const database = tab.table?.database ?? currentDatabaseByTab[tab.id];
    await closeTabSession(tab.id);
    clearTabRuntimeState(tab.id);
    const ok = await openTabSession(
      tab,
      connection.id,
      connection.input.type === 'sqlite' ? undefined : database,
    );
    if (ok && tab.table) await loadTableMeta(tab);
  };

  const reconnectActive = () => reconnectTab(activeTab);

  const reconnectAll = async () => {
    const targets = tabs
      .filter(
        (tab) =>
          !tab.kind &&
          tab.connectionId !== null &&
          sessions[tab.id]?.status !== 'ready',
      )
      .slice(0, 10);
    if (targets.length === 0) {
      showNotice('info', '所有绑定连接标签都已就绪。');
      return;
    }
    for (const tab of targets) {
      await reconnectTab(tab);
    }
    showNotice('info', `已尝试重连 ${targets.length} 个标签。`);
  };

  const openTableData = async (
    name: string,
    kind: 'table' | 'view' = 'table',
    database?: string,
  ) => {
    const connection = activeConnection;
    if (!connection) {
      showNotice('error', '请先选择连接。');
      return;
    }

    // SQLite 单库没有 USE 概念；不要把对象树的 main 写进标签，
    // 否则 loadTableMeta 会尝试切库并让表数据页变成只读。
    const tableDatabase = connection.input.type === 'sqlite' ? undefined : database;
    const pageSize = 200;
    const number = tabCounter.current;
    tabCounter.current += 1;
    const tab: QueryTab = {
      id: `query-${number}`,
      title: `表 · ${tableDatabase ? `${tableDatabase}.` : ''}${name}`,
      sql: '',
      connectionId: connection.id,
      table: {
        name,
        kind,
        ...(tableDatabase ? { database: tableDatabase } : {}),
        page: 0,
        pageSize,
      },
    };

    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    setRuns((current) => {
      const next = { ...current };
      delete next[tab.id];
      return next;
    });

    const ready = await openTabSession(
      tab,
      connection.id,
      connection.input.type === 'sqlite' ? undefined : tableDatabase,
    );
    if (!ready) return;
    const meta = await loadTableMeta(tab);
    const query = buildTablePageQuery(
      connection.input.type,
      name,
      pageSize,
      0,
      null,
      null,
      meta?.rowidAlias ? { rowidAlias: meta.rowidAlias } : undefined,
    );
    const finalTab: QueryTab = {
      ...tab,
      sql: query.sql,
      table: { ...tab.table!, params: query.params },
    };
    setTabs((current) =>
      current.map((item) => (item.id === tab.id ? finalTab : item)),
    );
    await runQuery(query.sql, finalTab, query.params, { internal: true });
  };

  const openProcedure = async (name: string, database?: string) => {
    const connection = activeConnection;
    if (!connection) return;
    if (database && connection.input.type !== 'sqlite') {
      const ok = await ensureDatabase(activeTab.id, database);
      if (!ok) return;
    }
    const type = connection.input.type;
    const sql =
      type === 'mssql'
        ? `EXEC ${quoteIdent(type, name)};`
        : `CALL ${quoteIdent(type, name)}();`;
    updateSql(sql);
    showNotice('info', `已填入存储过程 ${name} 的调用语句，请核对参数后执行。`);
  };

  const changeTablePage = async (page: number) => {
    const tab = activeTab;
    const connection = activeConnection;
    if (!tab.table || !connection) return;
    if (countPendingEdits(pendingTableEdits[tab.id]) > 0) {
      showNotice('error', '有未提交的表格修改，请先提交或回滚。');
      return;
    }

    const query = buildTablePageQuery(
      connection.input.type,
      tab.table.name,
      tab.table.pageSize,
      page * tab.table.pageSize,
      tableSorts(tab.table),
      tableFilters(tab.table),
      tableMetas[tab.id]?.rowidAlias
        ? { rowidAlias: tableMetas[tab.id]!.rowidAlias! }
        : undefined,
    );
    const nextTab: QueryTab = {
      ...tab,
      sql: query.sql,
      table: { ...tab.table, page, params: query.params },
    };

    setTabs((current) => current.map((item) => (item.id === tab.id ? nextTab : item)));
    await runQuery(query.sql, nextTab, query.params, { internal: true });
  };

  const changeTablePageSize = async (pageSize: number) => {
    const tab = activeTab;
    const connection = activeConnection;
    if (!tab.table || !connection) return;
    if (countPendingEdits(pendingTableEdits[tab.id]) > 0) {
      showNotice('error', '有未提交的表格修改，请先提交或回滚。');
      return;
    }

    const query = buildTablePageQuery(
      connection.input.type,
      tab.table.name,
      pageSize,
      0,
      tableSorts(tab.table),
      tableFilters(tab.table),
      tableMetas[tab.id]?.rowidAlias
        ? { rowidAlias: tableMetas[tab.id]!.rowidAlias! }
        : undefined,
    );
    const nextTab: QueryTab = {
      ...tab,
      sql: query.sql,
      table: { ...tab.table, page: 0, pageSize, params: query.params },
    };

    setTabs((current) => current.map((item) => (item.id === tab.id ? nextTab : item)));
    await runQuery(query.sql, nextTab, query.params, { internal: true });
  };

  const changeTableSort = async (
    column: string,
    direction: 'asc' | 'desc',
    additive = false,
  ) => {
    const tab = activeTab;
    const connection = activeConnection;
    if (!tab.table || !connection) return;
    if (countPendingEdits(pendingTableEdits[tab.id]) > 0) {
      showNotice('error', '有未提交的表格修改，请先提交或回滚。');
      return;
    }

    const current = tableSorts(tab.table);
    let sorts: TableSort[] = [];
    if (column) {
      if (!additive) {
        sorts = [{ column, direction }];
      } else {
        const index = current.findIndex((item) => item.column === column);
        sorts =
          index >= 0
            ? current.map((item, itemIndex) =>
                itemIndex === index ? { column, direction } : item,
              )
            : [...current, { column, direction }];
      }
    }
    const sort = sorts[0];
    const query = buildTablePageQuery(
      connection.input.type,
      tab.table.name,
      tab.table.pageSize,
      0,
      sorts,
      tableFilters(tab.table),
      tableMetas[tab.id]?.rowidAlias
        ? { rowidAlias: tableMetas[tab.id]!.rowidAlias! }
        : undefined,
    );
    const nextTab: QueryTab = {
      ...tab,
      sql: query.sql,
      table: { ...tab.table, page: 0, sort, sorts, params: query.params },
    };

    setTabs((current) => current.map((item) => (item.id === tab.id ? nextTab : item)));
    await runQuery(query.sql, nextTab, query.params, { internal: true });
  };

  const changeTableFilters = async (filters: TableFilter[]) => {
    const tab = activeTab;
    const connection = activeConnection;
    if (!tab.table || !connection) return;
    if (countPendingEdits(pendingTableEdits[tab.id]) > 0) {
      showNotice('error', '有未提交的表格修改，请先提交或回滚。');
      return;
    }

    const next = filters.filter((item) => item.column);
    const filter = next[0];
    const query = buildTablePageQuery(
      connection.input.type,
      tab.table.name,
      tab.table.pageSize,
      0,
      tableSorts(tab.table),
      next,
    );
    const nextTab: QueryTab = {
      ...tab,
      sql: query.sql,
      table: { ...tab.table, page: 0, filter, filters: next, params: query.params },
    };

    setTabs((current) => current.map((item) => (item.id === tab.id ? nextTab : item)));
    await runQuery(query.sql, nextTab, query.params, { internal: true });
  };

  const saveConnection = async (
    input: ConnectionInput,
    id?: string,
    rememberPassword = true,
  ) => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }

    const result = await api.connection.save(input, id, { rememberPassword });
    if (!result.ok) {
      showNotice('error', result.message);
      return;
    }

    const connection = result.connection;
    setConnections((current) =>
      id
        ? current.map((item) => (item.id === connection.id ? connection : item))
        : [connection, ...current],
    );
    if (result.warning) {
      showNotice('info', result.warning);
    }
    setConnectionDialog(null);

    // 保存连接是配置（类），编辑不应影响已创建的 tab session。
    // 只更新配置并关闭左侧对象树；用户双击连接重新打开树。
    if (id) {
      const browseKey = browseSessionId(id);
      if (sessions[browseKey]) await closeTabSession(browseKey);
      if (browseConnectionId === id) setBrowseConnectionId(null);
      showNotice('info', `连接「${connection.input.name}」已更新；已打开的标签保持原会话，左侧树已关闭。`);
      return;
    }

    // 新建连接只保存配置，不改绑/清空当前标签。
    // 用户双击连接打开对象树，右击「查询」才创建 tab + session。
    showNotice(
      'info',
      `连接「${connection.input.name}」已保存；双击连接打开对象树，右击选择「查询」创建标签。`,
    );
  };

  const deleteSavedConnection = async (id: string) => {
    const api = window.dbcraft;
    if (!api) return;

    const target = connections.find((item) => item.id === id);
    if (!target) return;
    if (!window.confirm(`删除连接「${target.input.name}」？本地保存的配置与密码会一并移除。`)) {
      return;
    }

    const result = await api.connection.remove(id);
    if (!result.ok) {
      showNotice('error', result.message);
      return;
    }

    setConnections((current) => current.filter((item) => item.id !== id));

    if (sessions[browseSessionId(id)]) {
      await closeTabSession(browseSessionId(id));
    }
    if (browseConnectionId === id) setBrowseConnectionId(null);

    const affectedTabs = tabs.filter((tab) => tab.connectionId === id);
    if (affectedTabs.length > 0) {
      // 保存连接是配置（类），删除它不影响已经创建的 tab session。
      // 保留 tab 的连接快照，让已有 session 继续执行；关闭 tab 后不可重连。
      setTabs((current) =>
        current.map((tab) =>
          tab.connectionId === id
            ? { ...tab, connectionSnapshot: tab.connectionSnapshot ?? target }
            : tab,
        ),
      );
      showNotice(
        'info',
        `连接「${target.input.name}」已删除；${affectedTabs.length} 个标签保留原会话，关闭后不可重连。`,
      );
    }
  };

  const openCreateDialog = () => setConnectionDialog({ mode: 'create' });

  const openEditDialog = (id: string) => {
    const target = connections.find((item) => item.id === id);
    if (!target) return;
    setConnectionDialog({
      mode: 'edit',
      id,
      initial: target.input,
      passwordStored: target.passwordStored,
    });
  };

  const duplicateConnection = (id: string) => {
    const target = connections.find((item) => item.id === id);
    if (!target) return;
    setConnectionDialog({
      mode: 'create',
      initial: { ...target.input, name: `${target.input.name} 副本` },
    });
  };

  const disconnectConnection = async (id: string) => {
    const affected = tabs.filter(
      (tab) => tab.connectionId === id && sessions[tab.id] !== undefined,
    );
    const browseKey = browseSessionId(id);
    const hadBrowse = sessions[browseKey] !== undefined;
    if (hadBrowse) {
      await closeTabSession(browseKey);
      if (browseConnectionId === id) setBrowseConnectionId(null);
    }
    await Promise.all(affected.map((tab) => closeTabSession(tab.id)));

    const closed = affected.length + (hadBrowse ? 1 : 0);
    showNotice(
      'info',
      closed > 0
        ? `已断开连接${hadBrowse ? '与对象树' : ''}，标签保留，下次执行会重新连接。`
        : '该连接当前没有活动会话。',
    );
  };

  const newQueryForConnection = (id: string, database?: string) => {
    addTab(id, database);
  };

  const renameGroup = async (oldPath: string, newPath: string) => {
    const api = window.dbcraft;
    if (!api) return;

    const affected = connections.filter(
      (item) =>
        item.input.group === oldPath || item.input.group.startsWith(`${oldPath}/`),
    );
    if (affected.length === 0) return;

    const updated: SavedConnection[] = [];
    for (const record of affected) {
      const nextGroup =
        record.input.group === oldPath
          ? newPath
          : `${newPath}${record.input.group.slice(oldPath.length)}`;
      const result = await api.connection.save({ ...record.input, group: nextGroup }, record.id);
      if (result.ok) updated.push(result.connection);
    }

    setConnections((current) =>
      current.map((item) => updated.find((entry) => entry.id === item.id) ?? item),
    );
    showNotice(
      updated.length === affected.length ? 'info' : 'error',
      updated.length === affected.length
        ? `分组已重命名为「${newPath}」。`
        : `部分连接更新失败（${updated.length}/${affected.length}）。`,
    );
  };

  const deleteGroup = async (path: string) => {
    const api = window.dbcraft;
    if (!api) return;

    const affected = connections.filter(
      (item) => item.input.group === path || item.input.group.startsWith(`${path}/`),
    );
    if (affected.length === 0) return;

    const updated: SavedConnection[] = [];
    for (const record of affected) {
      const result = await api.connection.save({ ...record.input, group: '' }, record.id);
      if (result.ok) updated.push(result.connection);
    }

    setConnections((current) =>
      current.map((item) => updated.find((entry) => entry.id === item.id) ?? item),
    );
    showNotice(
      updated.length === affected.length ? 'info' : 'error',
      updated.length === affected.length
        ? '分组已删除，连接已移到未分组。'
        : `部分连接更新失败（${updated.length}/${affected.length}）。`,
    );
  };

  const moveConnectionToGroup = async (id: string, group: string) => {
    const api = window.dbcraft;
    if (!api) return;

    const record = connections.find((item) => item.id === id);
    if (!record || record.input.group === group) return;

    const result = await api.connection.save({ ...record.input, group }, id);
    if (!result.ok) {
      showNotice('error', result.message);
      return;
    }

    setConnections((current) =>
      current.map((item) => (item.id === id ? result.connection : item)),
    );
    showNotice('info', group ? `已移动到「${group}」。` : '已移到未分组。');
  };

  const openTableStructure = async (name: string) => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }
    const connection = connections.find((item) => item.id === activeTab.connectionId);
    if (!connection) {
      showNotice('error', '当前标签没有绑定连接，请先选择连接。');
      return;
    }

    let ready = sessions[activeTab.id]?.status === 'ready';
    if (!ready) {
      ready = await openTabSession(activeTab, connection.id);
    }
    if (!ready) return;

    const result = await api.schema.describe(activeTab.id, name);
    if (!result.ok) {
      showNotice('error', result.message);
      return;
    }
    setTableStructure(result.detail);
  };

  /**
   * 新建表 / 编辑表结构都在独立页签中完成。
   * 设计页签有自己的会话，不能复用来源 SQL 标签的 session。
   */
  const openTableDesignTab = async (
    mode: 'create' | 'edit',
    name?: string,
    database?: string,
    schema?: string,
    connectionId?: string,
  ) => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }
    const connection = connectionId
      ? connections.find((item) => item.id === connectionId) ?? null
      : activeConnection;
    if (!connection) {
      showNotice('error', '当前标签没有绑定连接，请先选择连接。');
      return;
    }
    if (mode === 'edit' && !name) return;

    const sourceTabId =
      activeTab.kind === 'table-design'
        ? (activeTab.tableDesign?.sourceTabId ?? activeTab.id)
        : activeTab.id;
    // 从其他连接的对象树发起时，不能沿用当前标签库，退回到该连接的默认库。
    const fallbackDatabase =
      connectionId && connectionId !== activeTab.connectionId
        ? connection.input.type === 'sqlite'
          ? undefined
          : connection.input.database || undefined
        : currentDatabaseByTab[sourceTabId];
    const targetDatabase =
      database ?? activeTab.tableDesign?.database ?? fallbackDatabase;
    const targetSchema =
      schema ??
      (mode === 'edit' && name?.includes('.') ? name.slice(0, name.indexOf('.')) : undefined);

    const existing = tabs.find(
      (tab) =>
        tab.kind === 'table-design' &&
        tab.connectionId === connection.id &&
        tab.tableDesign?.mode === mode &&
        tab.tableDesign?.database === targetDatabase &&
        tab.tableDesign?.schema === targetSchema &&
        (mode === 'create' || tab.tableDesign?.name === name),
    );
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const number = tabCounter.current;
    tabCounter.current += 1;
    const tab: QueryTab = {
      id: `design-${number}`,
      title:
        mode === 'create'
          ? `新建表${targetSchema ? ` · ${targetSchema}` : ''}`
          : `表结构 · ${name}`,
      sql: '',
      connectionId: connection.id,
      kind: 'table-design',
      tableDesign: {
        mode,
        name: name ?? '',
        database: targetDatabase,
        ...(targetSchema ? { schema: targetSchema } : {}),
        sourceTabId,
      },
    };

    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);

    const ready = await openTabSession(
      tab,
      connection.id,
      connection.input.type === 'sqlite' ? undefined : targetDatabase,
    );
    if (!ready) {
      setTabs((current) => current.filter((item) => item.id !== tab.id));
      setActiveTabId(sourceTabId);
      void closeTabSession(tab.id);
      return;
    }
    if (targetDatabase) {
      setCurrentDatabaseByTab((current) => ({ ...current, [tab.id]: targetDatabase }));
    }

    if (mode === 'edit' && name) {
      const result = await api.schema.describe(tab.id, name);
      if (!result.ok) {
        showNotice('error', result.message);
        setTabs((current) => current.filter((item) => item.id !== tab.id));
        setActiveTabId(sourceTabId);
        void closeTabSession(tab.id);
        return;
      }
      setTabs((current) =>
        current.map((item) =>
          item.id === tab.id && item.tableDesign
            ? { ...item, tableDesign: { ...item.tableDesign, detail: result.detail } }
            : item,
        ),
      );
    }
  };

  /**
   * 新建视图：先确保有一个该连接的查询标签，并把会话切到目标库，
   * 避免从对象树 A 库右击却在当前标签的 B 库执行。
   */
  const openCreateView = async (database?: string, connectionId?: string) => {
    const targetConnectionId = connectionId ?? activeTab.connectionId;
    if (!targetConnectionId) {
      setCreateViewTarget(null);
      setCreateViewOpen(true);
      return;
    }
    const connection = connections.find((item) => item.id === targetConnectionId);
    if (!connection) {
      showNotice('error', '保存连接已删除，无法新建视图。');
      return;
    }
    const tab = await ensureQueryTabForConnection(targetConnectionId);
    if (!tab) return;

    let targetDatabase = database;
    if (connection.input.type !== 'sqlite') {
      if (targetDatabase && currentDatabaseByTab[tab.id] !== targetDatabase) {
        const ok = await switchDatabase(tab.id, targetDatabase);
        if (!ok) return;
      } else if (!targetDatabase) {
        targetDatabase = currentDatabaseByTab[tab.id] || connection.input.database || undefined;
      }
    }

    setCreateViewTarget({
      tabId: tab.id,
      ...(targetDatabase ? { database: targetDatabase } : {}),
    });
    setCreateViewOpen(true);
  };

  const executeTableDesign = async (
    statements: string[],
    options?: { sqliteForeignKeysOff?: boolean },
  ): Promise<{ ok: boolean; message: string }> => {
    if (activeTab.kind !== 'table-design' || !activeTab.tableDesign) {
      return { ok: false, message: '当前不是表结构页签。' };
    }
    const result = await executeDdlScript(statements, options);
    return result.ok ? { ok: true, message: 'ok' } : { ok: false, message: result.message };
  };

  /** DDL 执行成功后关闭设计页签，回到来源标签并刷新对象树。 */
  const finishTableDesign = () => {
    const tab = activeTab;
    if (tab.kind !== 'table-design' || !tab.tableDesign) return;
    const sourceTabId = tab.tableDesign.sourceTabId;
    closeTab(tab.id);
    if (sourceTabId && tabs.some((item) => item.id === sourceTabId)) {
      setActiveTabId(sourceTabId);
      if (sessions[sourceTabId]?.status === 'ready') {
        void loadSchema(sourceTabId, showSystemObjects[sourceTabId] ?? false);
      }
    }
    invalidateUserMetadata();
    refreshBrowseSchema();
  };

  const fetchDdl = async (name: string, kind: DdlObjectKind): Promise<string | null> => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return null;
    }

    const connection = connections.find((item) => item.id === activeTab.connectionId);
    if (!connection) {
      showNotice('error', '当前标签没有绑定连接，请先选择连接。');
      return null;
    }

    let ready = sessions[activeTab.id]?.status === 'ready';
    if (!ready) {
      ready = await openTabSession(activeTab, connection.id);
    }
    if (!ready) return null;

    const result = await api.ddl.get(activeTab.id, name, kind);
    if (!result.ok) {
      showNotice('error', result.message);
      return null;
    }
    return result.ddl;
  };

  /**
   * 编辑器 F12「转到定义」：把光标处的限定名解析成对象，读取 DDL 并在新标签打开。
   * 只读元数据；不复用对象搜索页签，也不改动对象树当前库。
   */
  const openDefinitionAtCursor = async (target: DefinitionTarget | null) => {
    if (!target) {
      showNotice('info', '光标不在可识别的对象名上。');
      return;
    }

    const tab = activeTab;
    const connection = activeConnection;
    if (!connection) {
      showNotice('error', '当前标签没有绑定连接，请先选择连接。');
      return;
    }
    if (tab.kind || tab.table) return;
    if (runningTabs[tab.id]) {
      showNotice('info', '当前标签正在执行查询，请稍后再查看定义。');
      return;
    }
    if (definitionLookups.current.has(tab.id)) return;

    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }

    const dialect = connection.input.type;
    const configuredDatabase =
      connection.input.type === 'sqlite' ? 'main' : connection.input.database.trim();
    const defaultDatabase =
      currentDatabaseByTab[tab.id] || configuredDatabase || undefined;
    const query = resolveDefinitionQuery(target, dialect, defaultDatabase);
    if (!query) {
      showNotice('info', `不支持解析「${target.raw}」：名称段数超出当前方言。`);
      return;
    }

    definitionLookups.current.add(tab.id);
    try {
      if (!(await ensureTabSession(tab, connection.id))) return;

      // 用户输入的大小写可能和服务器实际库名不同；按会话库列表归一再查询。
      const databaseInfo = query.database
        ? (databasesByTab[tab.id] ?? []).find(
            (item) => item.name.toLowerCase() === query.database!.toLowerCase(),
          )
        : undefined;
      if (databaseInfo && !isDatabaseSelectable(databaseInfo)) {
        showNotice(
          'info',
          `数据库「${databaseInfo.name}」当前不可访问，无法转到定义。`,
        );
        return;
      }
      const database = databaseInfo?.name ?? query.database;
      const schema = query.schema?.toLowerCase();
      const wantsSystemObjects =
        (dialect === 'mssql' &&
          (schema === 'sys' || schema === 'information_schema')) ||
        (dialect === 'sqlite' && query.name.startsWith('sqlite_'));
      const needle = query.name.toLowerCase();

      let candidate: {
        name: string;
        type: DdlObjectKind;
        database?: string;
        extended?: boolean;
      } | null = null;

      // 先查本标签已有的元数据缓存（与补全共用）；覆盖表/视图/存储过程，
      // MSSQL 还包含表值函数。MySQL 函数/触发器与 MSSQL 系统对象走搜索兜底。
      const store = metadataStoreFor(tab.id);
      const objects =
        (await store.loadObjects(
          wantsSystemObjects ? 'system' : 'user',
          database ?? '',
          async () => {
            const result = await api.schema.get(tab.id, {
              ...(database ? { database } : {}),
              includeSystemObjects: wantsSystemObjects,
            });
            if (!result.ok) throw new Error(result.message);
            return result.objects;
          },
        )) ?? [];
      const matchedObjects = objects.filter((object) => {
        if (
          definitionObjectBaseName(dialect, object).toLowerCase() !== needle
        ) {
          return false;
        }
        if (!schema) return true;
        return (object.schema ?? 'dbo').toLowerCase() === schema;
      });
      const chosen = chooseDefinitionCandidate(matchedObjects, target.hint, dialect);
      if (chosen) {
        candidate = {
          // MSSQL dbo 对象的 name 是短名；跨库读取 DDL 必须补回 schema。
          name: qualifiedDefinitionName(dialect, chosen),
          type: chosen.type,
          ...(database ? { database } : {}),
          ...(chosen.extended ? { extended: true } : {}),
        };
      } else if (query.name.length >= 2) {
        const result = await api.search.objects({
          sessionId: tab.id,
          requestId: `definition-${tab.id}-${Date.now()}-${Math.random()
            .toString(36)
            .slice(2, 8)}`,
          query: query.name,
          scope: 'current-database',
          types: supportedObjectSearchTypes(dialect),
          match: 'name',
          ignoreCase: true,
          includeSystemObjects: true,
          ...(database ? { currentDatabase: database } : {}),
          limit: 50,
        });
        if (!result.ok) {
          showNotice('error', result.message);
          return;
        }
        const exact = result.items.filter((item) => {
          if (item.name.toLowerCase() !== needle) return false;
          if (!schema) return true;
          return (item.schema ?? '').toLowerCase() === schema;
        });
        const picked = chooseDefinitionCandidate(exact, target.hint, dialect);
        if (picked) {
          if (picked.definitionUnavailable === 'no-definition') {
            showNotice('info', `「${picked.qualifiedName}」没有 SQL 定义。`);
            return;
          }
          candidate = {
            name: qualifiedDefinitionName(dialect, picked),
            type: picked.type,
            database: picked.database || database,
            ...(picked.extended ? { extended: true } : {}),
          };
        }
      }

      if (!candidate) {
        showNotice(
          'info',
          `未找到「${target.raw}」对应的表、视图、存储过程或函数。`,
        );
        return;
      }
      if (candidate.extended) {
        showNotice('info', `「${candidate.name}」是扩展存储过程，没有 SQL 定义。`);
        return;
      }

      // MSSQL 表 DDL 不接受 database 参数（跨库表 DDL 明确不支持）；
      // 目标就是会话当前库时省略它，跨库时才传，由主进程给出明确提示。
      const sessionDatabase =
        currentDatabaseByTab[tab.id] || configuredDatabase;
      const sameAsSessionDatabase = Boolean(
        candidate.database &&
          sessionDatabase &&
          candidate.database.toLowerCase() === sessionDatabase.toLowerCase(),
      );
      const ddlDatabase =
        dialect === 'mssql' && sameAsSessionDatabase
          ? undefined
          : candidate.database;
      const result = await api.ddl.get(
        tab.id,
        candidate.name,
        candidate.type,
        ddlDatabase ? { database: ddlDatabase } : {},
      );
      if (!result.ok) {
        showNotice('error', result.message);
        return;
      }
      await openQueryForConnection(
        connection.id,
        result.ddl,
        `定义 · ${candidate.name}`,
        candidate.database,
      );
    } catch (error) {
      showNotice(
        'error',
        error instanceof Error ? error.message : '读取对象定义失败。',
      );
    } finally {
      definitionLookups.current.delete(tab.id);
    }
  };

  const copyDdl = async (name: string, kind: DdlObjectKind) => {
    const ddl = await fetchDdl(name, kind);
    if (ddl === null) return;

    try {
      await navigator.clipboard.writeText(ddl);
      showNotice('info', `已复制 ${name} 的 DDL。`);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = ddl;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      showNotice(
        copied ? 'info' : 'error',
        copied ? `已复制 ${name} 的 DDL。` : '复制失败，请打开定义后手动复制。',
      );
    }
  };

  /** 存储过程定义打开到独立编辑器标签，用户修改后自行执行。 */
  const editProcedureDefinition = async (name: string) => {
    const ddl = await fetchDdl(name, 'procedure');
    if (ddl === null) return;

    const number = tabCounter.current;
    tabCounter.current += 1;
    const connectionId = activeTab.connectionId;
    const tab: QueryTab = {
      id: `query-${number}`,
      title: `存储过程 · ${name}`,
      sql: ddl,
      connectionId,
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    if (connectionId) {
      const connection = connections.find((item) => item.id === connectionId);
      void openTabSession(
        tab,
        connectionId,
        connection && connection.input.type !== 'sqlite'
          ? currentDatabaseByTab[activeTab.id]
          : undefined,
      );
    }
    showNotice('info', `已打开 ${name} 的定义，可修改后执行。`);
  };

  const commitDatabaseExport = (next: DatabaseExportState | null) => {
    databaseExportRef.current = next;
    setDatabaseExport(next);
  };

  const closeDatabaseExport = () => {
    const current = databaseExportRef.current;
    if (!current) return;
    canceledDatabaseExports.current.add(current.sessionId);
    commitDatabaseExport(null);
    void window.dbcraft?.session.close(current.sessionId);
  };

  /** 导出会话建立后切到目标库；SQLite 没有 USE。 */
  const activateExportDatabase = async (
    current: DatabaseExportState,
    database: string,
  ) => {
    const api = window.dbcraft;
    if (!api) return;
    if (current.dialect !== 'sqlite') {
      const used = await api.schema.useDatabase(current.sessionId, database);
      if (canceledDatabaseExports.current.has(current.sessionId)) {
        await api.session.close(current.sessionId);
        return;
      }
      if (!used.ok) {
        await api.session.close(current.sessionId);
        commitDatabaseExport({
          ...current,
          database,
          status: 'error',
          message: used.message,
        });
        return;
      }
    }
    commitDatabaseExport({ ...current, database, status: 'ready' });
  };

  /**
   * 数据库导出使用独立临时会话（`export-<connectionId>-<n>`），不占用标签，
   * 也不复用 browse 会话：自定义 SQL 需要目标库上下文，直接对 browse 会话
   * 执行 USE 会改变对象树当前库。
   *
   * 连接/实例级入口不传 `database`（SQLite 除外）：先读取可见库，弹窗里
   * 让用户选择后再 USE。数据库节点右键以及 SQLite 仍直接带入目标库。
   */
  const openDatabaseExport = async (connectionId: string, database?: string) => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }
    const connection = connectionsRef.current.find((item) => item.id === connectionId);
    if (!connection) {
      showNotice('error', '保存连接已删除，无法导出数据库。');
      return;
    }

    const previous = databaseExportRef.current;
    if (previous) {
      canceledDatabaseExports.current.add(previous.sessionId);
      commitDatabaseExport(null);
      void api.session.close(previous.sessionId);
    }

    databaseExportCounter.current += 1;
    const sessionId = `export-${connectionId}-${databaseExportCounter.current}`;
    const base: Omit<DatabaseExportState, 'status'> = {
      connectionId,
      connectionName: connection.input.name,
      dialect: connection.input.type,
      database: database ?? (connection.input.type === 'sqlite' ? 'main' : ''),
      databases: [],
      sessionId,
    };
    commitDatabaseExport({ ...base, status: 'opening' });

    try {
      const opened = await api.connection.open(sessionId, connectionId);
      if (canceledDatabaseExports.current.has(sessionId)) {
        await api.session.close(sessionId);
        return;
      }
      if (!opened.ok) {
        commitDatabaseExport({
          ...base,
          status: 'error',
          message: opened.message,
        });
        return;
      }

      if (base.database) {
        await activateExportDatabase({ ...base, status: 'opening' }, base.database);
        return;
      }

      const listed = await api.schema.databases(sessionId);
      if (canceledDatabaseExports.current.has(sessionId)) {
        await api.session.close(sessionId);
        return;
      }
      if (!listed.ok) {
        await api.session.close(sessionId);
        commitDatabaseExport({
          ...base,
          status: 'error',
          message: listed.message,
        });
        return;
      }
      // 恢复中/镜像 secondary 不能 USE，不能作为导出目标。
      const exportDatabases = listed.databases.filter(isDatabaseSelectable);
      if (exportDatabases.length === 0) {
        await api.session.close(sessionId);
        commitDatabaseExport({
          ...base,
          status: 'error',
          message: '当前连接没有可导出的数据库。',
        });
        return;
      }
      if (exportDatabases.length === 1) {
        const only = exportDatabases[0].name;
        await activateExportDatabase(
          { ...base, database: only, databases: exportDatabases, status: 'opening' },
          only,
        );
        return;
      }

      commitDatabaseExport({
        ...base,
        databases: exportDatabases,
        status: 'selecting',
      });
    } catch (cause) {
      if (canceledDatabaseExports.current.has(sessionId)) return;
      commitDatabaseExport({
        ...base,
        status: 'error',
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  };

  /** 连接级导出选中目标库后继续；`opening` 状态用于挡住重复点击。 */
  const selectExportDatabase = (database: string) => {
    const current = databaseExportRef.current;
    if (!current || current.status !== 'selecting') return;
    const next: DatabaseExportState = { ...current, database, status: 'opening' };
    commitDatabaseExport(next);
    void activateExportDatabase(next, database);
  };

  useEffect(
    () => () => {
      const current = databaseExportRef.current;
      if (!current) return;
      canceledDatabaseExports.current.add(current.sessionId);
      void window.dbcraft?.session.close(current.sessionId);
    },
    [],
  );

  /**
   * 对象树里的 Agent 作业列表使用该连接的 browse 会话，
   * 因此没有打开查询标签也能列出作业。
   */
  const loadAgentJobs = async (connectionId: string) => {
    const connection = connectionsRef.current.find((item) => item.id === connectionId);
    if (!connection || connection.input.type !== 'mssql') return;
    if (agentJobsLoadingRef.current[connectionId]) return;

    agentJobsLoadingRef.current[connectionId] = true;
    setAgentJobsLoadingByConnection((current) => ({ ...current, [connectionId]: true }));
    try {
      const sessionId = browseSessionId(connectionId);
      let ready = sessionsRef.current[sessionId]?.status === 'ready';
      if (!ready) {
        ready = await ensureBrowseSession(connectionId);
      }
      if (!ready) {
        setAgentJobsByConnection((current) => ({
          ...current,
          [connectionId]: { jobs: [], error: '会话未就绪，请先展开并连接左侧树。' },
        }));
        return;
      }

      const api = window.dbcraft;
      if (!api) throw new Error('未检测到 Electron IPC 桥接。');
      const result = await api.agent.list(sessionId, '', 0, 1000);
      setAgentJobsByConnection((current) => ({
        ...current,
        [connectionId]: result.ok
          ? { jobs: result.jobs, error: null }
          : { jobs: [], error: result.message },
      }));
    } catch (cause) {
      setAgentJobsByConnection((current) => ({
        ...current,
        [connectionId]: {
          jobs: [],
          error: cause instanceof Error ? cause.message : String(cause),
        },
      }));
    } finally {
      delete agentJobsLoadingRef.current[connectionId];
      setAgentJobsLoadingByConnection((current) => {
        if (!current[connectionId]) return current;
        const next = { ...current };
        delete next[connectionId];
        return next;
      });
    }
  };

  const onAgentChanged = (connectionId?: string) => {
    setAgentRefreshKey((value) => value + 1);
    const target = connectionId ?? activeConnection?.id;
    if (!target) return;
    setAgentJobsByConnection((current) => {
      if (!(target in current)) return current;
      const next = { ...current };
      delete next[target];
      return next;
    });
    void loadAgentJobs(target);
  };

  const runAgentJobActionFromTree = async (
    connectionId: string,
    jobName: string,
    action: 'start' | 'stop' | 'enable' | 'disable',
  ) => {
    const connection = connectionsRef.current.find((item) => item.id === connectionId);
    const api = window.dbcraft;
    if (!connection || connection.input.type !== 'mssql' || !api) return;
    if (action === 'stop' && !window.confirm('停止会中断当前运行，确定继续吗？')) return;
    if (action === 'disable' && !window.confirm('禁用后该作业的后续计划不再运行，确定继续吗？')) {
      return;
    }

    const sessionId = browseSessionId(connectionId);
    let ready = sessionsRef.current[sessionId]?.status === 'ready';
    if (!ready) {
      ready = await ensureBrowseSession(connectionId);
    }
    if (!ready) {
      showNotice('error', '会话未就绪，请先展开并连接左侧树。');
      return;
    }

    const result = await api.agent.action(sessionId, jobName, action, {
      connectionId: connection.id,
      connectionName: connection.input.name,
      database: connection.input.database,
    });
    showNotice(result.ok ? 'info' : 'error', result.message);
    if (result.ok) onAgentChanged(connectionId);
  };

  const openAgentJobDetail = (connectionId: string | null, jobName: string) => {
    const connection = connectionId
      ? connectionsRef.current.find((item) => item.id === connectionId)
      : activeConnection;
    if (!connection || connection.input.type !== 'mssql') return;

    const existing = tabs.find(
      (tab) =>
        tab.kind === 'agent-detail' &&
        tab.connectionId === connection.id &&
        tab.agentJob === jobName,
    );
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }

    const tab: QueryTab = {
      id: createId('agent-job'),
      title: `作业 · ${jobName}`,
      sql: '',
      connectionId: connection.id,
      kind: 'agent-detail',
      agentJob: jobName,
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    setRuns((current) => {
      const next = { ...current };
      delete next[tab.id];
      return next;
    });
    void openTabSession(tab, connection.id);
  };

  const openAgentScript = (script: string, title: string) => {
    const connection = activeConnection;
    const tab: QueryTab = {
      id: createId('agent'),
      title: `Agent · ${title}`,
      sql: script,
      connectionId: connection?.id ?? null,
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    setRuns((current) => {
      const next = { ...current };
      delete next[tab.id];
      return next;
    });
    if (connection) {
      void openTabSession(tab, connection.id);
    }
    showNotice('info', `已在编辑器中打开「${title}」的脚本，请核对后执行。`);
  };

  const executeDdlSql = async (
    sql: string,
    target?: { tabId?: string; database?: string },
  ): Promise<{ ok: boolean; message: string }> => {
    const api = window.dbcraft;
    if (!api) return { ok: false, message: '未检测到 Electron IPC 桥接。' };

    const tab =
      (target?.tabId ? tabs.find((item) => item.id === target.tabId) : null) ?? activeTab;

    if (countPendingEdits(pendingTableEdits[tab.id]) > 0) {
      return { ok: false, message: '有未提交的表格修改，请先提交或回滚再执行 DDL。' };
    }

    const connection = connections.find((item) => item.id === tab.connectionId);
    if (!connection) return { ok: false, message: '当前标签没有绑定连接，请先选择连接。' };

    if (!(await ensureTabSession(tab, connection.id))) {
      return { ok: false, message: '会话未就绪，请检查连接。' };
    }

    const ddlOptions = {
      connectionId: connection.id,
      connectionName: connection.input.name,
      database:
        target?.database ??
        currentDatabaseByTab[tab.id] ??
        (connection.input.type === 'sqlite' ? '' : connection.input.database),
    };
    let result = await api.ddl.execute(tab.id, [sql], ddlOptions);
    if (!result.ok && isSessionMissingMessage(result.message)) {
      // 渲染层状态滞后（主进程会话已失效）时重连并重试一次。
      if (await ensureTabSession(tab, connection.id, { force: true })) {
        result = await api.ddl.execute(tab.id, [sql], ddlOptions);
      }
    }
    if (!result.ok) {
      return { ok: false, message: result.message };
    }

    showNotice('info', 'DDL 执行成功，对象树已刷新。');
    // 表结构变了，旧的主键/列元数据与编辑快照都不能再用。
    setTableMetas((current) => {
      const next = { ...current };
      delete next[tab.id];
      return next;
    });
    clearEditHistory(tab.id);
    setNoPkMode((current) => {
      const next = { ...current };
      delete next[tab.id];
      return next;
    });
    void loadSchema(tab.id, showSystemObjects[tab.id] ?? false);
    invalidateUserMetadata();
    refreshBrowseSchema();
    return { ok: true, message: 'ok' };
  };

  const executeDdlScript = async (
    statements: string[],
    options?: { sqliteForeignKeysOff?: boolean },
  ): Promise<{
    ok: boolean;
    message: string;
    results?: DdlStatementResult[];
  }> => {
    const api = window.dbcraft;
    if (!api) return { ok: false, message: '未检测到 Electron IPC 桥接。' };

    if (countPendingEdits(pendingTableEdits[activeTab.id]) > 0) {
      return { ok: false, message: '有未提交的表格修改，请先提交或回滚再执行 DDL。' };
    }

    const connection = connections.find((item) => item.id === activeTab.connectionId);
    if (!connection) return { ok: false, message: '当前标签没有绑定连接，请先选择连接。' };

    if (!(await ensureTabSession(activeTab, connection.id))) {
      return { ok: false, message: '会话未就绪，请检查连接。' };
    }

    const showMaintenance = connection.input.type === 'sqlite';
    if (showMaintenance) {
      setMaintenance({
        tabId: activeTab.id,
        startedAt: Date.now(),
        message: '正在执行 SQLite DDL；重建表期间请勿关闭应用或执行其他写入。',
      });
    }
    const ddlOptions = {
      ...options,
      connectionId: connection.id,
      connectionName: connection.input.name,
      database:
        currentDatabaseByTab[activeTab.id] ??
        (connection.input.type === 'sqlite' ? '' : connection.input.database),
    };
    let result;
    try {
      result = await api.ddl.execute(activeTab.id, statements, ddlOptions);
      if (!result.ok && isSessionMissingMessage(result.message)) {
        // 渲染层状态滞后（主进程会话已失效）时重连并重试一次。
        if (await ensureTabSession(activeTab, connection.id, { force: true })) {
          result = await api.ddl.execute(activeTab.id, statements, ddlOptions);
        }
      }
    } finally {
      if (showMaintenance) setMaintenance(null);
    }
    if (!result.ok) {
      return { ok: false, message: result.message, results: result.results };
    }

    showNotice('info', 'DDL 执行成功，对象树已刷新。');
    setTableMetas((current) => {
      const next = { ...current };
      delete next[activeTab.id];
      return next;
    });
    setTableExtrasByTab((current) => ({ ...current, [activeTab.id]: {} }));
    clearEditHistory(activeTab.id);
    void loadSchema(activeTab.id, showSystemObjects[activeTab.id] ?? false);
    invalidateUserMetadata();
    refreshBrowseSchema();
    return { ok: true, message: 'ok', results: result.results };
  };

  const cancelMaintenance = async () => {
    if (!maintenance) return;
    const tabId = maintenance.tabId;
    setMaintenance(null);
    await closeTabSession(tabId);
    showNotice('error', '已取消 SQLite 维护；会话已断开，请在该标签重连。');
  };

  /** 导出连接配置（永不含密码）；传 id 导出单个，否则导出全部。 */
  const exportConnectionConfig = async (connectionId?: string) => {
    const api = window.dbcraft;
    if (!api) return;

    const selected = connectionId
      ? connections.filter((item) => item.id === connectionId)
      : connections;
    if (selected.length === 0) {
      showNotice('info', '没有可导出的连接。');
      return;
    }

    const safeName = (selected[0].input.name || 'connections')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 40);
    const suggestedName = connectionId
      ? `dbcraft-${safeName}.json`
      : 'dbcraft-connections.json';

    const result = await api.export.save({
      suggestedName,
      content: serializeConnections(selected),
    });

    if (!result.ok) {
      if (!result.canceled) showNotice('error', result.message);
      return;
    }
    showNotice('info', `已导出 ${selected.length} 个连接配置（不含密码）。`);
  };

  const importConnectionConfig = async () => {
    const api = window.dbcraft;
    if (!api) return;

    const result = await api.connection.import();
    if (!result.ok) {
      if (!result.canceled) showNotice('error', result.message);
      return;
    }

    setConnections((current) => [...result.imported, ...current]);
    showNotice(
      'info',
      `已导入 ${result.imported.length} 个连接${
        result.duplicates ? `，跳过 ${result.duplicates} 个重复` : ''
      }${result.skipped > 0 ? `，${result.skipped} 个失败` : ''}；密码需重新输入。`,
    );
  };

  /** 导出前重新执行查询，加载全部结果；只允许只读语句。 */
  const loadAllForExport = async (): Promise<{
    ok: boolean;
    message?: string;
    columns?: QueryColumn[];
    rows?: QueryCell[][];
  }> => {
    const api = window.dbcraft;
    if (!api) return { ok: false, message: '未检测到 Electron IPC 桥接。' };

    const tab = activeTab;
    const connection = connections.find((item) => item.id === tab.connectionId);
    if (!connection) return { ok: false, message: '当前标签没有绑定连接。' };

    let ready = sessions[tab.id]?.status === 'ready';
    if (!ready) {
      ready = await openTabSession(tab, connection.id);
    }
    if (!ready) return { ok: false, message: '会话未就绪。' };

    let sql = tab.sql;
    let params: QueryCell[] | undefined = tab.table?.params;

    if (tab.table) {
      const query = buildTablePageQuery(
        connection.input.type,
        tab.table.name,
        0,
        0,
        tableSorts(tab.table),
        tableFilters(tab.table),
        tableMetas[tab.id]?.rowidAlias
          ? { rowidAlias: tableMetas[tab.id]!.rowidAlias! }
          : undefined,
      );
      sql = query.sql;
      params = query.params;
    } else {
      const stripped = sql.replace(
        /^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*/,
        '',
      );
      if (!/^(select|with|show|describe|desc|explain|pragma|table|values)\b/i.test(stripped)) {
        return { ok: false, message: '只有查询语句可以加载全部结果。' };
      }
    }

    const response = await api.query.execute({
      requestId: createId('export'),
      sessionId: tab.id,
      sql,
      params,
      timeoutMs: settings.queryTimeoutMs,
      connectionId: connection.id,
      connectionName: connection.input.name,
      dialect: connection.input.type,
      database:
        activeTab.table?.database ??
        currentDatabaseByTab[activeTab.id] ??
        (connection.input.type === 'sqlite' ? '' : connection.input.database),
      source: 'export',
    });

    if (!response.ok) return { ok: false, message: response.error.message };
    return {
      ok: true,
      columns: response.result.columns,
      rows: response.result.rows,
    };
  };

  /** 查看单元格完整值：优先用右键落点，其次用当前聚焦单元格。 */
  const viewCell = (rowIndex?: number, columnIndex?: number) => {
    const focus =
      rowIndex !== undefined && columnIndex !== undefined
        ? { rowIndex, columnIndex }
        : focusedCells[activeTab.id];
    if (!focus) return;
    const run = runs[activeTab.id];
    const column = run?.columns[focus.columnIndex];
    const row = run?.rows[focus.rowIndex];
    if (!column || !row) return;
    setCellViewer({
      column,
      value: row[focus.columnIndex] ?? null,
      rowIndex: focus.rowIndex,
    });
  };

  /**
   * 多语句结果是纵向堆叠的多个网格，每个网格有自己的 columns/rows，
   * 「查看单元格」不能再去读顶层 run（那里只保留第一条 SELECT）。
   */
  const viewScriptCell = (
    statement: RunStatement,
    rowIndex: number,
    columnIndex: number,
  ) => {
    const column = statement.columns[columnIndex];
    const row = statement.rows[rowIndex];
    if (!column || !row) return;
    setCellViewer({
      column,
      value: row[columnIndex] ?? null,
      rowIndex,
    });
  };

  const saveExportXlsx = async (
    columns: QueryColumn[],
    rows: QueryCell[][],
    suggestedName: string,
  ): Promise<{ ok: boolean; message?: string }> => {
    const api = window.dbcraft;
    if (!api) return { ok: false, message: '未检测到 Electron IPC 桥接。' };

    const result = await api.export.saveXlsx({
      suggestedName,
      columns: columns.map((column) => column.name),
      rows,
    });
    if (!result.ok) {
      if (result.canceled) return { ok: true };
      showNotice('error', result.message);
      return { ok: false, message: result.message };
    }

    showNotice('info', `已导出到 ${result.path}`);
    return { ok: true };
  };

  const saveExport = async (
    content: string,
    suggestedName: string,
  ): Promise<{ ok: boolean; message?: string }> => {
    const result = await saveExportText(content, suggestedName);
    if (!result.ok) {
      if (result.canceled) return { ok: true };
      showNotice('error', result.message ?? '导出失败。');
      return { ok: false, message: result.message };
    }

    showNotice('info', `已导出到 ${result.path ?? '文件'}`);
    return { ok: true };
  };

  const rememberRecentSqlFile = (path: string) => {
    setRecentSqlFiles((current) => {
      const next = [path, ...current.filter((item) => item !== path)].slice(0, MAX_RECENT_SQL);
      try {
        window.localStorage.setItem(RECENT_SQL_KEY, JSON.stringify(next));
      } catch {
        // 最近文件属于尽力而为。
      }
      return next;
    });
  };

  const openSqlFile = async (path?: string) => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }
    const result = path ? await api.file.readSql(path) : await api.file.openSql();
    if (!result.ok) {
      if (!result.canceled) showNotice('error', result.message);
      return;
    }

    const number = tabCounter.current;
    tabCounter.current += 1;
    const fileName = result.path.split(/[\\/]/).pop() || `查询 ${number}.sql`;
    const tab: QueryTab = {
      id: `query-${number}`,
      title: fileName,
      sql: result.content,
      connectionId: activeTab.connectionId,
      filePath: result.path,
      dirty: false,
    };

    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    if (tab.connectionId) {
      void openTabSession(tab, tab.connectionId);
    }
    rememberRecentSqlFile(result.path);
    showNotice('info', `已打开 ${fileName}。`);
  };

  const newSqlFile = () => {
    const number = tabCounter.current;
    tabCounter.current += 1;
    const tab: QueryTab = {
      id: `query-${number}`,
      title: `未命名 ${number}.sql`,
      sql: '',
      connectionId: activeTab.connectionId,
      dirty: false,
    };
    setTabs((current) => [...current, tab]);
    setActiveTabId(tab.id);
    if (tab.connectionId) {
      void openTabSession(tab, tab.connectionId);
    }
  };

  const saveSqlFile = async (forceDialog = false) => {
    const api = window.dbcraft;
    if (!api) {
      showNotice('error', '未检测到 Electron IPC 桥接。');
      return;
    }

    const tab = activeTab;
    const result = await api.file.saveSql({
      content: tab.sql,
      path: forceDialog ? undefined : tab.filePath,
      suggestedName: `${tab.title || 'query'}.sql`,
    });
    if (!result.ok) {
      if (!result.canceled) showNotice('error', result.message);
      return;
    }

    const fileName = result.path.split(/[\\/]/).pop() || tab.title;
    setTabs((current) =>
      current.map((item) =>
        item.id === tab.id
          ? { ...item, filePath: result.path, title: fileName, dirty: false }
          : item,
      ),
    );
    rememberRecentSqlFile(result.path);
    showNotice('info', `已保存到 ${result.path}`);
  };

  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      const file = event.dataTransfer?.files?.[0] as (File & { path?: string }) | undefined;
      if (!file?.path || !/\.(sql|txt)$/i.test(file.path)) return;
      event.preventDefault();
      void openSqlFile(file.path);
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [openSqlFile]);

  /** 纯文本格式化：全文与选区格式化共用同一套方言/大小写设置。 */
  const formatSqlText = (sql: string) =>
    formatSql(sql, {
      keywordCase: settings.sqlKeywordCase,
      dialect: activeConnection?.input.type,
    });

  const formatActiveSql = () => {
    const tab = activeTab;
    if (!tab.sql.trim()) {
      showNotice('info', '当前 SQL 为空，无需格式化。');
      return;
    }
    const formatted = formatSqlText(tab.sql);
    if (formatted === tab.sql) {
      showNotice('info', 'SQL 已是格式化状态。');
      return;
    }
    updateSql(formatted);
    // 工具栏/右键菜单格式化后把焦点还给编辑器，Ctrl+Z 才能落到编辑器的撤销栈。
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.cm-content')?.focus();
    });
    showNotice('info', '已格式化当前 SQL。');
  };

  const saveAppSettings = async (
    next: AppSettings,
  ): Promise<{ ok: boolean; message?: string }> => {
    const api = window.dbcraft;
    if (!api) return { ok: false, message: '未检测到 Electron IPC 桥接。' };
    const result = await api.settings.save(next);
    if (!result.ok) return { ok: false, message: result.message };
    setSettings(result.settings);
    showNotice('info', '设置已保存。');
    return { ok: true };
  };

  const objectSearchContent =
    activeTab.kind === 'object-search' && activeSearchState ? (
      <ObjectSearchTab
        dialect={activeConnection?.input.type ?? 'sqlite'}
        connection={activeConnection}
        connectionDeleted={activeSearchConnectionDeleted}
        sessionStatus={activeSearchSession?.status ?? 'idle'}
        sessionMessage={activeSearchSession?.message}
        currentDatabase={activeSearchDatabase}
        databases={activeSearchDatabases}
        state={activeSearchState}
        runtime={activeSearchRuntime}
        onStateChange={(patch) => updateObjectSearchState(activeTab.id, patch)}
        onRun={(overrides) => void runObjectSearch(activeTab.id, overrides)}
        onCancel={() => cancelObjectSearchTask(activeTab.id)}
        onReconnect={() => {
          if (activeTab.connectionId) {
            void ensureTabSession(activeTab, activeTab.connectionId, { force: true });
          }
        }}
        onSelectItem={(key) =>
          setObjectSearchRuns((current) => {
            const runtime = current[activeTab.id];
            if (!runtime) return current;
            return { ...current, [activeTab.id]: { ...runtime, selectedKey: key } };
          })
        }
        onOpenDefinition={(item) => {
          if (activeTab.connectionId) {
            void openSearchDefinition(activeTab.connectionId, item, activeTab.id);
          }
        }}
        onOpenData={(item) => {
          if (activeTab.connectionId) openSearchData(activeTab.connectionId, item);
        }}
        onGenerateCall={(item) => {
          if (activeTab.connectionId) void generateSearchCall(activeTab.connectionId, item);
        }}
        onCopyDdl={(item) => {
          if (activeTab.connectionId) {
            void copySearchDdl(activeTab.connectionId, item, activeTab.id);
          }
        }}
        onCopyName={(item) => void copySearchName(item)}
        onLoadDefinition={(item) =>
          activeTab.connectionId
            ? fetchSearchDefinition(activeTab.connectionId, item, activeTab.id)
            : Promise.resolve({ ok: false, message: '保存连接已删除。' })
        }
      />
    ) : undefined;

  return (
    <main className="app-shell" data-testid="app-shell">
      <Toolbar
        onNewConnection={openCreateDialog}
        onReconnectAll={() => void reconnectAll()}
        onOpenHistory={() => setHistoryOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenObjectSearch={() => {
          if (activeConnection) void openObjectSearch(activeConnection.id);
        }}
        searchDisabled={!activeConnection}
      />

      <div
        className="app-body"
        ref={appBodyRef}
        style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}
      >
        <Sidebar
          connections={connections}
          activeConnectionId={activeTab.connectionId}
          activeConnection={activeConnection}
          connectionStates={connectionStates}
          connectionErrors={connectionErrors}
          schemaObjects={activeSchema}
          databases={databasesByTab[activeTab.id] ?? []}
          objectsByDatabase={dbObjectsByTab[activeTab.id] ?? {}}
          currentDatabase={currentDatabaseByTab[activeTab.id] ?? null}
          databaseLoading={dbLoadingByTab[activeTab.id] ?? null}
          tableExtras={tableExtrasByTab[activeTab.id] ?? {}}
          tableExtrasLoadingKey={tableExtrasLoadingKey}
          schemaLoading={schemaLoadingId === activeTab.id}
          showSystemObjects={showSystemObjects[activeTab.id] ?? false}
          systemObjectsSupported={
            activeConnection?.input.type === 'sqlite' || activeConnection?.input.type === 'mssql'
          }
          browseConnectionId={browseConnectionId}
          browseViews={browseViews}
          onOpenBrowseConnection={(id) => void openBrowseConnection(id)}
          onCollapseBrowseConnection={(id) => collapseBrowseConnection(id)}
          onRefreshBrowse={(id) => refreshBrowse(id)}
          onRefreshBrowseDatabase={(id, database) => refreshBrowseDatabase(id, database)}
          onToggleBrowseSystemObjects={(id, next) => toggleBrowseSystemObjects(id, next)}
          onSelectBrowseDatabase={(id, database) => void selectBrowseDatabase(id, database)}
          onLoadBrowseDatabase={(id, database) => {
            void loadDatabaseObjects(browseSessionId(id), database);
          }}
          onReloadBrowseDatabase={(id, database) => reloadBrowseDatabase(id, database)}
          onLoadBrowseTableExtras={(id, database, table) =>
            loadBrowseTableExtras(id, database, table)
          }
          onReloadTableExtras={(id, database, table) =>
            void loadTableExtras(database, table, browseSessionId(id), true)
          }
          onOpenTableInBrowse={(connectionId, name, database) =>
            openTableFromBrowse(connectionId, name, database)
          }
          onOpenTableDataInBrowse={(connectionId, name, kind, database) =>
            void openTableDataFromBrowse(connectionId, name, kind, database)
          }
          onOpenDefinitionInBrowse={(connectionId, name, kind, database, schema) =>
            void openObjectDefinitionFromBrowse(
              connectionId,
              name,
              kind,
              database,
              schema,
            )
          }
          onEnsureConnectionTab={(connectionId) => ensureConnectionTab(connectionId)}
          onOpenObjectSearch={(connectionId, query) =>
            void openObjectSearch(
              connectionId,
              query && query.trim() ? { query: query.trim() } : undefined,
            )
          }
          onSearchDatabase={(connectionId, database) =>
            void searchInDatabase(connectionId, database)
          }
          onNewConnection={openCreateDialog}
          onRefreshSchema={refreshSchema}
          onToggleSystemObjects={toggleSystemObjects}
          onSelectDatabase={(database) => void switchDatabase(activeTab.id, database)}
          onLoadTableExtras={(database, table) => void loadTableExtras(database, table)}
          onOpenTableData={(name, kind, database) => void openTableData(name, kind, database)}
          onOpenProcedure={(name, database) => void openProcedure(name, database)}
          onDeleteConnection={deleteSavedConnection}
          onEditConnection={openEditDialog}
          onDuplicateConnection={duplicateConnection}
          onDisconnectConnection={disconnectConnection}
          onNewQueryForConnection={(id, database) => newQueryForConnection(id, database)}
          onRenameGroup={renameGroup}
          onDeleteGroup={deleteGroup}
          onMoveConnection={moveConnectionToGroup}
          onCopyDdl={(name, kind, database) =>
            void withDatabase(database, () => copyDdl(name, kind))
          }
          onRenameTable={(name, database) =>
            void withDatabase(database, () => setTableAction({ mode: 'rename', name }))
          }
          onDropTable={(name, database) =>
            void withDatabase(database, () => setTableAction({ mode: 'drop-table', name }))
          }
          onDropView={(name, database) =>
            void withDatabase(database, () => setTableAction({ mode: 'drop-view', name }))
          }
          onDropProcedure={(name, database) =>
            void withDatabase(database, () =>
              setTableAction({ mode: 'drop-procedure', name }),
            )
          }
          onDropTrigger={(table, trigger, database) =>
            void withDatabase(database, () =>
              setTableAction({
                mode: 'drop-trigger',
                name: trigger,
                tableName: table,
              }),
            )
          }
          onToggleTrigger={(table, trigger, enabled, database) =>
            void withDatabase(database, () =>
              setTableAction({
                mode: enabled ? 'enable-trigger' : 'disable-trigger',
                name: trigger,
                tableName: table,
              }),
            )
          }
          onEditProcedureDefinition={(name, database) =>
            void withDatabase(database, () => editProcedureDefinition(name))
          }
          onShowStructure={(name, database) =>
            void withDatabase(database, () => openTableStructure(name))
          }
          onEditStructure={(name, database) =>
            void openTableDesignTab('edit', name, database)
          }
          onManageIndex={(name, database, indexName) =>
            void withDatabase(database, () =>
              setIndexAction({
                mode: 'manage',
                table: name,
                ...(indexName ? { indexName } : {}),
              }),
            )
          }
          onNewTable={(schema, database, connectionId) =>
            void openTableDesignTab('create', undefined, database, schema, connectionId)
          }
          onNewView={(database, connectionId) => void openCreateView(database, connectionId)}
          onNewTableExtra={openNewTableExtra}
          onViewTableExtraSql={(connectionId, database, table, kind, name) =>
            void viewTableExtraSql(connectionId, database, table, kind, name)
          }
          onExportDatabase={(connectionId, database) =>
            void openDatabaseExport(connectionId, database)
          }
          onExportConnection={(id) => void exportConnectionConfig(id)}
          onExportAllConnections={() => void exportConnectionConfig()}
          onImportConnections={() => void importConnectionConfig()}
          agentJobsByConnection={agentJobsByConnection}
          agentJobsLoadingByConnection={agentJobsLoadingByConnection}
          activeAgentJob={activeAgentJob}
          onLoadAgentJobs={(connectionId) => void loadAgentJobs(connectionId)}
          onOpenAgentJob={(connectionId, jobName) =>
            openAgentJobDetail(connectionId, jobName)
          }
          onAgentJobAction={(connectionId, jobName, action) =>
            void runAgentJobActionFromTree(connectionId, jobName, action)
          }
        />

        <div
          className="sidebar-splitter"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整对象树与查询区域的宽度"
          title="拖动调整对象树宽度；双击恢复默认"
          onPointerDown={beginSidebarResize}
          onPointerMove={moveSidebarResize}
          onPointerUp={endSidebarResize}
          onPointerCancel={endSidebarResize}
          onLostPointerCapture={endSidebarResize}
          onDoubleClick={resetSidebarWidth}
        />

        <Workspace
          tabs={tabs}
          activeTabId={activeTabId}
          objectSearchContent={objectSearchContent}
          tabLabels={tabLabels}
          tabStatuses={tabStatuses}
          tabDialects={tabDialects}
          run={activeRun}
          explainRun={activeExplainRun}
          resultView={activeResultView}
          planView={activePlanView}
          onResultViewChange={(view) =>
            setResultViews((current) => ({ ...current, [activeTab.id]: view }))
          }
          onPlanViewChange={(view) =>
            setPlanViews((current) => ({ ...current, [activeTab.id]: view }))
          }
          explainMode={explainMode}
          onExplainModeChange={setExplainMode}
          onExplain={(sql, mode) => {
            if (mode) setExplainMode(mode);
            void explainQuery(activeTab, sql, mode ?? explainMode);
          }}
          running={running}
          connectionType={activeConnection?.input.type ?? null}
          snippets={settings.snippets}
          sessionRuntime={activeRuntime}
          transaction={activeTransaction}
          onBeginTransaction={beginTransaction}
          onCommitTransaction={commitTransaction}
          onRollbackTransaction={rollbackTransaction}
          theme={effectiveTheme}
          tableMeta={activeTableMeta}
          tableEditable={tableEditable}
          canEnableNoPk={canEnableNoPk}
          noPkMode={activeNoPkMode}
          allowPrimaryKeyEdit={activePkEditMode}
          onTogglePrimaryKeyEdit={togglePkEditMode}
          canEnableIdentityInsert={canEnableIdentityInsert}
          allowIdentityInsert={activeIdentityInsert}
          onToggleIdentityInsert={toggleIdentityInsertMode}
          editableFromRow={editableFromRow}
          onToggleNoPk={toggleNoPkMode}
          pendingEdits={pendingEditCount}
          committing={committing}
          autoCommit={autoCommitMode[activeTab.id] ?? settings.gridAutoCommit}
          confirmCommit={
            commitConfirmMode[activeTab.id] ?? settings.gridConfirmCommit
          }
          skipConflicts={skipConflictsMode[activeTab.id] === true}
          onToggleSkipConflicts={(next) =>
            setSkipConflictsMode((current) => ({ ...current, [activeTab.id]: next }))
          }
          onToggleAutoCommit={(next) =>
            setAutoCommitMode((current) => ({ ...current, [activeTab.id]: next }))
          }
          onToggleConfirmCommit={(next) =>
            setCommitConfirmMode((current) => ({ ...current, [activeTab.id]: next }))
          }
          selectedRow={tableSelection[activeTab.id] ?? null}
          selectedRowRange={tableSelectionRange[activeTab.id] ?? null}
          onRowRangeChange={(start, end) =>
            setTableSelectionRange((current) => ({ ...current, [activeTab.id]: { start, end } }))
          }
          canUndo={canUndoEdit}
          onSelectTab={setActiveTabId}
          onCloseTab={closeTab}
          onCloseOtherTabs={closeOtherTabs}
          onCloseTabsToRight={closeTabsToRight}
          onCloseAllTabs={closeAllTabs}
          onDuplicateTab={duplicateTab}
          onRenameTab={renameTab}
          onCancelTab={(id) => void cancelQueryForTab(id)}
          onReconnectTab={(id) => {
            const tab = tabs.find((item) => item.id === id);
            if (tab) void reconnectTab(tab);
          }}
          onAddTab={addTab}
          onSqlChange={updateSql}
          onRun={(sql) => void runQuery(sql)}
          onOpenSqlFile={() => void openSqlFile()}
          onSaveSqlFile={() => void saveSqlFile()}
          onNewSqlFile={newSqlFile}
          onSaveSqlFileAs={() => void saveSqlFile(true)}
          recentSqlFiles={recentSqlFiles}
          onOpenRecentSqlFile={(path) => void openSqlFile(path)}
          onFormatSql={formatActiveSql}
          formatSql={formatSqlText}
          onFormatNotice={showNotice}
          onOpenHistory={() => setHistoryOpen(true)}
          completionGroups={completionGroups}
          completionEnabled={settings.completionEnabled}
          completionAutoTrigger={settings.completionAutoTrigger}
          completionDelayMs={settings.completionDelayMs}
          editorTabSize={settings.editorTabSize}
          shortcuts={settings.shortcuts}
          onRequestCompletion={requestCompletion}
          onOpenDefinition={(target) => void openDefinitionAtCursor(target)}
          onCancel={() => void cancelQuery()}
          onReconnect={() => void reconnectActive()}
          focusedCell={focusedCells[activeTab.id] ?? null}
          insertRows={Object.keys(pendingTableEdits[activeTab.id]?.inserts ?? {}).map(Number)}
          onSetCellNull={(rowIndex, columnIndex) =>
            setFocusedCellSpecial('null', rowIndex, columnIndex)
          }
          onSetCellDefault={(rowIndex, columnIndex) =>
            setFocusedCellSpecial('default', rowIndex, columnIndex)
          }
          onExportRange={(columns, rows) => {
            setExportOverride({ columns, rows, label: '选中区域' });
            setExportOpen(true);
          }}
          onCellFocus={(rowIndex, columnIndex) =>
            setFocusedCells((current) => ({
              ...current,
              [activeTab.id]: { rowIndex, columnIndex },
            }))
          }
          onViewCell={viewCell}
          onViewScriptCell={viewScriptCell}
          onTablePageChange={(page) => void changeTablePage(page)}
          onTablePageSizeChange={(size) => void changeTablePageSize(size)}
          onRefreshTable={() =>
            void runQuery(activeTab.sql, activeTab, activeTab.table?.params, {
              internal: true,
            })
          }
          onTableSortChange={(column, direction) => void changeTableSort(column, direction)}
          onTableFilterChange={(filters) => void changeTableFilters(filters)}
          onCellChange={editTableCell}
          onCellsChange={applyCellChanges}
          onPasteCells={pasteTableCells}
          onPasteClipboard={() => void pasteFromClipboard()}
          invalidCells={activeInvalidCells}
          onRowFocus={(rowIndex) =>
            setTableSelection((current) => ({ ...current, [activeTab.id]: rowIndex }))
          }
          onAddRow={addTableRow}
          onDeleteRow={deleteSelectedRow}
          onUndo={undoTableEdit}
          onCommitEdits={() => void commitTableEdits()}
          onRollbackEdits={() => void rollbackTableEdits()}
          onExecuteTableDesign={executeTableDesign}
          onTableDesignSaved={finishTableDesign}
          databases={databasesByTab[activeTab.id] ?? []}
          currentDatabase={currentDatabaseByTab[activeTab.id] ?? null}
          onTableDesignDatabaseChange={(database) => switchDatabase(activeTab.id, database)}
          showDatabaseSelect={Boolean(
            activeConnection &&
              activeConnection.input.type !== 'sqlite' &&
              !activeTab.kind &&
              !activeTab.table,
          )}
          onDatabaseChange={(database) => {
            if (database) void switchDatabase(activeTab.id, database);
          }}
          agentContent={
            activeTab.kind === 'agent-detail' ? (
              <AgentTabPanel
                mode="detail"
                jobName={activeTab.agentJob}
                sessionId={activeTab.id}
                connectionId={activeTab.connectionId ?? ''}
                connectionName={activeConnection?.input.name ?? ''}
                database={
                  activeConnection && activeConnection.input.type !== 'sqlite'
                    ? activeConnection.input.database
                    : ''
                }
                ready={activeRuntime?.status === 'ready'}
                refreshKey={agentRefreshKey}
                onOpenJob={(jobName) =>
                  openAgentJobDetail(activeTab.connectionId ?? null, jobName)
                }
                onOpenScript={openAgentScript}
                onChanged={() => onAgentChanged(activeConnection?.id)}
              />
            ) : null
          }
        />
      </div>

      <StatusBar
        activeConnection={activeConnection}
        sessionRuntime={
          activeTab.kind === 'object-search' ? activeSearchSession : activeRuntime
        }
        sessionCount={activeSessionCount}
        currentDatabase={
          activeTab.kind === 'object-search'
            ? activeSearchDatabase
            : currentDatabaseByTab[activeTab.id] ?? null
        }
        transactionActive={activeTransaction.state === 'active'}
        run={activeRun}
        running={running}
        appInfo={appInfo}
      />

      {settingsOpen && (
        <SettingsDialog
          settings={settings}
          userDataPath={appInfo?.userDataPath ?? null}
          onClose={() => setSettingsOpen(false)}
          onSave={saveAppSettings}
        />
      )}

      {connectionDialog && (
        <ConnectionDialog
          initial={connectionDialog.initial}
          editingId={connectionDialog.mode === 'edit' ? connectionDialog.id : undefined}
          passwordStored={connectionDialog.passwordStored}
          onClose={() => setConnectionDialog(null)}
          onSave={saveConnection}
        />
      )}

      {pendingDanger && (
        <DangerConfirmDialog
          sql={pendingDanger.sql}
          match={pendingDanger.match}
          onCancel={() => setPendingDanger(null)}
          onConfirm={() => {
            const pending = pendingDanger;
            setPendingDanger(null);
            void runQuery(pending.sql, undefined, undefined, { skipDanger: true });
          }}
        />
      )}

      {createViewOpen && activeConnection && (
        <CreateViewDialog
          dialect={activeConnection.input.type}
          onClose={() => {
            setCreateViewOpen(false);
            setCreateViewTarget(null);
          }}
          onExecute={(sql) => executeDdlSql(sql, createViewTarget ?? undefined)}
        />
      )}

      {exportOpen && activeConnection && (exportOverride || activeRun.columns.length > 0) && (
        <ExportDialog
          dialect={activeConnection.input.type}
          columns={exportOverride?.columns ?? activeRun.columns}
          rows={exportOverride?.rows ?? activeRun.rows}
          datasets={
            exportOverride
              ? undefined
              : activeRun.statements?.flatMap((statement, index) =>
                  statement.statementType === 'select' &&
                  !statement.error &&
                  statement.columns.length > 0
                    ? [
                        {
                          label: `结果 ${index + 1}`,
                          columns: statement.columns,
                          rows: statement.rows,
                        },
                      ]
                    : [],
                )
          }
          streamSource={
            exportOverride
              ? undefined
              : activeTab.table
                ? {
                    sessionId: activeTab.id,
                    table: activeTab.table.name,
                    ...(activeTab.table.database
                      ? { database: activeTab.table.database }
                      : {}),
                  }
                : !activeRun.statements && activeTab.sql.trim()
                  ? {
                      sessionId: activeTab.id,
                      sql: activeTab.sql,
                    }
                  : undefined
          }
          onClose={() => {
            setExportOpen(false);
            setExportOverride(null);
          }}
          onSave={saveExport}
          onSaveXlsx={saveExportXlsx}
          onLoadAll={exportOverride ? undefined : loadAllForExport}
        />
      )}

      {databaseExport && (
        <DatabaseExportDialog
          connectionId={databaseExport.connectionId}
          connectionName={databaseExport.connectionName}
          database={databaseExport.database}
          databases={databaseExport.databases}
          dialect={databaseExport.dialect}
          sessionId={databaseExport.sessionId}
          status={databaseExport.status}
          statusMessage={databaseExport.message}
          onNotice={showNotice}
          onSelectDatabase={selectExportDatabase}
          onClose={closeDatabaseExport}
        />
      )}

      {historyOpen && (
        <HistoryDialog
          connections={connections}
          defaultMasked={settings.historyMask}
          onClose={() => setHistoryOpen(false)}
          onInsert={(record) => {
            setHistoryOpen(false);
            openHistoryInNewTab(record);
          }}
          onRun={(record) => {
            void runHistoryRecord(record);
          }}
          onPlan={(record) => {
            void planHistoryRecord(record);
          }}
        />
      )}

      {cellViewer && (
        <CellViewerDialog
          column={cellViewer.column}
          value={cellViewer.value}
          rowIndex={cellViewer.rowIndex}
          onClose={() => setCellViewer(null)}
        />
      )}

      {tableStructure && activeConnection && (
        <TableStructureDialog
          detail={tableStructure}
          dialect={activeConnection.input.type}
          onExecute={executeDdlSql}
          onExecuteStatements={executeDdlScript}
          onOpenEditor={openAgentScript}
          onClose={() => setTableStructure(null)}
        />
      )}

      {tableAction && activeConnection && (
        <TableActionDialog
          dialect={activeConnection.input.type}
          mode={tableAction.mode}
          name={tableAction.name}
          {...(tableAction.tableName ? { tableName: tableAction.tableName } : {})}
          onClose={() => setTableAction(null)}
          onExecute={executeDdlSql}
        />
      )}

      {indexAction && activeConnection && (
        <IndexDialog
          dialect={activeConnection.input.type}
          tableName={indexAction.table}
          mode={indexAction.mode}
          {...(indexAction.indexName ? { initialIndexName: indexAction.indexName } : {})}
          onClose={() => setIndexAction(null)}
          onExecute={executeDdlSql}
        />
      )}

      {maintenance && (
        <div className="modal-backdrop" role="alertdialog" aria-modal="true">
          <div className="modal maintenance-modal">
            <h2>SQLite DDL 维护中…</h2>
            <p>{maintenance.message}</p>
            <p className="pane-hint">
              已运行 {Math.max(0, Math.round((Date.now() - maintenance.startedAt) / 1000))} 秒。
              取消会终止 Worker 并断开当前标签会话。
            </p>
            <div className="maintenance-progress" aria-hidden="true" />
            <footer className="modal-footer">
              <span className="spacer" />
              <button type="button" className="btn btn-danger" onClick={() => void cancelMaintenance()}>
                取消并断开
              </button>
            </footer>
          </div>
        </div>
      )}

      {closePrompt && (
        <div className="modal-backdrop" role="dialog" aria-modal="true">
          <div className="modal">
            <h2>未提交的表格修改</h2>
            <p>
              标签「{tabs.find((tab) => tab.id === closePrompt.tabId)?.title ?? closePrompt.tabId}
              」还有未提交的修改。关闭前要提交还是丢弃？
            </p>
            <footer className="modal-footer">
              <button type="button" className="btn" onClick={() => setClosePrompt(null)}>
                取消
              </button>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void closeTabWithDiscard()}
              >
                丢弃并关闭
              </button>
              <button
                type="button"
                className="btn btn-run"
                disabled={committing}
                onClick={() => void closeTabWithCommit()}
              >
                提交并关闭
              </button>
            </footer>
          </div>
        </div>
      )}

      {exitPrompt && (
        <div className="modal-backdrop" role="dialog" aria-modal="true">
          <div className="modal">
            <h2>退出 DBCraft</h2>
            <p>
              {exitPrompt.pendingTabs > 0
                ? `有 ${exitPrompt.pendingTabs} 个标签存在未提交的表格修改。`
                : ''}
              {exitPrompt.dirtySql ? ' 有尚未写入自动草稿的 SQL。' : ''}
              {exitPrompt.activeTransaction ? ' 有未提交的事务。' : ''}
            </p>
            <p className="pane-hint">
              选择「提交并退出」会逐个提交表格修改，其他未保存内容将丢弃。
            </p>
            <footer className="modal-footer">
              <button type="button" className="btn" onClick={() => setExitPrompt(null)}>
                取消
              </button>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void discardAllAndExit()}
              >
                丢弃并退出
              </button>
              <button
                type="button"
                className="btn btn-run"
                disabled={closingApp || exitPrompt.pendingTabs === 0}
                onClick={() => void commitAllAndExit()}
              >
                {closingApp ? '提交中…' : '提交并退出'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {notice && (
        <div className={`toast toast-${notice.kind}`} role="status">
          <span>{notice.text}</span>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      )}
    </main>
  );
}
