/**
 * MSSQL 真实实例 UI E2E：
 * - 读取 .env.local 的连接信息
 * - 通过连接表单连接，验证对象树、查询结果、MSSQL `GO` 多语句
 *
 * 运行：npm run e2e:mssql
 * 会创建并删除 dbo.dbcraft_e2e_mssql，只使用测试库连接。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';
import sql from 'mssql';

const projectRoot = resolve(import.meta.dirname, '..');
const workDirectory = mkdtempSync(join(tmpdir(), 'dbcraft-e2e-mssql-'));
const screenshotPath = join(workDirectory, 'mssql-e2e.png');
const tableName = 'dbcraft_e2e_mssql';
const crossDbTableName = 'dbcraft_e2e_crossdb';
const editTableName = 'dbcraft_e2e_edit';

const config = {
  host: process.env.DBCRAFT_MSSQL_HOST,
  port: Number(process.env.DBCRAFT_MSSQL_PORT ?? 1433),
  user: process.env.DBCRAFT_MSSQL_USER,
  password: process.env.DBCRAFT_MSSQL_PASSWORD,
  database: process.env.DBCRAFT_MSSQL_DATABASE ?? 'master',
  encrypt: process.env.DBCRAFT_MSSQL_ENCRYPT !== 'false',
  trust: process.env.DBCRAFT_MSSQL_TRUST !== 'false',
};

if (!config.host || !config.user || config.password === undefined) {
  throw new Error('缺少 MSSQL 连接配置；请在 .env.local 设置 DBCRAFT_MSSQL_*。');
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function statusText(page) {
  return page.locator('.statusbar').innerText().then((text) => text.replace(/\s+/g, ' '));
}

async function fillField(page, label, value) {
  const field = page.locator('.field', { hasText: label }).first();
  await field.locator('input').first().fill(value);
}

const pool = await sql.connect({
  server: config.host,
  port: config.port,
  user: config.user,
  password: config.password,
  database: config.database,
  connectionTimeout: 8000,
  requestTimeout: 15000,
  options: {
    encrypt: config.encrypt,
    trustServerCertificate: config.trust,
  },
});

await pool.request().batch(`
  IF OBJECT_ID(N'dbo.${tableName}', N'U') IS NOT NULL DROP TABLE dbo.${tableName};
  CREATE TABLE dbo.${tableName} (
    id int NOT NULL PRIMARY KEY,
    name nvarchar(50) NOT NULL
  );
  INSERT INTO dbo.${tableName} (id, name) VALUES (1, N'alpha'), (2, N'beta');

  IF OBJECT_ID(N'tempdb.dbo.${crossDbTableName}', N'U') IS NOT NULL
    DROP TABLE tempdb.dbo.${crossDbTableName};
  CREATE TABLE tempdb.dbo.${crossDbTableName} (
    id int NOT NULL PRIMARY KEY,
    name nvarchar(50) NOT NULL
  );
  INSERT INTO tempdb.dbo.${crossDbTableName} (id, name) VALUES (1, N'cross-alpha');

  IF OBJECT_ID(N'tempdb.dbo.${editTableName}', N'U') IS NOT NULL
    DROP TABLE tempdb.dbo.${editTableName};
  CREATE TABLE tempdb.dbo.${editTableName} (
    id int IDENTITY(1,1) NOT NULL PRIMARY KEY,
    name nvarchar(50) NOT NULL,
    qty int NOT NULL
  );
`);

let app = null;
let page = null;
try {
  app = await electron.launch({
    args: [`--user-data-dir=${workDirectory}`, '.'],
    cwd: projectRoot,
    env: { ...process.env, DBCRAFT_QUERY_TIMEOUT_MS: '20000' },
  });
  page = await app.firstWindow();

  // 锁屏/无桌面会话时 Windows 剪贴板不可用；粘贴用例改用合成 paste 事件。
  const clipboardAvailable = await app.evaluate(({ clipboard }) => {
    try {
      clipboard.writeText('__dbcraft_clipboard_probe__');
      return clipboard.readText() === '__dbcraft_clipboard_probe__';
    } catch {
      return false;
    }
  });
  if (!clipboardAvailable) {
    console.warn('[e2e:mssql] OS clipboard unavailable; using synthetic paste events');
  }

  await page.waitForSelector('[data-testid="app-shell"]', { timeout: 15000 });

  await page.getByRole('button', { name: '新建连接', exact: true }).first().click();
  await page.locator('.type-card', { hasText: 'MSSQL' }).click();
  await fillField(page, '连接名称', 'E2E MSSQL');
  await fillField(page, '主机', config.host);
  await fillField(page, '端口', String(config.port));
  await fillField(page, '用户名', config.user);
  await fillField(page, '密码', config.password);
  await fillField(page, '数据库', config.database);
  await page.locator('.check', { hasText: '信任服务器证书' }).locator('input').check();

  await page.getByRole('button', { name: '测试连接' }).click();
  await page.waitForSelector('.test-result', { timeout: 15000 });
  const testResult = await page.locator('.test-result').innerText();
  assert(/SQL Server/i.test(testResult), `connection test did not return SQL Server: ${testResult}`);

  await page.getByRole('button', { name: '保存', exact: true }).click();
  // 保存连接只写配置；点击连接打开对象树，右击「查询」创建 tab + session。
  await page.locator('.connection-item').first().click();
  await page.waitForSelector('.object-tree-body', { timeout: 20000 });
  // 回归（W-20261207-10）：未打开查询标签时，展开连接也应显示 SQL Server Agent，
  // 作业列表通过该连接的 browse 会话加载。
  await page.waitForSelector('.agent-tree', { timeout: 10000 });
  assert(
    await page
      .locator('.agent-tree .tree-item', { hasText: 'SQL Server Agent' })
      .first()
      .isVisible(),
    'SQL Server Agent should be visible without a query tab',
  );
  await page.locator('.agent-tree .tree-item', { hasText: '作业' }).first().click();
  await page.waitForFunction(
    () => {
      const tree = document.querySelector('.agent-tree');
      return Boolean(tree) && !tree.textContent?.includes('正在加载作业');
    },
    null,
    { timeout: 20000 },
  );
  assert(
    !(await page.locator('.agent-tree .tree-error-text').count()),
    'SQL Server Agent jobs should load through the browse session',
  );
  await page.locator('.connection-item').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '查询', exact: true }).click();
  await page.waitForFunction(
    () => /T-SQL|Microsoft SQL Server/i.test(document.querySelector('.statusbar')?.textContent ?? ''),
    null,
    { timeout: 20000 },
  );
  // 系统库默认收起：master 是系统库，先展开数据库节点再找测试表。
  const databaseRow = page.locator('.tree-row', { hasText: config.database }).first();
  if ((await databaseRow.locator('.tree-label-btn').getAttribute('aria-expanded')) === 'false') {
    await databaseRow.locator('.tree-chevron-btn').click();
  }
  await page.waitForFunction(
    () =>
      document.querySelector('.object-tree-body')?.textContent?.includes('dbcraft_e2e_mssql') ??
      false,
    null,
    { timeout: 20000 },
  );

  await page.locator('.cm-content').fill(
    `SELECT id, name FROM dbo.${tableName} ORDER BY id;`,
  );
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('alpha') ?? false,
    null,
    { timeout: 20000 },
  );
  assert((await statusText(page)).includes('2 行'), 'status bar should show 2 rows');

  // MSSQL GO：两条批次按语句顺序纵向堆叠为两张网格，GO 不进入结果。
  await page.locator('.cm-content').fill('SELECT 1 AS a\nGO\nSELECT 2 AS b');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForSelector('.script-results', { timeout: 15000 });
  await page.waitForFunction(
    () => {
      const grids = Array.from(
        document.querySelectorAll('.script-result revo-grid'),
        (element) => element.textContent ?? '',
      );
      return grids.length >= 2 && grids[0].includes('1') && grids[1].includes('2');
    },
    null,
    { timeout: 15000 },
  );
  const goText = await page.locator('.script-results').innerText();
  assert(goText.includes('SELECT 1 AS a'), 'script results missing first GO batch');
  assert(goText.includes('SELECT 2 AS b'), 'script results missing second GO batch');
  assert(!/\bGO\b/.test(goText), 'GO should not be sent as SQL');

  // 执行计划：MSSQL Showplan XML → 图形视图；节点/边/代价占比可见，树与原始视图可切换。
  await page.locator('.cm-content').fill(
    `SELECT a.id, b.name FROM dbo.${tableName} a JOIN dbo.${tableName} b ON b.id = a.id JOIN dbo.${tableName} c ON c.id = a.id JOIN dbo.${tableName} d ON d.id = a.id;`,
  );
  await page.keyboard.press('Control+Shift+E');
  await page.waitForSelector('.plan-graph .plan-node', { timeout: 20000 });
  const planNodeCount = await page.locator('.plan-graph .plan-node').count();
  assert(planNodeCount >= 2, `expected at least 2 plan nodes, got ${planNodeCount}`);
  assert(
    (await page.locator('.plan-graph-edges path.plan-edge').count()) >= 1,
    'expected plan edges in graph view',
  );
  assert(
    (await page.locator('.plan-node-cost').count()) >= 1,
    'expected cost percentages in plan nodes',
  );
  assert(
    (await page.locator('.explain-summary-line').innerText()).includes('并行计划'),
    'plan summary should show parallel status',
  );
  const showRawPlan = page.getByRole('button', { name: '显示', exact: true }).first();
  assert(
    ((await showRawPlan.getAttribute('title')) ?? '').includes('XML'),
    'MSSQL raw plan viewer should use XML',
  );
  await showRawPlan.click();
  await page.waitForFunction(
    () =>
      document.querySelector('.tab.is-active')?.textContent?.includes('执行计划 XML') ??
      false,
    null,
    { timeout: 15000 },
  );
  assert(
    (await page.locator('.cm-content').innerText()).includes('<ShowPlanXML'),
    'plan text tab should contain Showplan XML',
  );
  await page.locator('.tab.is-active .tab-close').click();
  await page.waitForSelector('.plan-graph .plan-node', { timeout: 10000 });
  await page.locator('.explain-subtab', { hasText: '树' }).click();
  await page.waitForSelector('.plan-tree-row', { timeout: 5000 });
  await page.locator('.explain-subtab', { hasText: '原始' }).click();
  await page.waitForFunction(
    () => document.querySelector('.explain-raw')?.textContent?.includes('<ShowPlanXML') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.locator('.explain-subtab', { hasText: '图形' }).click();
  await page.locator('.plan-graph .plan-node').first().click();
  await page.waitForSelector('.explain-detail', { timeout: 5000 });
  const blocksBox = await page.locator('.explain-blocks').boundingBox();
  const detailBox = await page.locator('.explain-detail').boundingBox();
  assert(
    blocksBox &&
      detailBox &&
      detailBox.x >= blocksBox.x + blocksBox.width - 1,
    'node detail should render on the right side',
  );
  const detailText = await page.locator('.explain-detail').innerText();
  assert(detailText.includes('Node ID'), 'node detail should include Node ID');
  assert(
    detailText.includes('输出列') ||
      detailText.includes('外部引用') ||
      detailText.includes('谓词'),
    'node detail should include predicate/output information',
  );

  // 放大图形后必须出现左右滚动条，能滚动看到最右侧节点（W-20261209-05）。
  // 图形内已移除浮动控件条，用滚轮缩放验证（W-20261209-07）。
  const graphBox = await page.locator('.plan-graph-viewport').boundingBox();
  assert(graphBox, 'plan graph viewport missing');
  await page.mouse.move(
    graphBox.x + graphBox.width / 2,
    graphBox.y + graphBox.height / 2,
  );
  for (let index = 0; index < 8; index += 1) {
    await page.mouse.wheel(0, -120);
  }
  const graphScroll = await page.evaluate(() => {
    const viewport = document.querySelector('.plan-graph-viewport');
    if (!viewport) return null;
    const canScroll = viewport.scrollWidth > viewport.clientWidth + 1;
    viewport.scrollLeft = viewport.scrollWidth;
    return {
      canScroll,
      scrolled: viewport.scrollLeft > 0,
      scrollWidth: viewport.scrollWidth,
      clientWidth: viewport.clientWidth,
    };
  });
  assert(
    graphScroll?.canScroll,
    `expected a horizontal plan scrollbar, got ${JSON.stringify(graphScroll)}`,
  );
  assert(graphScroll?.scrolled, 'plan graph should scroll horizontally');

  // 并行计划：QUERYTRACEON 8649 把并行代价阈值降到 0，小表也能生成并行计划，
  // 用于验证摘要、计划块徽标、并行节点图标和左侧亮条。
  await page.locator('.cm-content').fill(
    `SELECT a.id FROM dbo.${tableName} a CROSS JOIN dbo.${tableName} b CROSS JOIN dbo.${tableName} c CROSS JOIN dbo.${tableName} d OPTION (MAXDOP 4, QUERYTRACEON 8649);`,
  );
  await page.keyboard.press('Control+Shift+E');
  await page.waitForFunction(
    () =>
      document
        .querySelector('.explain-summary-line')
        ?.textContent?.includes('并行计划 是') ?? false,
    null,
    { timeout: 20000 },
  );
  assert(
    (await page.locator('.plan-node.is-parallel').count()) > 0,
    'parallel plan should mark parallel graph nodes',
  );
  assert(
    (await page.locator('.explain-block .badge-info').first().innerText()).includes('并行'),
    'parallel plan badge missing',
  );

  // 实际计划：会执行 SELECT；确认后显示「实际计划」并带实际行数。
  await page.locator('.cm-content').fill(
    `SELECT TOP 1 id, name FROM dbo.${tableName} ORDER BY id;`,
  );
  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('.btn-plan').click();
  await page.getByRole('menuitem', { name: /实际执行计划/ }).click();
  await page.waitForFunction(
    () => document.querySelector('.explain-toolbar')?.textContent?.includes('实际计划') ?? false,
    null,
    { timeout: 20000 },
  );
  await page.waitForSelector('.plan-graph .plan-node', { timeout: 20000 });
  assert(
    (await page.locator('.explain-toolbar').innerText()).includes('已执行 SQL'),
    'actual plan should be marked as executed',
  );

  // 切回估计模式，避免后续多语句用例再次弹确认。
  await page.locator('.btn-plan').click();
  await page.getByRole('menuitem', { name: '估计执行计划（不执行）' }).click();
  await page.waitForFunction(
    () => document.querySelector('.explain-toolbar')?.textContent?.includes('估计计划') ?? false,
    null,
    { timeout: 20000 },
  );

  // 再跑一次估计计划，然后验证「对比上次」、节点搜索与按代价过滤。
  await page.locator('.btn-plan').click();
  await page.getByRole('menuitem', { name: '估计执行计划（不执行）' }).click();
  await page.waitForFunction(
    () => !(document.querySelector('.explain-toolbar')?.textContent ?? '').includes('更新中'),
    null,
    { timeout: 20000 },
  );
  await page.getByRole('button', { name: '对比上次', exact: true }).click();
  await page.waitForSelector('.explain-compare', { timeout: 5000 });
  const compareText = await page.locator('.explain-compare').innerText();
  assert(
    compareText.includes('节点数') && compareText.includes('上次') && compareText.includes('当前'),
    'plan compare should show metric table',
  );
  await page.locator('.explain-search').fill('dbcraft');
  await page.waitForFunction(
    () => document.querySelectorAll('.plan-node.is-match').length > 0,
    null,
    { timeout: 5000 },
  );
  await page.locator('select[aria-label="按代价过滤节点"]').selectOption('50');
  await page.waitForFunction(
    () => document.querySelectorAll('.plan-node.is-dimmed').length > 0,
    null,
    { timeout: 5000 },
  );

  // 多语句执行计划：按语句顺序堆叠，MSSQL 每条语句独立 ON/OFF。
  await page.locator('.cm-content').fill('SELECT 1 AS a;\nGO\nSELECT 2 AS b;');
  await page.keyboard.press('Control+Shift+E');
  await page.waitForFunction(
    () => document.querySelectorAll('.explain-block').length === 2,
    null,
    { timeout: 20000 },
  );
  const planBlocks = await page.locator('.explain-block').allInnerTexts();
  assert(planBlocks[0].includes('语句 1'), 'first MSSQL plan block missing');
  assert(planBlocks[1].includes('语句 2'), 'second MSSQL plan block missing');
  assert(
    planBlocks.every((text) => text.includes('成功')),
    'both MSSQL plan statements should succeed',
  );

  // MSSQL GO n：整个批次重复执行，结果网格按批次顺序堆叠。
  await page.locator('.cm-content').fill('SELECT 1 AS a\nGO 2\nSELECT 2 AS b');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => {
      const grids = Array.from(
        document.querySelectorAll('.script-result revo-grid'),
        (element) => element.textContent ?? '',
      );
      return (
        grids.length >= 3 &&
        grids[0].includes('1') &&
        grids[1].includes('1') &&
        grids[2].includes('2')
      );
    },
    null,
    { timeout: 15000 },
  );

  // 回归：双击非默认库（tempdb）里的表，表数据页必须自动切到该库。
  // 之前 runQuery 因 sessions 快照过期重新 open 会话时丢掉了 table.database，
  // 会话退回 master，报 Invalid object name（W-20261119-02）。
  const tempdbRow = page.locator('.tree-row', { hasText: 'tempdb' }).first();
  if ((await tempdbRow.locator('.tree-label-btn').getAttribute('aria-expanded')) === 'false') {
    await tempdbRow.locator('.tree-chevron-btn').click();
  }
  await page.waitForFunction(
    () =>
      document.querySelector('.object-tree-body')?.textContent?.includes('dbcraft_e2e_crossdb') ??
      false,
    null,
    { timeout: 20000 },
  );
  await page
    .locator('.tree-label-btn')
    .filter({ hasText: /^dbcraft_e2e_crossdb$/ })
    .first()
    .dblclick();
  await page.waitForFunction(
    () =>
      document.querySelector('.tab.is-active')?.textContent?.includes('tempdb.dbcraft_e2e_crossdb') ??
      false,
    null,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('库 tempdb') ?? false,
    null,
    { timeout: 20000 },
  );
  assert(
    !(await page.locator('.result-error').count()),
    'cross-database table data should not fail',
  );
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('cross-alpha') ?? false,
    null,
    { timeout: 15000 },
  );
  await page.locator('.tab.is-active .tab-close').click();

  // 回归：MSSQL 表数据页粘贴后提交。MSSQL 的 BEGIN TRANSACTION 不能走 execSql（错误 266），
  // 必须使用驱动原生事务 API（W-20261120-02）。
  await page
    .locator('.tree-label-btn')
    .filter({ hasText: /^dbcraft_e2e_edit$/ })
    .first()
    .dblclick();
  await page.waitForFunction(
    () =>
      document.querySelector('.tab.is-active')?.textContent?.includes('tempdb.dbcraft_e2e_edit') ??
      false,
    null,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('库 tempdb') ?? false,
    null,
    { timeout: 20000 },
  );
  // 打开表页后会自动聚焦网格宿主；等焦点到位再模拟 Ctrl+V。
  await page.waitForFunction(
    () => document.activeElement?.tagName === 'REVO-GRID',
    null,
    { timeout: 5000 },
  );
  if (clipboardAvailable) {
    await app.evaluate(({ clipboard }) => clipboard.writeText('e2e-row\t7'));
    await page.keyboard.press('Control+V');
  } else {
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'e2e-row\t7');
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      // Chromium 不在构造参数里接收 clipboardData，需要显式定义。
      Object.defineProperty(event, 'clipboardData', { value: data });
      const grids = [...document.querySelectorAll('revo-grid')];
      const grid = grids.find((element) => element.offsetParent !== null) ?? grids.at(-1);
      grid?.dispatchEvent(event);
    });
  }
  await page.waitForFunction(
    () => document.querySelector('.badge.badge-warn')?.textContent?.includes('待提交 1 项') ?? false,
    null,
    { timeout: 10000 },
  );
  await page.getByRole('button', { name: '提交修改', exact: true }).click();
  await page.waitForFunction(
    () => !document.querySelector('.badge.badge-warn'),
    null,
    { timeout: 20000 },
  );
  const inserted = await pool
    .request()
    .query(`SELECT name, qty FROM tempdb.dbo.${editTableName}`);
  assert(
    inserted.recordset.length === 1 &&
      inserted.recordset[0].name === 'e2e-row' &&
      inserted.recordset[0].qty === 7,
    `MSSQL table edit commit failed: ${JSON.stringify(inserted.recordset)}`,
  );
  await page.locator('.tab.is-active .tab-close').click();

  // 回归：编辑表结构 grid 保存不能被误判为重命名（W-20261118-12）。
  const designRow = page.locator('.tree-table-row', { hasText: tableName }).first();
  await designRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '编辑表结构…', exact: true }).click();
  await page.waitForSelector('.structure-grid', { timeout: 15000 });
  const typeInput = page.getByLabel('第 2 列类型');
  const originalType = await typeInput.inputValue();
  await typeInput.fill(originalType.includes('60') ? 'NVARCHAR(70)' : 'NVARCHAR(60)');
  await page.getByRole('button', { name: '保存并生成 DDL' }).click();
  await page.waitForSelector('.ddl-preview', { timeout: 15000 });
  const preview = await page.locator('.ddl-preview').inputValue();
  assert(preview.includes('ALTER COLUMN'), 'design preview should alter the column');
  assert(!preview.includes('sp_rename'), 'same-name design save must not rename the table');
  assert(
    !(await page.locator('.form-error').filter({ hasText: '新旧表名相同' }).count()),
    'same-name design save must not report 新旧表名相同',
  );
  await page.locator('.table-design-tab').getByRole('button', { name: '执行 DDL' }).click();
  await page.waitForFunction(() => !document.querySelector('.table-design-tab'), null, {
    timeout: 20000,
  });

  // 改名时仍应生成 sp_rename，只预览不执行。
  await page.waitForFunction(
    () => document.querySelector('.object-tree-body')?.textContent?.includes('dbcraft_e2e_mssql') ?? false,
    null,
    { timeout: 20000 },
  );
  await page.locator('.tree-table-row', { hasText: tableName }).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '编辑表结构…', exact: true }).click();
  await page.waitForSelector('.structure-grid', { timeout: 15000 });
  await page.getByLabel('表名').fill('dbcraft_e2e_mssql_renamed');
  await page.getByRole('button', { name: '保存并生成 DDL' }).click();
  await page.waitForSelector('.ddl-preview', { timeout: 15000 });
  const renamePreview = await page.locator('.ddl-preview').inputValue();
  assert(renamePreview.includes('sp_rename'), 'rename preview should include sp_rename');
  assert(
    renamePreview.includes('dbcraft_e2e_mssql_renamed'),
    'rename preview should include the new table name',
  );
  await page.locator('.tab.is-active .tab-close').click();
  await page.waitForFunction(() => !document.querySelector('.table-design-tab'), null, {
    timeout: 10000,
  });

  await page.screenshot({ path: screenshotPath });
  console.log('[e2e:mssql] passed');
  console.log('[e2e:mssql]', await statusText(page));
} finally {
  await app?.close();
  await pool
    .request()
    .batch(
      `IF OBJECT_ID(N'dbo.${tableName}', N'U') IS NOT NULL DROP TABLE dbo.${tableName};
       IF OBJECT_ID(N'tempdb.dbo.${crossDbTableName}', N'U') IS NOT NULL
         DROP TABLE tempdb.dbo.${crossDbTableName};
       IF OBJECT_ID(N'tempdb.dbo.${editTableName}', N'U') IS NOT NULL
         DROP TABLE tempdb.dbo.${editTableName};`,
    )
    .catch(() => undefined);
  await pool.close().catch(() => undefined);
  rmSync(workDirectory, { recursive: true, force: true });
}
