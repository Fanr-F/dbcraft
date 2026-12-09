/**
 * 用真实 SQL Server 验证执行计划主路径（不启动 Electron）。
 *
 *   npm run check:mssql-explain
 *
 * 读取 `.env.local`，创建并删除临时表 dbo.dbcraft_explain。
 */
import { MssqlSession } from '../src/main/services/mssql/MssqlSession.ts';
import { normalizeMssqlShowplan } from '../src/renderer/src/utils/explain-plan.ts';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const input = {
  type: 'mssql',
  name: 'mssql-explain-check',
  group: '',
  env: 'dev',
  host: process.env.DBCRAFT_MSSQL_HOST,
  port: Number(process.env.DBCRAFT_MSSQL_PORT || 1433),
  username: process.env.DBCRAFT_MSSQL_USER,
  password: process.env.DBCRAFT_MSSQL_PASSWORD,
  database: process.env.DBCRAFT_MSSQL_DATABASE || 'master',
  encrypt: process.env.DBCRAFT_MSSQL_ENCRYPT !== 'false',
  trustServerCertificate: process.env.DBCRAFT_MSSQL_TRUST !== 'false',
  ...(process.env.DBCRAFT_MSSQL_INSTANCE
    ? { instanceName: process.env.DBCRAFT_MSSQL_INSTANCE }
    : {}),
};

const session = await MssqlSession.create(input, { connectTimeoutMs: 8000 });
console.log(`[连接] ${session.label} ${session.serverVersion}`);

try {
  await session.query(
    "IF OBJECT_ID(N'dbo.dbcraft_explain', N'U') IS NOT NULL DROP TABLE dbo.dbcraft_explain",
  );
  await session.query(
    'CREATE TABLE dbo.dbcraft_explain (id int NOT NULL PRIMARY KEY, name nvarchar(50) NULL)',
  );
  await session.query(
    "INSERT INTO dbo.dbcraft_explain (id, name) VALUES (1, 'a'), (2, 'b')",
  );
  console.log('[建表] ok');

  const selectPlan = await session.explain(
    'SELECT * FROM dbo.dbcraft_explain WHERE id = 1',
    { mode: 'estimated' },
  );
  assert(selectPlan.format === 'mssql-showplan-xml', 'unexpected plan format');
  assert(selectPlan.text?.includes('<ShowPlanXML'), 'missing Showplan XML');
  assert(selectPlan.planCount === 1, 'expected one plan');
  console.log(`[SELECT 计划] ${selectPlan.text.length} 字符 · ${selectPlan.elapsedMs} ms`);
  const tree = normalizeMssqlShowplan(selectPlan.text);
  assert(!tree.parseError, `Showplan XML parse failed: ${tree.parseError}`);
  assert(tree.root.operation.length > 0, 'plan root operation missing');
  console.log(
    `[计划解析] 根节点 ${tree.root.operation} · 子节点 ${tree.root.children.length} · 节点数 ${tree.summary.find((item) => item.label === '节点数')?.value ?? '?'}`,
  );

  // 实际计划：SET STATISTICS XML，会执行 SELECT；只返回计划，结果行不保留。
  const actualPlan = await session.explain(
    'SELECT * FROM dbo.dbcraft_explain WHERE id = 1',
    { mode: 'actual' },
  );
  assert(actualPlan.mode === 'actual', 'actual plan mode missing');
  assert(actualPlan.format === 'mssql-showplan-xml', 'unexpected actual plan format');
  assert(actualPlan.text?.includes('RunTimeInformation'), 'actual plan missing runtime info');
  const actualTree = normalizeMssqlShowplan(actualPlan.text);
  assert(!actualTree.parseError, `actual plan parse failed: ${actualTree.parseError}`);
  assert(
    actualTree.root.actualRows !== undefined,
    'actual plan should expose actual rows',
  );
  const actualDetailLabels = new Set(
    actualTree.root.details.map((item) => item.label),
  );
  assert(actualDetailLabels.has('实际 CPU'), 'actual CPU detail missing');
  assert(
    actualDetailLabels.has('实际执行次数'),
    'actual executions detail missing',
  );
  assert(
    actualTree.root.details.some((item) => item.label === '输出列'),
    'output column detail missing',
  );
  assert(
    actualTree.summary.some((item) => item.label === '执行耗时'),
    'query elapsed time summary missing',
  );
  assert(
    actualTree.summary.some((item) => item.label === '执行 CPU'),
    'query CPU summary missing',
  );
  console.log(
    `[实际计划] ${actualPlan.text.length} 字符 · 实际行数 ${actualTree.root.actualRows} · 明细 ${actualTree.root.details.length} 项`,
  );

  const before = await session.query('SELECT COUNT(*) AS n FROM dbo.dbcraft_explain');
  const updatePlan = await session.explain(
    "UPDATE dbo.dbcraft_explain SET name = 'changed' WHERE id = 999",
    { mode: 'estimated' },
  );
  assert(updatePlan.text?.includes('<ShowPlanXML'), 'missing UPDATE Showplan XML');
  const after = await session.query('SELECT COUNT(*) AS n FROM dbo.dbcraft_explain');
  assert(
    before.rows[0]?.[0] === after.rows[0]?.[0],
    'estimated UPDATE plan must not execute the statement',
  );
  console.log('[UPDATE 估计计划] 未执行，行数不变');

  let failed = false;
  try {
    await session.explain('SELECT * FROM dbo.dbcraft_missing_explain', {
      mode: 'estimated',
    });
  } catch {
    failed = true;
  }
  assert(failed, 'missing table should fail');
  const recovered = await session.query('SELECT 1 AS ok');
  assert(recovered.rows[0]?.[0] === 1, 'session should recover after a failed plan');
  console.log('[失败恢复] 编译错误后会话仍可用');

  // 并行计划：大表 + GROUP BY 会在 MAXDOP 4 下走并行；估计计划看 Parallel="1"，
  // 实际计划还有 QueryPlan DegreeOfParallelism。
  await session.query(
    "IF OBJECT_ID(N'dbo.dbcraft_explain_parallel', N'U') IS NOT NULL DROP TABLE dbo.dbcraft_explain_parallel",
  );
  await session.query(
    'CREATE TABLE dbo.dbcraft_explain_parallel (id int NOT NULL, grp int NOT NULL, pad char(100) NOT NULL)',
  );
  await session.query(
    "INSERT INTO dbo.dbcraft_explain_parallel (id, grp, pad) SELECT TOP (800000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), ABS(CHECKSUM(NEWID())) % 100, 'x' FROM sys.all_objects a CROSS JOIN sys.all_columns b",
  );
  const parallelSql =
    'SELECT grp, COUNT_BIG(*) FROM dbo.dbcraft_explain_parallel GROUP BY grp OPTION (MAXDOP 4)';
  const parallelPlan = await session.explain(parallelSql, { mode: 'estimated' });
  assert(parallelPlan.text, 'parallel plan missing XML');
  const parallelTree = normalizeMssqlShowplan(parallelPlan.text);
  assert(!parallelTree.parseError, `parallel plan parse failed: ${parallelTree.parseError}`);
  assert(parallelTree.parallel === true, 'estimated parallel plan was not detected');
  assert(
    parallelTree.summary.some((item) => item.label === '并行计划' && item.value === '是'),
    'parallel summary missing',
  );
  const actualParallelPlan = await session.explain(parallelSql, { mode: 'actual' });
  assert(actualParallelPlan.text, 'actual parallel plan missing XML');
  const actualParallelTree = normalizeMssqlShowplan(actualParallelPlan.text);
  assert(!actualParallelTree.parseError, 'actual parallel plan parse failed');
  assert(actualParallelTree.parallel === true, 'actual parallel plan was not detected');
  assert(
    (actualParallelTree.degreeOfParallelism ?? 0) > 1,
    'actual parallel plan should expose DOP',
  );
  console.log(
    `[并行计划] 估计 / 实际均识别为并行 · 实际 DOP ${actualParallelTree.degreeOfParallelism}`,
  );

  console.log('[check:mssql-explain] passed');
} finally {
  await session
    .query(
      "IF OBJECT_ID(N'dbo.dbcraft_explain', N'U') IS NOT NULL DROP TABLE dbo.dbcraft_explain",
    )
    .catch(() => undefined);
  await session
    .query(
      "IF OBJECT_ID(N'dbo.dbcraft_explain_parallel', N'U') IS NOT NULL DROP TABLE dbo.dbcraft_explain_parallel",
    )
    .catch(() => undefined);
  await session.close();
}
