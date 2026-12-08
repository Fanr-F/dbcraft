/**
 * 数据库对象搜索（MOD-09）纯逻辑测试。
 *
 * 运行：npm run test:object-search
 */
import {
  compareObjectSearchItems,
  normalizeObjectSearchQuery,
  normalizeObjectSearchTypes,
  objectSearchItemKey,
  objectSearchQualifiedName,
  objectSearchSnippet,
  rankObjectSearchItem,
  supportedObjectSearchTypes,
} from '../src/shared/object-search.ts';
import {
  buildMssqlObjectSearchQuery,
  mapMssqlObjectSearchRows,
} from '../src/main/services/mssql/object-search.ts';
import {
  buildMysqlObjectSearchQueries,
  mapMysqlObjectSearchRows,
} from '../src/main/services/mysql/object-search.ts';
import {
  buildSqliteObjectSearchQuery,
  mapSqliteObjectSearchRows,
} from '../src/main/services/sqlite/object-search.ts';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function countPlaceholders(sql) {
  return (sql.match(/\?/g) ?? []).length;
}

assertEqual(normalizeObjectSearchQuery('  abc  '), 'abc', 'query trim');
assertEqual(normalizeObjectSearchQuery('\n\t'), '', 'blank query');

assert(
  supportedObjectSearchTypes('sqlite').join(',') === 'view,trigger,table',
  'sqlite supported types',
);
assert(
  supportedObjectSearchTypes('mssql').includes('function'),
  'mssql supports functions',
);
assertEqual(
  normalizeObjectSearchTypes('sqlite', ['procedure', 'view', 'trigger']).join(','),
  'view,trigger',
  'normalize sqlite types',
);

const mysqlItem = {
  database: 'db1',
  name: 'p1',
  qualifiedName: 'db1.p1',
  type: 'procedure',
  nameMatched: true,
  definitionMatched: false,
};
assertEqual(
  objectSearchQualifiedName('mysql', mysqlItem),
  'db1.p1',
  'mysql qualified name',
);
assertEqual(
  objectSearchQualifiedName('mssql', {
    database: 'db1',
    schema: 'dbo',
    name: 'p1',
  }),
  'dbo.p1',
  'mssql qualified name',
);
assertEqual(
  objectSearchQualifiedName('sqlite', {
    database: 'main',
    name: 'v1',
  }),
  'v1',
  'sqlite main qualified name',
);
assertEqual(
  objectSearchQualifiedName('sqlite', {
    database: 'other',
    name: 'v1',
  }),
  'other.v1',
  'sqlite attached qualified name',
);
assertEqual(
  objectSearchItemKey(mysqlItem),
  'db1\u0000procedure\u0000db1.p1',
  'item key',
);

assertEqual(
  rankObjectSearchItem('p1', { name: 'p1', definitionMatched: false }),
  0,
  'exact rank',
);
assertEqual(
  rankObjectSearchItem('p', { name: 'p1', definitionMatched: false }),
  1,
  'prefix rank',
);
assertEqual(
  rankObjectSearchItem('1', { name: 'p1', definitionMatched: false }),
  2,
  'contains rank',
);
assertEqual(
  rankObjectSearchItem('x', { name: 'p1', definitionMatched: true }),
  3,
  'definition rank',
);
assertEqual(
  rankObjectSearchItem('P1', { name: 'p1', definitionMatched: false }, true),
  0,
  'ignore case rank',
);
assertEqual(
  rankObjectSearchItem('P1', { name: 'p1', definitionMatched: false }, false),
  4,
  'case-sensitive rank',
);

const sorted = [
  { ...mysqlItem, name: 'v1', qualifiedName: 'db1.v1', type: 'view', definitionMatched: true, nameMatched: false },
  { ...mysqlItem, name: 'p1', qualifiedName: 'db1.p1', type: 'procedure', nameMatched: true },
  { ...mysqlItem, name: 'p2', qualifiedName: 'db1.p2', type: 'procedure', nameMatched: false, definitionMatched: true },
].sort((left, right) => compareObjectSearchItems('p1', left, right));
assertEqual(sorted[0].name, 'p1', 'sort exact name first');
assertEqual(sorted[1].name, 'p2', 'sort definition-only by type order');
assertEqual(sorted[2].type, 'view', 'sort view after procedure definition-only');

assertEqual(
  objectSearchSnippet('  a\n\n b\tc  '),
  'a b c',
  'snippet collapse whitespace',
);
assertEqual(objectSearchSnippet('x'.repeat(300)).length, 241, 'snippet truncate length');

const mssqlOptions = {
  database: 'Demo',
  query: 'Order',
  types: ['procedure', 'function', 'view', 'trigger', 'table'],
  match: 'name-and-definition',
  ignoreCase: true,
  includeSystemObjects: false,
  limit: 20,
};
const mssqlQuery = buildMssqlObjectSearchQuery(mssqlOptions);
assert(mssqlQuery.sql.includes('[Demo].sys.all_objects'), 'mssql 3-part metadata');
assert(
  mssqlQuery.sql.includes('CHARINDEX(LOWER(@p1), LOWER(o.name))'),
  'mssql name match ignores case by default',
);
assert(
  mssqlQuery.sql.includes('CHARINDEX(LOWER(@p1), LOWER(m.definition))'),
  'mssql definition match ignores case',
);
assert(mssqlQuery.sql.includes('ORDER BY name_matched DESC'), 'mssql order');
const mssqlCaseSensitive = buildMssqlObjectSearchQuery({
  ...mssqlOptions,
  ignoreCase: false,
});
assert(
  mssqlCaseSensitive.sql.includes('COLLATE Latin1_General_100_BIN2'),
  'mssql case-sensitive uses BIN2',
);
assert(
  !mssqlCaseSensitive.sql.includes('LOWER('),
  'mssql case-sensitive does not lower',
);
assertEqual(mssqlQuery.params.length, 3, 'mssql params');
assertEqual(mssqlQuery.params[2], 21, 'mssql fetch limit+1');

const mssqlItems = mapMssqlObjectSearchRows(
  [
    ['dbo', 'usp_Order', 'P', 0, 1, 1, 'SELECT OrderId', 0, 'Orders'],
    ['sys', 'fn_file', 'FN', 1, 0, 1, 'SELECT file_id', 0, ''],
  ],
  mssqlOptions,
);
assertEqual(mssqlItems[0].qualifiedName, 'dbo.usp_Order', 'mssql qualified name');
assertEqual(mssqlItems[0].type, 'procedure', 'mssql procedure type');
assertEqual(mssqlItems[0].parentTable, 'Orders', 'mssql parent table');
assertEqual(mssqlItems[1].type, 'function', 'mssql function type');
assertEqual(mssqlItems[1].system, true, 'mssql system flag');

const mysqlOptions = {
  database: 'demo',
  dialect: 'mysql',
  query: 'Order',
  types: ['procedure', 'function', 'view', 'trigger', 'table'],
  match: 'name-and-definition',
  ignoreCase: true,
  includeSystemObjects: false,
  limit: 20,
};
const mysqlQueries = buildMysqlObjectSearchQueries(mysqlOptions);
assertEqual(mysqlQueries.length, 3, 'mysql three query groups');
for (const query of mysqlQueries) {
  assertEqual(
    countPlaceholders(query.sql),
    query.params.length,
    `mysql ${query.key} placeholder count`,
  );
  assert(query.sql.includes('LOCATE(LOWER(?), LOWER('), 'mysql case-insensitive locate');
}
const mysqlCaseSensitive = buildMysqlObjectSearchQueries({
  ...mysqlOptions,
  ignoreCase: false,
});
for (const query of mysqlCaseSensitive) {
  assertEqual(
    countPlaceholders(query.sql),
    query.params.length,
    `mysql case-sensitive ${query.key} placeholder count`,
  );
  assert(
    query.sql.includes('LOCATE(BINARY ?, BINARY '),
    'mysql case-sensitive uses binary',
  );
}
assert(mysqlQueries[0].sql.includes("'BASE TABLE'"), 'mysql table type');
assert(mysqlQueries[1].sql.includes("'PROCEDURE'"), 'mysql procedure type');
assert(mysqlQueries[2].sql.includes('EVENT_OBJECT_TABLE'), 'mysql trigger parent');

const mysqlItems = mapMysqlObjectSearchRows(
  'tables',
  [
    ['orders', 'BASE TABLE', 1, 0, null, 0],
    ['order_view', 'VIEW', 1, 1, 'SELECT * FROM orders', 0],
  ],
  mysqlOptions,
);
assertEqual(mysqlItems[0].type, 'table', 'mysql table type');
assertEqual(mysqlItems[1].type, 'view', 'mysql view type');
assertEqual(mysqlItems[1].definitionMatched, true, 'mysql view definition match');

const routineItems = mapMysqlObjectSearchRows(
  'routines',
  [['p_order', 'PROCEDURE', 1, 0, null, 0]],
  mysqlOptions,
);
assertEqual(routineItems[0].type, 'procedure', 'mysql routine type');

const triggerItems = mapMysqlObjectSearchRows(
  'triggers',
  [['trg_order', 'orders', 1, 0, null, 0]],
  mysqlOptions,
);
assertEqual(triggerItems[0].parentTable, 'orders', 'mysql trigger parent');

const sqliteOptions = {
  database: 'main',
  query: 'demo',
  types: ['table', 'view', 'trigger'],
  match: 'name-and-definition',
  ignoreCase: true,
  includeSystemObjects: false,
  limit: 20,
};
const sqliteQuery = buildSqliteObjectSearchQuery(sqliteOptions);
assert(sqliteQuery.sql.includes('FROM sqlite_master'), 'sqlite main no prefix');
assert(
  sqliteQuery.sql.includes('instr(lower(name), lower(?))'),
  'sqlite ignores case by default',
);
const sqliteCaseSensitive = buildSqliteObjectSearchQuery({
  ...sqliteOptions,
  ignoreCase: false,
});
assert(
  sqliteCaseSensitive.sql.includes('instr(name, ?)'),
  'sqlite case-sensitive name match',
);
assert(
  !sqliteCaseSensitive.sql.includes('lower('),
  'sqlite case-sensitive does not lower',
);
assertEqual(
  countPlaceholders(sqliteQuery.sql),
  sqliteQuery.params.length,
  'sqlite placeholder count',
);
assertEqual(sqliteQuery.params[sqliteQuery.params.length - 1], 21, 'sqlite fetch limit+1');

const sqliteAttached = buildSqliteObjectSearchQuery({
  ...sqliteOptions,
  database: 'other',
});
assert(sqliteAttached.sql.includes('FROM "other".sqlite_master'), 'sqlite attached prefix');

const sqliteItems = mapSqliteObjectSearchRows(
  [
    ['demo_view', 'view', 'demo', 1, 1, 'CREATE VIEW demo_view AS SELECT 1', 0],
    ['demo_trigger', 'trigger', 'demo', 1, 0, null, 0],
  ],
  sqliteOptions,
);
assertEqual(sqliteItems[0].type, 'view', 'sqlite view type');
assertEqual(sqliteItems[1].type, 'trigger', 'sqlite trigger type');
assertEqual(sqliteItems[1].parentTable, 'demo', 'sqlite trigger parent');

console.log('object search tests passed');
