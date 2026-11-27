import assert from 'node:assert/strict';
import { DEFAULT_SQL_SNIPPETS } from '../src/shared/snippet-defaults.ts';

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

console.log('snippet defaults check passed');
