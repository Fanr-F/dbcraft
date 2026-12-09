import type {
  DatabaseInfo,
  DatabaseType,
  DdlGetOptions,
  DdlObjectKind,
  ExplainMode,
  ExplainResult,
  ObjectSearchItem,
  ObjectSearchMatch,
  ObjectSearchType,
  QueryCell,
  QueryResult,
  SchemaGetOptions,
  SchemaObject,
  TableDetail,
  TableExtraKind,
  TableExtras,
  TableMeta,
} from '../../shared/ipc-contract';

/** 主进程内部：单库对象搜索入参（不跨 IPC）。 */
export interface ObjectSearchDatabaseOptions {
  database: string;
  query: string;
  types: ObjectSearchType[];
  match: ObjectSearchMatch;
  /** 是否忽略大小写；各方言查询构造器必须遵守。 */
  ignoreCase: boolean;
  includeSystemObjects: boolean;
  /** 本库最多返回多少条。 */
  limit: number;
}

/** 主进程内部：单库对象搜索结果（不跨 IPC）。 */
export interface ObjectSearchDatabaseResult {
  items: ObjectSearchItem[];
  truncated: boolean;
}

export interface ExplainOptions {
  mode: ExplainMode;
}

export interface DatabaseSession {
  readonly dialect: DatabaseType;
  readonly label: string;
  readonly isReadOnly: boolean;
  readonly serverVersion: string;
  /** MySQL 系 `lower_case_table_names`；用于补全插入大小写，其他驱动不设置。 */
  readonly lowerCaseTableNames?: 0 | 1 | 2;
  readonly note?: string;
  /** 取消查询后会话是否失效（SQLite Worker 只能终止）。 */
  readonly cancelDisconnects: boolean;
  /** 会话是否仍可执行查询；Worker 退出/被终止后为 false。 */
  readonly alive: boolean;
  /** `params` 使用驱动占位符（SQLite/MySQL 系均为 `?`）；结果集全部返回，不做行数截断。 */
  query(sql: string, params?: QueryCell[]): Promise<QueryResult>;
  /**
   * 生成单条语句的执行计划。
   * `estimated` 不得执行用户 SQL；不支持的模式/方言应明确抛错。
   */
  explain?(sql: string, options: ExplainOptions): Promise<ExplainResult>;
  schema(options?: SchemaGetOptions): Promise<SchemaObject[]>;
  /** 当前账号可见的数据库列表（SQLite 返回单库）。 */
  databases(): Promise<DatabaseInfo[]>;
  /** 切换会话当前数据库；SQLite 不支持时抛错。 */
  useDatabase(database: string): Promise<void>;
  /** 表下的约束/触发器/索引；database 用于跨库查询，不改变会话当前库。 */
  tableExtras(database: string, table: string): Promise<TableExtras>;
  /** 单个约束/触发器/索引的创建 SQL；database 用于跨库查询，不改变会话当前库。 */
  tableExtraDdl(
    database: string,
    table: string,
    kind: TableExtraKind,
    name: string,
  ): Promise<string>;
  /** 返回对象当前的建表/建视图/过程/函数/触发器 SQL；找不到时抛错。 */
  getDdl(name: string, kind: DdlObjectKind, options?: DdlGetOptions): Promise<string>;
  /**
   * 在指定数据库内按名称/定义搜索对象。
   * 不执行 USE，不改变会话当前库；只读元数据。
   */
  searchObjects(
    options: ObjectSearchDatabaseOptions,
  ): Promise<ObjectSearchDatabaseResult>;
  /** 表/视图的列、主键与可编辑性；视图也会返回列信息。 */
  getTableMeta(name: string, kind: DdlObjectKind): Promise<TableMeta>;
  /** 表结构详情：列 + 索引 + 外键。 */
  getTableDetail(name: string): Promise<TableDetail>;
  /**
   * 驱动原生事务控制。MSSQL 不能用 execSql 单独执行 `BEGIN TRANSACTION`：
   * 批处理结束时事务仍开着会报错误 266（Transaction count after EXECUTE ...）。
   */
  beginTransaction?(): Promise<void>;
  commitTransaction?(): Promise<void>;
  rollbackTransaction?(): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}
