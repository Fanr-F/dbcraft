/**
 * 数据库导出纯逻辑测试：结构脚本、限定表名、文件名清理。
 *
 * 运行：npm run test:database-export
 */
import {
  buildDatabaseStructureScript,
  buildTableSelectSql,
  ensureStatementTerminator,
  safeFileBase,
  tableReferenceName,
} from '../src/shared/export/database.ts';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

assert(
  buildTableSelectSql('mysql', 'shop', 'orders') ===
    'SELECT * FROM `shop`.`orders`;',
  'MySQL 表名应按库限定',
);
assert(
  buildTableSelectSql('mssql', 'fanr', 'dbo.orders') ===
    'SELECT * FROM [fanr].[dbo].[orders];',
  'MSSQL 表名应按库 + schema 限定',
);
assert(
  buildTableSelectSql('sqlite', 'main', 'orders') ===
    'SELECT * FROM "orders";',
  'SQLite main 不应限定',
);
assert(
  buildTableSelectSql('sqlite', 'archive', 'orders') ===
    'SELECT * FROM "archive"."orders";',
  'SQLite ATTACH 库应限定',
);
assert(
  buildTableSelectSql('sqlite', undefined, 'orders') ===
    'SELECT * FROM "orders";',
  '未提供库时不应限定',
);
assert(
  buildTableSelectSql('mysql', '  ', 'orders') === 'SELECT * FROM `orders`;',
  '空库名不应生成限定符',
);

// MSSQL schema() 对 dbo 返回短名；导出时必须补回 dbo，否则两段名缺 schema。
assert(
  tableReferenceName('mssql', { name: 'aaa_rename', schema: 'dbo' }) ===
    'dbo.aaa_rename',
  'MSSQL dbo 短名应补回 schema',
);
assert(
  tableReferenceName('mssql', { name: 'sales.orders', schema: 'sales' }) ===
    'sales.orders',
  'MSSQL 已限定名不应重复拼 schema',
);
assert(
  tableReferenceName('mysql', { name: 'orders', schema: 'shop' }) === 'orders',
  '非 MSSQL 不应使用 schema 属性',
);
assert(
  buildTableSelectSql(
    'mssql',
    'fanr',
    tableReferenceName('mssql', { name: 'aaa_rename', schema: 'dbo' }),
  ) === 'SELECT * FROM [fanr].[dbo].[aaa_rename];',
  'MSSQL dbo 表应生成 [库].[dbo].[表]',
);

assert(ensureStatementTerminator('SELECT 1') === 'SELECT 1;', '缺少分号时应补分号');
assert(
  ensureStatementTerminator('SELECT 1;  ') === 'SELECT 1;',
  '已有分号不应重复添加',
);
assert(ensureStatementTerminator('   ') === '', '空 DDL 应返回空字符串');

const script = buildDatabaseStructureScript({
  connectionName: 'local',
  database: 'shop',
  generatedAt: '2026-12-08T00:00:00.000Z',
  sections: [
    { kind: 'table', name: 'orders', ddl: 'CREATE TABLE `orders` (id INT);' },
    { kind: 'view', name: 'v_orders', ddl: 'CREATE VIEW `v_orders` AS SELECT 1' },
  ],
  failures: [{ name: 'broken', message: '权限不足' }],
});
assert(script.includes('-- 数据库：shop'), '结构脚本缺少数据库头');
assert(script.includes('-- table orders\nCREATE TABLE `orders` (id INT);'), '表 DDL 段落错误');
assert(script.includes('-- view v_orders\nCREATE VIEW `v_orders` AS SELECT 1;'), '视图 DDL 未补分号');
assert(script.includes('-- 无法生成 broken 的 DDL：权限不足'), '失败注释缺失');
assert(script.endsWith('\n'), '结构脚本应以换行结束');

const combinedScript = buildDatabaseStructureScript({
  connectionName: 'local',
  database: 'shop',
  generatedAt: '2026-12-08T00:00:00.000Z',
  title: 'DBCraft 数据库结构与数据导出',
  note: '结构在前、数据在后。',
  sections: [{ kind: 'table', name: 'orders', ddl: 'CREATE TABLE `orders` (id INT)' }],
});
assert(
  combinedScript.startsWith('-- DBCraft 数据库结构与数据导出'),
  '合并导出标题未生效',
);
assert(combinedScript.includes('-- 说明：结构在前、数据在后。'), '合并导出说明未生效');

assert(safeFileBase('my db/app') === 'my db_app', '非法字符应替换');
assert(safeFileBase('   ') === 'database', '空名称应使用兜底');
assert(safeFileBase('', 'shop') === 'shop', '自定义兜底应生效');
assert(safeFileBase('x'.repeat(200)).length === 100, '过长文件名应截断');
assert(safeFileBase('x'.repeat(200), 'data', 10) === 'xxxxxxxxxx', '自定义长度应生效');

console.log('database export tests passed');
