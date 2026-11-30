import type { DatabaseType } from '../ipc-contract';
import { quoteIdent } from './identifiers.ts';

/** 对象树表节点下的三个子对象文件夹。 */
export type TableExtraFolder = 'constraints' | 'triggers' | 'indexes';

/** MySQL / SQLite 的 quoteIdent 不拆点号，这里按段引用。 */
function qualifiedIdentifier(dialect: DatabaseType, name: string): string {
  return name
    .split('.')
    .map((part) => quoteIdent(dialect, part.trim()))
    .filter(Boolean)
    .join('.');
}

/** 把 `db.schema.table` / `schema.table` 归一成可执行的目标名。 */
function targetName(dialect: DatabaseType, database: string, table: string): string {
  const trimmedTable = table.trim();
  if (dialect === 'sqlite') return quoteIdent(dialect, trimmedTable);
  const trimmedDatabase = database.trim();
  return trimmedDatabase
    ? qualifiedIdentifier(dialect, `${trimmedDatabase}.${trimmedTable}`)
    : qualifiedIdentifier(dialect, trimmedTable);
}

/** 片段名只保留字母数字下划线，避免默认名称里出现点号/空格。 */
function baseName(table: string): string {
  const name = table.split('.').pop() ?? table;
  return (
    name
      .replace(/[^\w]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase() || 'table'
  );
}

function constraintTemplate(dialect: DatabaseType, database: string, table: string): string {
  const target = targetName(dialect, database, table);
  const base = baseName(table);
  if (dialect === 'sqlite') {
    const quoted = quoteIdent(dialect, table);
    const newTable = quoteIdent(dialect, `${base}__new`);
    return [
      '-- SQLite 不支持 ALTER TABLE ADD CONSTRAINT，需要在重建表时加入约束。',
      '-- 执行前请备份；把下面的列定义/列清单替换成原表内容。',
      `CREATE TABLE ${newTable} (`,
      '  id INTEGER PRIMARY KEY,',
      '  name TEXT,',
      `  CONSTRAINT ${quoteIdent(dialect, `ck_${base}`)} CHECK (/* 条件，例如 age >= 0 */)`,
      ');',
      `INSERT INTO ${newTable} (id, name) SELECT id, name FROM ${quoted};`,
      `DROP TABLE ${quoted};`,
      `ALTER TABLE ${newTable} RENAME TO ${quoted};`,
    ].join('\n');
  }

  const check = quoteIdent(dialect, `ck_${base}`);
  const unique = quoteIdent(dialect, `uq_${base}`);
  const foreign = quoteIdent(dialect, `fk_${base}`);
  const reference =
    dialect === 'mssql'
      ? quoteIdent(dialect, 'dbo.ref_table')
      : quoteIdent(dialect, 'ref_table');
  return [
    '-- 新建约束：保留需要的一种写法，修改名称、列与条件后执行。',
    `ALTER TABLE ${target}`,
    `  ADD CONSTRAINT ${check} CHECK (/* 条件，例如 age >= 0 */);`,
    '-- 唯一约束：',
    `-- ALTER TABLE ${target} ADD CONSTRAINT ${unique} UNIQUE (${quoteIdent(dialect, 'column')});`,
    '-- 外键：',
    `-- ALTER TABLE ${target} ADD CONSTRAINT ${foreign} FOREIGN KEY (${quoteIdent(
      dialect,
      'column',
    )}) REFERENCES ${reference} (${quoteIdent(dialect, 'id')});`,
  ].join('\n');
}

function triggerTemplate(dialect: DatabaseType, database: string, table: string): string {
  const target = targetName(dialect, database, table);
  const trigger = quoteIdent(dialect, `trg_${baseName(table)}_after_insert`);
  if (dialect === 'sqlite') {
    return [
      `CREATE TRIGGER ${trigger}`,
      `AFTER INSERT ON ${target}`,
      'BEGIN',
      '  -- 在这里编写触发器逻辑',
      'END;',
    ].join('\n');
  }
  if (dialect === 'mssql') {
    // SQL Server 的 CREATE TRIGGER ... ON 只接受 [schema.]table，数据库名非法；
    // 查询标签已经切到目标库，这里只保留 schema 限定。
    return [
      `CREATE TRIGGER ${trigger}`,
      `ON ${qualifiedIdentifier(dialect, table)}`,
      'AFTER INSERT',
      'AS',
      'BEGIN',
      '  SET NOCOUNT ON;',
      '  -- 在这里编写触发器逻辑',
      'END;',
    ].join('\n');
  }
  return [
    'DELIMITER $$',
    `CREATE TRIGGER ${trigger}`,
    `AFTER INSERT ON ${target}`,
    'FOR EACH ROW',
    'BEGIN',
    '  -- 在这里编写触发器逻辑',
    'END$$',
    'DELIMITER ;',
  ].join('\n');
}

function indexTemplate(dialect: DatabaseType, database: string, table: string): string {
  const target = targetName(dialect, database, table);
  const index = quoteIdent(dialect, `idx_${baseName(table)}_column`);
  const column = quoteIdent(dialect, 'column');
  return [
    '-- 修改索引名与列后执行；唯一索引写成 CREATE UNIQUE INDEX。',
    `CREATE INDEX ${index} ON ${target} (${column});`,
  ].join('\n');
}

/** 对象树「新建约束/触发器/索引」打开的查询模板；只生成文本，不执行。 */
export function buildNewTableExtraSql(
  dialect: DatabaseType,
  database: string,
  table: string,
  folder: TableExtraFolder,
): string {
  switch (folder) {
    case 'constraints':
      return constraintTemplate(dialect, database, table);
    case 'triggers':
      return triggerTemplate(dialect, database, table);
    case 'indexes':
    default:
      return indexTemplate(dialect, database, table);
  }
}
