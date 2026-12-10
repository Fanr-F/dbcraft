import { connect, Request, TYPES, type Connection, type ConnectionConfiguration } from 'tedious';
import type {
  DatabaseInfo,
  DdlGetOptions,
  DdlObjectKind,
  ExplainResult,
  MssqlConnectionInput,
  ObjectSearchItem,
  QueryCell,
  QueryColumn,
  QueryMessage,
  QueryResult,
  SchemaGetOptions,
  SchemaObject,
  TableCheckInfo,
  TableColumnMeta,
  TableConstraintInfo,
  TableDetail,
  TableExtraKind,
  TableExtras,
  TableForeignKeyInfo,
  TableIndexInfo,
  TableMeta,
  TableTriggerInfo,
} from '../../../shared/ipc-contract';
import { normalizeMssqlAddress } from '../../../shared/mssql-address.ts';
import { stripExplainSemicolon } from '../../../shared/dialect/explain.ts';
import type {
  DatabaseSession,
  ExplainOptions,
  ObjectSearchDatabaseOptions,
  ObjectSearchDatabaseResult,
} from '../DatabaseSession';
import {
  mapMssqlDatabases,
  type MssqlDatabaseRow,
  type MssqlMirroringRow,
} from './database-info.ts';
import { formatMssqlCell } from './values.ts';
import {
  buildMssqlObjectSearchQuery,
  mapMssqlObjectSearchRows,
} from './object-search.ts';

interface ColumnMeta {
  colName: string;
  type: { name: string };
}

interface RawCell {
  value: unknown;
  metadata: ColumnMeta;
}

interface ExecResultSet {
  columns: ColumnMeta[];
  rows: RawCell[][];
}

interface ExecResult {
  columns: ColumnMeta[];
  rows: RawCell[][];
  rowCount: number;
  messages: QueryMessage[];
  resultSets: ExecResultSet[];
}

interface ObjectInfo {
  schema: string;
  name: string;
  type: string;
  qualified: string;
}

interface ColumnInfo {
  name: string;
  typeName: string;
  maxLength: number;
  precision: number;
  scale: number;
  nullable: boolean;
  identity: boolean;
  computed: boolean;
  computedDefinition: string | null;
  persisted: boolean;
  defaultDefinition: string | null;
  defaultConstraintName: string | null;
  rowversion: boolean;
  seedValue: number;
  incrementValue: number;
}

function asString(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function asNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

/** 保留 NULL（sys.database_mirroring 用它表示未配置镜像）。 */
function asNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** dbo 下的对象保持短名，其他 schema 用 `schema.name` 以区分同名表。 */
function qualifiedName(schema: string, name: string): string {
  return schema === 'dbo' ? name : `${schema}.${name}`;
}

/** 对象树里的表名可能是 `schema.table`；没写 schema 时按 dbo 处理。 */
function splitSchemaName(name: string): { schema: string; name: string } {
  const trimmed = name.trim();
  const dot = trimmed.indexOf('.');
  if (dot <= 0) return { schema: 'dbo', name: trimmed };
  return { schema: trimmed.slice(0, dot), name: trimmed.slice(dot + 1) };
}

function constraintKind(typeDesc: string): string {
  switch (typeDesc) {
    case 'PRIMARY_KEY_CONSTRAINT':
      return 'PRIMARY KEY';
    case 'UNIQUE_CONSTRAINT':
      return 'UNIQUE';
    case 'FOREIGN_KEY_CONSTRAINT':
      return 'FOREIGN KEY';
    case 'CHECK_CONSTRAINT':
      return 'CHECK';
    case 'DEFAULT_CONSTRAINT':
      return 'DEFAULT';
    default:
      return typeDesc;
  }
}

function normalizedReferentialAction(description: string): string {
  switch (description.toUpperCase()) {
    case 'CASCADE':
      return 'CASCADE';
    case 'SET_NULL':
      return 'SET NULL';
    case 'SET_DEFAULT':
      return 'SET DEFAULT';
    default:
      return 'NO ACTION';
  }
}

function appendStatementComment(sql: string, comments: string[]): string {
  return comments.length > 0 ? `${sql}\n${comments.map((item) => `-- ${item}`).join('\n')}` : sql;
}

/** SQL Server 列类型还原成 UI/DDL 可读的声明类型。 */
function formatColumnType(column: ColumnInfo): string {
  const type = column.typeName.toLowerCase();
  if (type === 'timestamp' || type === 'rowversion') return 'rowversion';
  if (type === 'varchar' || type === 'char' || type === 'varbinary' || type === 'binary') {
    return column.maxLength === -1 ? `${type}(max)` : `${type}(${column.maxLength})`;
  }
  if (type === 'nvarchar' || type === 'nchar') {
    return column.maxLength === -1 ? `${type}(max)` : `${type}(${column.maxLength / 2})`;
  }
  if (type === 'decimal' || type === 'numeric') {
    return `${type}(${column.precision},${column.scale})`;
  }
  if (type === 'datetime2' || type === 'time' || type === 'datetimeoffset') {
    return `${type}(${column.scale})`;
  }
  return type;
}

function referentialAction(action: string): string {
  return action && action !== 'NO_ACTION' ? ` ON ${action.replace('_', ' ')}` : '';
}

/**
 * MSSQL 会话：一个标签一个 tedious Connection（一个物理连接），不引入连接池。
 * 查询走事件式结果读取并保留全部行；大结果集的内存由调用方 SQL 范围控制。
 */
export class MssqlSession implements DatabaseSession {
  readonly dialect = 'mssql' as const;
  readonly label = 'MSSQL';
  readonly isReadOnly = false;
  readonly serverVersion: string;
  readonly cancelDisconnects = false;
  alive = true;

  private currentRequest: Request | null = null;

  /** SHOWPLAN_XML / STATISTICS XML 都是会话级状态；OFF 失败时保留标记，下一次查询前自愈。 */
  private planCapture: 'none' | 'showplan' | 'statistics' = 'none';

  private readonly connection: Connection;

  private constructor(connection: Connection, version: string) {
    this.connection = connection;
    this.serverVersion = version;
  }

  static async create(
    input: MssqlConnectionInput,
    options: { connectTimeoutMs?: number } = {},
  ): Promise<MssqlSession> {
    // 兼容导入配置里的 `host\instance`；命名实例忽略端口，由 SQL Browser 解析。
    const address = normalizeMssqlAddress(input.host, input.port, input.instanceName);
    const config: ConnectionConfiguration = {
      server: address.host,
      authentication: {
        type: 'default',
        options: { userName: input.username, password: input.password },
      },
      options: {
        ...(address.instanceName ? { instanceName: address.instanceName } : { port: address.port }),
        ...(input.database ? { database: input.database } : {}),
        encrypt: input.encrypt,
        trustServerCertificate: input.trustServerCertificate,
        useUTC: true,
        requestTimeout: 0,
        connectTimeout: options.connectTimeoutMs ?? 8000,
        enableArithAbort: true,
        appName: 'DBCraft',
      },
    };

    let opened: Connection | null = null;
    const connection = await new Promise<Connection>((resolve, reject) => {
      let settled = false;
      opened = connect(config, (error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else if (opened) resolve(opened);
      });
      opened.once('error', (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
    });

    // 与 SSMS 默认会话选项对齐，避免 DDL/索引依赖 ANSI_NULLS / QUOTED_IDENTIFIER。
    try {
      await execOn(connection, 'SET ANSI_NULLS ON; SET QUOTED_IDENTIFIER ON;');
    } catch {
      // 设置失败不阻塞连接；后续 DDL 执行会暴露真实错误。
    }

    let version = 'unknown';
    try {
      const result = await execOn(connection, 'SELECT @@VERSION AS version');
      const firstLine = asString(result.rows[0]?.[0]?.value).split(/\r?\n/)[0]?.trim();
      version = firstLine || 'unknown';
    } catch {
      // 版本读取失败不阻塞会话；后续查询会暴露真实错误。
    }

    const session = new MssqlSession(connection, version);
    connection.on('error', () => {
      session.alive = false;
    });
    connection.on('end', () => {
      session.alive = false;
    });
    return session;
  }

  /** 查询并维护当前请求句柄，供 cancel() 使用。 */
  /**
   * tedious 的单个 Connection 同一时刻只能有一个 Request；补全会并发请求多张表的
   * 元数据，这里用队列串行化，避免 SentClientRequest 状态下的并发错误。
   */
  private queue: Promise<unknown> = Promise.resolve();

  /** 所有 Connection 操作共用一条队列，保证事务与查询不会交错。 */
  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const task = this.queue.then(action, action);
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private run(sql: string, params: QueryCell[] = []): Promise<ExecResult> {
    return this.enqueue(async () => {
      // 上一次计划捕获 OFF 失败时，任何后续查询（含补全元数据）都先自愈。
      if (this.planCapture !== 'none') {
        await this.disablePlanCaptureRaw();
      }
      return execOn(this.connection, sql, params, (request) => {
        this.currentRequest = request;
      });
    });
  }

  /**
   * 队列内部使用：不再入队，避免 ON/OFF 序列被其它请求插入或死锁。
   * SHOWPLAN/STATISTICS 的 SET 必须用 SQL Batch（execSql 走 sp_executesql，SET 不会留在会话上）。
   */
  private execRaw(
    sql: string,
    rowFilter?: (cells: RawCell[]) => boolean,
  ): Promise<ExecResult> {
    return execOn(
      this.connection,
      sql,
      [],
      (request) => {
        this.currentRequest = request;
      },
      true,
      rowFilter,
    );
  }

  /** 队列内部恢复计划捕获；失败时保留标记，留给下一次查询自愈。 */
  private async disablePlanCaptureRaw(): Promise<void> {
    if (this.planCapture === 'none') return;
    const off =
      this.planCapture === 'showplan'
        ? 'SET SHOWPLAN_XML OFF'
        : 'SET STATISTICS XML OFF';
    try {
      await this.execRaw(off);
      this.planCapture = 'none';
    } catch {
      // 连接可能已失效；保留标记，后续查询会再次尝试或暴露连接错误。
    }
  }

  async beginTransaction(): Promise<void> {
    await this.enqueue(
      () =>
        new Promise<void>((resolve, reject) => {
          this.connection.beginTransaction((error) => (error ? reject(error) : resolve()));
        }),
    );
  }

  async commitTransaction(): Promise<void> {
    await this.enqueue(
      () =>
        new Promise<void>((resolve, reject) => {
          this.connection.commitTransaction((error) => (error ? reject(error) : resolve()));
        }),
    );
  }

  async rollbackTransaction(): Promise<void> {
    await this.enqueue(
      () =>
        new Promise<void>((resolve, reject) => {
          this.connection.rollbackTransaction((error) => (error ? reject(error) : resolve()));
        }),
    );
  }

  async query(sql: string, params?: QueryCell[]): Promise<QueryResult> {
    const startedAt = Date.now();
    const result = await this.run(sql, params ?? []);
    const formatRow = (row: RawCell[]): QueryCell[] =>
      row.map((cell) => formatMssqlCell(cell.value, cell.metadata?.type?.name ?? ''));
    const resultSets = result.resultSets.map((set) => {
      const rows = set.rows.map(formatRow);
      const columns: QueryColumn[] = set.columns.map((column) => ({
        name: column.colName,
        declaredType: column.type?.name ?? null,
      }));
      return {
        columns,
        rows,
        rowCount: rows.length,
      };
    });
    const primary =
      resultSets.find((set) => set.columns.length > 0) ?? resultSets[0] ?? null;

    if (!primary || primary.columns.length === 0) {
      return {
        columns: [],
        rows: [],
        rowCount: result.rowCount,
        elapsedMs: Date.now() - startedAt,
        statementType: 'change',
        changes: result.rowCount,
        ...(result.messages.length > 0 ? { messages: result.messages } : {}),
      };
    }

    return {
      ...primary,
      elapsedMs: Date.now() - startedAt,
      statementType: 'select',
      changes: null,
      ...(resultSets.length > 1 ? { resultSets } : {}),
      ...(result.messages.length > 0 ? { messages: result.messages } : {}),
    };
  }

  /**
   * 执行计划：
   * - estimated：`SET SHOWPLAN_XML ON`，只编译、不执行；
   * - actual：`SET STATISTICS XML ON`，真正执行 SQL（P1 只允许 SELECT）。
   * 两种 SET 都是会话级状态且必须是独立批处理；ON → SQL → OFF 必须作为一个原子队列单元。
   */
  async explain(sql: string, options: ExplainOptions): Promise<ExplainResult> {
    const actual = options.mode === 'actual';

    return this.enqueue(async () => {
      const startedAt = Date.now();
      // 上一次 OFF 失败时先补一次，避免把本条语句也当成计划捕获状态。
      await this.disablePlanCaptureRaw();

      const onStatement = actual ? 'SET STATISTICS XML ON' : 'SET SHOWPLAN_XML ON';
      const capture = actual ? 'statistics' : 'showplan';
      try {
        await this.execRaw(onStatement);
        this.planCapture = capture;
      } catch (error) {
        this.planCapture = 'none';
        throw error;
      }

      let result: ExecResult | null = null;
      let failure: unknown = null;
      try {
        result = await this.execRaw(
          stripExplainSemicolon(sql),
          // 实际计划会返回完整查询结果；只保留计划 XML 行，避免大结果集进内存。
          actual ? looksLikeShowPlanRow : undefined,
        );
      } catch (error) {
        failure = error;
      } finally {
        // 编译失败、取消或超时也要恢复；OFF 失败时保留标记供下次自愈。
        await this.disablePlanCaptureRaw();
      }

      if (failure) throw failure;
      const texts = collectShowPlanXml(result);
      return {
        dialect: 'mssql',
        mode: actual ? 'actual' : 'estimated',
        format: 'mssql-showplan-xml',
        text: texts.join('\n'),
        planCount: texts.length,
        elapsedMs: Date.now() - startedAt,
        ...(result && result.messages.length > 0 ? { warnings: result.messages } : {}),
      };
    });
  }

  async databases(): Promise<DatabaseInfo[]> {
    const currentResult = await this.run('SELECT DB_NAME()');
    const current = asString(currentResult.rows[0]?.[0]?.value);

    // 第一段只查 sys.databases：可访问的在线库 + 所有非 ONLINE 库。
    // 恢复中/镜像 secondary 的 HAS_DBACCESS 为 0，但仍需要展示。
    const result = await this.run(
      `SELECT
         d.database_id,
         d.name,
         d.state,
         d.state_desc,
         d.is_read_only,
         d.is_in_standby,
         CASE WHEN HAS_DBACCESS(d.name) = 1 THEN 1 ELSE 0 END AS has_access
       FROM sys.databases d
       WHERE d.name = DB_NAME()
          OR HAS_DBACCESS(d.name) = 1
          OR d.state <> 0
       ORDER BY d.name`,
    );

    const rows: MssqlDatabaseRow[] = result.rows.map((row) => ({
      databaseId: asNumber(row[0]?.value),
      name: asString(row[1]?.value),
      state: asNumber(row[2]?.value),
      stateDesc: asString(row[3]?.value),
      isReadOnly: asBoolean(row[4]?.value),
      isInStandby: asBoolean(row[5]?.value),
      hasAccess: asBoolean(row[6]?.value),
    }));

    // 第二段是增强信息：镜像视图不可读/版本不支持时只降级，不影响数据库列表。
    let mirroringRows: MssqlMirroringRow[] = [];
    try {
      const mirrorResult = await this.run(
        `SELECT
           database_id,
           mirroring_role,
           mirroring_state,
           mirroring_safety_level,
           mirroring_partner_name,
           mirroring_witness_name,
           mirroring_witness_state,
           mirroring_connection_timeout,
           mirroring_redo_queue,
           mirroring_redo_queue_type
         FROM sys.database_mirroring`,
      );
      mirroringRows = mirrorResult.rows.map((row) => ({
        databaseId: asNumber(row[0]?.value),
        role: asNullableNumber(row[1]?.value),
        state: asNullableNumber(row[2]?.value),
        safetyLevel: asNullableNumber(row[3]?.value),
        partnerName: asNullableString(row[4]?.value),
        witnessName: asNullableString(row[5]?.value),
        witnessState: asNullableNumber(row[6]?.value),
        connectionTimeout: asNullableNumber(row[7]?.value),
        redoQueue: asNullableNumber(row[8]?.value),
        redoQueueType: asNullableString(row[9]?.value),
      }));
    } catch (error) {
      // 连接已失效时不能把第一段结果当成功返回；只有镜像视图本身不可读才降级。
      if (!this.alive) throw error;
      // 镜像视图不可读/版本不支持时静默降级：数据库状态列表仍必须返回。
      // 不在会话层引入 Electron logger，保证 check:mssql-* 纯 Node 联调可加载本文件。
      mirroringRows = [];
    }

    return mapMssqlDatabases(rows, mirroringRows, current);
  }

  async useDatabase(database: string): Promise<void> {
    const name = database.trim();
    if (!name) throw new Error('数据库名不能为空。');
    await this.run(`USE ${quoteMssql(name)}`);
  }

  async schema(options: SchemaGetOptions = {}): Promise<SchemaObject[]> {
    const database = options.database?.trim();
    const prefix = database ? `${quoteMssql(database)}.` : '';
    const result = await this.run(
      // sys.objects 不包含 sys schema 下的系统视图/存储过程；补全 `sys.` 需要
      // sys.all_objects。用户对象在 includeSystemObjects=false 时用 is_ms_shipped 过滤。
      `SELECT s.name AS schema_name, o.name, o.type
       FROM ${prefix}sys.all_objects o
       JOIN ${prefix}sys.schemas s ON s.schema_id = o.schema_id
       WHERE o.type IN ('U', 'V', 'P', 'PC', 'X', 'IF', 'TF', 'FT')
         ${options.includeSystemObjects ? '' : 'AND o.is_ms_shipped = 0'}
       ORDER BY s.name, o.name`,
    );

    return result.rows.map((row) => {
      // sys.objects.type 是 char(2)，会带尾部空格。
      const type = asString(row[2]?.value).trim();
      const schema = asString(row[0]?.value);
      // IF/TF/FT 是表值函数（含 sys.dm_exec_sql_text 等 DMF）；补全按关系处理，
      // 对象树暂不展示（SchemaObject.type='function'）。
      // X 是扩展存储过程（如 sp_executesql），按 procedure 返回并标记 extended。
      const kind =
        type === 'V'
          ? ('view' as const)
          : type === 'U'
            ? ('table' as const)
            : type === 'IF' || type === 'TF' || type === 'FT'
              ? ('function' as const)
              : ('procedure' as const);
      return {
        name: qualifiedName(schema, asString(row[1]?.value)),
        type: kind,
        schema,
        ...(type === 'X' ? { extended: true } : {}),
      };
    });
  }

  async searchObjects(
    options: ObjectSearchDatabaseOptions,
  ): Promise<ObjectSearchDatabaseResult> {
    const query = buildMssqlObjectSearchQuery(options);
    if (!query.sql) return { items: [], truncated: false };
    const result = await this.run(query.sql, query.params);
    const rows = result.rows.map((row) => row.map((cell) => cell.value));
    const truncated = rows.length > options.limit;
    const items: ObjectSearchItem[] = mapMssqlObjectSearchRows(
      rows.slice(0, options.limit),
      options,
    );
    return { items, truncated };
  }

  async tableExtras(database: string, table: string): Promise<TableExtras> {
    const db = database.trim();
    if (!db) throw new Error('数据库名不能为空。');
    const prefix = `${quoteMssql(db)}.`;
    const target = splitSchemaName(table);

    const idResult = await this.run(
      `SELECT o.object_id
       FROM ${prefix}sys.objects o
       JOIN ${prefix}sys.schemas s ON s.schema_id = o.schema_id
       WHERE s.name = @p1 AND o.name = @p2 AND o.type = 'U'`,
      [target.schema, target.name],
    );
    const objectId = asNumber(idResult.rows[0]?.[0]?.value);
    if (!objectId) throw new Error(`表「${table}」不存在。`);

    const constraintRows = await this.run(
      `SELECT kc.name, kc.type_desc
       FROM ${prefix}sys.objects kc
       WHERE kc.parent_object_id = @p1 AND kc.type IN ('PK', 'UQ', 'F', 'C', 'D')
       ORDER BY kc.type, kc.name`,
      [objectId],
    );
    const constraints: TableConstraintInfo[] = constraintRows.rows.map((row) => ({
      name: asString(row[0]?.value),
      kind: constraintKind(asString(row[1]?.value)),
    }));

    const triggerRows = await this.run(
      `SELECT tr.name, tr.is_disabled
       FROM ${prefix}sys.triggers tr
       WHERE tr.parent_id = @p1
       ORDER BY tr.name`,
      [objectId],
    );
    const triggers: TableTriggerInfo[] = triggerRows.rows.map((row) => ({
      name: asString(row[0]?.value),
      disabled: asBoolean(row[1]?.value),
    }));

    const indexRows = await this.run(
      `SELECT i.name, i.is_unique, i.is_primary_key, c.name, ic.key_ordinal
       FROM ${prefix}sys.indexes i
       JOIN ${prefix}sys.index_columns ic
         ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       JOIN ${prefix}sys.columns c
         ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE i.object_id = @p1 AND i.name IS NOT NULL
       ORDER BY i.name, ic.key_ordinal, ic.index_column_id`,
      [objectId],
    );
    const indexMap = new Map<string, TableIndexInfo & { primary: boolean }>();
    for (const row of indexRows.rows) {
      const name = asString(row[0]?.value);
      if (!name) continue;
      const group = indexMap.get(name) ?? {
        name,
        unique: asBoolean(row[1]?.value),
        primary: asBoolean(row[2]?.value),
        columns: [],
      };
      group.columns.push(asString(row[3]?.value));
      indexMap.set(name, group);
    }

    return {
      constraints,
      triggers,
      indexes: [...indexMap.values()].map(({ name, unique, columns }) => ({
        name,
        unique,
        columns,
      })),
    };
  }

  async tableExtraDdl(
    database: string,
    table: string,
    kind: TableExtraKind,
    name: string,
  ): Promise<string> {
    const db = database.trim();
    if (!db) throw new Error('数据库名不能为空。');
    const prefix = `${quoteMssql(db)}.`;
    const target = splitSchemaName(table);
    const targetName = `${quoteMssql(db)}.${quoteQualified(`${target.schema}.${target.name}`)}`;

    const idResult = await this.run(
      `SELECT o.object_id
       FROM ${prefix}sys.objects o
       JOIN ${prefix}sys.schemas s ON s.schema_id = o.schema_id
       WHERE s.name = @p1 AND o.name = @p2 AND o.type = 'U'`,
      [target.schema, target.name],
    );
    const objectId = asNumber(idResult.rows[0]?.[0]?.value);
    if (!objectId) throw new Error(`表「${table}」不存在。`);

    if (kind === 'trigger') {
      const trigger = await this.run(
        `SELECT object_id, is_disabled FROM ${prefix}sys.triggers
         WHERE parent_id = @p1 AND name = @p2`,
        [objectId, name],
      );
      const triggerId = asNumber(trigger.rows[0]?.[0]?.value);
      if (!triggerId) throw new Error(`未找到触发器「${name}」。`);
      const definition = await this.run(
        `SELECT definition FROM ${prefix}sys.sql_modules WHERE object_id = @p1`,
        [triggerId],
      );
      const ddl = asString(definition.rows[0]?.[0]?.value).trim();
      if (!ddl) throw new Error(`无法读取触发器「${name}」的定义（可能已加密）。`);
      const disabled = asBoolean(trigger.rows[0]?.[1]?.value);
      return appendStatementComment(ddl, disabled ? ['当前触发器已禁用'] : []);
    }

    if (kind === 'index') {
      const rows = await this.run(
        `SELECT i.name, i.type_desc, i.is_unique, i.is_primary_key,
                i.is_unique_constraint, i.has_filter, i.filter_definition,
                i.is_disabled, c.name, ic.key_ordinal,
                ic.is_descending_key, ic.is_included_column
         FROM ${prefix}sys.indexes i
         LEFT JOIN ${prefix}sys.index_columns ic
           ON ic.object_id = i.object_id AND ic.index_id = i.index_id
         LEFT JOIN ${prefix}sys.columns c
           ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         WHERE i.object_id = @p1 AND i.name = @p2
         ORDER BY ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
        [objectId, name],
      );
      if (rows.rows.length === 0) throw new Error(`未找到索引「${name}」。`);

      const first = rows.rows[0] ?? [];
      const typeDesc = asString(first[1]?.value).toUpperCase();
      const unique = asBoolean(first[2]?.value);
      const primary = asBoolean(first[3]?.value);
      const uniqueConstraint = asBoolean(first[4]?.value);
      const filtered = asBoolean(first[5]?.value);
      const filter = asString(first[6]?.value);
      const disabled = asBoolean(first[7]?.value);
      const quotedName = quoteMssql(name);
      const keyColumns = rows.rows
        .filter((row) => asNumber(row[9]?.value) > 0)
        .map((row) => {
          const column = quoteMssql(asString(row[8]?.value));
          return asBoolean(row[10]?.value) ? `${column} DESC` : `${column} ASC`;
        });
      const allColumns = rows.rows
        .map((row) => asString(row[8]?.value))
        .filter(Boolean)
        .map((column) => quoteMssql(column));
      const included = rows.rows
        .filter((row) => asBoolean(row[11]?.value))
        .map((row) => quoteMssql(asString(row[8]?.value)));
      const comments = disabled ? ['当前索引已禁用'] : [];

      if (primary || uniqueConstraint) {
        const keyword = primary ? 'PRIMARY KEY' : 'UNIQUE';
        const clustered =
          typeDesc === 'CLUSTERED' ? ' CLUSTERED' : ' NONCLUSTERED';
        return appendStatementComment(
          `ALTER TABLE ${targetName} ADD CONSTRAINT ${quotedName} ${keyword}${clustered} (${keyColumns.join(
            ', ',
          )});`,
          comments,
        );
      }

      if (typeDesc.includes('COLUMNSTORE')) {
        const columns = typeDesc.startsWith('NONCLUSTERED') && allColumns.length > 0
          ? ` (${allColumns.join(', ')})`
          : '';
        return appendStatementComment(
          `CREATE ${typeDesc} INDEX ${quotedName} ON ${targetName}${columns};`,
          comments,
        );
      }

      if (['XML', 'SPATIAL', 'HASH', 'JSON'].some((type) => typeDesc.includes(type))) {
        return [
          `-- 索引「${name}」类型为 ${typeDesc}；创建语法依赖主索引/列类型，请在 SSMS 中查看完整定义。`,
          `-- 表：${table}`,
        ].join('\n');
      }

      const include = included.length > 0 ? ` INCLUDE (${included.join(', ')})` : '';
      const where = filtered && filter ? ` WHERE ${filter}` : '';
      const kindKeyword =
        typeDesc === 'CLUSTERED'
          ? 'CLUSTERED '
          : typeDesc === 'NONCLUSTERED'
            ? 'NONCLUSTERED '
            : '';
      return appendStatementComment(
        `CREATE ${unique ? 'UNIQUE ' : ''}${kindKeyword}INDEX ${quotedName} ON ${targetName} (${keyColumns.join(
          ', ',
        )})${include}${where};`,
        comments,
      );
    }

    const typeResult = await this.run(
      `SELECT type FROM ${prefix}sys.objects
       WHERE parent_object_id = @p1 AND name = @p2 AND type IN ('PK', 'UQ', 'F', 'C', 'D')`,
      [objectId, name],
    );
    const type = asString(typeResult.rows[0]?.[0]?.value).toUpperCase();
    if (!type) throw new Error(`未找到约束「${name}」。`);
    const quotedName = quoteMssql(name);

    if (type === 'PK' || type === 'UQ') {
      const rows = await this.run(
        `SELECT kc.type, i.type_desc, c.name, ic.is_descending_key
         FROM ${prefix}sys.key_constraints kc
         JOIN ${prefix}sys.indexes i
           ON i.object_id = kc.parent_object_id AND i.index_id = kc.unique_index_id
         JOIN ${prefix}sys.index_columns ic
           ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.key_ordinal > 0
         JOIN ${prefix}sys.columns c
           ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         WHERE kc.parent_object_id = @p1 AND kc.name = @p2
         ORDER BY ic.key_ordinal`,
        [objectId, name],
      );
      if (rows.rows.length === 0) throw new Error(`未找到约束「${name}」的列。`);
      const typeDesc = asString(rows.rows[0]?.[1]?.value).toUpperCase();
      const columns = rows.rows.map((row) => {
        const column = quoteMssql(asString(row[2]?.value));
        return asBoolean(row[3]?.value) ? `${column} DESC` : `${column} ASC`;
      });
      const keyword = type === 'PK' ? 'PRIMARY KEY' : 'UNIQUE';
      const clustered =
        typeDesc === 'CLUSTERED' ? ' CLUSTERED' : ' NONCLUSTERED';
      return `ALTER TABLE ${targetName} ADD CONSTRAINT ${quotedName} ${keyword}${clustered} (${columns.join(
        ', ',
      )});`;
    }

    if (type === 'F') {
      const rows = await this.run(
        `SELECT fk.delete_referential_action_desc, fk.update_referential_action_desc,
                pc.name, rs.name, rt.name, rc.name
         FROM ${prefix}sys.foreign_keys fk
         JOIN ${prefix}sys.foreign_key_columns fkc
           ON fkc.constraint_object_id = fk.object_id
         JOIN ${prefix}sys.columns pc
           ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         JOIN ${prefix}sys.tables rt ON rt.object_id = fkc.referenced_object_id
         JOIN ${prefix}sys.schemas rs ON rs.schema_id = rt.schema_id
         JOIN ${prefix}sys.columns rc
           ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
         WHERE fk.parent_object_id = @p1 AND fk.name = @p2
         ORDER BY fkc.constraint_column_id`,
        [objectId, name],
      );
      if (rows.rows.length === 0) throw new Error(`未找到外键「${name}」。`);
      const columns = rows.rows.map((row) =>
        quoteMssql(asString(row[2]?.value)),
      );
      const referencedSchema = asString(rows.rows[0]?.[3]?.value);
      const referencedTable = asString(rows.rows[0]?.[4]?.value);
      const referencedColumns = rows.rows.map((row) =>
        quoteMssql(asString(row[5]?.value)),
      );
      const onDelete = normalizedReferentialAction(asString(rows.rows[0]?.[0]?.value));
      const onUpdate = normalizedReferentialAction(asString(rows.rows[0]?.[1]?.value));
      const actions = [
        onDelete !== 'NO ACTION' ? `ON DELETE ${onDelete}` : '',
        onUpdate !== 'NO ACTION' ? `ON UPDATE ${onUpdate}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      // SQL Server 外键不能跨库引用，REFERENCES 只能写 [schema].[table]；
      // 带数据库名会报 “more than the maximum number of prefixes”。
      return `ALTER TABLE ${targetName} ADD CONSTRAINT ${quotedName} FOREIGN KEY (${columns.join(
        ', ',
      )}) REFERENCES ${quoteQualified(
        `${referencedSchema}.${referencedTable}`,
      )} (${referencedColumns.join(', ')})${actions ? ` ${actions}` : ''};`;
    }

    if (type === 'C') {
      const rows = await this.run(
        `SELECT definition, is_disabled, is_not_trusted, is_not_for_replication
         FROM ${prefix}sys.check_constraints
         WHERE parent_object_id = @p1 AND name = @p2`,
        [objectId, name],
      );
      if (rows.rows.length === 0) throw new Error(`未找到 CHECK 约束「${name}」。`);
      const definition = asString(rows.rows[0]?.[0]?.value);
      const disabled = asBoolean(rows.rows[0]?.[1]?.value);
      const untrusted = asBoolean(rows.rows[0]?.[2]?.value);
      const notForReplication = asBoolean(rows.rows[0]?.[3]?.value);
      const comments = [
        disabled ? '当前 CHECK 约束已禁用' : '',
        untrusted ? '当前 CHECK 约束未被信任（对现有数据未校验）' : '',
      ].filter(Boolean);
      return appendStatementComment(
        `ALTER TABLE ${targetName} ADD CONSTRAINT ${quotedName} CHECK ${
          notForReplication ? 'NOT FOR REPLICATION ' : ''
        }(${definition});`,
        comments,
      );
    }

    const rows = await this.run(
      `SELECT definition, parent_column_id FROM ${prefix}sys.default_constraints
       WHERE parent_object_id = @p1 AND name = @p2`,
      [objectId, name],
    );
    if (rows.rows.length === 0) throw new Error(`未找到默认值约束「${name}」。`);
    const definition = asString(rows.rows[0]?.[0]?.value);
    const columnId = asNumber(rows.rows[0]?.[1]?.value);
    const column = await this.run(
      `SELECT name FROM ${prefix}sys.columns WHERE object_id = @p1 AND column_id = @p2`,
      [objectId, columnId],
    );
    const columnName = asString(column.rows[0]?.[0]?.value);
    if (!columnName) throw new Error(`未找到默认值约束「${name}」的列。`);
    return `ALTER TABLE ${targetName} ADD CONSTRAINT ${quotedName} DEFAULT ${definition} FOR ${quoteMssql(
      columnName,
    )};`;
  }

  async getDdl(
    name: string,
    kind: DdlObjectKind,
    options: DdlGetOptions = {},
  ): Promise<string> {
    const database = options.database?.trim();
    const object = await this.objectInfo(name, database);
    if (!object) throw new Error(`对象「${name}」不存在。`);

    const noDefinitionTypes = new Set(['PC', 'FS', 'FT', 'AF', 'X', 'TA']);
    if (noDefinitionTypes.has(object.type)) {
      throw new Error(`「${name}」没有 SQL 定义（CLR/扩展存储过程）。`);
    }

    if (['V', 'P', 'FN', 'IF', 'TF', 'TR'].includes(object.type)) {
      const prefix = database ? `${quoteMssql(database)}.` : '';
      const objectRef = database
        ? `${quoteMssql(database)}.${quoteQualified(name)}`
        : name;
      const definition = await this.run(
        `SELECT definition FROM ${prefix}sys.sql_modules WHERE object_id = OBJECT_ID(@p1)`,
        [objectRef],
      );
      const ddl = asString(definition.rows[0]?.[0]?.value).trim();
      if (!ddl) throw new Error(`无法读取对象「${name}」的定义（可能已加密）。`);
      return ddl;
    }

    if (database) {
      // 跨库表 DDL 需要把列/索引/外键元数据也切到目标库；对象搜索不预览表 DDL，这里明确拒绝而不是返回错误库的表结构。
      throw new Error('跨库表 DDL 暂不支持，请在对象树中切换到目标库后查看。');
    }

    const columns = await this.columnInfo(name);
    const primaryKey = await this.primaryKeyInfo(name);
    const detail = await this.getTableDetail(name);

    const lines = columns.map((column) => this.columnDdl(column));
    if (primaryKey.columns.length > 0) {
      const constraint = primaryKey.name
        ? `CONSTRAINT ${quoteMssql(primaryKey.name)} `
        : '';
      lines.push(
        `${constraint}PRIMARY KEY (${primaryKey.columns.map((column) => quoteMssql(column)).join(', ')})`,
      );
    }
    for (const check of detail.checks) {
      lines.push(
        `CONSTRAINT ${quoteMssql(check.name ?? `CK_${object.name}`)} CHECK ${check.expression}`,
      );
    }
    for (const foreignKey of detail.foreignKeys) {
      const actions = `${referentialAction(foreignKey.onDelete ?? '')}${referentialAction(
        foreignKey.onUpdate ?? '',
      )}`;
      lines.push(
        `CONSTRAINT ${quoteMssql(foreignKey.name)} FOREIGN KEY (${foreignKey.columns
          .map((column) => quoteMssql(column))
          .join(', ')}) REFERENCES ${quoteQualified(
          foreignKey.referencedTable,
        )} (${foreignKey.referencedColumns.map((column) => quoteMssql(column)).join(', ')})${actions}`,
      );
    }

    const target = `${quoteMssql(object.schema)}.${quoteMssql(object.name)}`;
    const statements = [
      `CREATE TABLE ${target} (\n${lines
        .map((line) => `  ${line}`)
        .join(',\n')}\n);`,
    ];

    const primaryKeyName = primaryKey.name;
    for (const index of detail.indexes) {
      if (primaryKeyName && index.name === primaryKeyName) continue;
      statements.push(
        `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quoteMssql(index.name)} ON ${target} (${index.columns
          .map((column) => quoteMssql(column))
          .join(', ')});`,
      );
    }

    void kind;
    return statements.join('\n\n');
  }

  async getTableMeta(name: string, kind: DdlObjectKind): Promise<TableMeta> {
    const object = await this.objectInfo(name);
    if (!object) throw new Error(`对象「${name}」不存在。`);
    if (kind === 'view' && object.type !== 'V') {
      throw new Error(`「${name}」不是视图。`);
    }

    const columns = await this.columnInfo(name);
    const primaryKey =
      object.type === 'V' ? { name: '', columns: [] } : await this.primaryKeyInfo(name);
    const primaryKeySet = new Set(primaryKey.columns);
    const isView = object.type === 'V';

    const metaColumns: TableColumnMeta[] = columns.map((column) => {
      const readOnly =
        isView ||
        primaryKeySet.has(column.name) ||
        column.identity ||
        column.computed ||
        column.rowversion;
      return {
        name: column.name,
        declaredType: formatColumnType(column),
        notNull: !column.nullable,
        primaryKey: primaryKeySet.has(column.name),
        autoIncrement: column.identity,
        defaultValue: column.defaultDefinition,
        defaultConstraint: column.defaultConstraintName,
        readOnly,
        ...(column.rowversion ? { rowversion: true } : {}),
      };
    });

    const editable =
      !this.isReadOnly && !isView && metaColumns.length > 0 && primaryKey.columns.length > 0;
    return {
      name: object.qualified,
      kind: isView ? 'view' : 'table',
      columns: metaColumns,
      primaryKey: primaryKey.columns,
      editable,
      ...(editable
        ? {}
        : {
            reasonCode: this.isReadOnly
              ? ('readonly-session' as const)
              : isView
                ? ('view' as const)
                : ('no-primary-key' as const),
            reason: this.isReadOnly
              ? '当前会话为只读'
              : isView
                ? '视图不能直接编辑'
                : '该表没有主键，无法安全定位行',
          }),
    };
  }

  async getTableDetail(name: string): Promise<TableDetail> {
    const object = await this.objectInfo(name);
    if (!object) throw new Error(`对象「${name}」不存在。`);
    const kind: DdlObjectKind = object.type === 'V' ? 'view' : 'table';
    const meta = await this.getTableMeta(name, kind);

    // 一个物理连接同一时刻只能跑一个请求，元数据查询必须串行。
    const indexRows = await this.run(
      `SELECT i.name, i.is_unique, c.name AS column_name, ic.key_ordinal, ic.is_included_column
       FROM sys.indexes i
       JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE i.object_id = OBJECT_ID(@p1) AND i.name IS NOT NULL AND i.is_primary_key = 0
       ORDER BY i.name, ic.key_ordinal, ic.index_column_id`,
      [name],
    );
    const foreignKeyRows = await this.run(
      `SELECT fk.name, pc.name AS column_name, rs.name AS ref_schema, rt.name AS ref_table,
              rc.name AS ref_column, fk.delete_referential_action_desc,
              fk.update_referential_action_desc, fkc.constraint_column_id
       FROM sys.foreign_keys fk
       JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
       JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id
                           AND pc.column_id = fkc.parent_column_id
       JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
       JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
       JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id
                           AND rc.column_id = fkc.referenced_column_id
       WHERE fk.parent_object_id = OBJECT_ID(@p1)
       ORDER BY fk.name, fkc.constraint_column_id`,
      [name],
    );
    const checkRows = await this.run(
      `SELECT name, definition FROM sys.check_constraints
       WHERE parent_object_id = OBJECT_ID(@p1) ORDER BY name`,
      [name],
    );
    const commentRows = await this.run(
      `SELECT CAST(ep.value AS nvarchar(max)) AS comment
       FROM sys.extended_properties ep
       WHERE ep.major_id = OBJECT_ID(@p1) AND ep.minor_id = 0 AND ep.name = 'MS_Description'`,
      [name],
    );

    const indexMap = new Map<string, TableIndexInfo>();
    for (const row of indexRows.rows) {
      const indexName = asString(row[0]?.value);
      if (!indexName) continue;
      const existing = indexMap.get(indexName) ?? {
        name: indexName,
        unique: asBoolean(row[1]?.value),
        columns: [],
      };
      existing.columns.push(asString(row[2]?.value));
      indexMap.set(indexName, existing);
    }

    const foreignKeyMap = new Map<string, TableForeignKeyInfo>();
    for (const row of foreignKeyRows.rows) {
      const fkName = asString(row[0]?.value);
      if (!fkName) continue;
      const existing = foreignKeyMap.get(fkName) ?? {
        name: fkName,
        columns: [],
        referencedTable: qualifiedName(asString(row[2]?.value), asString(row[3]?.value)),
        referencedColumns: [],
        onDelete: asString(row[5]?.value) || null,
        onUpdate: asString(row[6]?.value) || null,
      };
      existing.columns.push(asString(row[1]?.value));
      existing.referencedColumns.push(asString(row[4]?.value));
      foreignKeyMap.set(fkName, existing);
    }

    const checks: TableCheckInfo[] = checkRows.rows.map((row) => ({
      name: asString(row[0]?.value) || null,
      expression: asString(row[1]?.value),
    }));

    const triggerRows = await this.run(
      `SELECT name, is_disabled FROM sys.triggers
       WHERE parent_id = OBJECT_ID(@p1) ORDER BY name`,
      [name],
    );
    const triggers = triggerRows.rows.map((row) => ({
      name: asString(row[0]?.value),
      disabled: Boolean(row[1]?.value),
    }));
    const primaryKeyRows = await this.run(
      `SELECT name FROM sys.key_constraints
       WHERE parent_object_id = OBJECT_ID(@p1) AND type = 'PK'`,
      [name],
    );

    const comment = commentRows.rows[0]?.[0]?.value;
    return {
      ...meta,
      indexes: [...indexMap.values()],
      foreignKeys: [...foreignKeyMap.values()],
      checks,
      triggers,
      primaryKeyName: asString(primaryKeyRows.rows[0]?.[0]?.value) || undefined,
      comment: comment === null || comment === undefined ? null : asString(comment),
    };
  }

  async cancel(): Promise<void> {
    try {
      this.currentRequest?.cancel();
    } catch {
      // 请求已经结束时 cancel 可能抛错，忽略即可。
    }
  }

  async close(): Promise<void> {
    this.alive = false;
    this.currentRequest?.cancel();
    this.connection.close();
  }

  private async objectInfo(name: string, database?: string): Promise<ObjectInfo | null> {
    const prefix = database ? `${quoteMssql(database)}.` : '';
    const objectRef = database
      ? `${quoteMssql(database)}.${quoteQualified(name)}`
      : name;
    const result = await this.run(
      // sys.objects 不包含 sys schema 下的系统对象；补全/详情需要 sys.all_objects。
      `SELECT s.name AS schema_name, o.name, o.type
       FROM ${prefix}sys.all_objects o JOIN ${prefix}sys.schemas s ON s.schema_id = o.schema_id
       WHERE o.object_id = OBJECT_ID(@p1)`,
      [objectRef],
    );
    const row = result.rows[0];
    if (!row) return null;
    const schema = asString(row[0]?.value);
    const objectName = asString(row[1]?.value);
    return {
      schema,
      name: objectName,
      type: asString(row[2]?.value).trim(),
      qualified: qualifiedName(schema, objectName),
    };
  }

  private async columnInfo(name: string): Promise<ColumnInfo[]> {
    const result = await this.run(
      `SELECT c.name, ty.name AS type_name, c.max_length, c.precision, c.scale,
              c.is_nullable, c.is_identity, c.is_computed,
              cc.definition AS computed_definition, cc.is_persisted,
              dc.definition AS default_definition,
              dc.name AS default_constraint_name,
              CASE WHEN ty.name IN ('timestamp', 'rowversion') THEN 1 ELSE 0 END AS is_rowversion,
              ident.seed_value, ident.increment_value
       FROM sys.all_columns c
       JOIN sys.types ty ON ty.user_type_id = c.user_type_id
       LEFT JOIN sys.computed_columns cc
         ON cc.object_id = c.object_id AND cc.column_id = c.column_id
       LEFT JOIN sys.default_constraints dc
         ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
       LEFT JOIN sys.identity_columns ident
         ON ident.object_id = c.object_id AND ident.column_id = c.column_id
       WHERE c.object_id = OBJECT_ID(@p1)
       ORDER BY c.column_id`,
      [name],
    );

    return result.rows.map((row) => ({
      name: asString(row[0]?.value),
      typeName: asString(row[1]?.value),
      maxLength: asNumber(row[2]?.value),
      precision: asNumber(row[3]?.value),
      scale: asNumber(row[4]?.value),
      nullable: asBoolean(row[5]?.value),
      identity: asBoolean(row[6]?.value),
      computed: asBoolean(row[7]?.value),
      computedDefinition: row[8]?.value === null ? null : asString(row[8]?.value),
      persisted: asBoolean(row[9]?.value),
      defaultDefinition: row[10]?.value === null ? null : asString(row[10]?.value),
      defaultConstraintName: row[11]?.value === null ? null : asString(row[11]?.value),
      rowversion: asBoolean(row[12]?.value),
      seedValue: asNumber(row[13]?.value || 1),
      incrementValue: asNumber(row[13]?.value || 1),
    }));
  }

  private async primaryKeyInfo(name: string): Promise<{ name: string; columns: string[] }> {
    const result = await this.run(
      `SELECT kc.name AS constraint_name, c.name AS column_name
       FROM sys.key_constraints kc
       JOIN sys.index_columns ic
         ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
       JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       WHERE kc.parent_object_id = OBJECT_ID(@p1) AND kc.type = 'PK'
       ORDER BY ic.key_ordinal`,
      [name],
    );
    return {
      name: asString(result.rows[0]?.[0]?.value),
      columns: result.rows.map((row) => asString(row[1]?.value)),
    };
  }

  private columnDdl(column: ColumnInfo): string {
    if (column.computed) {
      const persisted = column.persisted ? ' PERSISTED' : '';
      return `${quoteMssql(column.name)} AS (${column.computedDefinition ?? ''})${persisted}`;
    }

    const parts = [quoteMssql(column.name), formatColumnType(column)];
    if (column.identity) {
      parts.push(`IDENTITY(${column.seedValue},${column.incrementValue})`);
    }
    if (!column.nullable) parts.push('NOT NULL');
    if (column.defaultDefinition) parts.push(`DEFAULT ${column.defaultDefinition}`);
    return parts.join(' ');
  }
}

/** 执行一条语句；行数据通过事件读取，超过上限后丢弃后续行。 */
function execOn(
  connection: Connection,
  sql: string,
  params: QueryCell[] = [],
  onRequest?: (request: Request | null) => void,
  /** true 时走 execSqlBatch：SET 选项会留在会话上；参数不支持。 */
  batch = false,
  /** 仅保留满足条件的行；实际计划用它丢掉查询结果，只留 Showplan XML。 */
  rowFilter?: (cells: RawCell[]) => boolean,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const resultSets: ExecResultSet[] = [];
    let currentColumns: ColumnMeta[] = [];
    let currentRows: RawCell[][] = [];
    const messages: QueryMessage[] = [];
    let settled = false;

    const flushSet = () => {
      if (currentColumns.length === 0 && currentRows.length === 0) return;
      resultSets.push({
        columns: currentColumns,
        rows: currentRows,
      });
      currentColumns = [];
      currentRows = [];
    };

    const onInfo = (info: { message?: string; class?: number }) => {
      const text = info.message?.trim();
      if (!text) return;
      messages.push({
        level: info.class && info.class >= 11 ? 'warn' : 'info',
        text,
      });
    };
    const cleanup = () => connection.removeListener('infoMessage', onInfo);
    connection.on('infoMessage', onInfo);

    const request = new Request(sql, (error, rowCount) => {
      if (settled) return;
      settled = true;
      cleanup();
      onRequest?.(null);
      if (error) {
        reject(error);
        return;
      }
      flushSet();
      const first = resultSets[0];
      resolve({
        columns: first?.columns ?? [],
        rows: first?.rows ?? [],
        rowCount: rowCount ?? first?.rows.length ?? 0,
        messages,
        resultSets,
      });
    });

    // 每条 columnMetadata 代表一个新结果集；第一段之前的空集合忽略。
    request.on('columnMetadata', (metadata) => {
      flushSet();
      currentColumns = metadata as unknown as ColumnMeta[];
    });
    request.on('row', (cells) => {
      if (rowFilter && !rowFilter(cells as RawCell[])) return;
      currentRows.push(cells as RawCell[]);
    });

    for (let index = 0; index < params.length; index += 1) {
      const parameter = parameterFor(params[index] ?? null);
      request.addParameter(`p${index + 1}`, parameter.type, parameter.value);
    }

    onRequest?.(request);
    try {
      if (batch) connection.execSqlBatch(request);
      else connection.execSql(request);
    } catch (error) {
      settled = true;
      cleanup();
      onRequest?.(null);
      reject(error);
    }
  });
}

function cellPlanText(value: unknown): string {
  const text =
    typeof value === 'string'
      ? value
      : Buffer.isBuffer(value)
        ? value.toString('utf8')
        : '';
  return text
    .trim()
    .replace(/^<\?xml[\s\S]*?\?>\s*/i, '');
}

/** 实际计划的行过滤：查询结果行丢弃，只保留 Showplan XML 行。 */
function looksLikeShowPlanRow(cells: RawCell[]): boolean {
  return cells.some((cell) => cellPlanText(cell.value).startsWith('<ShowPlanXML'));
}

/** 从 SHOWPLAN_XML 的返回结果中取出 XML 文本；不依赖列名。 */
function collectShowPlanXml(result: ExecResult | null): string[] {
  if (!result) return [];
  const texts: string[] = [];
  const sets = result.resultSets.length > 0 ? result.resultSets : [result];
  for (const set of sets) {
    for (const row of set.rows) {
      for (const cell of row) {
        const text = cellPlanText(cell.value);
        if (text.startsWith('<ShowPlanXML')) texts.push(text);
      }
    }
  }
  return texts;
}

type ParameterType = (typeof TYPES)[keyof typeof TYPES];

function parameterFor(value: QueryCell): { type: ParameterType; value: unknown } {
  if (value === null) return { type: TYPES.NVarChar, value: null };
  if (typeof value === 'boolean') return { type: TYPES.Bit, value };
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      if (value >= -2_147_483_648 && value <= 2_147_483_647) {
        return { type: TYPES.Int, value };
      }
      return { type: TYPES.BigInt, value: String(value) };
    }
    return { type: TYPES.Float, value };
  }
  return { type: TYPES.NVarChar, value };
}

function quoteMssql(name: string): string {
  return `[${name.replace(/]/g, ']]')}]`;
}

/** 表名可能是 `schema.table`；逐段引用，避免把点当成标识符的一部分。 */
function quoteQualified(name: string): string {
  return name.split('.').map(quoteMssql).join('.');
}
