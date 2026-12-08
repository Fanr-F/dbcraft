/**
 * F12「转到定义」的纯逻辑测试：标识符提取、方言拆分、候选选择。
 *
 * 运行：npm run test:sql-definition
 */
import {
  chooseDefinitionCandidate,
  definitionObjectBaseName,
  definitionTypeOrder,
  extractDefinitionTarget,
  qualifiedDefinitionName,
  resolveDefinitionQuery,
} from '../src/renderer/src/utils/sql-definition.ts';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function targetAt(text, needle, offset = 0) {
  const index = text.indexOf(needle);
  assert(index >= 0, `needle not found: ${needle}`);
  return extractDefinitionTarget(text, index + offset);
}

// 裸标识符与限定名。
const plain = targetAt('SELECT * FROM dbo.users WHERE id = 1', 'users');
assert(plain !== null, 'plain identifier should resolve');
assert(
  plain.parts.join('.') === 'dbo.users',
  `plain parts wrong: ${plain.parts.join('.')}`,
);
assert(plain.hint === 'relation', `FROM hint wrong: ${plain.hint}`);

const atEnd = extractDefinitionTarget('SELECT * FROM dbo.users', 23);
assert(atEnd !== null && atEnd.parts.join('.') === 'dbo.users', 'cursor at end should resolve');

const twoChains = targetAt('SELECT * FROM a.b JOIN c.d ON a.id = c.id', 'c.d');
assert(
  twoChains !== null && twoChains.parts.join('.') === 'c.d',
  'second chain should resolve independently',
);

// 各种引号标识符（含空格、转义、点）。
const bracket = targetAt('SELECT * FROM [dbo].[My View] WHERE x = 1', 'My View');
assert(
  bracket !== null && bracket.parts.join('|') === 'dbo|My View',
  `bracket parts wrong: ${bracket?.parts.join('|')}`,
);
const escapedBracket = extractDefinitionTarget('SELECT * FROM [a]]b]', 14);
assert(
  escapedBracket !== null && escapedBracket.parts[0] === 'a]b',
  `escaped bracket wrong: ${escapedBracket?.parts[0]}`,
);
const backtick = targetAt('SELECT * FROM `db`.`my proc`', 'my proc');
assert(
  backtick !== null && backtick.parts.join('|') === 'db|my proc',
  `backtick parts wrong: ${backtick?.parts.join('|')}`,
);
const doubleQuote = targetAt('SELECT * FROM "My View"', 'My View');
assert(
  doubleQuote !== null && doubleQuote.parts[0] === 'My View',
  'double quote identifier should resolve',
);
const spacesAroundDot = targetAt('SELECT * FROM dbo . users', 'users');
assert(
  spacesAroundDot !== null && spacesAroundDot.parts.join('.') === 'dbo.users',
  'whitespace around dot should resolve',
);

// 上下文提示。
const exec = targetAt('EXEC dbo.MyProc @p1 = 1', 'MyProc');
assert(exec !== null && exec.hint === 'routine', `EXEC hint wrong: ${exec?.hint}`);
const call = targetAt('CALL LoadData()', 'LoadData');
assert(call !== null && call.hint === 'routine', `CALL hint wrong: ${call?.hint}`);
const fn = targetAt('SELECT dbo.fn_total(1)', 'fn_total');
assert(fn !== null && fn.hint === 'function', `function hint wrong: ${fn?.hint}`);
const alterView = targetAt('ALTER VIEW dbo.v_orders AS SELECT 1', 'v_orders');
assert(
  alterView !== null && alterView.hint === 'relation',
  `ALTER VIEW hint wrong: ${alterView?.hint}`,
);

// 字符串、注释、变量不应命中。
const inString = targetAt("SELECT 'dbo.users' AS x", 'dbo.users');
assert(inString === null, 'identifier inside string should be ignored');
const inLineComment = targetAt('-- dbo.users\nSELECT 1', 'dbo.users');
assert(inLineComment === null, 'identifier inside line comment should be ignored');
const inBlockComment = targetAt('/* dbo.users */ SELECT 1', 'dbo.users');
assert(inBlockComment === null, 'identifier inside block comment should be ignored');
const variable = targetAt('SET @p1 = 1', '@p1');
assert(variable === null, 'T-SQL variable should be ignored');
const tempTable = targetAt('SELECT * FROM #temp', '#temp');
assert(tempTable === null, 'temp table should be ignored');
const whitespace = extractDefinitionTarget('SELECT   FROM dbo.users', 7);
assert(whitespace === null, 'whitespace between tokens should not resolve');

// 方言拆分。
assert(
  JSON.stringify(resolveDefinitionQuery({ parts: ['p'], raw: 'p', hint: null }, 'mssql')) ===
    JSON.stringify({ name: 'p' }),
  'mssql one part',
);
assert(
  JSON.stringify(
    resolveDefinitionQuery({ parts: ['dbo', 'p'], raw: 'dbo.p', hint: null }, 'mssql'),
  ) === JSON.stringify({ schema: 'dbo', name: 'p' }),
  'mssql two parts',
);
assert(
  JSON.stringify(
    resolveDefinitionQuery(
      { parts: ['db', 'dbo', 'p'], raw: 'db.dbo.p', hint: null },
      'mssql',
      'default',
    ),
  ) === JSON.stringify({ database: 'db', schema: 'dbo', name: 'p' }),
  'mssql three parts',
);
// MSSQL `db..object`：省略 schema 时按默认 dbo 处理。
const defaultSchema = targetAt('EXEC fanr..sp_aaa', 'sp_aaa');
assert(
  defaultSchema !== null &&
    defaultSchema.parts.join('|') === 'fanr||sp_aaa' &&
    defaultSchema.hint === 'routine',
  `mssql db..object extraction wrong: ${defaultSchema?.parts.join('|')}`,
);
assert(
  JSON.stringify(resolveDefinitionQuery(defaultSchema, 'mssql')) ===
    JSON.stringify({ database: 'fanr', schema: 'dbo', name: 'sp_aaa' }),
  'mssql db..object should default schema to dbo',
);
const bracketDefaultSchema = targetAt(
  'SELECT * FROM [fanr]..[v_aa]',
  'v_aa',
);
assert(
  bracketDefaultSchema !== null &&
    bracketDefaultSchema.parts.join('|') === 'fanr||v_aa' &&
    bracketDefaultSchema.hint === 'relation',
  `quoted db..object extraction wrong: ${bracketDefaultSchema?.parts.join('|')}`,
);
assert(
  resolveDefinitionQuery(
    { parts: ['fanr', '', 'v_aa'], raw: 'fanr..v_aa', hint: null },
    'mysql',
  ) === null,
  'mysql should reject empty schema segments',
);
const trailingDot = extractDefinitionTarget('SELECT * FROM dbo.users.', 23);
assert(trailingDot === null, 'trailing dot should not resolve');
assert(
  JSON.stringify(
    resolveDefinitionQuery({ parts: ['p'], raw: 'p', hint: null }, 'mssql', 'default'),
  ) === JSON.stringify({ database: 'default', name: 'p' }),
  'mssql default database',
);
assert(
  JSON.stringify(
    resolveDefinitionQuery({ parts: ['db', 'p'], raw: 'db.p', hint: null }, 'mysql'),
  ) === JSON.stringify({ database: 'db', name: 'p' }),
  'mysql two parts',
);
assert(
  resolveDefinitionQuery(
    { parts: ['a', 'b', 'c'], raw: 'a.b.c', hint: null },
    'mysql',
  ) === null,
  'mysql should reject three parts',
);
assert(
  JSON.stringify(
    resolveDefinitionQuery(
      { parts: ['main', 'p'], raw: 'main.p', hint: null },
      'sqlite',
    ),
  ) === JSON.stringify({ database: 'main', name: 'p' }),
  'sqlite two parts',
);
assert(
  resolveDefinitionQuery(
    { parts: ['a', 'b', 'c', 'd'], raw: 'a.b.c.d', hint: null },
    'mssql',
  ) === null,
  'four parts should be rejected',
);

// 候选选择。
assert(
  JSON.stringify(definitionTypeOrder('routine')) ===
    JSON.stringify(['procedure', 'function']),
  'routine type order',
);
assert(
  chooseDefinitionCandidate(
    [
      { type: 'table', schema: 'dbo' },
      { type: 'procedure', schema: 'dbo' },
    ],
    'routine',
    'mssql',
  )?.type === 'procedure',
  'routine hint should prefer procedure',
);
assert(
  chooseDefinitionCandidate(
    [
      { type: 'procedure', schema: 'dbo' },
      { type: 'function', schema: 'dbo' },
    ],
    'function',
    'mssql',
  )?.type === 'function',
  'function hint should prefer function',
);
assert(
  chooseDefinitionCandidate(
    [
      { type: 'view', schema: 'sales' },
      { type: 'table', schema: 'dbo' },
    ],
    'relation',
    'mssql',
  )?.schema === 'dbo',
  'mssql should prefer dbo for relation',
);
assert(
  chooseDefinitionCandidate(
    [
      { type: 'view' },
      { type: 'table' },
    ],
    'relation',
    'mysql',
  )?.type === 'table',
  'relation should prefer table',
);
assert(
  chooseDefinitionCandidate(
    [
      { type: 'procedure' },
      { type: 'table' },
    ],
    null,
    'mysql',
  )?.type === 'table',
  'no hint should use default type order',
);
assert(chooseDefinitionCandidate([], null) === null, 'empty candidates');

// MSSQL schema() 对 dbo 返回短名；读取跨库 DDL 时必须补回 schema。
assert(
  definitionObjectBaseName('mssql', { name: 'sp_x', schema: 'dbo' }) === 'sp_x',
  'mssql dbo base name',
);
assert(
  definitionObjectBaseName('mssql', { name: 'sales.sp_x', schema: 'sales' }) ===
    'sp_x',
  'mssql non-dbo base name',
);
assert(
  definitionObjectBaseName('mysql', { name: 'sp_x' }) === 'sp_x',
  'mysql base name',
);
assert(
  qualifiedDefinitionName('mssql', { name: 'sp_x', schema: 'dbo' }) ===
    'dbo.sp_x',
  'mssql dbo DDL name should keep schema',
);
assert(
  qualifiedDefinitionName('mssql', { name: 'sales.sp_x', schema: 'sales' }) ===
    'sales.sp_x',
  'mssql non-dbo DDL name should stay qualified',
);
assert(
  qualifiedDefinitionName('mssql', { name: 'sys.objects', schema: 'sys' }) ===
    'sys.objects',
  'mssql sys DDL name should stay qualified',
);
assert(
  qualifiedDefinitionName('mysql', { name: 'v_x' }) === 'v_x',
  'mysql DDL name should stay unqualified',
);

console.log('sql-definition check passed');
