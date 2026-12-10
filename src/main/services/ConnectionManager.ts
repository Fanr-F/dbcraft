import Database from 'better-sqlite3';
import type {
  ConnectionInput,
  ConnectionTestResult,
  DatabaseInfo,
  DatabaseListResult,
  DdlExecuteOptions,
  DdlExecuteResult,
  DdlGetOptions,
  DdlGetResult,
  DdlObjectKind,
  DdlStatementResult,
  ExplainRequest,
  ExplainResponse,
  ExplainStatement,
  ObjectSearchFailure,
  ObjectSearchItem,
  ObjectSearchProgress,
  ObjectSearchRequest,
  ObjectSearchResult,
  QueryError,
  QueryCell,
  QueryRequest,
  QueryResponse,
  QueryResult,
  QueryScriptRequest,
  QueryScriptResponse,
  QueryScriptStatement,
  SchemaGetOptions,
  SchemaGetResult,
  SchemaUseDatabaseResult,
  SessionOpenResult,
  TableApplyRequest,
  TableApplyResult,
  TableDetailResult,
  TableExtraKind,
  TableExtrasResult,
  TableMetaResult,
} from '../../shared/ipc-contract';
import { buildConflictCheckStatement, buildTableEditStatements } from '../../shared/dialect/dml';
import { quoteIdent } from '../../shared/dialect/identifiers';
import { isReadOnlyStatement } from '../../shared/dialect/readonly';
import {
  isActualExplainStatement,
  isShowplanPermissionError,
} from '../../shared/dialect/explain';
import { isDatabaseAccessible } from '../../shared/dialect/database-state';
import { isSystemDatabase } from '../../shared/dialect/system-databases';
import {
  compareObjectSearchItems,
  normalizeObjectSearchQuery,
  normalizeObjectSearchTypes,
  objectSearchQualifiedName,
} from '../../shared/object-search';
import type { DatabaseSession } from './DatabaseSession';
import { MariaSession } from './mariadb/MariaSession';
import { MssqlSession } from './mssql/MssqlSession';
import { MysqlSession } from './mysql/MysqlSession';
import { SqliteSession } from './sqlite/SqliteSession';
import { createLogger } from '../logging/logger';
import { getConnectionInput, getAppSettings, recordQueryHistory, touchConnection } from '../storage/metadata';
import { parseTimeoutMs } from '../../shared/timeouts';

const sessions = new Map<string, DatabaseSession>();
const log = createLogger('session');

interface RunningQuery {
  sessionId: string;
  session: DatabaseSession;
  canceled: boolean;
  timedOut: boolean;
}

const runningQueries = new Map<string, RunningQuery>();

interface RunningObjectSearch {
  sessionId: string;
  canceled: boolean;
}

const runningObjectSearches = new Map<string, RunningObjectSearch>();

/**
 * MSSQL 的 execSql 会把批处理包在 EXECUTE 里；如果批处理结束时事务还开着，
 * 会报错误 266（Transaction count after EXECUTE ...）。事务控制必须走驱动原生 API。
 */
function mssqlTransactionAction(sql: string): 'begin' | 'commit' | 'rollback' | null {
  const text = sql
    .replace(/^\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\s)+/g, '')
    .trim()
    .replace(/;+\s*$/, '')
    .replace(/\s+/g, ' ')
    .toUpperCase();
  if (text === 'BEGIN TRANSACTION' || text === 'BEGIN TRAN') return 'begin';
  if (text === 'COMMIT' || text === 'COMMIT TRANSACTION' || text === 'COMMIT WORK') {
    return 'commit';
  }
  if (text === 'ROLLBACK' || text === 'ROLLBACK TRANSACTION' || text === 'ROLLBACK WORK') {
    return 'rollback';
  }
  return null;
}

/** 单条执行入口：MSSQL 事务控制走原生 API，其余仍走驱动 query。 */
async function runStatement(
  session: DatabaseSession,
  sql: string,
  params?: QueryCell[],
): Promise<QueryResult> {
  const action =
    session.dialect === 'mssql' && session.beginTransaction
      ? mssqlTransactionAction(sql)
      : null;
  if (action) {
    const startedAt = Date.now();
    if (action === 'begin') await session.beginTransaction!();
    else if (action === 'commit') await session.commitTransaction!();
    else await session.rollbackTransaction!();
    return {
      columns: [],
      rows: [],
      rowCount: 0,
      elapsedMs: Date.now() - startedAt,
      statementType: 'change',
      changes: 0,
    };
  }
  return session.query(sql, params);
}

/** 默认 30 秒；`DBCRAFT_QUERY_TIMEOUT_MS=0` 可关闭，便于调试或长任务。 */
function resolveQueryTimeoutMs(): number {
  return parseTimeoutMs(process.env['DBCRAFT_QUERY_TIMEOUT_MS'], 30_000);
}

/**
 * 连接/测试连接超时：环境变量优先（便于调试与 E2E），否则用设置面板的值。
 * 设置读取失败时回退 8 秒，不阻塞连接。
 */
function resolveConnectTimeoutMs(): number {
  const raw = process.env['DBCRAFT_CONNECT_TIMEOUT_MS'];
  if (raw !== undefined && raw.trim() !== '') {
    return parseTimeoutMs(raw, 8_000);
  }
  const settings = getAppSettings();
  return settings.ok ? settings.settings.connectTimeoutMs : 8_000;
}

interface DriverError extends Error {
  code?: string | number;
  errno?: number;
  number?: number;
  sqlState?: string;
  sqlMessage?: string;
  fatal?: boolean;
}

const RETRYABLE_CODES = new Set([
  'PROTOCOL_CONNECTION_LOST',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ER_CON_COUNT_ERROR',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
]);

function errorDetails(error: unknown): QueryError {
  if (error instanceof Error) {
    const driver = error as DriverError;
    const code =
      typeof driver.code === 'string'
        ? driver.code
        : driver.code === undefined
          ? null
          : String(driver.code);
    // MSSQL/tedious 把 SQL Server 错误码放在 number 上；统一映射到 errno 供 UI 展示。
    const errno =
      typeof driver.errno === 'number'
        ? driver.errno
        : typeof driver.number === 'number'
          ? driver.number
          : null;

    return {
      message: driver.sqlMessage ?? driver.message,
      code: code ?? (errno === null ? null : String(errno)),
      sqlState: typeof driver.sqlState === 'string' ? driver.sqlState : null,
      errno,
      retryable: Boolean(driver.fatal) || (code ? RETRYABLE_CODES.has(code) : false),
    };
  }

  return {
    message: String(error),
    code: null,
    sqlState: null,
    errno: null,
    retryable: false,
  };
}

function isSqliteLockOrPermissionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code ?? '';
  return (
    /SQLITE_BUSY|SQLITE_CANTOPEN|SQLITE_READONLY|EACCES|EBUSY|permission denied|unable to open|database is locked/i.test(
      `${code} ${error.message}`,
    )
  );
}

function testSqliteFile(filePath: string): { version: string; readonly: boolean } {
  let database: Database.Database;
  let readonly = false;
  try {
    database = new Database(filePath, { fileMustExist: true });
  } catch (error) {
    // 与 sqlite-worker 的打开逻辑保持一致：锁/权限问题回退为只读。
    if (!isSqliteLockOrPermissionError(error)) throw error;
    database = new Database(filePath, { fileMustExist: true, readonly: true });
    readonly = true;
  }

  try {
    const row = database.prepare('select sqlite_version() as version').get() as
      | { version: string }
      | undefined;
    return { version: row?.version ?? 'unknown', readonly };
  } finally {
    database.close();
  }
}

function createSession(
  input: ConnectionInput,
  connectTimeoutMs: number,
): Promise<DatabaseSession> {
  switch (input.type) {
    case 'sqlite':
      return SqliteSession.create(input.filePath, input.readOnly === true);
    case 'mysql':
    case 'percona':
      return MysqlSession.create(input, { connectTimeoutMs }).then((session) =>
        input.readOnly ? markReadOnly(session) : session,
      );
    case 'mariadb':
      return MariaSession.create(input, { connectTimeoutMs }).then((session) =>
        input.readOnly ? markReadOnly(session) : session,
      );
    case 'mssql':
      return MssqlSession.create(input, { connectTimeoutMs }).then((session) =>
        input.readOnly ? markReadOnly(session) : session,
      );
    default:
      return Promise.reject(new Error('不支持的连接类型。'));
  }
}

/** 非 SQLite 驱动没有统一的只读开关；用代理强制 isReadOnly 视图。 */
function markReadOnly(session: DatabaseSession): DatabaseSession {
  if (session.isReadOnly) return session;
  return new Proxy(session, {
    get(target, property) {
      if (property === 'isReadOnly') return true;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function readOnlyError(): QueryError {
  return {
    message: '当前为只读连接：只允许 SELECT/SHOW/DESCRIBE/EXPLAIN 等查询语句。',
    code: 'READ_ONLY_CONNECTION',
    ...NOT_RETRYABLE,
  };
}

function sessionMessage(session: DatabaseSession): string {
  const base = `已连接 ${session.label} ${session.serverVersion}`;
  return session.note ? `${base}（${session.note}）` : base;
}

export async function testConnection(
  input: ConnectionInput,
  id?: string,
): Promise<ConnectionTestResult> {
  const startedAt = Date.now();

  // 编辑已保存连接时，渲染层拿不到密码；允许主进程用已存密码测试。
  let effectiveInput = input;
  if (id && input.type !== 'sqlite' && !input.password) {
    const stored = getConnectionInput(id);
    if (stored && stored.type === input.type && stored.password) {
      effectiveInput = { ...input, password: stored.password };
    }
  }

  log.debug('测试连接', { type: effectiveInput.type });

  if (effectiveInput.type === 'sqlite') {
    try {
      const info = testSqliteFile(effectiveInput.filePath);
      return {
        status: 'ok',
        ok: true,
        message: info.readonly
          ? `SQLite ${info.version} · 只读模式（文件被占用或无写权限）`
          : `SQLite ${info.version} · 文件可读`,
        readonly: info.readonly,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        status: 'failed',
        ok: false,
        message: errorDetails(error).message,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  let session: DatabaseSession | null = null;
  try {
    session = await createSession(effectiveInput, resolveConnectTimeoutMs());
    return {
      status: 'ok',
      ok: true,
      message: sessionMessage(session),
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('测试连接失败', {
      type: input.type,
      code: details.code,
      errno: details.errno,
    });
    return {
      status: 'failed',
      ok: false,
      message: details.message,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    if (session) {
      await session.close().catch(() => undefined);
    }
  }
}

async function openSession(
  sessionId: string,
  input: ConnectionInput,
): Promise<SessionOpenResult> {
  const startedAt = Date.now();

  // 先关闭同 id 的旧会话，避免重连失败时留下悬空会话。
  await closeSession(sessionId);

  try {
    const session = await createSession(input, resolveConnectTimeoutMs());
    sessions.set(sessionId, session);

    log.info('会话已打开', {
      sessionId,
      type: input.type,
      version: session.serverVersion,
      elapsedMs: Date.now() - startedAt,
    });

    return {
      ok: true,
      message: sessionMessage(session),
      elapsedMs: Date.now() - startedAt,
      serverVersion: session.serverVersion,
      lowerCaseTableNames: session.lowerCaseTableNames,
      readonly: session.isReadOnly,
    };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('会话打开失败', {
      sessionId,
      type: input.type,
      code: details.code,
      errno: details.errno,
    });
    return {
      ok: false,
      message: details.message,
      elapsedMs: Date.now() - startedAt,
    };
  }
}

const NOT_RETRYABLE = { sqlState: null, errno: null, retryable: false } as const;

function historyBase(request: QueryRequest, session: DatabaseSession) {
  return {
    sqlText: request.sql,
    connectionId: request.connectionId ?? request.sessionId,
    connectionName: request.connectionName ?? '',
    databaseName: request.database ?? '',
    dialect: request.dialect ?? session.dialect,
    source: request.source ?? ('editor' as const),
  };
}

function recordHistoryAsync(entry: Parameters<typeof recordQueryHistory>[0]): void {
  // 元数据库内部有写入队列，退出前会 flush；这里不再包 setImmediate。
  recordQueryHistory(entry);
}

/**
 * 渲染进程只持有连接 id；密码在主进程解密后直接交给驱动，
 * 不回传渲染层，也不写日志。
 */
export async function openSessionById(
  sessionId: string,
  connectionId: string,
): Promise<SessionOpenResult> {
  const input = getConnectionInput(connectionId);
  if (!input) {
    return {
      ok: false,
      message: '连接不存在或已被删除，请重新创建连接。',
      elapsedMs: 0,
    };
  }

  const result = await openSession(sessionId, input);
  if (result.ok) {
    touchConnection(connectionId);
  }
  return result;
}

export async function executeQuery(request: QueryRequest): Promise<QueryResponse> {
  const startedAt = Date.now();
  if (runningQueries.has(request.requestId)) {
    return {
      ok: false,
      error: {
        message: '重复的查询请求 ID。',
        code: 'DUPLICATE_REQUEST',
        ...NOT_RETRYABLE,
      },
    };
  }

  const session = sessions.get(request.sessionId);
  if (!session) {
    return {
      ok: false,
      error: {
        message: '会话未打开，请重新执行或切换标签页。',
        code: 'NOT_CONNECTED',
        ...NOT_RETRYABLE,
      },
    };
  }

  if (!session.alive) {
    sessions.delete(request.sessionId);
    return {
      ok: false,
      error: {
        message: '会话已失效，请重新连接。',
        code: 'NOT_CONNECTED',
        ...NOT_RETRYABLE,
        connectionClosed: true,
      },
    };
  }

  if (session.isReadOnly && !isReadOnlyStatement(request.sql)) {
    return { ok: false, error: readOnlyError() };
  }

  const entry: RunningQuery = {
    sessionId: request.sessionId,
    session,
    canceled: false,
    timedOut: false,
  };
  runningQueries.set(request.requestId, entry);

  const timeoutMs =
    request.timeoutMs !== undefined ? request.timeoutMs : resolveQueryTimeoutMs();
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          entry.timedOut = true;
          log.warn('查询超时，请求取消', { requestId: request.requestId, timeoutMs });
          void session.cancel().catch(() => undefined);
        }, timeoutMs)
      : null;

  log.debug('开始执行查询', {
    requestId: request.requestId,
    sessionId: request.sessionId,
    sqlLength: request.sql.length,
  });

  try {
    const result = await runStatement(session, request.sql, request.params);
    if (entry.canceled) {
      log.info('查询已取消', {
        requestId: request.requestId,
        sessionId: request.sessionId,
      });
      recordCanceled(request, session, startedAt);
      return canceledResponse(request.sessionId, session);
    }
    if (entry.timedOut) {
      recordTimedOut(request, session, startedAt, timeoutMs);
      return timeoutResponse(request.sessionId, session, timeoutMs);
    }
    log.info('查询完成', {
      requestId: request.requestId,
      rows: result.rowCount,
      elapsedMs: result.elapsedMs,
      statementType: result.statementType,
    });
    const historyRecord = historyBase(request, session);
    recordHistoryAsync({
      ...historyRecord,
      status: 'success',
      errorMessage: null,
      durationMs: Date.now() - startedAt,
      affectedRows: result.statementType === 'change' ? result.changes : null,
      returnedRows: result.statementType === 'select' ? result.rowCount : null,
      executedAt: new Date().toISOString(),
    });
    return { ok: true, result };
  } catch (error) {
    if (entry.canceled) {
      log.info('查询已取消', {
        requestId: request.requestId,
        sessionId: request.sessionId,
      });
      recordCanceled(request, session, startedAt);
      return canceledResponse(request.sessionId, session);
    }

    if (entry.timedOut) {
      recordTimedOut(request, session, startedAt, timeoutMs);
      return timeoutResponse(request.sessionId, session, timeoutMs);
    }

    const details = errorDetails(error);
    log.warn('查询失败', {
      requestId: request.requestId,
      code: details.code,
      sqlState: details.sqlState,
      errno: details.errno,
      retryable: details.retryable,
    });
    recordHistoryAsync({
      ...historyBase(request, session),
      status: 'failed',
      errorMessage: details.message.slice(0, 500),
      durationMs: Date.now() - startedAt,
      affectedRows: null,
      returnedRows: null,
      executedAt: new Date().toISOString(),
    });
    if (!session.alive) {
      sessions.delete(request.sessionId);
      return {
        ok: false,
        error: { ...details, connectionClosed: true },
      };
    }
    return { ok: false, error: details };
  } finally {
    if (timer) clearTimeout(timer);
    runningQueries.delete(request.requestId);
  }
}

/**
 * 编辑器内多语句：按渲染层已分好的语句顺序执行，遇错停止。
 * 每条语句独立记录历史；取消/超时也停在该语句。
 */
export async function executeQueryScript(
  request: QueryScriptRequest,
): Promise<QueryScriptResponse> {
  const startedAt = Date.now();
  if (runningQueries.has(request.requestId)) {
    return {
      ok: false,
      error: {
        message: '重复的查询请求 ID。',
        code: 'DUPLICATE_REQUEST',
        ...NOT_RETRYABLE,
      },
    };
  }

  const session = sessions.get(request.sessionId);
  if (!session) {
    return {
      ok: false,
      error: {
        message: '会话未打开，请重新执行或切换标签页。',
        code: 'NOT_CONNECTED',
        ...NOT_RETRYABLE,
      },
    };
  }
  if (!session.alive) {
    sessions.delete(request.sessionId);
    return {
      ok: false,
      error: {
        message: '会话已失效，请重新连接。',
        code: 'NOT_CONNECTED',
        ...NOT_RETRYABLE,
        connectionClosed: true,
      },
    };
  }

  if (
    session.isReadOnly &&
    request.statements.some((statement) => !isReadOnlyStatement(statement))
  ) {
    return { ok: false, error: readOnlyError() };
  }

  const entry: RunningQuery = {
    sessionId: request.sessionId,
    session,
    canceled: false,
    timedOut: false,
  };
  runningQueries.set(request.requestId, entry);
  const timeoutMs =
    request.timeoutMs !== undefined ? request.timeoutMs : resolveQueryTimeoutMs();
  const statements: QueryScriptStatement[] = [];
  let canceled = false;
  let timedOut = false;

  log.debug('开始执行 SQL 脚本', {
    requestId: request.requestId,
    sessionId: request.sessionId,
    statementCount: request.statements.length,
  });

  try {
    for (let index = 0; index < request.statements.length; index += 1) {
      if (entry.canceled) {
        canceled = true;
        break;
      }

      const sql = request.statements[index]!;
      const statementRequest = scriptStatementRequest(request, sql);
      const statementStartedAt = Date.now();
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              entry.timedOut = true;
              log.warn('脚本语句超时，请求取消', {
                requestId: request.requestId,
                index,
                timeoutMs,
              });
              void session.cancel().catch(() => undefined);
            }, timeoutMs)
          : null;

      try {
        const result = await runStatement(session, sql);
        if (timer) clearTimeout(timer);

        if (entry.canceled) {
          canceled = true;
          recordCanceled(statementRequest, session, statementStartedAt);
          statements.push({
            index,
            sql,
            ok: false,
            canceled: true,
            elapsedMs: Date.now() - statementStartedAt,
            error: canceledError(session),
          });
          break;
        }
        if (entry.timedOut) {
          timedOut = true;
          recordTimedOut(statementRequest, session, statementStartedAt, timeoutMs);
          statements.push({
            index,
            sql,
            ok: false,
            timedOut: true,
            elapsedMs: Date.now() - statementStartedAt,
            error: timeoutError(session, timeoutMs),
          });
          break;
        }

        recordHistoryAsync({
          ...historyBase(statementRequest, session),
          status: 'success',
          errorMessage: null,
          durationMs: Date.now() - statementStartedAt,
          affectedRows: result.statementType === 'change' ? result.changes : null,
          returnedRows: result.statementType === 'select' ? result.rowCount : null,
          executedAt: new Date().toISOString(),
        });
        statements.push({
          index,
          sql,
          ok: true,
          result,
          elapsedMs: result.elapsedMs,
        });
      } catch (error) {
        if (timer) clearTimeout(timer);

        if (entry.canceled) {
          canceled = true;
          recordCanceled(statementRequest, session, statementStartedAt);
          statements.push({
            index,
            sql,
            ok: false,
            canceled: true,
            elapsedMs: Date.now() - statementStartedAt,
            error: canceledError(session),
          });
          break;
        }
        if (entry.timedOut) {
          timedOut = true;
          recordTimedOut(statementRequest, session, statementStartedAt, timeoutMs);
          statements.push({
            index,
            sql,
            ok: false,
            timedOut: true,
            elapsedMs: Date.now() - statementStartedAt,
            error: timeoutError(session, timeoutMs),
          });
          break;
        }

        const details = errorDetails(error);
        log.warn('脚本语句失败', {
          requestId: request.requestId,
          index,
          code: details.code,
          sqlState: details.sqlState,
          errno: details.errno,
        });
        recordHistoryAsync({
          ...historyBase(statementRequest, session),
          status: 'failed',
          errorMessage: details.message.slice(0, 500),
          durationMs: Date.now() - statementStartedAt,
          affectedRows: null,
          returnedRows: null,
          executedAt: new Date().toISOString(),
        });
        if (!session.alive) {
          sessions.delete(request.sessionId);
        }
        statements.push({
          index,
          sql,
          ok: false,
          elapsedMs: Date.now() - statementStartedAt,
          error: session.alive ? details : { ...details, connectionClosed: true },
        });
        break;
      }
    }
  } finally {
    runningQueries.delete(request.requestId);
  }

  if ((canceled || timedOut) && session.cancelDisconnects) {
    sessions.delete(request.sessionId);
  }

  log.info('SQL 脚本执行完成', {
    requestId: request.requestId,
    executed: statements.length,
    total: request.statements.length,
    canceled,
    timedOut,
    elapsedMs: Date.now() - startedAt,
  });

  return {
    ok: true,
    result: {
      statements,
      total: request.statements.length,
      elapsedMs: Date.now() - startedAt,
      canceled,
      timedOut,
    },
  };
}

/**
 * 执行计划脚本：按渲染层分好的语句逐条分析。
 * - 单条普通错误继续下一条（用户要求“都要分析”）；
 * - 取消/超时/连接失效/SHOWPLAN 权限不足则停止；
 * - 不写查询历史，日志不记录 SQL。
 */
export async function executeExplainScript(
  request: ExplainRequest,
): Promise<ExplainResponse> {
  const startedAt = Date.now();
  if (runningQueries.has(request.requestId)) {
    return {
      ok: false,
      error: {
        message: '重复的查询请求 ID。',
        code: 'DUPLICATE_REQUEST',
        ...NOT_RETRYABLE,
      },
    };
  }

  const session = sessions.get(request.sessionId);
  if (!session) {
    return {
      ok: false,
      error: {
        message: '会话未打开，请重新执行或切换标签页。',
        code: 'NOT_CONNECTED',
        ...NOT_RETRYABLE,
      },
    };
  }
  if (!session.alive) {
    sessions.delete(request.sessionId);
    return {
      ok: false,
      error: {
        message: '会话已失效，请重新连接。',
        code: 'NOT_CONNECTED',
        ...NOT_RETRYABLE,
        connectionClosed: true,
      },
    };
  }
  if (!session.explain) {
    return {
      ok: false,
      error: {
        message: '当前连接暂不支持执行计划。',
        code: 'EXPLAIN_UNSUPPORTED',
        ...NOT_RETRYABLE,
      },
    };
  }
  if (request.mode === 'actual' && session.isReadOnly) {
    return { ok: false, error: readOnlyError() };
  }
  if (request.mode === 'actual') {
    if (session.dialect === 'sqlite') {
      return {
        ok: false,
        error: {
          message: 'SQLite 没有实际执行计划。',
          code: 'EXPLAIN_ACTUAL_UNSUPPORTED',
          ...NOT_RETRYABLE,
        },
      };
    }
    const invalidIndex = request.statements.findIndex(
      (sql) => !isActualExplainStatement(sql),
    );
    if (invalidIndex >= 0) {
      return {
        ok: false,
        error: {
          message: `实际执行计划只支持 SELECT（不含 INTO / FOR UPDATE）；第 ${invalidIndex + 1} 条语句不符合。`,
          code: 'EXPLAIN_ACTUAL_UNSUPPORTED',
          ...NOT_RETRYABLE,
        },
      };
    }
  }
  const explain = session.explain.bind(session);

  const entry: RunningQuery = {
    sessionId: request.sessionId,
    session,
    canceled: false,
    timedOut: false,
  };
  runningQueries.set(request.requestId, entry);
  const timeoutMs =
    request.timeoutMs !== undefined ? request.timeoutMs : resolveQueryTimeoutMs();
  const statements: ExplainStatement[] = [];
  let canceled = false;
  let timedOut = false;

  log.debug('开始分析执行计划', {
    requestId: request.requestId,
    sessionId: request.sessionId,
    statementCount: request.statements.length,
    mode: request.mode,
  });

  try {
    for (let index = 0; index < request.statements.length; index += 1) {
      if (entry.canceled) {
        canceled = true;
        break;
      }
      if (!session.alive) break;

      const sql = request.statements[index]!;
      const statementStartedAt = Date.now();
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              entry.timedOut = true;
              log.warn('执行计划分析超时，请求取消', {
                requestId: request.requestId,
                index,
                timeoutMs,
              });
              void session.cancel().catch(() => undefined);
            }, timeoutMs)
          : null;

      try {
        const plan = await explain(sql, { mode: request.mode });
        if (timer) clearTimeout(timer);

        if (entry.canceled) {
          canceled = true;
          statements.push({
            index,
            sql,
            ok: false,
            canceled: true,
            elapsedMs: Date.now() - statementStartedAt,
            error: canceledError(session),
          });
          break;
        }
        if (entry.timedOut) {
          timedOut = true;
          statements.push({
            index,
            sql,
            ok: false,
            timedOut: true,
            elapsedMs: Date.now() - statementStartedAt,
            error: timeoutError(session, timeoutMs),
          });
          break;
        }

        statements.push({
          index,
          sql,
          ok: true,
          plan,
          elapsedMs: plan.elapsedMs,
        });
      } catch (error) {
        if (timer) clearTimeout(timer);

        if (entry.canceled) {
          canceled = true;
          statements.push({
            index,
            sql,
            ok: false,
            canceled: true,
            elapsedMs: Date.now() - statementStartedAt,
            error: canceledError(session),
          });
          break;
        }
        if (entry.timedOut) {
          timedOut = true;
          statements.push({
            index,
            sql,
            ok: false,
            timedOut: true,
            elapsedMs: Date.now() - statementStartedAt,
            error: timeoutError(session, timeoutMs),
          });
          break;
        }

        const details = errorDetails(error);
        const sessionFatal =
          isShowplanPermissionError(error) || !session.alive;
        log.warn('执行计划分析失败', {
          requestId: request.requestId,
          index,
          code: details.code,
          sqlState: details.sqlState,
          errno: details.errno,
          sessionFatal,
        });
        if (!session.alive) {
          sessions.delete(request.sessionId);
        }
        statements.push({
          index,
          sql,
          ok: false,
          elapsedMs: Date.now() - statementStartedAt,
          error: session.alive ? details : { ...details, connectionClosed: true },
        });
        if (sessionFatal) break;
      }
    }
  } finally {
    runningQueries.delete(request.requestId);
  }

  if ((canceled || timedOut) && session.cancelDisconnects) {
    sessions.delete(request.sessionId);
  }

  const succeeded = statements.filter((statement) => statement.ok).length;
  log.info('执行计划分析完成', {
    requestId: request.requestId,
    analyzed: statements.length,
    total: request.statements.length,
    succeeded,
    failed: statements.length - succeeded,
    canceled,
    timedOut,
    elapsedMs: Date.now() - startedAt,
  });

  return {
    ok: true,
    result: {
      statements,
      total: request.statements.length,
      elapsedMs: Date.now() - startedAt,
      canceled,
      timedOut,
    },
  };
}

function scriptStatementRequest(request: QueryScriptRequest, sql: string): QueryRequest {
  return {
    requestId: request.requestId,
    sessionId: request.sessionId,
    sql,
    timeoutMs: request.timeoutMs,
    connectionId: request.connectionId,
    connectionName: request.connectionName,
    dialect: request.dialect,
    database: request.database,
    source: request.source,
  };
}

function canceledError(session: DatabaseSession): QueryError {
  return {
    message: '查询已取消。',
    code: 'QUERY_CANCELED',
    ...NOT_RETRYABLE,
    connectionClosed: session.cancelDisconnects,
  };
}

function timeoutError(session: DatabaseSession, timeoutMs: number): QueryError {
  return {
    message: timeoutMessage(timeoutMs),
    code: 'QUERY_TIMEOUT',
    ...NOT_RETRYABLE,
    connectionClosed: session.cancelDisconnects,
  };
}

function timeoutMessage(timeoutMs: number): string {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return `查询超时（${seconds} 秒），已请求取消。`;
}

function recordTimedOut(
  request: QueryRequest,
  session: DatabaseSession,
  startedAt: number,
  timeoutMs: number,
): void {
  recordHistoryAsync({
    ...historyBase(request, session),
    status: 'failed',
    errorMessage: timeoutMessage(timeoutMs),
    durationMs: Date.now() - startedAt,
    affectedRows: null,
    returnedRows: null,
    executedAt: new Date().toISOString(),
  });
}

function timeoutResponse(
  sessionId: string,
  session: DatabaseSession,
  timeoutMs: number,
): QueryResponse {
  if (session.cancelDisconnects) {
    sessions.delete(sessionId);
  }
  return {
    ok: false,
    error: {
      message: timeoutMessage(timeoutMs),
      code: 'QUERY_TIMEOUT',
      ...NOT_RETRYABLE,
      connectionClosed: session.cancelDisconnects,
    },
  };
}

function recordCanceled(
  request: QueryRequest,
  session: DatabaseSession,
  startedAt: number,
): void {
  recordHistoryAsync({
    ...historyBase(request, session),
    status: 'cancelled',
    errorMessage: '查询已取消。',
    durationMs: Date.now() - startedAt,
    affectedRows: null,
    returnedRows: null,
    executedAt: new Date().toISOString(),
  });
}

function canceledResponse(sessionId: string, session: DatabaseSession): QueryResponse {
  if (session.cancelDisconnects) {
    sessions.delete(sessionId);
  }
  return {
    ok: false,
    error: {
      message: '查询已取消。',
      code: 'QUERY_CANCELED',
      ...NOT_RETRYABLE,
      connectionClosed: session.cancelDisconnects,
    },
  };
}

/**
 * UI 预览后执行的 DDL 也写入查询历史（PRD 4.4.1：source = ddl-preview）。
 * 一次执行合并为一条记录；失败时保留错误摘要，便于历史面板复现。
 */
function recordDdlHistory(
  session: DatabaseSession,
  statements: string[],
  options: DdlExecuteOptions,
  failed: boolean,
  failureMessage: string,
  startedAt: number,
): void {
  recordHistoryAsync({
    sqlText: statements.join(';\n'),
    connectionId: options.connectionId ?? '',
    connectionName: options.connectionName ?? '',
    databaseName: options.database ?? '',
    dialect: session.dialect,
    status: failed ? 'failed' : 'success',
    errorMessage: failed ? failureMessage.slice(0, 500) : null,
    durationMs: Date.now() - startedAt,
    affectedRows: null,
    returnedRows: null,
    source: 'ddl-preview',
    executedAt: new Date().toISOString(),
  });
}

export async function cancelQuery(requestId: string): Promise<boolean> {
  const entry = runningQueries.get(requestId);
  if (!entry || entry.canceled) return false;

  // 必须先标记再取消：SQLite 的 cancel() 会立即 reject 正在执行的查询，
  // 若等 cancel() 返回后再标记，响应会漏掉 connectionClosed。
  entry.canceled = true;

  try {
    await entry.session.cancel();
    log.info('查询取消请求已发送', { requestId });
    return true;
  } catch {
    entry.canceled = false;
    return false;
  }
}

export async function getSchema(
  sessionId: string,
  options: SchemaGetOptions = {},
): Promise<SchemaGetResult> {
  const session = sessions.get(sessionId);
  if (!session) {
    return { ok: false, message: '会话未打开，请重新连接。' };
  }

  if (!session.alive) {
    sessions.delete(sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }

  try {
    return { ok: true, objects: await session.schema(options) };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('加载对象树失败', { sessionId, code: details.code, errno: details.errno });
    return { ok: false, message: details.message };
  }
}

/** 对象搜索沿用查询超时设置；0 表示不自动取消。 */
function resolveSearchTimeoutMs(): number {
  const settings = getAppSettings();
  return settings.ok ? settings.settings.queryTimeoutMs : 30_000;
}

/**
 * 对象搜索：按库遍历、合并、全局排序和截断。
 * 只读元数据，不写查询历史；日志只记录库数量/结果数/耗时，不记录关键字或 SQL。
 */
export async function searchObjects(
  request: ObjectSearchRequest,
  onProgress?: (progress: ObjectSearchProgress) => void,
): Promise<ObjectSearchResult> {
  const startedAt = Date.now();
  const session = sessions.get(request.sessionId);
  if (!session) {
    return { ok: false, message: '会话未打开，请重新连接。' };
  }
  if (!session.alive) {
    sessions.delete(request.sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }
  if (runningObjectSearches.has(request.requestId)) {
    return { ok: false, message: '重复的对象搜索请求 ID。' };
  }

  // 同一会话一次只跑一个搜索；旧搜索在当前库返回后停止，不强行取消底层查询。
  for (const entry of runningObjectSearches.values()) {
    if (entry.sessionId === request.sessionId) entry.canceled = true;
  }

  const query = normalizeObjectSearchQuery(request.query);
  if (query.length < 2) {
    return { ok: false, message: '至少输入 2 个字符。' };
  }

  const types = normalizeObjectSearchTypes(session.dialect, request.types);
  if (types.length === 0) {
    return { ok: false, message: '至少选择一种当前方言支持的对象类型。' };
  }

  const requestedLimit = Number.isFinite(request.limit) ? Number(request.limit) : 200;
  const limit = Math.max(1, Math.min(1000, Math.floor(requestedLimit)));
  const timeoutMs = resolveSearchTimeoutMs();
  const entry: RunningObjectSearch = {
    sessionId: request.sessionId,
    canceled: false,
  };
  runningObjectSearches.set(request.requestId, entry);

  try {
    let databases: DatabaseInfo[];
    try {
      databases = await session.databases();
    } catch (error) {
      const details = errorDetails(error);
      return { ok: false, message: details.message };
    }

    // RESTORING / 镜像 secondary 等库不可跨库查询，搜索必须跳过。
    const accessibleDatabases = databases.filter(isDatabaseAccessible);
    const current =
      request.currentDatabase?.trim() ||
      accessibleDatabases.find((database) => database.current)?.name ||
      '';
    const scoped =
      request.scope === 'current-database'
        ? accessibleDatabases.filter((database) => database.name === current)
        : accessibleDatabases;
    if (scoped.length === 0) {
      return {
        ok: false,
        message:
          request.scope === 'current-database'
            ? '没有可搜索的当前数据库，请先选择数据库或切换到所有可见库。'
            : '当前连接没有可访问的数据库。',
      };
    }

    const ordered = [...scoped].sort((left, right) => {
      if (left.name === current && right.name !== current) return -1;
      if (right.name === current && left.name !== current) return 1;
      return left.name.localeCompare(right.name);
    });
    const filtered = ordered.filter(
      (database) =>
        request.includeSystemObjects === true ||
        database.name === current ||
        !isSystemDatabase(session.dialect, database.name),
    );
    if (filtered.length === 0) {
      return { ok: true, items: [], truncated: false, scannedDatabases: 0, totalDatabases: 0, skippedDatabases: 0, failures: [], canceled: false, elapsedMs: Date.now() - startedAt };
    }

    const totalDatabases = filtered.length;
    const databasesToScan = filtered.slice(0, 100);
    const skippedDatabases = totalDatabases - databasesToScan.length;
    const failures: ObjectSearchFailure[] = [];
    const items: ObjectSearchItem[] = [];
    let truncated = skippedDatabases > 0;
    let scannedDatabases = 0;
    let canceled = false;

    for (const database of databasesToScan) {
      if (entry.canceled) {
        canceled = true;
        break;
      }

      let timedOut = false;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              void session.cancel().catch(() => undefined);
            }, timeoutMs)
          : null;

      try {
        const partial = await session.searchObjects({
          database: database.name,
          query,
          types,
          match: request.match,
          ignoreCase: request.ignoreCase !== false,
          includeSystemObjects: request.includeSystemObjects === true,
          limit,
        });
        if (partial.truncated) truncated = true;
        for (const item of partial.items) {
          const withDatabase = { ...item, database: database.name };
          items.push({
            ...withDatabase,
            qualifiedName: objectSearchQualifiedName(session.dialect, withDatabase),
          });
        }
      } catch (error) {
        const details = errorDetails(error);
        const connectionClosed = !session.alive;
        failures.push({
          database: database.name,
          message: timedOut
            ? `搜索超时（${Math.round(timeoutMs / 1000)} 秒），已跳过该库。`
            : details.message,
          code: timedOut ? 'TIMEOUT' : details.code,
          ...(connectionClosed ? { connectionClosed: true } : {}),
        });
        if (connectionClosed) {
          sessions.delete(request.sessionId);
        }
      } finally {
        if (timer) clearTimeout(timer);
      }

      scannedDatabases += 1;
      onProgress?.({
        requestId: request.requestId,
        database: database.name,
        scannedDatabases,
        totalDatabases: databasesToScan.length,
        matched: items.length,
      });

      if (!session.alive) {
        canceled = entry.canceled;
        break;
      }
    }

    if (entry.canceled) canceled = true;
    items.sort((left, right) =>
      compareObjectSearchItems(query, left, right, request.ignoreCase !== false),
    );
    if (items.length > limit) truncated = true;
    const sliced = items.slice(0, limit);
    const elapsedMs = Date.now() - startedAt;
    log.info('对象搜索完成', {
      dialect: session.dialect,
      scope: request.scope,
      databases: databasesToScan.length,
      items: sliced.length,
      failures: failures.length,
      elapsedMs,
    });

    return {
      ok: true,
      items: sliced,
      truncated,
      scannedDatabases,
      totalDatabases,
      skippedDatabases,
      failures,
      canceled,
      elapsedMs,
    };
  } finally {
    runningObjectSearches.delete(request.requestId);
  }
}

/** 请求停止对象搜索；在当前库查询返回后生效。 */
export function cancelObjectSearch(requestId: string): boolean {
  const entry = runningObjectSearches.get(requestId);
  if (!entry) return false;
  entry.canceled = true;
  return true;
}

export async function listDatabases(sessionId: string): Promise<DatabaseListResult> {
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, message: '会话未打开，请重新连接。' };
  if (!session.alive) {
    sessions.delete(sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }
  try {
    return { ok: true, databases: await session.databases() };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('加载数据库列表失败', { sessionId, code: details.code, errno: details.errno });
    return { ok: false, message: details.message };
  }
}

export async function useDatabase(
  sessionId: string,
  database: string,
): Promise<SchemaUseDatabaseResult> {
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, message: '会话未打开，请重新连接。' };
  if (!session.alive) {
    sessions.delete(sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }
  try {
    await session.useDatabase(database);
    return { ok: true, database };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('切换数据库失败', {
      sessionId,
      database,
      code: details.code,
      errno: details.errno,
    });
    return { ok: false, message: details.message };
  }
}

export async function getTableExtras(
  sessionId: string,
  database: string,
  table: string,
): Promise<TableExtrasResult> {
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, message: '会话未打开，请重新连接。' };
  if (!session.alive) {
    sessions.delete(sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }
  try {
    return { ok: true, extras: await session.tableExtras(database, table) };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('加载表子对象失败', {
      sessionId,
      database,
      table,
      code: details.code,
      errno: details.errno,
    });
    return { ok: false, message: details.message };
  }
}

export async function getTableExtraDdl(
  sessionId: string,
  database: string,
  table: string,
  kind: TableExtraKind,
  name: string,
): Promise<DdlGetResult> {
  const session = sessions.get(sessionId);
  if (!session) {
    return { ok: false, message: '会话未打开，请重新连接。' };
  }

  if (!session.alive) {
    sessions.delete(sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }

  try {
    const ddl = await session.tableExtraDdl(database, table, kind, name);
    log.debug('读取表子对象 DDL', { sessionId, kind, database, table });
    return { ok: true, dialect: session.dialect, ddl };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('读取表子对象 DDL 失败', {
      sessionId,
      kind,
      database,
      table,
      code: details.code,
      errno: details.errno,
    });
    return { ok: false, message: details.message };
  }
}

export async function getDdl(
  sessionId: string,
  name: string,
  kind: DdlObjectKind,
  options: DdlGetOptions = {},
): Promise<DdlGetResult> {
  const session = sessions.get(sessionId);
  if (!session) {
    return { ok: false, message: '会话未打开，请重新连接。' };
  }

  if (!session.alive) {
    sessions.delete(sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }

  try {
    const ddl = await session.getDdl(name, kind, options);
    log.debug('读取对象 DDL', { sessionId, kind, database: options.database });
    return { ok: true, dialect: session.dialect, ddl };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('读取对象 DDL 失败', { sessionId, kind, code: details.code, errno: details.errno });
    return { ok: false, message: details.message };
  }
}

export async function executeDdl(
  sessionId: string,
  statements: string[],
  options: DdlExecuteOptions = {},
): Promise<DdlExecuteResult> {
  const startedAt = Date.now();
  const session = sessions.get(sessionId);

  if (!session) {
    return {
      ok: false,
      message: '会话未打开，请重新连接。',
      results: [],
      elapsedMs: 0,
    };
  }

  if (!session.alive) {
    sessions.delete(sessionId);
    return {
      ok: false,
      message: '会话已失效，请重新连接。',
      results: [],
      elapsedMs: 0,
    };
  }

  if (session.isReadOnly) {
    return {
      ok: false,
      message: '当前为只读连接，不能执行 DDL。',
      results: [],
      elapsedMs: 0,
    };
  }

  const results: DdlStatementResult[] = [];
  let inTransaction = false;
  let failed = false;
  let failureMessage = '';
  const disableForeignKeys =
    session.dialect === 'sqlite' && options.sqliteForeignKeysOff === true;

  if (disableForeignKeys) {
    try {
      await session.query('PRAGMA foreign_keys = OFF');
    } catch {
      // 无法关闭时继续执行；重建语句可能因外键失败并回滚。
    }
  }

  // SQLite 的 DDL 可回滚；MySQL 系 DDL 隐式提交，只逐条执行并汇报。
  if (session.dialect === 'sqlite') {
    try {
      await session.query('BEGIN');
      inTransaction = true;
    } catch {
      inTransaction = false;
    }
  }

  for (let index = 0; index < statements.length; index += 1) {
    const sql = statements[index]?.trim() ?? '';
    try {
      if (!sql) throw new Error('语句为空。');
      const result = await session.query(sql);
      results.push({
        index,
        ok: true,
        message:
          result.statementType === 'change'
            ? `影响 ${result.changes ?? 0} 行`
            : `返回 ${result.rowCount} 行`,
        changes: result.changes,
      });
    } catch (error) {
      const details = errorDetails(error);
      results.push({ index, ok: false, message: details.message, changes: null });
      failed = true;
      failureMessage = details.message;
      if (session.dialect === 'sqlite') break;
    }
  }

  if (inTransaction && !failed && disableForeignKeys) {
    try {
      const check = await session.query('PRAGMA foreign_key_check');
      if (check.rows.length > 0) {
        failed = true;
        failureMessage = `外键检查失败：${check.rows.length} 行存在悬空引用，已回滚。`;
      }
    } catch (error) {
      failed = true;
      failureMessage = `外键检查失败：${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }

  if (inTransaction) {
    try {
      await session.query(failed ? 'ROLLBACK' : 'COMMIT');
    } catch (error) {
      const details = errorDetails(error);
      if (disableForeignKeys) {
        await session.query('PRAGMA foreign_keys = ON').catch(() => undefined);
      }
      const message = `事务结束失败：${details.message}`;
      recordDdlHistory(session, statements, options, true, message, startedAt);
      return {
        ok: false,
        message,
        results,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  if (disableForeignKeys) {
    await session.query('PRAGMA foreign_keys = ON').catch(() => undefined);
  }

  log.info('DDL 执行完成', {
    sessionId,
    statements: statements.length,
    failed,
    dialect: session.dialect,
  });

  const failureText = failureMessage || 'DDL 执行失败。';
  recordDdlHistory(session, statements, options, failed, failureText, startedAt);

  const elapsedMs = Date.now() - startedAt;
  if (failed) {
    return { ok: false, message: failureText, results, elapsedMs };
  }
  return { ok: true, results, elapsedMs };
}

export async function getTableMeta(
  sessionId: string,
  name: string,
  kind: DdlObjectKind,
): Promise<TableMetaResult> {
  const session = sessions.get(sessionId);
  if (!session) {
    return { ok: false, message: '会话未打开，请重新连接。' };
  }

  if (!session.alive) {
    sessions.delete(sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }

  try {
    const meta = await session.getTableMeta(name, kind);
    return { ok: true, meta };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('读取表元数据失败', {
      sessionId,
      kind,
      code: details.code,
      errno: details.errno,
    });
    return { ok: false, message: details.message };
  }
}

export async function getTableDetail(
  sessionId: string,
  name: string,
): Promise<TableDetailResult> {
  const session = sessions.get(sessionId);
  if (!session) {
    return { ok: false, message: '会话未打开，请重新连接。' };
  }
  if (!session.alive) {
    sessions.delete(sessionId);
    return { ok: false, message: '会话已失效，请重新连接。' };
  }

  try {
    return { ok: true, detail: await session.getTableDetail(name) };
  } catch (error) {
    const details = errorDetails(error);
    log.warn('读取表结构详情失败', { sessionId, code: details.code });
    return { ok: false, message: details.message };
  }
}

/** 表格编辑在一个事务内提交；任一行乐观锁失败则整体回滚。 */
export async function applyTableEdits(request: TableApplyRequest): Promise<TableApplyResult> {
  const startedAt = Date.now();
  const session = sessions.get(request.sessionId);

  const failed = (message: string, applied = 0, conflict = false): TableApplyResult => ({
    ok: false,
    message,
    conflict,
    applied,
    elapsedMs: Date.now() - startedAt,
  });

  if (!session) return failed('会话未打开，请重新连接。');
  if (!session.alive) {
    sessions.delete(request.sessionId);
    return failed('会话已失效，请重新连接。');
  }
  if (session.isReadOnly) return failed('当前为只读会话，无法提交修改。');
  if (request.edits.length === 0) return failed('没有待提交的修改。');

  let statements;
  let edits = request.edits;
  let skipped = 0;
  let identityInsertNeeded = false;
  try {
    const meta = await session.getTableMeta(request.table, 'table');
    // 无主键表默认只读；高风险开关只允许 INSERT，UPDATE/DELETE 无法安全定位行。
    const insertOnly =
      request.allowNoPrimaryKeyInsert === true &&
      meta.reasonCode === 'no-primary-key' &&
      request.edits.every((edit) => edit.kind === 'insert');

    if (!meta.editable && !insertOnly) {
      return failed(meta.reason ?? '该表不可编辑。');
    }
    const identityColumn = meta.columns.find((column) => column.autoIncrement);
    identityInsertNeeded =
      request.allowIdentityInsert === true &&
      session.dialect === 'mssql' &&
      identityColumn !== undefined &&
      request.edits.some(
        (edit) =>
          edit.kind === 'insert' &&
          edit.values !== undefined &&
          identityColumn.name in edit.values,
      );
    statements = buildTableEditStatements(session.dialect, request.table, meta, request.edits, {
      allowPrimaryKeyChange: request.allowPrimaryKeyChange === true,
      allowIdentityInsert: request.allowIdentityInsert === true,
    });

    // 冲突预检：用同样的乐观锁条件确认目标行仍然存在；跳过模式只剔除冲突项。
    const conflicted = new Set<number>();
    for (let index = 0; index < edits.length; index += 1) {
      const check = buildConflictCheckStatement(
        session.dialect,
        request.table,
        meta,
        edits[index]!,
      );
      if (!check) continue;
      const found = await session.query(check.sql, check.params);
      if (found.rows.length === 0) conflicted.add(index);
    }
    if (conflicted.size > 0) {
      if (request.skipConflicts !== true) {
        return failed(
          `冲突预检发现 ${conflicted.size} 行已被其他会话修改或删除；未提交任何修改。`,
          0,
          true,
        );
      }
      skipped = conflicted.size;
      statements = statements.filter((_statement, index) => !conflicted.has(index));
      edits = edits.filter((_edit, index) => !conflicted.has(index));
    }
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }

  if (statements.length === 0) {
    return { ok: true, applied: 0, skipped, elapsedMs: Date.now() - startedAt };
  }

  const beginSql =
    session.dialect === 'sqlite'
      ? 'BEGIN'
      : session.dialect === 'mssql'
        ? 'BEGIN TRANSACTION'
        : 'START TRANSACTION';
  const beginTransaction = async () => {
    if (session.beginTransaction) return session.beginTransaction();
    await session.query(beginSql);
  };
  const commitTransaction = async () => {
    if (session.commitTransaction) return session.commitTransaction();
    await session.query('COMMIT');
  };
  const rollbackTransaction = async () => {
    if (session.rollbackTransaction) return session.rollbackTransaction();
    await session.query('ROLLBACK');
  };

  try {
    await beginTransaction();
  } catch (error) {
    // MSSQL 用 execSql 发 BEGIN 失败时，服务器端的事务可能已经打开，尽量回滚掉。
    await rollbackTransaction().catch(() => undefined);
    return failed(
      `无法开启事务：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let applied = 0;
  let conflict = false;
  let identityInsertOn = false;
  const identityTable = quoteIdent('mssql', request.table);

  try {
    if (identityInsertNeeded) {
      await session.query(`SET IDENTITY_INSERT ${identityTable} ON`);
      identityInsertOn = true;
    }

    for (let index = 0; index < statements.length; index += 1) {
      const statement = statements[index]!;
      const edit = edits[index]!;
      const result = await session.query(statement.sql, statement.params);

      // UPDATE/DELETE 影响 0 行说明目标行已变化（或已删除）；
      // 跳过模式继续提交其他行，否则整体回滚。
      if (edit.kind !== 'insert' && (result.changes ?? 0) === 0) {
        if (request.skipConflicts === true) {
          skipped += 1;
          continue;
        }
        conflict = true;
        throw new Error(
          `第 ${index + 1} 项修改未命中任何行：数据可能已被其他会话修改或删除。`,
        );
      }
      applied += 1;
    }

    if (identityInsertOn) {
      await session.query(`SET IDENTITY_INSERT ${identityTable} OFF`);
      identityInsertOn = false;
    }
    await commitTransaction();
  } catch (error) {
    // SET IDENTITY_INSERT 是会话级状态，回滚事务不会自动关闭，必须显式复位。
    if (identityInsertOn) {
      await session.query(`SET IDENTITY_INSERT ${identityTable} OFF`).catch(() => undefined);
    }
    await rollbackTransaction().catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    log.warn('表格编辑回滚', {
      sessionId: request.sessionId,
      applied,
      conflict,
      message,
    });
    return failed(message, applied, conflict);
  }

  const elapsedMs = Date.now() - startedAt;
  log.info('表格编辑已提交', {
    sessionId: request.sessionId,
    edits: edits.length,
    elapsedMs,
  });

  recordHistoryAsync({
    sqlText: statements.map((statement) => statement.sql).join(';\n'),
    connectionId: request.connectionId ?? request.sessionId,
    connectionName: request.connectionName ?? '',
    databaseName: request.database ?? '',
    dialect: session.dialect,
    source: 'grid-edit',
    status: 'success',
    errorMessage: null,
    durationMs: elapsedMs,
    affectedRows: applied,
    returnedRows: null,
    executedAt: new Date().toISOString(),
  });

  return { ok: true, applied, skipped: skipped > 0 ? skipped : undefined, elapsedMs };
}

export function getMssqlSession(sessionId: string): MssqlSession | null {
  const session = sessions.get(sessionId);
  return session instanceof MssqlSession ? session : null;
}

/** 流式导出等只读路径按 id 取当前会话；仍需调用方校验 alive。 */
export function getSession(sessionId: string): DatabaseSession | null {
  return sessions.get(sessionId) ?? null;
}

export async function closeSession(sessionId: string): Promise<void> {
  const session = sessions.get(sessionId);
  if (!session) return;

  sessions.delete(sessionId);
  await session.close().catch(() => undefined);
  log.debug('会话已关闭', { sessionId });
}

export async function closeAllSessions(): Promise<void> {
  const ids = [...sessions.keys()];
  await Promise.all(ids.map((id) => closeSession(id)));
}
