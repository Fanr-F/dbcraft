/**
 * 导出格式的纯逻辑测试。
 *
 * 运行：npm run test:export
 */
import { toCsv, toJson, toSqlInsert } from '../src/shared/export/formats.ts';
import { splitTextChunks } from '../src/shared/export/chunks.ts';
import { historyToCsv, historyToSql } from '../src/shared/history-export.ts';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const columns = [
  { name: 'id', declaredType: 'INTEGER' },
  { name: 'name', declaredType: 'TEXT' },
  { name: 'note', declaredType: 'TEXT' },
];
const rows = [
  [1, 'O\'Brien, "Jr"', 'line1\nline2'],
  [2, null, ''],
];

const csv = toCsv(columns, rows);
assert(csv.startsWith('\uFEFF'), 'CSV missing BOM');
assert(csv.includes('id,name,note\r\n'), 'CSV header wrong');
assert(csv.includes('1,"O\'Brien, ""Jr""","line1\nline2"\r\n'), 'CSV quote/newline escaping wrong');
assert(csv.includes('2,,\r\n'), 'CSV null/empty should be empty fields');
assert(csv.endsWith('\r\n'), 'CSV should end with CRLF');

const csvEmpty = toCsv(columns, []);
assert(csvEmpty === '\uFEFFid,name,note\r\n', 'empty CSV should keep header');

const csvOptions = toCsv(columns, [[1, null, 'a;b']], {
  delimiter: ';',
  header: false,
  nullMarker: '\\N',
});
assert(csvOptions === '\uFEFF1;\\N;"a;b"\r\n', `CSV options wrong:\n${csvOptions}`);

const csvNoHeaderNoRows = toCsv(columns, [], { header: false });
assert(csvNoHeaderNoRows === '\uFEFF', 'headerless empty CSV should only have BOM');

const json = toJson(columns, rows);
const parsed = JSON.parse(json);
assert(parsed.length === 2, 'JSON row count wrong');
assert(parsed[0].name === 'O\'Brien, "Jr"', 'JSON string wrong');
assert(parsed[1].name === null, 'JSON null not preserved');
assert(parsed[1].note === '', 'JSON empty string not preserved');
assert(json.endsWith('\n'), 'JSON should end with newline');

const sqlite = toSqlInsert('sqlite', 't', columns, [[1, "O'Brien", null]]);
assert(
  sqlite === 'INSERT INTO "t" ("id", "name", "note") VALUES (1, \'O\'\'Brien\', NULL);\n',
  `sqlite SQL wrong:\n${sqlite}`,
);

const mysql = toSqlInsert('mysql', 't', columns, [[1, 'x', '']]);
assert(
  mysql === 'INSERT INTO `t` (`id`, `name`, `note`) VALUES (1, \'x\', \'\');\n',
  `mysql SQL wrong:\n${mysql}`,
);

const mssql = toSqlInsert('mssql', 't', columns, [[1, "O'Brien", true]]);
assert(
  mssql === 'INSERT INTO [t] ([id], [name], [note]) VALUES (1, N\'O\'\'Brien\', 1);\n',
  `mssql SQL wrong:\n${mssql}`,
);

const none = toSqlInsert('sqlite', 't', columns, []);
assert(none === '', 'empty SQL export should be empty');

const history = [
  {
    id: 1,
    sqlText: 'SELECT 1;',
    dialect: 'sqlite',
    connectionId: 'c1',
    connectionName: '本地',
    databaseName: 'main',
    status: 'success',
    errorMessage: null,
    durationMs: 3,
    affectedRows: null,
    returnedRows: 1,
    source: 'editor',
    execCount: 1,
    lastExecutedAt: '2026-11-10T00:00:00.000Z',
  },
];
const historySql = historyToSql(history);
assert(historySql.includes('-- 2026-11-10T00:00:00.000Z'), 'history SQL header missing');
assert(historySql.includes('SELECT 1;'), 'history SQL text missing');
const historyCsv = historyToCsv(history);
assert(historyCsv.startsWith('\uFEFFexecutedAt,dialect'), 'history CSV header wrong');
assert(historyCsv.includes('SELECT 1;'), 'history CSV SQL missing');

// 大文本分块：按长度切分且不拆代理对，拼回后必须与原文本一致。
assert(
  splitTextChunks('abcdef', 2).join('|') === 'ab|cd|ef',
  'text chunks wrong',
);
const emojiText = 'a😀b';
const emojiChunks = splitTextChunks(emojiText, 2);
assert(emojiChunks.join('') === emojiText, 'text chunks corrupted surrogate pair');
assert(emojiChunks.every((chunk) => !/^\uDC00/.test(chunk)), 'low surrogate should not start a chunk');
const emojiTinyChunks = splitTextChunks('😀', 1);
assert(emojiTinyChunks.length === 1 && emojiTinyChunks[0] === '😀', 'tiny chunk should keep surrogate pair');
assert(splitTextChunks('', 4).length === 1, 'empty text should produce one empty chunk');

console.log('export formats check passed');
