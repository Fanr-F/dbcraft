/**
 * 表子对象（约束/触发器/索引）新建模板与 MySQL 系 DDL 拼装的纯逻辑测试。
 *
 * 运行：npm run test:table-extras
 */
import { buildNewTableExtraSql } from '../src/shared/dialect/table-extra-templates.ts';
import { mysqlTableExtraDdl } from '../src/main/services/mysql/table-extra-ddl.ts';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function expectIncludes(sql, expected) {
  assert(sql.includes(expected), `missing ${JSON.stringify(expected)} in:\n${sql}`);
}

// 新建模板：只打开查询、不执行，所以至少要包含目标对象与占位符。
const sqliteConstraint = buildNewTableExtraSql(
  'sqlite',
  'main',
  'demo_users',
  'constraints',
);
expectIncludes(sqliteConstraint, 'SQLite 不支持 ALTER TABLE ADD CONSTRAINT');
expectIncludes(sqliteConstraint, 'DROP TABLE "demo_users"');
expectIncludes(sqliteConstraint, 'CONSTRAINT "ck_demo_users" CHECK');

const mssqlConstraint = buildNewTableExtraSql('mssql', 'demo', 'dbo.demo_users', 'constraints');
expectIncludes(mssqlConstraint, 'ALTER TABLE [demo].[dbo].[demo_users]');
expectIncludes(mssqlConstraint, 'ADD CONSTRAINT [ck_demo_users] CHECK');

const mysqlConstraint = buildNewTableExtraSql('mysql', 'demo', 'demo_users', 'constraints');
expectIncludes(mysqlConstraint, 'ALTER TABLE `demo`.`demo_users`');
expectIncludes(mysqlConstraint, '`ck_demo_users` CHECK');

const sqliteTrigger = buildNewTableExtraSql('sqlite', 'main', 'demo_users', 'triggers');
expectIncludes(sqliteTrigger, 'CREATE TRIGGER "trg_demo_users_after_insert"');
expectIncludes(sqliteTrigger, 'AFTER INSERT ON "demo_users"');

const mssqlTrigger = buildNewTableExtraSql('mssql', 'demo', 'dbo.demo_users', 'triggers');
// CREATE TRIGGER 的 ON 不接受 database.schema.table（SQL Server 最大 2 段前缀）。
expectIncludes(mssqlTrigger, 'ON [dbo].[demo_users]');
assert(!mssqlTrigger.includes('[demo].[dbo].[demo_users]'), 'mssql trigger must not use database prefix');
expectIncludes(mssqlTrigger, 'SET NOCOUNT ON;');

const mysqlTrigger = buildNewTableExtraSql('mariadb', 'demo', 'demo_users', 'triggers');
expectIncludes(mysqlTrigger, 'DELIMITER $$');
expectIncludes(mysqlTrigger, 'AFTER INSERT ON `demo`.`demo_users`');
expectIncludes(mysqlTrigger, 'FOR EACH ROW');

const sqliteIndex = buildNewTableExtraSql('sqlite', 'main', 'demo_users', 'indexes');
assert(
  sqliteIndex.includes(
    'CREATE INDEX "idx_demo_users_column" ON "demo_users" ("column");',
  ),
  `unexpected sqlite index template:\n${sqliteIndex}`,
);
const mssqlIndex = buildNewTableExtraSql('mssql', 'demo', 'dbo.demo_users', 'indexes');
expectIncludes(mssqlIndex, 'CREATE INDEX [idx_demo_users_column] ON [demo].[dbo].[demo_users]');

// MySQL 系「查看 SQL」：用假 runner 验证元数据 → SQL 的拼装。
const calls = [];
const runner = async (sql, params = []) => {
  calls.push({ sql, params });
  if (sql.includes('SHOW CREATE TRIGGER')) {
    return [['trg', '', 'CREATE TRIGGER `audit` AFTER INSERT ON `demo`.`users` FOR EACH ROW BEGIN SELECT 1; END']];
  }
  if (sql.includes('information_schema.TABLE_CONSTRAINTS')) {
    return params[2] === 'uq_users_email' ? [['UNIQUE']] : [[]];
  }
  if (sql.includes('information_schema.KEY_COLUMN_USAGE')) {
    return [['email']];
  }
  if (sql.includes('information_schema.STATISTICS')) {
    return [['email', null, 'A', params[2] === 'idx_users_email' ? 1 : 0, 'BTREE']];
  }
  return [];
};

const uniqueConstraint = await mysqlTableExtraDdl(
  runner,
  'mysql',
  'demo',
  'users',
  'constraint',
  'uq_users_email',
);
assert(
  uniqueConstraint ===
    'ALTER TABLE `demo`.`users` ADD CONSTRAINT `uq_users_email` UNIQUE (`email`);',
  `unexpected unique constraint SQL:\n${uniqueConstraint}`,
);

const index = await mysqlTableExtraDdl(
  runner,
  'mysql',
  'demo',
  'users',
  'index',
  'idx_users_email',
);
assert(
  index === 'CREATE INDEX `idx_users_email` ON `demo`.`users` (`email`);',
  `unexpected index SQL:\n${index}`,
);

const trigger = await mysqlTableExtraDdl(
  runner,
  'mysql',
  'demo',
  'users',
  'trigger',
  'audit',
);
expectIncludes(trigger, 'DELIMITER $$');
expectIncludes(trigger, 'CREATE TRIGGER `audit`');
expectIncludes(trigger, 'BEGIN SELECT 1; END');
assert(!trigger.endsWith('END;'), 'trigger body semicolon should be stripped before $$');

// PRIMARY KEY 走 ALTER TABLE ... ADD PRIMARY KEY，不能生成 CREATE INDEX。
const primaryRunner = async (sql) => {
  if (sql.includes('information_schema.TABLE_CONSTRAINTS')) return [['PRIMARY KEY']];
  if (sql.includes('information_schema.STATISTICS')) {
    return [['id', null, 'A', 0, 'BTREE']];
  }
  if (sql.includes('information_schema.KEY_COLUMN_USAGE')) return [['id']];
  return [];
};
const primary = await mysqlTableExtraDdl(
  primaryRunner,
  'mariadb',
  'demo',
  'users',
  'index',
  'PRIMARY',
);
assert(
  primary === 'ALTER TABLE `demo`.`users` ADD PRIMARY KEY (`id`);',
  `unexpected primary index SQL:\n${primary}`,
);

// CHECK 约束：8.0+ / MariaDB 走 CHECK_CONSTRAINTS；缺失时回退 SHOW CREATE TABLE。
const checkRunner = async (sql) => {
  if (sql.includes('information_schema.TABLE_CONSTRAINTS')) return [['CHECK']];
  if (sql.includes('information_schema.CHECK_CONSTRAINTS')) {
    return [['`age` >= 0']];
  }
  return [];
};
const check = await mysqlTableExtraDdl(
  checkRunner,
  'mysql',
  'demo',
  'users',
  'constraint',
  'ck_users_age',
);
assert(
  check === 'ALTER TABLE `demo`.`users` ADD CONSTRAINT `ck_users_age` CHECK (`age` >= 0);',
  `unexpected check constraint SQL:\n${check}`,
);

// MariaDB 的 CHECK 名称只在表内唯一，查询必须带 TABLE_NAME。
const mariaCheck = await mysqlTableExtraDdl(
  async (sql) => {
    if (sql.includes('information_schema.TABLE_CONSTRAINTS')) return [['CHECK']];
    if (sql.includes('information_schema.CHECK_CONSTRAINTS')) {
      assert(sql.includes('TABLE_NAME = ?'), 'mariadb check query should filter table');
      return [['`age` >= 0']];
    }
    return [];
  },
  'mariadb',
  'demo',
  'users',
  'constraint',
  'ck_users_age',
);
assert(
  mariaCheck === 'ALTER TABLE `demo`.`users` ADD CONSTRAINT `ck_users_age` CHECK (`age` >= 0);',
  `unexpected mariadb check SQL:\n${mariaCheck}`,
);

// 外键：列/引用表/引用列与 ON DELETE / ON UPDATE。
const foreignKey = await mysqlTableExtraDdl(
  async (sql) => {
    if (sql.includes('information_schema.TABLE_CONSTRAINTS')) return [['FOREIGN KEY']];
    if (sql.includes('information_schema.KEY_COLUMN_USAGE')) {
      return [['user_id', 'demo', 'users', 'id', 'CASCADE', 'NO ACTION']];
    }
    return [];
  },
  'mysql',
  'demo',
  'orders',
  'constraint',
  'fk_orders_user',
);
assert(
  foreignKey ===
    'ALTER TABLE `demo`.`orders` ADD CONSTRAINT `fk_orders_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE;',
  `unexpected foreign key SQL:\n${foreignKey}`,
);

console.log('[test:table-extras] passed');
