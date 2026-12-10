export type DatabaseType = 'sqlite' | 'mysql' | 'percona' | 'mariadb' | 'mssql';
export type MysqlFamilyType = Extract<DatabaseType, 'mysql' | 'percona' | 'mariadb'>;
export type EnvironmentTag = 'dev' | 'test' | 'prod';
export type SslMode = 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full';
export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export interface ConnectionCommon {
  name: string;
  group: string;
  env: EnvironmentTag;
  /** 只读连接：阻止非查询语句与网格/DDL 写入。 */
  readOnly?: boolean;
}

export interface SqliteConnectionInput extends ConnectionCommon {
  type: 'sqlite';
  filePath: string;
}

export interface MysqlFamilyConnectionInput extends ConnectionCommon {
  type: MysqlFamilyType;
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  sslMode: SslMode;
  /** 可选字符集（如 utf8mb4）；留空使用驱动默认值。 */
  charset?: string;
  /** 认证插件偏好；实际握手仍由驱动自动协商，字段用于记录/排障。 */
  authPlugin?: 'auto' | 'mysql_native_password' | 'caching_sha2_password' | 'ed25519';
}

export interface MssqlConnectionInput extends ConnectionCommon {
  type: 'mssql';
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  /** 命名实例；填写后忽略 port，通过 SQL Browser（UDP 1434）解析实际端口。 */
  instanceName?: string;
}

export type ConnectionInput = SqliteConnectionInput | MysqlFamilyConnectionInput | MssqlConnectionInput;

export type ConnectionTestStatus = 'ok' | 'failed' | 'not-implemented';

export interface ConnectionTestResult {
  status: ConnectionTestStatus;
  ok: boolean;
  message: string;
  elapsedMs: number;
  /** SQLite 文件被占用/无写权限时，测试连接会以只读方式成功。 */
  readonly?: boolean;
}

export interface SessionOpenResult {
  ok: boolean;
  message: string;
  elapsedMs: number;
  serverVersion?: string;
  /** MySQL 系 `lower_case_table_names`；用于补全插入大小写。 */
  lowerCaseTableNames?: 0 | 1 | 2;
  /** SQLite 文件被占用/不可写时以只读方式打开。 */
  readonly?: boolean;
}

export interface ConnectionSaveOptions {
  /**
   * 是否把密码保存到本地。默认 true。
   * false 会清除已保存的密码；本次会话仍可使用输入框中的密码测试连接。
   */
  rememberPassword?: boolean;
}

/** 已持久化的连接；`input.password` 永远是空串，密码只在主进程内解密使用。 */
export interface ConnectionRecord {
  id: string;
  input: ConnectionInput;
  passwordStored: boolean;
  createdAt: string;
  updatedAt: string;
  /** 所属服务器 id；服务器是连接配置的归属（PRD v0.20 Q21 A）。 */
  serverId?: string;
  /** 服务器展示名（host:port / instance / SQLite 文件路径）。 */
  serverName?: string;
}

export type ConnectionListResult =
  | { ok: true; connections: ConnectionRecord[] }
  | { ok: false; message: string };

export type ConnectionSaveResult =
  | { ok: true; connection: ConnectionRecord; warning?: string }
  | { ok: false; message: string };

export type ConnectionDeleteResult = { ok: true } | { ok: false; message: string };

export type ConnectionRemoveAllResult =
  | { ok: true; removed: number }
  | { ok: false; message: string };

export type ConnectionImportResult =
  | {
      ok: true;
      imported: ConnectionRecord[];
      skipped: number;
      /** 因「同服务器 + 同名」而跳过的重复配置数量。 */
      duplicates?: number;
    }
  | { ok: false; canceled?: boolean; message: string };

export type QueryCell = string | number | boolean | null;

export interface QueryColumn {
  name: string;
  declaredType: string | null;
}

export interface QueryMessage {
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface QueryResultSet {
  columns: QueryColumn[];
  rows: QueryCell[][];
  rowCount: number;
}

export interface QueryResult {
  columns: QueryColumn[];
  rows: QueryCell[][];
  rowCount: number;
  elapsedMs: number;
  statementType: 'select' | 'change';
  changes: number | null;
  /** 驱动消息（MSSQL PRINT/RAISERROR、MySQL warning 等）。 */
  messages?: QueryMessage[];
  /** 单个请求返回多个结果集时按顺序列出；单结果集省略。 */
  resultSets?: QueryResultSet[];
}

export interface QueryError {
  message: string;
  code: string | null;
  /** 数据库返回的 SQLSTATE；SQLite 等没有该概念时保持 null，不伪造。 */
  sqlState: string | null;
  /** 驱动/SQLite 的数字错误码；拿不到时为 null。 */
  errno: number | null;
  /** 是否属于可重试错误（锁等待、连接重置等）。 */
  retryable: boolean;
  connectionClosed?: boolean;
}

export type QueryResponse =
  | { ok: true; result: QueryResult }
  | { ok: false; error: QueryError };

export interface QueryRequest {
  requestId: string;
  sessionId: string;
  sql: string;
  /** 与 SQL 中 `?` 占位符一一对应的参数（表数据页过滤等内部路径使用）。 */
  params?: QueryCell[];
  /** 本次查询超时（毫秒），覆盖默认值；0 表示不自动取消。 */
  timeoutMs?: number;
  /** 历史记录用的连接快照；旧调用可省略。 */
  connectionId?: string;
  connectionName?: string;
  dialect?: DatabaseType;
  database?: string;
  source?: QuerySource;
}

export type QuerySource =
  | 'editor'
  | 'ddl-preview'
  | 'grid-edit'
  | 'agent-control'
  | 'table-page'
  | 'export'
  | 'closed-tab';
export type QueryStatus = 'success' | 'failed' | 'cancelled' | 'saved';

/** 多语句执行中的单条语句结果；失败后脚本停止。 */
export interface QueryScriptStatement {
  /** 从 0 开始的语句序号。 */
  index: number;
  sql: string;
  ok: boolean;
  result?: QueryResult;
  error?: QueryError;
  elapsedMs: number;
  canceled?: boolean;
  timedOut?: boolean;
}

export interface QueryScriptResult {
  statements: QueryScriptStatement[];
  /** 请求中的语句总数；失败/取消时可能大于实际执行数。 */
  total: number;
  elapsedMs: number;
  canceled: boolean;
  timedOut: boolean;
}

export type QueryScriptResponse =
  | { ok: true; result: QueryScriptResult }
  | { ok: false; error: QueryError };

export interface QueryScriptRequest {
  requestId: string;
  sessionId: string;
  /** 渲染层已按方言分句；主进程按顺序逐条执行，遇错停止。 */
  statements: string[];
  timeoutMs?: number;
  connectionId?: string;
  connectionName?: string;
  dialect?: DatabaseType;
  database?: string;
  source?: QuerySource;
}

// ---------------------------------------------------------------------------
// 执行计划
// ---------------------------------------------------------------------------

export type ExplainMode = 'estimated' | 'actual';

export type ExplainFormat =
  | 'mssql-showplan-xml'
  | 'mysql-explain-json'
  | 'mysql-explain-analyze'
  | 'explain-table'
  | 'sqlite-query-plan';

export interface ExplainRequest {
  requestId: string;
  /** 与标签 id 相同；复用该标签的物理连接。 */
  sessionId: string;
  /**
   * 渲染层已按方言分句的语句列表。
   * 多条语句逐条分析，结果按语句顺序纵向堆叠。
   */
  statements: string[];
  mode: ExplainMode;
  /** 单条语句的超时；0 表示不自动取消；缺省使用设置里的查询超时。 */
  timeoutMs?: number;
  connectionId?: string;
  connectionName?: string;
  database?: string;
  dialect?: DatabaseType;
}

export interface ExplainTable {
  columns: QueryColumn[];
  rows: QueryCell[][];
}

/** 单条语句的一张计划；通常一条语句就是一份计划。 */
export interface ExplainResult {
  dialect: DatabaseType;
  mode: ExplainMode;
  format: ExplainFormat;
  /** MSSQL Showplan XML / MySQL JSON / SQLite 文本；表格计划为空。 */
  text?: string;
  /** 表格计划的列与行（MySQL 传统 EXPLAIN / SQLite）。 */
  table?: ExplainTable;
  /** 本条语句返回的计划数；通常为 1，多计划时大于 1。 */
  planCount: number;
  elapsedMs: number;
  /** 驱动消息 / 数据库警告。 */
  warnings?: QueryMessage[];
  /** 降级说明，例如 MySQL FORMAT=JSON 不可用、退回传统 EXPLAIN。 */
  note?: string;
}

/** 脚本中的单条语句结果；失败时只有 error。 */
export interface ExplainStatement {
  /** 从 0 开始的语句序号。 */
  index: number;
  sql: string;
  ok: boolean;
  plan?: ExplainResult;
  error?: QueryError;
  elapsedMs: number;
  canceled?: boolean;
  timedOut?: boolean;
}

export interface ExplainScriptResult {
  statements: ExplainStatement[];
  /** 请求中的语句总数；取消/超时/连接失效时可能大于实际分析数。 */
  total: number;
  elapsedMs: number;
  canceled: boolean;
  timedOut: boolean;
}

export type ExplainResponse =
  | { ok: true; result: ExplainScriptResult }
  | { ok: false; error: QueryError };

export interface HistoryRecord {
  id: number;
  sqlText: string;
  dialect: DatabaseType;
  connectionId: string;
  connectionName: string;
  databaseName: string;
  status: QueryStatus;
  errorMessage: string | null;
  durationMs: number;
  affectedRows: number | null;
  returnedRows: number | null;
  source: QuerySource;
  execCount: number;
  lastExecutedAt: string;
}

export type HistoryListResult =
  | { ok: true; records: HistoryRecord[] }
  | { ok: false; message: string };

/** 关闭标签时把未执行的 SQL 存入历史（不产生查询执行）。 */
export interface HistorySaveRequest {
  sqlText: string;
  connectionId: string;
  connectionName: string;
  dialect: DatabaseType;
  databaseName?: string;
}

export type HistorySaveResult = { ok: boolean; message?: string };

export interface HistoryListOptions {
  /** SQL 内容包含匹配；`%`/`_` 按字面量。 */
  query?: string;
  dialect?: DatabaseType;
  status?: QueryStatus;
  source?: QuerySource;
  connectionId?: string;
  /** 数据库名包含匹配。 */
  databaseName?: string;
  /** ISO 时间；只返回该时间之后执行的记录。 */
  since?: string;
  /** ISO 时间；只返回该时间之前执行的记录。 */
  until?: string;
  sortBy?: 'time' | 'duration';
  sortDir?: 'asc' | 'desc';
  limit?: number;
}

export interface SchemaObject {
  /** 后端使用的对象名；MSSQL 为 `schema.table`。 */
  name: string;
  /** `function` 目前仅 MSSQL 的表值函数/DMF 使用；对象树暂不展示。 */
  type: 'table' | 'view' | 'procedure' | 'function';
  /** MSSQL 扩展存储过程（sys.all_objects.type='X'，例如 sp_executesql）；没有 SQL 定义。 */
  extended?: boolean;
  /** MSSQL 的对象 schema；其他方言为空。 */
  schema?: string;
}

/** MSSQL 数据库状态；其他方言不返回，缺省按 online 处理。 */
export type DatabaseState =
  | 'online'
  | 'restoring'
  | 'recovering'
  | 'recovery_pending'
  | 'suspect'
  | 'emergency'
  | 'offline'
  | 'copying'
  | 'offline_secondary';

export type DatabaseMirroringRole = 'principal' | 'mirror';

export type DatabaseMirroringState =
  | 'suspended'
  | 'disconnected'
  | 'synchronizing'
  | 'pending_failover'
  | 'synchronized'
  | 'unknown';

export type DatabaseMirroringSafetyLevel = 'off' | 'full' | 'unknown';

export interface DatabaseMirroringInfo {
  role: DatabaseMirroringRole;
  state: DatabaseMirroringState;
  safetyLevel: DatabaseMirroringSafetyLevel;
  /** 镜像伙伴服务器实例名；未连接时可能为空。 */
  partnerName?: string;
  witnessName?: string;
  witnessState?: 'unknown' | 'connected' | 'disconnected';
  connectionTimeoutSeconds?: number;
  /** redo 队列长度，单位 KB。 */
  redoQueueKb?: number;
  redoQueueType?: string;
  failoverLsn?: string;
  endOfLogLsn?: string;
  replicationLsn?: string;
}

export interface DatabaseInfo {
  name: string;
  /** 当前会话 USE 的数据库。 */
  current: boolean;

  /** MSSQL 返回；其他方言缺省视为 online。 */
  state?: DatabaseState;
  /** 原始 state_desc，仅用于详情/诊断，不参与逻辑判断。 */
  stateDesc?: string;
  /**
   * 本会话能否 USE / 跨库读取。
   * MSSQL：state === 'online' && HAS_DBACCESS(name) = 1。
   * 其他方言不返回，按 true 处理。
   */
  accessible?: boolean;
  /** 只读库或日志传送 standby。 */
  readOnly?: boolean;
  /** 仅 MSSQL 且配置了数据库镜像时返回。 */
  mirroring?: DatabaseMirroringInfo;
}

export type DatabaseListResult =
  | { ok: true; databases: DatabaseInfo[] }
  | { ok: false; message: string };

export type SchemaUseDatabaseResult =
  | { ok: true; database: string }
  | { ok: false; message: string };

/** 表下的约束（主键/唯一/外键/CHECK/默认值）。 */
export interface TableConstraintInfo {
  name: string;
  /** 展示用类型：PRIMARY KEY / UNIQUE / FOREIGN KEY / CHECK / DEFAULT。 */
  kind: string;
}

export interface TableTriggerInfo {
  name: string;
  disabled: boolean;
  /** 原始创建语句；SQLite 重建时用于恢复触发器。 */
  sql?: string;
}

/** 对象树表节点展开时按需加载的子对象。 */
export interface TableExtras {
  constraints: TableConstraintInfo[];
  triggers: TableTriggerInfo[];
  indexes: TableIndexInfo[];
}

export type TableExtrasResult =
  | { ok: true; extras: TableExtras }
  | { ok: false; message: string };

/** 表子对象（约束/触发器/索引）的创建 SQL 查询目标。 */
export type TableExtraKind = 'constraint' | 'trigger' | 'index';

export type SchemaGetResult =
  | { ok: true; objects: SchemaObject[] }
  | { ok: false; message: string };

export type DdlObjectKind = 'table' | 'view' | 'procedure' | 'function' | 'trigger';

/** 读取 DDL 时的可选目标库；不传时沿用会话当前库。 */
export interface DdlGetOptions {
  database?: string;
}

export type ObjectSearchType = 'procedure' | 'function' | 'view' | 'trigger' | 'table';
export type ObjectSearchScope = 'current-database' | 'all-databases';
export type ObjectSearchMatch = 'name' | 'name-and-definition';

export interface ObjectSearchRequest {
  sessionId: string;
  /** 用于取消与进度关联；渲染层生成。 */
  requestId: string;
  /** 字面子串；由主进程 trim 后使用。 */
  query: string;
  scope: ObjectSearchScope;
  types: ObjectSearchType[];
  match: ObjectSearchMatch;
  /** 是否忽略大小写；缺省 true（对象树/对象名检索默认不区分大小写）。 */
  ignoreCase?: boolean;
  includeSystemObjects?: boolean;
  /** 当前库；不传时由主进程从 databases() 取 current。 */
  currentDatabase?: string;
  /** 总上限；默认 200，最大 1000。 */
  limit?: number;
  /** 仅用于日志/排查，不写历史。 */
  connectionId?: string;
  connectionName?: string;
}

export interface ObjectSearchItem {
  database: string;
  /** MSSQL 的 schema；MySQL 系与 SQLite 省略。 */
  schema?: string;
  /** 对象名（不含 schema / 库名）。 */
  name: string;
  /** 显示、复制用的限定名：MSSQL schema.name；MySQL 系 db.name；SQLite main 省略库名。 */
  qualifiedName: string;
  type: ObjectSearchType;
  nameMatched: boolean;
  definitionMatched: boolean;
  /** 定义命中片段；最多 240 字符；名称命中时为 undefined。 */
  snippet?: string;
  /** 定义不可读；可读时省略。 */
  definitionUnavailable?: 'unavailable' | 'no-definition';
  /** 触发器的父表。 */
  parentTable?: string;
  /** MSSQL 扩展存储过程。 */
  extended?: boolean;
  /** 所属系统库/系统对象（包含系统对象时展示标签）。 */
  system?: boolean;
}

export interface ObjectSearchFailure {
  database: string;
  message: string;
  code?: string | null;
  /** 该库失败导致会话失效（SQLite 超时会终止 Worker）。 */
  connectionClosed?: boolean;
}

export interface ObjectSearchProgress {
  requestId: string;
  database: string;
  scannedDatabases: number;
  totalDatabases: number;
  matched: number;
}

export type ObjectSearchResult =
  | {
      ok: true;
      items: ObjectSearchItem[];
      truncated: boolean;
      scannedDatabases: number;
      totalDatabases: number;
      skippedDatabases: number;
      failures: ObjectSearchFailure[];
      canceled: boolean;
      elapsedMs: number;
    }
  | { ok: false; message: string; canceled?: boolean };

/** 表数据编辑所需的列信息（来自 information_schema / PRAGMA）。 */
export interface TableColumnMeta {
  name: string;
  declaredType: string;
  notNull: boolean;
  primaryKey: boolean;
  autoIncrement: boolean;
  defaultValue: string | null;
  /** MSSQL 默认值约束名；其他方言为 null/省略。 */
  defaultConstraint?: string | null;
  /** 主键与生成列不允许在网格中直接编辑。 */
  readOnly: boolean;
  /** MSSQL rowversion/timestamp；用于乐观锁。 */
  rowversion?: boolean;
}

export interface TableMeta {
  name: string;
  kind: DdlObjectKind;
  columns: TableColumnMeta[];
  primaryKey: string[];
  /** SQLite 无显式主键但可用的 rowid 别名（rowid/_rowid_/oid）。 */
  rowidAlias?: string;
  /** 视图、无主键表、只读会话均为 false。 */
  editable: boolean;
  /** editable 为 false 的机器可读原因，UI 据此决定是否提供高风险开关。 */
  reasonCode?: 'view' | 'no-primary-key' | 'readonly-session';
  /** editable 为 false 时给用户看的原因。 */
  reason?: string;
}

export type TableMetaResult =
  | { ok: true; meta: TableMeta }
  | { ok: false; message: string };

export interface TableIndexInfo {
  name: string;
  unique: boolean;
  columns: string[];
}

export interface TableForeignKeyInfo {
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onDelete: string | null;
  onUpdate: string | null;
}

export interface TableCheckInfo {
  name: string | null;
  expression: string;
}

export interface TableDetail extends TableMeta {
  indexes: TableIndexInfo[];
  foreignKeys: TableForeignKeyInfo[];
  checks: TableCheckInfo[];
  /** 表上的触发器；部分驱动可能不返回。 */
  triggers?: TableTriggerInfo[];
  /** 依赖该表的视图（SQLite 重建时用于恢复）。 */
  dependentViews?: Array<{ name: string; sql: string }>;
  /** 原始 CREATE TABLE 文本（SQLite 用于识别 WITHOUT ROWID/STRICT/生成列等）。 */
  tableSql?: string;
  /** MSSQL 主键约束名；其他方言可能省略。 */
  primaryKeyName?: string;
  /** MySQL 系表注释；SQLite 没有表注释，固定为 null。 */
  comment: string | null;
}

export type TableDetailResult =
  | { ok: true; detail: TableDetail }
  | { ok: false; message: string };

export type TableEditKind = 'update' | 'insert' | 'delete';

export interface TableEdit {
  kind: TableEditKind;
  /** 主键列与原始值；update/delete 必需。 */
  keys?: Record<string, QueryCell>;
  /** update 的新值 / insert 的列值。 */
  values?: Record<string, QueryCell>;
  /** update 的乐观锁：被修改列的原始值。 */
  original?: Record<string, QueryCell>;
}

export interface TableApplyRequest {
  requestId: string;
  sessionId: string;
  table: string;
  edits: TableEdit[];
  /** 无主键表的高风险模式：仅允许 INSERT，由主进程再次校验。 */
  allowNoPrimaryKeyInsert?: boolean;
  /** 允许显式修改/插入主键列；UI 需二次确认。 */
  allowPrimaryKeyChange?: boolean;
  /** 允许 INSERT 显式写入自增/IDENTITY 列；MSSQL 会包裹 SET IDENTITY_INSERT。 */
  allowIdentityInsert?: boolean;
  /** 冲突行跳过并继续提交其余修改；默认 false 时整体回滚。 */
  skipConflicts?: boolean;
  connectionId?: string;
  connectionName?: string;
  database?: string;
}

export type TableApplyResult =
  | { ok: true; applied: number; skipped?: number; elapsedMs: number }
  | {
      ok: false;
      message: string;
      /** 乐观锁冲突（目标行已被修改或删除）。 */
      conflict: boolean;
      applied: number;
      elapsedMs: number;
    };

export type DdlGetResult =
  | { ok: true; dialect: DatabaseType; ddl: string }
  | { ok: false; message: string };

export interface DdlColumnDefinition {
  name: string;
  type: string;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  notNull?: boolean;
  unique?: boolean;
  /** 原样拼进 DEFAULT 后的 SQL 表达式（例如 `0`、`'x'`、`CURRENT_TIMESTAMP`）。 */
  defaultValue?: string;
}

export interface DdlTableDefinition {
  name: string;
  columns: DdlColumnDefinition[];
  /** MSSQL 的 schema；其他方言忽略。 */
  schema?: string;
  foreignKeys?: Array<{
    name?: string;
    columns: string[];
    referencedTable: string;
    referencedColumns: string[];
    onDelete?: string;
    onUpdate?: string;
  }>;
  checks?: Array<{ name?: string; expression: string }>;
  /** MySQL 系的表选项；其他方言忽略。 */
  options?: { engine?: string; charset?: string };
}

export interface DdlStatementResult {
  index: number;
  ok: boolean;
  message: string;
  changes: number | null;
}

export type DdlExecuteResult =
  | { ok: true; results: DdlStatementResult[]; elapsedMs: number }
  | { ok: false; message: string; results: DdlStatementResult[]; elapsedMs: number };

export interface DdlExecuteOptions {
  /** SQLite 重建表时需要临时关闭外键；执行结束后恢复。 */
  sqliteForeignKeysOff?: boolean;
  /** 历史记录用的连接快照；UI 调用会传入，旧调用可省略。 */
  connectionId?: string;
  connectionName?: string;
  database?: string;
}

export type ExportFormat = 'csv' | 'json' | 'sql' | 'xlsx';

export type AgentJobAction = 'start' | 'stop' | 'enable' | 'disable';

/** SQL Server Agent 作业列表行（PRD 4.8.3 的 8 列）。 */
export interface AgentJobSummary {
  jobId: string;
  name: string;
  enabled: boolean;
  category: string;
  owner: string;
  /** sysjobhistory.run_status（step_id = 0 的最近一条）；从未运行为 null。 */
  lastRunStatus: number | null;
  lastRunAt: string | null;
  lastRunDurationSeconds: number | null;
  nextRunAt: string | null;
  /** 多服务器作业只读展示，禁用启停按钮。 */
  multiServer: boolean;
  /** 当前是否有未结束的执行（sysjobactivity.stop_execution_date IS NULL）。 */
  running?: boolean;
}

export interface AgentJobStep {
  stepId: number;
  stepName: string;
  subsystem: string;
  command: string;
  onSuccessAction: number;
  onSuccessStepId: number;
  onFailAction: number;
  onFailStepId: number;
  retryAttempts: number;
  retryInterval: number;
}

export interface AgentJobSchedule {
  scheduleId: number;
  name: string;
  enabled: boolean;
  /** 由 freq_* 字段生成的可读描述；复杂组合显示原始字段提示。 */
  frequency: string;
  nextRunAt: string | null;
  /** 被多个作业共享时脚本修改会影响其他作业。 */
  shared: boolean;
  freqType: number;
  freqInterval: number;
  freqSubdayType: number;
  freqSubdayInterval: number;
  freqRelativeInterval: number;
  freqRecurrenceFactor: number;
}

export interface AgentJobHistory {
  instanceId: number;
  stepId: number;
  stepName: string;
  runStatus: number;
  runAt: string;
  durationSeconds: number;
  message: string;
}

export interface AgentJobDetail extends AgentJobSummary {
  description: string;
  createdAt: string | null;
  modifiedAt: string | null;
  steps: AgentJobStep[];
  schedules: AgentJobSchedule[];
  history: AgentJobHistory[];
}

export type AgentListResult =
  | { ok: true; jobs: AgentJobSummary[]; total: number; page: number; pageSize: number }
  | { ok: false; message: string };

export type AgentDetailResult =
  | { ok: true; detail: AgentJobDetail }
  | { ok: false; message: string };

export type AgentActionResult =
  | { ok: true; message: string }
  | { ok: false; message: string };

export type AgentScriptResult =
  | { ok: true; script: string; warnings: string[] }
  | { ok: false; message: string };
export interface ExportXlsxRequest {
  suggestedName: string;
  columns: string[];
  rows: QueryCell[][];
}

export interface ExportStreamRequest {
  requestId: string;
  sessionId: string;
  table?: string;
  /** 单条 SELECT；与 table 二选一，优先 table。 */
  sql?: string;
  params?: QueryCell[];
  /** 表所属数据库；多库连接导出前需要切库。 */
  database?: string;
  suggestedName: string;
  delimiter?: string;
  header?: boolean;
  nullMarker?: string;
}

export interface ExportStreamProgress {
  requestId: string;
  rows: number;
  bytes: number;
  /** 首次超过 100 MB 时提示一次。 */
  warning?: '100mb';
}

export type ExportStreamResult =
  | { ok: true; path: string; rows: number; bytes: number }
  | { ok: false; canceled?: boolean; message: string };

export interface ExportSaveRequest {
  suggestedName: string;
  content: string;
}

export type ExportSaveResult =
  | { ok: true; path: string }
  | { ok: false; canceled?: boolean; message: string };

/** 大文本分块保存：首块带 suggestedName，末块 final=true；abort=true 删除未完成文件。 */
export interface ExportSaveChunkRequest {
  requestId: string;
  suggestedName?: string;
  content?: string;
  final?: boolean;
  abort?: boolean;
}

export type ExportSaveChunkResult =
  | { ok: true; path?: string }
  | { ok: false; canceled?: boolean; message: string };

export interface SchemaGetOptions {
  /** 是否包含数据库系统对象（SQLite 的 sqlite_* 等）；默认 false。 */
  includeSystemObjects?: boolean;
  /** 目标数据库；MSSQL / MySQL 系不传时使用当前会话数据库。 */
  database?: string;
}

export interface AppDataLocation {
  current: string;
  defaultDir: string;
  custom: boolean;
  warning?: string;
}

export type AppDataDirectoryResult =
  | { ok: true; canceled?: boolean; message: string; location: AppDataLocation }
  | { ok: false; canceled?: boolean; message: string; location?: AppDataLocation };

export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  /** 元数据库与日志所在的用户数据目录。 */
  userDataPath: string;
}

export type ShortcutAction =
  | 'run'
  | 'complete'
  | 'definition'
  | 'format'
  | 'save'
  | 'history'
  | 'toggleResults'
  | 'objectSearch'
  | 'explain';
export type ShortcutMap = Record<ShortcutAction, string>;

/** 片段方言作用域；MySQL / Percona / MariaDB 统一为 mysql。 */
export type SnippetDialect = 'all' | 'mssql' | 'mysql' | 'sqlite';

/**
 * SQL 片段：补全弹层里的短码，选中后整段替换。
 * 默认片段与用户自定义片段使用同一结构。
 */
export interface SqlSnippet {
  /** 稳定 id；内置片段为 builtin-<prefix>-<dialect>。 */
  id: string;
  /** 触发短码；1–32 字符，仅字母/数字/下划线。 */
  prefix: string;
  /** 展示名称；可空。 */
  name: string;
  /** 片段文件夹/分类；空字符串表示未分类。 */
  group: string;
  /** 插入文本；1–20,000 字符。 */
  sql: string;
  /** 生效方言；all 表示全部。同一短码可在不同作用域各有一条。 */
  dialect: SnippetDialect;
  /** 关闭后仍保留，但不进入补全。 */
  enabled: boolean;
}

export interface AppSettings {
  theme: 'dark' | 'light' | 'system';
  /** SQL 编辑器字号。 */
  editorFontSize: number;
  /** 查询历史保留条数。 */
  historyRetention: number;
  /** 单次查询超时（毫秒）；0 表示不自动取消。 */
  queryTimeoutMs: number;
  /** 建立连接/测试连接超时（毫秒）；环境变量 `DBCRAFT_CONNECT_TIMEOUT_MS` 优先。 */
  connectTimeoutMs: number;
  /** 是否记录查询历史。 */
  historyEnabled: boolean;
  /** 60 秒内同连接同 SQL 是否合并为一条。 */
  historyDedupe: boolean;
  /** 历史列表/详情默认脱敏显示。 */
  historyMask: boolean;
  /** 表数据页默认开启自动提交。 */
  gridAutoCommit: boolean;
  /** 表数据页提交前默认二次确认。 */
  gridConfirmCommit: boolean;
  /** SQL 编辑器字体族键。 */
  editorFontFamily: string;
  /** SQL 编辑器 Tab 宽度。 */
  editorTabSize: number;
  /** 格式化时关键字大小写。 */
  sqlKeywordCase: 'upper' | 'lower' | 'preserve';
  /** 是否启用补全（含自动与快捷键触发）。 */
  completionEnabled: boolean;
  /** 是否在输入时自动弹补全；关闭后仍可用快捷键手动触发。 */
  completionAutoTrigger: boolean;
  /** 自动补全延迟（毫秒）。 */
  completionDelayMs: number;
  /** FROM/JOIN 选择表时自动插入 `表 AS 别名`。 */
  completionTableAlias: boolean;
  /** SQL 片段（默认集 + 用户自定义）。 */
  snippets: SqlSnippet[];
  /** 可自定义快捷键；与设置面板共用同一映射。 */
  shortcuts: ShortcutMap;
}

export type SettingsGetResult =
  | { ok: true; settings: AppSettings }
  | { ok: false; message: string };

export type SettingsSaveResult =
  | { ok: true; settings: AppSettings }
  | { ok: false; message: string };

export type DiagnosticsExportResult =
  | { ok: true; path: string }
  | { ok: false; canceled?: boolean; message: string };

export type DiagnosticsOpenResult =
  | { ok: true }
  | { ok: false; message: string };

export type DiagnosticsRestoreResult =
  | { ok: true; preRestoreBackup: string }
  | { ok: false; canceled?: boolean; message: string };

export interface LocalStats {
  connections: number;
  history: number;
  settings: number;
  databaseBytes: number;
}

export type StatsGetResult =
  | { ok: true; stats: LocalStats }
  | { ok: false; message: string };

export type SqlFileOpenResult =
  | { ok: true; path: string; content: string }
  | { ok: false; canceled?: boolean; message: string };

export interface SqlFileSaveRequest {
  content: string;
  /** 已有文件路径时直接覆盖，不再弹保存对话框。 */
  path?: string;
  suggestedName: string;
}

export type SqlFileSaveResult =
  | { ok: true; path: string }
  | { ok: false; canceled?: boolean; message: string };

export interface DBCraftApi {
  app: {
    getInfo: () => Promise<AppInfo>;
    /** 主进程请求关闭窗口时触发；返回取消订阅函数。 */
    onCloseRequested: (handler: () => void) => () => void;
    /** 渲染层完成提交/丢弃后允许窗口关闭。 */
    confirmClose: () => Promise<void>;
    getDataLocation: () => Promise<AppDataLocation>;
    chooseDataDirectory: () => Promise<AppDataDirectoryResult>;
    resetDataDirectory: () => Promise<AppDataDirectoryResult>;
  };
  dialog: {
    selectSqliteFile: () => Promise<string | null>;
  };
  connection: {
    test: (input: ConnectionInput, id?: string) => Promise<ConnectionTestResult>;
    list: () => Promise<ConnectionListResult>;
    save: (
      input: ConnectionInput,
      id?: string,
      options?: ConnectionSaveOptions,
    ) => Promise<ConnectionSaveResult>;
    remove: (id: string) => Promise<ConnectionDeleteResult>;
    removeAll: () => Promise<ConnectionRemoveAllResult>;
    open: (sessionId: string, connectionId: string) => Promise<SessionOpenResult>;
    import: () => Promise<ConnectionImportResult>;
  };
  session: {
    close: (sessionId: string) => Promise<void>;
  };
  query: {
    execute: (request: QueryRequest) => Promise<QueryResponse>;
    executeScript: (request: QueryScriptRequest) => Promise<QueryScriptResponse>;
    explain: (request: ExplainRequest) => Promise<ExplainResponse>;
    cancel: (requestId: string) => Promise<boolean>;
  };
  schema: {
    get: (sessionId: string, options?: SchemaGetOptions) => Promise<SchemaGetResult>;
    databases: (sessionId: string) => Promise<DatabaseListResult>;
    useDatabase: (sessionId: string, database: string) => Promise<SchemaUseDatabaseResult>;
    tableExtras: (
      sessionId: string,
      database: string,
      table: string,
    ) => Promise<TableExtrasResult>;
    /** 单个约束/触发器/索引的创建 SQL；database 不改变会话当前库。 */
    tableExtraDdl: (
      sessionId: string,
      database: string,
      table: string,
      kind: TableExtraKind,
      name: string,
    ) => Promise<DdlGetResult>;
    table: (sessionId: string, name: string, kind: DdlObjectKind) => Promise<TableMetaResult>;
    describe: (sessionId: string, name: string) => Promise<TableDetailResult>;
  };
  table: {
    apply: (request: TableApplyRequest) => Promise<TableApplyResult>;
  };
  agent: {
    list: (
      sessionId: string,
      search?: string,
      page?: number,
      pageSize?: number,
    ) => Promise<AgentListResult>;
    detail: (sessionId: string, jobName: string, historyLimit?: number) => Promise<AgentDetailResult>;
    action: (
      sessionId: string,
      jobName: string,
      action: AgentJobAction,
      context?: { connectionId?: string; connectionName?: string; database?: string },
    ) => Promise<AgentActionResult>;
    script: (sessionId: string, jobName: string) => Promise<AgentScriptResult>;
  };
  search: {
    objects: (request: ObjectSearchRequest) => Promise<ObjectSearchResult>;
    cancel: (requestId: string) => Promise<boolean>;
    /** 对象搜索进度；返回取消订阅函数。 */
    onProgress: (handler: (progress: ObjectSearchProgress) => void) => () => void;
  };
  ddl: {
    get: (
      sessionId: string,
      name: string,
      kind: DdlObjectKind,
      options?: DdlGetOptions,
    ) => Promise<DdlGetResult>;
    execute: (
      sessionId: string,
      statements: string[],
      options?: DdlExecuteOptions,
    ) => Promise<DdlExecuteResult>;
  };
  export: {
    save: (request: ExportSaveRequest) => Promise<ExportSaveResult>;
    /** 大文本分块保存，避免单条 IPC 的内容长度上限。 */
    saveChunk: (request: ExportSaveChunkRequest) => Promise<ExportSaveChunkResult>;
    saveXlsx: (request: ExportXlsxRequest) => Promise<ExportSaveResult>;
    streamCsv: (request: ExportStreamRequest) => Promise<ExportStreamResult>;
    cancelStream: (requestId: string) => Promise<void>;
    /** 流式导出进度；返回取消订阅函数。 */
    onStreamProgress: (handler: (progress: ExportStreamProgress) => void) => () => void;
  };
  history: {
    list: (options?: HistoryListOptions) => Promise<HistoryListResult>;
    record: (request: HistorySaveRequest) => Promise<HistorySaveResult>;
    remove: (id: number) => Promise<{ ok: boolean; message?: string }>;
    clear: () => Promise<{ ok: boolean; message?: string }>;
    clearConnection: (connectionId: string) => Promise<{ ok: boolean; message?: string }>;
  };
  settings: {
    get: () => Promise<SettingsGetResult>;
    save: (settings: AppSettings) => Promise<SettingsSaveResult>;
  };
  stats: {
    get: () => Promise<StatsGetResult>;
  };
  diagnostics: {
    exportLogs: () => Promise<DiagnosticsExportResult>;
    openLogDir: () => Promise<DiagnosticsOpenResult>;
    backupDatabase: () => Promise<DiagnosticsExportResult>;
    restoreDatabase: () => Promise<DiagnosticsRestoreResult>;
  };
  file: {
    openSql: () => Promise<SqlFileOpenResult>;
    readSql: (path: string) => Promise<SqlFileOpenResult>;
    saveSql: (request: SqlFileSaveRequest) => Promise<SqlFileSaveResult>;
    /** 拖入的 File 对象转本地路径；沙箱渲染层不能直接读取 path。 */
    getPathForFile: (file: unknown) => string;
  };
  log: {
    write: (level: LogLevel, scope: string, message: string, meta?: string) => void;
  };
}

export const IPC_CHANNELS = {
  appGetInfo: 'app:get-info',
  appCloseRequested: 'app:close-requested',
  appConfirmClose: 'app:confirm-close',
  appGetDataLocation: 'app:get-data-location',
  appChooseDataDirectory: 'app:choose-data-directory',
  appResetDataDirectory: 'app:reset-data-directory',
  dialogSelectSqliteFile: 'dialog:select-sqlite-file',
  connectionTest: 'connection:test',
  connectionList: 'connection:list',
  connectionSave: 'connection:save',
  connectionDelete: 'connection:delete',
  connectionRemoveAll: 'connection:remove-all',
  connectionOpen: 'connection:open',
  connectionImport: 'connection:import',
  sessionClose: 'session:close',
  queryExecute: 'query:execute',
  queryExecuteScript: 'query:execute-script',
  queryExplain: 'query:explain',
  queryCancel: 'query:cancel',
  schemaGet: 'schema:get',
  schemaDatabases: 'schema:databases',
  schemaUseDatabase: 'schema:use-database',
  schemaTableExtras: 'schema:table-extras',
  schemaTableExtraDdl: 'schema:table-extra-ddl',
  schemaTable: 'schema:table',
  schemaDescribe: 'schema:describe',
  searchObjects: 'search:objects',
  searchCancel: 'search:cancel',
  searchProgress: 'search:progress',
  tableApply: 'table:apply',
  agentList: 'agent:list',
  agentDetail: 'agent:detail',
  agentAction: 'agent:action',
  agentScript: 'agent:script',
  ddlGet: 'ddl:get',
  ddlExecute: 'ddl:execute',
  exportSave: 'export:save',
  exportSaveChunk: 'export:save-chunk',
  exportSaveXlsx: 'export:save-xlsx',
  exportStreamCsv: 'export:stream-csv',
  exportStreamCancel: 'export:stream-cancel',
  exportStreamProgress: 'export:stream-progress',
  historyList: 'history:list',
  historyRecord: 'history:record',
  historyDelete: 'history:delete',
  historyClear: 'history:clear',
  historyClearConnection: 'history:clear-connection',
  settingsGet: 'settings:get',
  settingsSave: 'settings:save',
  statsGet: 'stats:get',
  diagnosticsExportLogs: 'diagnostics:export-logs',
  diagnosticsOpenLogDir: 'diagnostics:open-log-dir',
  diagnosticsBackupDatabase: 'diagnostics:backup-database',
  diagnosticsRestoreDatabase: 'diagnostics:restore-database',
  fileOpenSql: 'file:open-sql',
  fileReadSql: 'file:read-sql',
  fileSaveSql: 'file:save-sql',
  logWrite: 'log:write',
} as const;

export const DATABASE_TYPES: DatabaseType[] = ['sqlite', 'mysql', 'percona', 'mariadb', 'mssql'];

export const DATABASE_TYPE_LABELS: Record<DatabaseType, string> = {
  sqlite: 'SQLite',
  mysql: 'MySQL',
  percona: 'Percona',
  mariadb: 'MariaDB',
  mssql: 'MSSQL',
};

export const DATABASE_TYPE_HINTS: Record<DatabaseType, string> = {
  sqlite: '本地文件',
  mysql: 'MySQL 8.x',
  percona: 'Percona 8.x',
  mariadb: 'MariaDB 10.3+',
  mssql: 'SQL Server',
};

export const DEFAULT_PORTS: Record<DatabaseType, number | null> = {
  sqlite: null,
  mysql: 3306,
  percona: 3306,
  mariadb: 3306,
  mssql: 1433,
};

export const ENVIRONMENT_LABELS: Record<EnvironmentTag, string> = {
  dev: '开发',
  test: '测试',
  prod: '生产',
};

export const SSL_MODE_LABELS: Record<SslMode, string> = {
  disable: '禁用',
  prefer: '优先',
  require: '必须',
  'verify-ca': '校验 CA',
  'verify-full': '完整校验',
};
