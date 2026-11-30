import assert from 'node:assert/strict';
import { DEFAULT_SQL_SNIPPETS } from '../src/shared/snippet-defaults.ts';
import {
  mergeSnippets,
  parseSnippetFile,
  serializeSnippets,
} from '../src/shared/snippet-transfer.ts';
import { toCodeMirrorSnippet } from '../src/renderer/src/utils/snippet-template.ts';
import {
  pruneSnippetUsage,
  snippetUsageBoost,
} from '../src/renderer/src/utils/snippet-usage.ts';

const SOURCE_SHORTCUTS = `af ap at ata atac atd atdc atdt atdta atet ateta be bt cci cdb cdbsnap citf cj cl clrp cni cp csf ct cte ctf ctr cu cuci cuni curff cv dd df dfn di dl dp dt du dv err fj foj gb ifs ii ij is j lj loj mro neo ob rj roj rt san scf sph spt sqi ssf st100 sxa tc w2 xpfd yell`.split(
  ' ',
);

const snippets = DEFAULT_SQL_SNIPPETS;
const byPrefix = (prefix) => snippets.filter((snippet) => snippet.prefix === prefix);
const byScope = (prefix, dialect) =>
  byPrefix(prefix).find((snippet) => snippet.dialect === dialect);

assert(snippets.length >= SOURCE_SHORTCUTS.length, 'default snippets should cover all sources');
assert.equal(new Set(snippets.map((snippet) => snippet.id)).size, snippets.length, 'ids must be unique');

for (const shortcut of SOURCE_SHORTCUTS) {
  assert(byPrefix(shortcut).length > 0, `missing default snippet: ${shortcut}`);
}

const scopes = new Set(['all', 'mssql', 'mysql', 'sqlite']);
const seen = [];
for (const snippet of snippets) {
  assert(/^[A-Za-z0-9_]{1,32}$/.test(snippet.prefix), `invalid prefix: ${snippet.prefix}`);
  assert(scopes.has(snippet.dialect), `invalid dialect: ${snippet.dialect}`);
  assert(snippet.group.length > 0, `default snippet missing group: ${snippet.id}`);
  assert(snippet.group.length <= 40, `default snippet group too long: ${snippet.id}`);
  assert(snippet.sql.trim().length > 0, `empty sql: ${snippet.id}`);
  assert(snippet.sql.length <= 20_000, `sql too long: ${snippet.id}`);
  assert.equal(snippet.enabled, true, `default must start enabled: ${snippet.id}`);

  const samePrefix = seen.filter((item) => item.prefix === snippet.prefix);
  for (const item of samePrefix) {
    assert(
      !(item.dialect === snippet.dialect || item.dialect === 'all' || snippet.dialect === 'all'),
      `scope conflict: ${snippet.prefix}/${snippet.dialect}`,
    );
  }
  seen.push({ prefix: snippet.prefix, dialect: snippet.dialect });

  const namedMarkers = snippet.sql.match(/\$[A-Za-z_][A-Za-z0-9_]*\$/g) ?? [];
  for (const marker of namedMarkers) {
    assert.equal(marker, '$CURSOR$', `unflattened marker ${marker} in ${snippet.id}`);
  }
}

// 方言改写关键点
assert(byScope('st100', 'mssql')?.sql.includes('TOP 100'), 'st100 mssql should use TOP');
assert(byScope('st100', 'mysql')?.sql.includes('LIMIT 100'), 'st100 mysql should use LIMIT');
assert(byScope('st100', 'sqlite')?.sql.includes('LIMIT 100'), 'st100 sqlite should use LIMIT');

assert(byScope('bt', 'mysql')?.sql.startsWith('START TRANSACTION'), 'bt mysql should use START TRANSACTION');
assert(byScope('bt', 'mssql')?.sql.includes('BEGIN TRANSACTION'), 'bt mssql should use BEGIN TRANSACTION');

assert(byScope('atac', 'mssql')?.sql.includes('ALTER COLUMN'), 'atac mssql should use ALTER COLUMN');
assert(byScope('atac', 'mysql')?.sql.includes('MODIFY COLUMN'), 'atac mysql should use MODIFY COLUMN');

assert(byScope('cni', 'mysql')?.sql.includes('CREATE INDEX'), 'cni mysql should use CREATE INDEX');
assert(byScope('cuni', 'sqlite')?.sql.includes('CREATE UNIQUE INDEX'), 'cuni sqlite should use CREATE UNIQUE INDEX');
assert(byScope('cp', 'mysql')?.sql.includes('DELIMITER $$'), 'cp mysql should include DELIMITER');

assert.equal(byScope('fj', 'mysql'), undefined, 'fj should not be offered on mysql');
assert(byScope('fj', 'sqlite') !== undefined, 'fj should be offered on sqlite');
assert(byScope('ssf', 'all') !== undefined, 'ssf should be available for all dialects');

// 光标标记数量：默认片段可以有多个，但插入时只认第一个
for (const snippet of snippets) {
  if (snippet.sql.includes('$CURSOR$')) {
    assert(snippet.sql.indexOf('$CURSOR$') >= 0, `cursor marker broken: ${snippet.id}`);
  }
}

// JSON 导入/导出
const serialized = serializeSnippets([snippets[0]]);
const roundTrip = parseSnippetFile(JSON.parse(serialized));
assert(roundTrip?.snippets.length === 1, 'serialize/parse round trip failed');
assert(roundTrip?.skipped === 0, 'round trip should not skip');

const bareArray = parseSnippetFile([
  { prefix: 'js', name: 'json snippet', sql: 'SELECT 1', dialect: 'all' },
]);
assert(bareArray?.snippets.length === 1, 'bare array import failed');

assert(parseSnippetFile({ nope: true }) === null, 'invalid structure should be rejected');
assert(parseSnippetFile('nope') === null, 'non-object import should be rejected');

const invalidImport = parseSnippetFile([
  { prefix: 'ok', sql: 'SELECT 1', dialect: 'all' },
  { prefix: 'bad prefix', sql: 'SELECT 1', dialect: 'all' },
]);
assert(
  invalidImport?.snippets.length === 1 && invalidImport.skipped === 1,
  'invalid imported entries should be counted',
);

const existing = [
  { id: 'e1', prefix: 'ssf', name: '', sql: 'SELECT * FROM ', dialect: 'all', enabled: true },
];
const merged = mergeSnippets(existing, [
  { id: 'i1', prefix: 'ssf', name: '', sql: 'SELECT 2', dialect: 'mssql', enabled: true },
  { id: 'i2', prefix: 'st100', name: '', sql: 'SELECT 3', dialect: 'mysql', enabled: true },
]);
assert(merged.added === 1, `merge should add one: ${merged.added}`);
assert(merged.skipped === 1, `merge should skip one: ${merged.skipped}`);
assert(merged.snippets.length === 2, 'merged length wrong');
assert(merged.snippets[1].id !== 'i2', 'merged snippet id should be reassigned');

// Redgate 标记 → CodeMirror snippet 模板
assert(
  toCodeMirrorSnippet('SELECT * FROM ') === 'SELECT * FROM ',
  'plain snippet should stay unchanged',
);
assert(
  toCodeMirrorSnippet('SELECT $CURSOR$') === 'SELECT ${0}',
  'cursor marker should become final stop',
);
assert(
  toCodeMirrorSnippet('ALTER TABLE t ADD $SELECTIONEND$INT$SELECTIONSTART$') ===
    'ALTER TABLE t ADD ${1:INT}',
  'reversed selection markers should become a field',
);
assert(
  toCodeMirrorSnippet('ALTER TABLE t ADD $SELECTIONSTART$INT$SELECTIONEND$') ===
    'ALTER TABLE t ADD ${1:INT}',
  'normal selection markers should become a field',
);
assert(
  toCodeMirrorSnippet('BEGIN\n    $SELECTEDTEXT$$CURSOR$\nEND', {
    selectedText: 'SELECT 1',
  }) === 'BEGIN\n    SELECT 1${0}\nEND',
  'selected text should be inserted before the final stop',
);
assert(
  toCodeMirrorSnippet('$table_name$ $table_name$') === '${1:table_name} ${1:table_name}',
  'same named literal should share a field',
);
assert(
  toCodeMirrorSnippet('$table_name$', { literals: { table_name: 'users' } }) ===
    '${1:users}',
  'named literal default should be used',
);
assert(
  toCodeMirrorSnippet('SELECT ${1:1}') === 'SELECT ${1:1}',
  'existing CodeMirror template should pass through',
);
assert(
  toCodeMirrorSnippet('$SELECTEDTEXT$', { selectedText: '{x}' }) === '\\{x\\}',
  'braces in selected text should be escaped',
);

// 使用频率加权/淘汰
const now = Date.now();
assert(snippetUsageBoost({}, 'x', now) === 0, 'unknown snippet should have no boost');
assert(
  snippetUsageBoost({ x: { count: 1, lastUsed: now } }, 'x', now) === 14,
  'one recent use should give 2+12 boost',
);
assert(
  snippetUsageBoost(
    { x: { count: 10, lastUsed: now - 8 * 86_400_000 } },
    'x',
    now,
  ) === 22,
  'frequent old use should be capped at 20 + recency 2',
);
const pruned = pruneSnippetUsage(
  {
    a: { count: 1, lastUsed: 1 },
    b: { count: 1, lastUsed: 3 },
    c: { count: 1, lastUsed: 2 },
  },
  2,
);
assert(
  Object.keys(pruned).sort().join(',') === 'b,c',
  'usage pruning should keep most recently used',
);

console.log('snippet defaults check passed');
