import type {
  DatabaseType,
  QueryCell,
  TableExtraKind,
} from '../../../shared/ipc-contract';
import { quoteIdent } from '../../../shared/dialect/identifiers.ts';

/** 执行只读元数据查询并返回二维数组；MySQL 与 MariaDB 的驱动包装成同一形状。 */
export type ExtraQueryRunner = (
  sql: string,
  params?: QueryCell[],
) => Promise<QueryCell[][]>;

function text(value: QueryCell | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

function withSemicolon(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '');
}

function qualifiedIdentifier(dialect: DatabaseType, name: string): string {
  return name
    .split('.')
    .map((part) => quoteIdent(dialect, part.trim()))
    .filter(Boolean)
    .join('.');
}

function qualified(dialect: DatabaseType, database: string, table: string): string {
  return qualifiedIdentifier(dialect, `${database}.${table}`);
}

function columnList(
  dialect: DatabaseType,
  rows: QueryCell[][],
): string[] {
  return rows
    .map((row) => text(row[0]))
    .filter((column) => column.length > 0)
    .map((column) => quoteIdent(dialect, column));
}

async function createTableDefinition(
  run: ExtraQueryRunner,
  dialect: DatabaseType,
  target: string,
  name: string,
): Promise<string> {
  const rows = await run(`SHOW CREATE TABLE ${target}`);
  const ddl = text(rows[0]?.[1]);
  const marker = `CONSTRAINT ${quoteIdent(dialect, name)}`;
  const line = ddl
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith(marker) || item.includes(` ${marker}`));
  if (!line) {
    throw new Error(`未找到约束「${name}」的创建 SQL。`);
  }
  return `ALTER TABLE ${target}\n  ADD ${line.replace(/,$/, '')};`;
}

async function constraintDdl(
  run: ExtraQueryRunner,
  dialect: DatabaseType,
  database: string,
  table: string,
  name: string,
): Promise<string> {
  const target = qualified(dialect, database, table);
  const typeRows = await run(
    `SELECT CONSTRAINT_TYPE FROM information_schema.TABLE_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?`,
    [database, table, name],
  );
  const type = text(typeRows[0]?.[0]).toUpperCase();
  const quotedName = quoteIdent(dialect, name);

  if (type === 'PRIMARY KEY') {
    const columns = await run(
      `SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
       WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [database, table, name],
    );
    const list = columnList(dialect, columns);
    if (list.length === 0) throw new Error(`未找到主键「${name}」的列。`);
    return `ALTER TABLE ${target} ADD PRIMARY KEY (${list.join(', ')});`;
  }

  if (type === 'UNIQUE') {
    const columns = await run(
      `SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
       WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [database, table, name],
    );
    const list = columnList(dialect, columns);
    if (list.length === 0) throw new Error(`未找到唯一约束「${name}」的列。`);
    return `ALTER TABLE ${target} ADD CONSTRAINT ${quotedName} UNIQUE (${list.join(', ')});`;
  }

  if (type === 'FOREIGN KEY') {
    const rows = await run(
      `SELECT k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME,
              k.REFERENCED_COLUMN_NAME, r.DELETE_RULE, r.UPDATE_RULE
       FROM information_schema.KEY_COLUMN_USAGE k
       LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
        AND r.TABLE_NAME = k.TABLE_NAME
        AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
       WHERE k.CONSTRAINT_SCHEMA = ? AND k.TABLE_NAME = ? AND k.CONSTRAINT_NAME = ?
       ORDER BY k.ORDINAL_POSITION`,
      [database, table, name],
    );
    if (rows.length === 0) throw new Error(`未找到外键「${name}」。`);
    const columns = rows.map((row) => quoteIdent(dialect, text(row[0])));
    const referencedSchema = text(rows[0]?.[1]) || database;
    const referencedTable = text(rows[0]?.[2]);
    const referencedColumns = rows.map((row) => quoteIdent(dialect, text(row[3])));
    const referenced = qualifiedIdentifier(
      dialect,
      referencedSchema && referencedSchema !== database
        ? `${referencedSchema}.${referencedTable}`
        : referencedTable,
    );
    const rules: string[] = [];
    const deleteRule = text(rows[0]?.[4]).toUpperCase();
    const updateRule = text(rows[0]?.[5]).toUpperCase();
    if (deleteRule && !['NO ACTION', 'RESTRICT'].includes(deleteRule)) {
      rules.push(`ON DELETE ${deleteRule}`);
    }
    if (updateRule && !['NO ACTION', 'RESTRICT'].includes(updateRule)) {
      rules.push(`ON UPDATE ${updateRule}`);
    }
    return `ALTER TABLE ${target} ADD CONSTRAINT ${quotedName} FOREIGN KEY (${columns.join(
      ', ',
    )}) REFERENCES ${referenced} (${referencedColumns.join(', ')})${rules
      .map((rule) => ` ${rule}`)
      .join('')};`;
  }

  if (type === 'CHECK') {
    try {
      // MariaDB 的 CHECK 名称只在表内唯一，必须带 TABLE_NAME；MySQL 8 没有该列。
      const rows =
        dialect === 'mariadb'
          ? await run(
              `SELECT CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS
               WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?`,
              [database, table, name],
            )
          : await run(
              `SELECT CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS
               WHERE CONSTRAINT_SCHEMA = ? AND CONSTRAINT_NAME = ?`,
              [database, name],
            );
      const clause = text(rows[0]?.[0]).trim();
      if (clause) {
        return `ALTER TABLE ${target} ADD CONSTRAINT ${quotedName} CHECK (${clause});`;
      }
    } catch {
      // MySQL 5.7 / 旧 MariaDB 没有 CHECK_CONSTRAINTS，退回 SHOW CREATE TABLE。
    }
  }

  return createTableDefinition(run, dialect, target, name);
}

async function triggerDdl(
  run: ExtraQueryRunner,
  dialect: DatabaseType,
  database: string,
  table: string,
  name: string,
): Promise<string> {
  const target = qualified(dialect, database, table);
  try {
    const rows = await run(
      `SHOW CREATE TRIGGER ${qualifiedIdentifier(dialect, `${database}.${name}`)}`,
    );
    const ddl = text(rows[0]?.[2]).trim();
    if (ddl) {
      return [
        'DELIMITER $$',
        withSemicolon(ddl),
        '$$',
        'DELIMITER ;',
      ].join('\n');
    }
  } catch {
    // 权限不足/旧版本不支持 SHOW CREATE TRIGGER 时用 information_schema 拼装。
  }

  const rows = await run(
    `SELECT ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT
     FROM information_schema.TRIGGERS
     WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ? AND EVENT_OBJECT_TABLE = ?`,
    [database, name, table],
  );
  if (rows.length === 0) throw new Error(`未找到触发器「${name}」。`);
  const timing = text(rows[0]?.[0]);
  const event = text(rows[0]?.[1]);
  const statement = text(rows[0]?.[2]);
  return [
    'DELIMITER $$',
    `CREATE TRIGGER ${quoteIdent(dialect, name)}`,
    `${timing} ${event} ON ${target}`,
    'FOR EACH ROW',
    statement,
    '$$',
    'DELIMITER ;',
  ].join('\n');
}

async function indexDdl(
  run: ExtraQueryRunner,
  dialect: DatabaseType,
  database: string,
  table: string,
  name: string,
): Promise<string> {
  const target = qualified(dialect, database, table);
  const rows = await run(
    `SELECT COLUMN_NAME, SUB_PART, COLLATION, NON_UNIQUE, INDEX_TYPE
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?
     ORDER BY SEQ_IN_INDEX`,
    [database, table, name],
  );
  if (rows.length === 0) {
    return createTableDefinition(run, dialect, target, name);
  }

  const parts = rows.map((row) => {
    const column = text(row[0]);
    if (!column) return '';
    const prefix = text(row[1]);
    const descending = text(row[2]).toUpperCase() === 'D';
    const rendered = prefix
      ? `${quoteIdent(dialect, column)}(${prefix})`
      : quoteIdent(dialect, column);
    return descending ? `${rendered} DESC` : rendered;
  }).filter(Boolean);
  if (parts.length === 0) {
    return createTableDefinition(run, dialect, target, name);
  }

  const constraintRows = await run(
    `SELECT CONSTRAINT_TYPE FROM information_schema.TABLE_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?`,
    [database, table, name],
  );
  const constraintType = text(constraintRows[0]?.[0]).toUpperCase();
  const quotedName = quoteIdent(dialect, name);
  if (constraintType === 'PRIMARY KEY' || name.toUpperCase() === 'PRIMARY') {
    return `ALTER TABLE ${target} ADD PRIMARY KEY (${parts.join(', ')});`;
  }
  if (constraintType === 'UNIQUE') {
    return `ALTER TABLE ${target} ADD CONSTRAINT ${quotedName} UNIQUE (${parts.join(', ')});`;
  }

  const indexType = text(rows[0]?.[4]).toUpperCase();
  const unique = Number(rows[0]?.[3] ?? 1) === 0;
  const keyword =
    indexType === 'FULLTEXT'
      ? 'FULLTEXT '
      : indexType === 'SPATIAL'
        ? 'SPATIAL '
        : unique
          ? 'UNIQUE '
          : '';
  const using = indexType === 'HASH' ? ' USING HASH' : '';
  return `CREATE ${keyword}INDEX ${quotedName} ON ${target} (${parts.join(
    ', ',
  )})${using};`;
}

/**
 * MySQL / Percona / MariaDB 共用的表子对象创建 SQL。
 * `run` 只允许执行这里的只读元数据查询。
 */
export async function mysqlTableExtraDdl(
  run: ExtraQueryRunner,
  dialect: DatabaseType,
  database: string,
  table: string,
  kind: TableExtraKind,
  name: string,
): Promise<string> {
  if (!database.trim()) throw new Error('数据库名不能为空。');
  if (kind === 'trigger') {
    return triggerDdl(run, dialect, database, table, name);
  }
  if (kind === 'index') {
    return indexDdl(run, dialect, database, table, name);
  }
  return constraintDdl(run, dialect, database, table, name);
}
