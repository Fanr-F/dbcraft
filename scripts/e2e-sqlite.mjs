import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';
import Database from 'better-sqlite3';

const projectRoot = resolve(import.meta.dirname, '..');
const workDirectory = mkdtempSync(join(tmpdir(), 'dbcraft-e2e-'));
const databasePath = join(workDirectory, 'demo.db');
const screenshotPath = join(workDirectory, 'sqlite-e2e.png');
const snippetImportPath = join(workDirectory, 'snippets-import.json');
writeFileSync(
  snippetImportPath,
  JSON.stringify({
    version: 1,
    exportedAt: new Date().toISOString(),
    snippets: [
      {
        id: 'imported-qqq',
        prefix: 'qqq',
        name: 'imported snippet',
        sql: 'SELECT 42',
        dialect: 'all',
        enabled: true,
      },
    ],
  }),
);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function statusText(page) {
  return page.locator('.statusbar').innerText().then((text) => text.replace(/\s+/g, ' '));
}

const seed = spawnSync(
  process.execPath,
  [join(projectRoot, 'scripts', 'create-demo-db.mjs'), databasePath],
  { cwd: projectRoot, encoding: 'utf8' },
);
assert(seed.status === 0, `seed failed: ${seed.stderr || seed.stdout}`);
// 表子对象用例需要触发器；脚本分句器不处理 SQLite 触发器体内的分号，直接写库。
const seedDatabase = new Database(databasePath);
seedDatabase.exec(
  'CREATE TRIGGER trg_demo_users_after_insert AFTER INSERT ON demo_users BEGIN SELECT 1; END;',
);
seedDatabase.close();

const app = await electron.launch({
  args: [`--user-data-dir=${workDirectory}`, '.'],
  cwd: projectRoot,
  env: { ...process.env, DBCRAFT_QUERY_TIMEOUT_MS: '2000' },
});
const page = await app.firstWindow();

/** 导出弹窗会调用主进程保存对话框；E2E 直接指定输出路径，避免原生窗口阻塞。 */
async function stubSaveDialog(target) {
  await app.evaluate(({ dialog }, path) => {
    if (typeof globalThis.__dbcraftShowSaveDialog !== 'function') {
      globalThis.__dbcraftShowSaveDialog = dialog.showSaveDialog;
    }
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, target);
}

// 锁屏/无桌面会话时 Windows 剪贴板不可用；工具条按钮和 DDL 复制依赖它，
// 这种情况下改用合成 ClipboardEvent 验证粘贴，并跳过剪贴板内容断言。
const clipboardAvailable = await app.evaluate(({ clipboard }) => {
  try {
    clipboard.writeText('__dbcraft_clipboard_probe__');
    return clipboard.readText() === '__dbcraft_clipboard_probe__';
  } catch {
    return false;
  }
});
if (!clipboardAvailable) {
  console.warn('[e2e:sqlite] OS clipboard unavailable; clipboard content assertions relaxed');
}

try {
  await page.waitForSelector('[data-testid="app-shell"]', { timeout: 15000 });

  await page.getByRole('button', { name: '新建连接', exact: true }).first().click();
  await page.locator('.type-card', { hasText: 'SQLite' }).click();
  await page.getByPlaceholder('例如：本地开发库').fill('E2E 演示库');
  await page.getByPlaceholder('选择或粘贴 .db / .sqlite 文件路径').fill(databasePath);
  await page.locator('.field', { hasText: '环境' }).locator('select').selectOption('prod');

  await page.getByRole('button', { name: '测试连接' }).click();
  await page.waitForSelector('.test-result', { timeout: 10000 });
  assert(
    (await page.locator('.test-result').innerText()).includes('SQLite 3'),
    'connection test did not return SQLite version',
  );

  await page.getByRole('button', { name: '保存', exact: true }).click();
  // 保存连接只写配置；点击连接打开对象树，右击「查询」才创建 tab + session。
  await page.locator('.connection-item').first().click();
  await page.waitForFunction(
    () => document.querySelectorAll('.tree-item').length >= 3,
    null,
    { timeout: 15000 },
  );
  await page.locator('.connection-item').first().click({ button: 'right' });
  assert(
    (await page.getByRole('menuitem', { name: '对象搜索…', exact: true }).count()) === 1,
    'connection context menu should include object search',
  );
  await page.getByRole('menuitem', { name: '查询', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('SQLite 3'),
    null,
    { timeout: 15000 },
  );

  // 标签栏用方言色条区分数据库：SQLite 标签应带 tab-dialect-sqlite。
  assert(
    await page
      .locator('.tab.is-active')
      .evaluate((element) => element.classList.contains('tab-dialect-sqlite')),
    'SQLite tab should carry tab-dialect-sqlite class',
  );
  assert(
    (await page.locator('.connection-item').first().getAttribute('data-dialect')) ===
      'sqlite',
    'SQLite connection item should expose its dialect',
  );
  // 未连接的标签（启动时的初始查询）使用小灰点。
  assert(
    await page
      .locator('.tab:not(.is-active) .tab-state')
      .first()
      .evaluate((element) => element.classList.contains('is-disconnected')),
    'unconnected tab should use the gray disconnected dot',
  );

  const treeText = await page.locator('.object-tree-body').innerText();
  assert(treeText.includes('demo_users'), 'table demo_users missing from object tree');
  assert(treeText.includes('active_users'), 'view active_users missing from object tree');

  // 查询超时由设置面板下发；环境变量只在未下发时兜底。
  await page.locator('.toolbar .icon-btn[title="设置"]').click();
  await page.waitForSelector('.settings-modal', { timeout: 5000 });
  await page.locator('.settings-nav-item', { hasText: '执行与连接' }).click();
  await page.locator('.modal .field', { hasText: '查询超时' }).locator('select').selectOption('10000');
  await page.locator('.modal').getByRole('button', { name: '保存', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 5000 });

  // 系统对象默认隐藏；勾选后才出现 sqlite_sequence。
  assert(
    !treeText.includes('sqlite_sequence'),
    'system object sqlite_sequence should be hidden by default',
  );
  await page.locator('.tree-toggle input').check();
  await page.waitForFunction(
    () => document.querySelector('.object-tree-body')?.textContent?.includes('sqlite_sequence') ?? false,
    null,
    { timeout: 15000 },
  );
  await page.locator('.tree-toggle input').uncheck();
  await page.waitForFunction(
    () =>
      !(document.querySelector('.object-tree-body')?.textContent?.includes('sqlite_sequence') ?? true),
    null,
    { timeout: 15000 },
  );

  await page.locator('.tree-item', { hasText: 'demo_users' }).click();
  const editorValue = await page.locator('.cm-content').innerText();
  assert(editorValue.includes('SELECT * FROM "demo_users"'), 'table click did not fill SQL');

  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('100 行'),
    null,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('User 1') ?? false,
    null,
    { timeout: 15000 },
  );
  assert((await page.locator('revo-grid').innerText()).includes('User 1'), 'result grid missing User 1');

  // Excel 式列宽自适应：双击列头右边界后按内容收紧，且单元格内容不再被省略。
  const noteHeader = page.locator('revogr-header .rgHeaderCell', { hasText: 'note' }).first();
  const noteHeaderBefore = await noteHeader.boundingBox();
  assert(noteHeaderBefore, 'note header not rendered');
  await noteHeader.locator('.resizable-r').dblclick();
  await page.waitForTimeout(250);
  const noteHeaderAfter = await noteHeader.boundingBox();
  assert(
    noteHeaderAfter && noteHeaderAfter.width < noteHeaderBefore.width - 10,
    `double click header resize should autofit note column: ${noteHeaderBefore.width} -> ${noteHeaderAfter?.width}`,
  );
  const noteCellFits = await page.evaluate(() => {
    const cell = document.querySelector(
      'revogr-data[type="rgRow"][col-type="rgCol"] [data-rgrow="0"][data-rgcol="6"]',
    );
    return cell ? cell.scrollWidth <= cell.clientWidth + 1 : null;
  });
  assert(noteCellFits === true, 'autofit column should not truncate note content');

  // 左上角行号表头（第一行上方、第一列左侧）点击 = 全选整表。
  const gridBox = await page.locator('revo-grid').boundingBox();
  assert(gridBox, 'result grid bounding box missing');
  await page.mouse.click(gridBox.x + 12, gridBox.y + 12);
  await page.waitForTimeout(300);
  const cornerRange = await page.evaluate(() =>
    document.querySelector('revo-grid').getSelectedRange(),
  );
  assert(
    cornerRange &&
      cornerRange.x === 0 &&
      cornerRange.y === 0 &&
      cornerRange.x1 === 6 &&
      cornerRange.y1 === 99,
    `corner click should select all: ${JSON.stringify(cornerRange)}`,
  );

  // 编辑器与结果之间的分隔条：拖动改变高度，双击恢复默认。
  const editorBoxBefore = await page.locator('.editor-pane').boundingBox();
  const splitterBox = await page.locator('.pane-splitter').boundingBox();
  assert(editorBoxBefore && splitterBox, 'pane splitter not rendered');
  const splitterX = splitterBox.x + splitterBox.width / 2;
  const splitterY = splitterBox.y + splitterBox.height / 2;
  await page.mouse.move(splitterX, splitterY);
  await page.mouse.down();
  await page.mouse.move(splitterX, splitterY + 60, { steps: 8 });
  await page.mouse.up();
  const editorBoxAfter = await page.locator('.editor-pane').boundingBox();
  assert(
    editorBoxAfter && editorBoxAfter.height > editorBoxBefore.height + 20,
    `dragging splitter should grow editor pane: ${editorBoxBefore.height} -> ${editorBoxAfter?.height}`,
  );
  await page.locator('.pane-splitter').dblclick();
  const editorBoxReset = await page.locator('.editor-pane').boundingBox();
  assert(
    editorBoxReset && Math.abs(editorBoxReset.height - editorBoxBefore.height) <= 8,
    `double click splitter should reset height: ${editorBoxReset?.height} vs ${editorBoxBefore.height}`,
  );

  // 对象树与查询区之间的分隔条：拖动改变宽度，双击恢复默认。
  const sidebarBoxBefore = await page.locator('.sidebar').boundingBox();
  const sidebarSplitterBox = await page.locator('.sidebar-splitter').boundingBox();
  assert(sidebarBoxBefore && sidebarSplitterBox, 'sidebar splitter not rendered');
  const sidebarSplitterX = sidebarSplitterBox.x + sidebarSplitterBox.width / 2;
  const sidebarSplitterY = sidebarSplitterBox.y + sidebarSplitterBox.height / 2;
  await page.mouse.move(sidebarSplitterX, sidebarSplitterY);
  await page.mouse.down();
  await page.mouse.move(sidebarSplitterX + 80, sidebarSplitterY, { steps: 8 });
  await page.mouse.up();
  const sidebarBoxAfter = await page.locator('.sidebar').boundingBox();
  assert(
    sidebarBoxAfter && sidebarBoxAfter.width > sidebarBoxBefore.width + 40,
    `dragging sidebar splitter should widen sidebar: ${sidebarBoxBefore.width} -> ${sidebarBoxAfter?.width}`,
  );
  await page.locator('.sidebar-splitter').dblclick();
  const sidebarBoxReset = await page.locator('.sidebar').boundingBox();
  assert(
    sidebarBoxReset && Math.abs(sidebarBoxReset.width - sidebarBoxBefore.width) <= 2,
    `double click sidebar splitter should reset width: ${sidebarBoxReset?.width} vs ${sidebarBoxBefore.width}`,
  );

  // Ctrl+R 隐藏结果面板（编辑器占满剩余高度），再按一次恢复。
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+r');
  await page.waitForFunction(() => !document.querySelector('.result-pane'), null, {
    timeout: 3000,
  });
  const editorExpandedBox = await page.locator('.editor-pane').boundingBox();
  assert(
    editorExpandedBox && editorExpandedBox.height > editorBoxReset.height + 40,
    'closing results should expand editor pane',
  );
  await page.keyboard.press('Control+r');
  await page.waitForSelector('.result-pane revo-grid', { timeout: 10000 });
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('User 1') ?? false,
    null,
    { timeout: 10000 },
  );

  // 查询结果默认不固定第一列：RevoGrid 的固定列是独立视口，鼠标拖选无法跨越
  // 固定区边界（选 id 后拖不到其他列）。右键菜单还必须在网格里能打开。
  assert(
    (await page.locator('revogr-data[col-type="colPinStart"] [data-rgcol]').count()) === 0,
    'query result should not pin the first column by default',
  );
  const resultCell = (index) =>
    page.locator(
      `revogr-data[type="rgRow"][col-type="rgCol"] [data-rgrow="0"][data-rgcol="${index}"]`,
    );
  const selectFirstThreeColumns = async () => {
    const firstBox = await resultCell(0).boundingBox();
    const thirdBox = await resultCell(2).boundingBox();
    assert(firstBox && thirdBox, 'result grid cells not rendered');
    await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(thirdBox.x + thirdBox.width / 2, thirdBox.y + thirdBox.height / 2, {
      steps: 12,
    });
    await page.mouse.up();
  };
  const readRange = () =>
    page.evaluate(() => document.querySelector('revo-grid')?.getSelectedRange?.() ?? null);
  const waitForRange = async (timeout = 3000) => {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
      last = await readRange();
      if (last && last.x === 0 && last.x1 === 2) return last;
      await page.waitForTimeout(50);
    }
    return last;
  };
  const ensureRangeSelected = async () => {
    let range = await waitForRange();
    if (range) return range;
    // 机器负载高时鼠标拖选偶尔丢事件；重试一次，避免把既有网格用例当成功能回归。
    await selectFirstThreeColumns();
    range = await waitForRange();
    assert(
      range && range.x === 0 && range.x1 === 2,
      `drag should select columns 0-2: ${JSON.stringify(range)}`,
    );
    return range;
  };
  await selectFirstThreeColumns();
  await ensureRangeSelected();
  // 等 ResultGrid 把 setrange 事件同步到 React 选区，否则右键可能读到拖选中的旧范围。
  await page.waitForTimeout(150);
  await resultCell(2).click({ button: 'right' });
  // 右键只打开菜单，不应把已有选区收缩成单个单元格。
  const keptRange = await page.evaluate(() =>
    document.querySelector('revo-grid').getSelectedRange(),
  );
  assert(
    keptRange && keptRange.x === 0 && keptRange.x1 === 2,
    `right click should keep the selected range: ${JSON.stringify(keptRange)}`,
  );
  await page.getByRole('menuitem', { name: '复制区域（TSV）' }).click();
  await page.waitForFunction(
    () => document.querySelector('.grid-copy-toast')?.textContent?.includes('3 列') ?? false,
    null,
    { timeout: 3000 },
  );
  await page.waitForFunction(() => !document.querySelector('.grid-copy-toast'), null, {
    timeout: 5000,
  });

  // 点击列头选中整列，右键可直接复制该列全部行（TSV）。
  await page.locator('revogr-header .rgHeaderCell', { hasText: 'name' }).first().click();
  await page.waitForTimeout(200);
  const columnRange = await page.evaluate(() =>
    document.querySelector('revo-grid').getSelectedRange(),
  );
  assert(
    columnRange &&
      columnRange.x === columnRange.x1 &&
      columnRange.y === 0 &&
      columnRange.y1 > 0,
    'header click did not select the whole column',
  );
  await resultCell(1).click({ button: 'right' });
  const keptColumnRange = await page.evaluate(() =>
    document.querySelector('revo-grid').getSelectedRange(),
  );
  assert(
    keptColumnRange &&
      keptColumnRange.x === columnRange.x &&
      keptColumnRange.x1 === columnRange.x1 &&
      keptColumnRange.y1 === columnRange.y1,
    'right click should keep the whole-column selection',
  );
  await page.getByRole('menuitem', { name: '复制区域（TSV）' }).click();
  await page.waitForFunction(
    (rows) =>
      document
        .querySelector('.grid-copy-toast')
        ?.textContent?.includes(`${rows} 行 × 1 列`) ?? false,
    columnRange.y1 + 1,
    { timeout: 3000 },
  );
  await page.waitForFunction(() => !document.querySelector('.grid-copy-toast'), null, {
    timeout: 5000,
  });

  // 结果工具栏只保留「结果 / 执行计划」视图切换与状态，不再放操作按钮；查看单元格走右键菜单。
  assert(
    (await page
      .locator('.result-pane .pane-toolbar button:not(.result-view-tab)')
      .count()) === 0,
    'result toolbar should not render action buttons',
  );
  await resultCell(1).click();
  await resultCell(1).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '查看单元格…' }).click();
  await page.waitForSelector('.cell-viewer-value', { timeout: 3000 });
  assert(
    (await page.locator('.cell-viewer-value').innerText()).includes('User 1'),
    'cell viewer did not show the right-clicked value',
  );
  await page
    .locator('.cell-viewer-modal .modal-footer')
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await page.waitForFunction(() => !document.querySelector('.cell-viewer-modal'), null, {
    timeout: 3000,
  });

  // CodeMirror：输入时自动补全、Shift+Alt+F 格式化、Ctrl+Z 撤销格式化。
  await page.locator('.cm-content').fill('sel');
  await page.waitForSelector('.cm-tooltip-autocomplete', { timeout: 5000 });
  assert(
    (await page.locator('.cm-tooltip-autocomplete').innerText()).includes('SELECT'),
    'completion popup did not offer SELECT',
  );
  await page.keyboard.press('Escape');

  // 函数补全自动补括号，光标落在括号中间。
  await page.locator('.cm-content').fill('SELECT COU');
  await page.waitForFunction(
    () =>
      document
        .querySelector('.cm-tooltip-autocomplete')
        ?.textContent?.includes('COUNT') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('COUNT()') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.type('*');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('SELECT COUNT(*)') ?? false,
    null,
    { timeout: 5000 },
  );

  // 列上下文自动补全：INSERT 列清单、WHERE、ORDER BY 都应直接给出列。
  const expectColumnCompletion = async (sql) => {
    await page.locator('.cm-content').fill(sql);
    await page.waitForFunction(
      () =>
        document
          .querySelector('.cm-tooltip-autocomplete')
          ?.textContent?.includes('name') ?? false,
      null,
      { timeout: 5000 },
    );
    await page.keyboard.press('Escape');
  };
  await expectColumnCompletion('INSERT INTO demo_users (');
  await expectColumnCompletion('INSERT INTO demo_users (id, ');
  // 没有 FROM 时 SELECT 列表没有列可给，但逗号后仍应弹出关键字/函数候选。
  await page.locator('.cm-content').fill('SELECT id, ');
  await page.waitForSelector('.cm-tooltip-autocomplete', { timeout: 5000 });
  await page.keyboard.press('Escape');
  await expectColumnCompletion('SELECT * FROM demo_users WHERE ');
  await expectColumnCompletion('SELECT * FROM demo_users ORDER BY id, ');

  // Tab：光标处插入缩进、整行缩进/反缩进，且不把焦点移出编辑器。
  await page.locator('.cm-content').fill('SELECT 1;');
  const beforeTab = await page.evaluate(
    () => document.querySelector('.cm-content')?.textContent?.length ?? 0,
  );
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  const afterTab = await page.evaluate(
    () => document.querySelector('.cm-content')?.textContent?.length ?? 0,
  );
  assert(afterTab === beforeTab + 2, `Tab did not insert 2 spaces: ${beforeTab} -> ${afterTab}`);
  assert(
    await page.evaluate(
      () => document.activeElement?.classList.contains('cm-content') ?? false,
    ),
    'Tab moved focus out of the editor',
  );

  await page.locator('.cm-content').fill('SELECT 1;');
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('Tab');
  assert(
    (await page.locator('.cm-content').innerText()).startsWith('  SELECT 1;'),
    'Tab did not indent the selected line',
  );
  await page.keyboard.press('Shift+Tab');
  assert(
    (await page.locator('.cm-content').innerText()).startsWith('SELECT 1;'),
    'Shift+Tab did not outdent the selected line',
  );

  // 补全弹层打开时 Tab 接受候选。
  await page.locator('.cm-content').fill('SELECT * FROM dem');
  await page.waitForSelector('.cm-tooltip-autocomplete', { timeout: 5000 });
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => !document.querySelector('.cm-tooltip-autocomplete'),
    null,
    { timeout: 2000 },
  );
  const tabCompletion = await page.locator('.cm-content').innerText();
  assert(
    tabCompletion.includes('demo_'),
    `Tab did not accept completion: ${JSON.stringify(tabCompletion)}`,
  );

  // SQL 片段：补全弹层里出现 ssf，Tab 展开为 SELECT * FROM。
  await page.locator('.cm-content').fill('ssf');
  await page.waitForFunction(
    () =>
      document
        .querySelector('.cm-tooltip-autocomplete')
        ?.textContent?.includes('ssf') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('SELECT * FROM') ?? false,
    null,
    { timeout: 5000 },
  );
  const snippetUsage = await page.evaluate(() =>
    JSON.parse(window.localStorage.getItem('dbcraft:snippet-usage:v1') ?? '{}'),
  );
  assert(
    Object.entries(snippetUsage).some(
      ([id, entry]) => id.includes('ssf') && Number(entry.count) >= 1,
    ),
    'snippet usage should be recorded after insertion',
  );
  // 片段展开后光标在 FROM 后，应自动再弹一次补全，不用额外输入。
  await page.waitForFunction(
    () =>
      document
        .querySelector('.cm-tooltip-autocomplete')
        ?.textContent?.includes('demo_users') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Escape');

  // 弹层关闭时，短码 + Tab 直接展开。
  await page.locator('.cm-content').fill('ssf');
  await page.waitForSelector('.cm-tooltip-autocomplete', { timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => !document.querySelector('.cm-tooltip-autocomplete'),
    null,
    { timeout: 2000 },
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('SELECT * FROM') ?? false,
    null,
    { timeout: 5000 },
  );
  // 直接 Tab 展开同样应立即给出表补全。
  await page.waitForFunction(
    () =>
      document
        .querySelector('.cm-tooltip-autocomplete')
        ?.textContent?.includes('demo_users') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Escape');

  // 设置改版：左分类含 SQL 片段，默认集出现在列表中。
  await page.locator('.toolbar .icon-btn[title="设置"]').click();
  await page.waitForSelector('.settings-modal', { timeout: 5000 });
  const settingsNav = await page.locator('.settings-nav').innerText();
  assert(settingsNav.includes('SQL 片段'), 'settings nav missing SQL snippets');
  await page.locator('.settings-nav-item', { hasText: 'SQL 片段' }).click();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.snippet-row')).some((row) =>
        row.textContent?.includes('ssf'),
      ),
    null,
    { timeout: 5000 },
  );
  assert(
    await page.locator('.snippet-row', { hasText: 'st100' }).first().isVisible(),
    'default st100 snippet missing from settings',
  );
  const snippetGroups = await page.locator('.snippet-group-head').allInnerTexts();
  assert(
    snippetGroups.some((text) => text.includes('查询')) &&
      snippetGroups.some((text) => text.includes('DDL')),
    `default snippet groups missing: ${snippetGroups.join(' | ')}`,
  );

  // 自定义片段：新增后保存，回到编辑器用短码 + Tab 展开。
  await page.getByRole('button', { name: '新增片段', exact: true }).click();
  await page.locator('.snippet-form .field', { hasText: '短码' }).locator('input').fill('zzz');
  await page.locator('.snippet-form textarea').fill('SELECT 1');
  await page.getByRole('button', { name: '保存片段', exact: true }).click();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.snippet-row')).some((row) =>
        row.textContent?.includes('zzz'),
      ),
    null,
    { timeout: 5000 },
  );
  await page.getByRole('button', { name: '新增片段', exact: true }).click();
  await page.locator('.snippet-form .field', { hasText: '短码' }).locator('input').fill('fld');
  await page
    .locator('.snippet-form textarea')
    .fill('SELECT $CURSOR$ FROM $table_name$');
  await page.getByRole('button', { name: '保存片段', exact: true }).click();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.snippet-row')).some((row) =>
        row.textContent?.includes('fld'),
      ),
    null,
    { timeout: 5000 },
  );
  await page.locator('.settings-modal').getByRole('button', { name: '保存', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.settings-modal'), null, {
    timeout: 5000,
  });

  await page.locator('.cm-content').fill('zzz');
  await page.waitForFunction(
    () =>
      document
        .querySelector('.cm-tooltip-autocomplete')
        ?.textContent?.includes('zzz') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('SELECT 1') ?? false,
    null,
    { timeout: 5000 },
  );

  // 命名 Literal：插入后 table_name 字段被选中；字段内 Tab 先接受补全，
  // 再按一次 Tab 跳到 $CURSOR$，并在新位置自动弹出列补全。
  await page.locator('.cm-content').fill('fld');
  await page.waitForFunction(
    () =>
      document
        .querySelector('.cm-tooltip-autocomplete')
        ?.textContent?.includes('fld') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('table_name') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.type('demo_u', { delay: 40 });
  await page.waitForFunction(
    () =>
      document
        .querySelector('.cm-tooltip-autocomplete')
        ?.textContent?.includes('demo_users') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('FROM demo_users') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () =>
      (document.querySelector('.cm-tooltip-autocomplete')?.textContent ?? '').includes('name') &&
      (document.querySelector('.cm-content')?.innerText?.includes('FROM demo_users') ?? false),
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Escape');
  await page.keyboard.type('*');
  await page.waitForFunction(
    () =>
      document.querySelector('.cm-content')?.innerText?.includes('SELECT * FROM demo_users') ??
      false,
    null,
    { timeout: 5000 },
  );

  // JSON 导入：合并后保存，片段立即可用。
  await page.locator('.toolbar .icon-btn[title="设置"]').click();
  await page.waitForSelector('.settings-modal', { timeout: 5000 });
  await page.locator('.settings-nav-item', { hasText: 'SQL 片段' }).click();
  await page.locator('input[type="file"][aria-label="导入片段 JSON"]').setInputFiles(snippetImportPath);
  await page.waitForFunction(
    () => document.querySelector('.snippet-import-banner')?.textContent?.includes('将导入') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.getByRole('button', { name: '合并', exact: true }).click();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.snippet-row')).some((row) =>
        row.textContent?.includes('qqq'),
      ),
    null,
    { timeout: 5000 },
  );
  await page.locator('.settings-modal').getByRole('button', { name: '保存', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.settings-modal'), null, {
    timeout: 5000,
  });
  await page.locator('.cm-content').fill('qqq');
  await page.waitForFunction(
    () =>
      document
        .querySelector('.cm-tooltip-autocomplete')
        ?.textContent?.includes('qqq') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('SELECT 42') ?? false,
    null,
    { timeout: 5000 },
  );

  await page.locator('.cm-content').fill('select id, name from users');
  await page.waitForTimeout(600);
  await page.keyboard.press('Shift+Alt+F');
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('SELECT') ?? false,
    null,
    { timeout: 5000 },
  );
  const formattedEditorText = await page.locator('.cm-content').innerText();
  assert(
    formattedEditorText.split('\n').length > 1 && formattedEditorText.includes('FROM'),
    `format did not produce multiline SQL:\n${formattedEditorText}`,
  );
  await page.keyboard.press('Control+Z');
  await page.waitForFunction(
    () =>
      document.querySelector('.cm-content')?.innerText?.includes('select id, name from users') ??
      false,
    null,
    { timeout: 5000 },
  );

  // 快捷键要压过 CodeMirror 默认键位（Ctrl+Enter 默认是插入空行）。
  await page.locator('.cm-content').fill('SELECT 42 AS ok;');
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('1 行') ?? false,
    null,
    { timeout: 15000 },
  );

  // F5 与工具栏「执行」一致：无选区执行整段 SQL。
  await page.locator('.cm-content').fill('SELECT 7 AS f5;');
  await page.keyboard.press('F5');
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('7') ?? false,
    null,
    { timeout: 15000 },
  );

  // 执行计划：入口在编辑器，结果显示在结果区；SQLite 走 EXPLAIN QUERY PLAN 表格。
  await page.locator('.cm-content').fill('SELECT * FROM demo_users;');
  await page.keyboard.press('Control+Shift+E');
  await page.waitForFunction(
    () =>
      Boolean(document.querySelector('.explain-view')) &&
      document.querySelectorAll('.explain-block').length === 1,
    null,
    { timeout: 15000 },
  );
  assert(
    (await page.locator('.result-view-tab.is-active').innerText()).includes('执行计划'),
    'execution plan view should be active',
  );
  assert(
    (await page.locator('.explain-block').innerText()).includes('语句 1'),
    'plan block should show statement index',
  );
  assert(
    (await page.locator('.explain-table revo-grid').count()) === 1,
    'SQLite execution plan should render as a table',
  );
  assert(
    (await page.getByRole('button', { name: '显示', exact: true }).count()) === 0,
    'raw plan text button should be removed',
  );

  // 多语句：逐条分析、按语句堆叠；中间失败不影响后续。
  await page.locator('.cm-content').fill(
    'SELECT 1 AS ok; SELECT * FROM missing_plan_table; SELECT 2 AS ok2;',
  );
  await page.keyboard.press('Control+Shift+E');
  await page.waitForFunction(
    () => document.querySelectorAll('.explain-block').length === 3,
    null,
    { timeout: 20000 },
  );
  const planBlockTexts = await page.locator('.explain-block').allInnerTexts();
  assert(planBlockTexts[0].includes('成功'), 'first plan block should succeed');
  assert(planBlockTexts[1].includes('失败'), 'second plan block should fail');
  assert(planBlockTexts[2].includes('成功'), 'third plan block should still run');
  assert(
    (await page.locator('.explain-block-error').count()) === 1,
    'failed statement should render its error in the block',
  );

  // 切回结果再切回执行计划，计划块仍然保留。
  await page.getByRole('tab', { name: '结果', exact: true }).click();
  await page.waitForFunction(
    () => !document.querySelector('.explain-view'),
    null,
    { timeout: 5000 },
  );
  await page.getByRole('tab', { name: '执行计划', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('.explain-block').length === 3,
    null,
    { timeout: 5000 },
  );

  // F12 转到定义：光标放在对象名上，读取 DDL 并在新标签打开（不自动执行）。
  await page.locator('.cm-content').fill('SELECT * FROM active_users;');
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('F12');
  await page.waitForFunction(
    () => {
      const activeTab = document.querySelector('.tab.is-active');
      return Boolean(
        activeTab?.textContent?.includes('定义 · active_users') &&
          document.querySelector('.cm-content')?.innerText?.includes('CREATE VIEW active_users'),
      );
    },
    null,
    { timeout: 15000 },
  );
  await page.locator('.tab.is-active .tab-close').click();
  await page.waitForFunction(
    () => !(document.querySelector('.tab.is-active')?.textContent ?? '').includes('定义 · active_users'),
    null,
    { timeout: 5000 },
  );

  // 右键「转到定义」与 F12 共用同一解析入口，按右键落点取对象名。
  await page.locator('.cm-content').fill('active_users');
  const lineBox = await page.locator('.cm-line').first().boundingBox();
  assert(lineBox, 'editor line box missing');
  await page.mouse.click(lineBox.x + 20, lineBox.y + lineBox.height / 2, {
    button: 'right',
  });
  const definitionItem = page.getByRole('menuitem', { name: '转到定义', exact: true });
  await definitionItem.waitFor({ state: 'visible', timeout: 5000 });
  assert(
    await definitionItem.isEnabled(),
    'right-click definition should be enabled on an object name',
  );
  await definitionItem.click();
  await page.waitForFunction(
    () => {
      const activeTab = document.querySelector('.tab.is-active');
      return Boolean(
        activeTab?.textContent?.includes('定义 · active_users') &&
          document.querySelector('.cm-content')?.innerText?.includes('CREATE VIEW active_users'),
      );
    },
    null,
    { timeout: 15000 },
  );
  await page.locator('.tab.is-active .tab-close').click();
  await page.waitForFunction(
    () => !(document.querySelector('.tab.is-active')?.textContent ?? '').includes('定义 · active_users'),
    null,
    { timeout: 5000 },
  );

  // 左侧树单击视图：直接打开定义（表仍保持单击查询 / 双击数据）。
  await page.locator('.tree-item', { hasText: 'active_users' }).click();
  await page.waitForFunction(
    () => {
      const activeTab = document.querySelector('.tab.is-active');
      return Boolean(
        activeTab?.textContent?.includes('定义 · active_users') &&
          document.querySelector('.cm-content')?.innerText?.includes('CREATE VIEW active_users'),
      );
    },
    null,
    { timeout: 15000 },
  );
  await page.locator('.tab.is-active .tab-close').click();
  await page.waitForFunction(
    () => !(document.querySelector('.tab.is-active')?.textContent ?? '').includes('定义 · active_users'),
    null,
    { timeout: 5000 },
  );

  // 选区格式化：只重排选中语句，未选中的语句保持原样。
  await page.locator('.cm-content').fill('select a from t;\nselect b from u;');
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('Shift+Alt+F');
  await page.waitForFunction(
    () => {
      const text = document.querySelector('.cm-content')?.innerText ?? '';
      return text.includes('SELECT') && text.includes('select b from u;');
    },
    null,
    { timeout: 5000 },
  );
  await page.keyboard.press('Control+Z');
  await page.waitForFunction(
    () => (document.querySelector('.cm-content')?.innerText ?? '').includes('select a from t;'),
    null,
    { timeout: 5000 },
  );

  // 工具栏「格式化」按钮同样按选区处理。
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('Shift+End');
  await page.getByRole('button', { name: '格式化', exact: true }).click();
  await page.waitForFunction(
    () => {
      const text = document.querySelector('.cm-content')?.innerText ?? '';
      return text.includes('SELECT') && text.includes('select b from u;');
    },
    null,
    { timeout: 5000 },
  );

  // 结果集不再截断：2001 行全部加载，状态栏显示真实行数。
  await page.locator('.cm-content').fill(
    'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 2001) SELECT x FROM cnt;',
  );
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('2001 行') ?? false,
    null,
    { timeout: 15000 },
  );
  assert(
    !((await page.locator('.result-pane .badge-warn').allInnerTexts()).join(' ').includes('仅显示前')),
    'result should not be truncated',
  );

  await page.locator('.cm-content').fill("UPDATE demo_users SET status = 'blocked' WHERE id = 1;");
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.result-pane')?.textContent?.includes('1 行受影响'),
    null,
    { timeout: 15000 },
  );

  await page.locator('.cm-content').fill('SELECT * FROM missing_table;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForSelector('.result-error', { timeout: 15000 });
  assert(
    (await page.locator('.result-error').innerText()).includes('no such table'),
    'missing table error not shown',
  );
  assert(
    (await page.locator('.result-error').innerText()).includes('SQLITE_ERROR'),
    'error metadata missing SQLite error code',
  );
  assert((await statusText(page)).includes('执行失败'), 'status bar did not show failure');
  // 查询失败只体现在结果/状态栏，标签连接点应保持绿色（已连接），不变成红点。
  const failedTabState = await page
    .locator('.tab.is-active .tab-state')
    .getAttribute('class');
  assert(
    Boolean(failedTabState?.includes('is-connected')) &&
      !failedTabState?.includes('is-error'),
    `query failure should keep the tab dot green: ${failedTabState}`,
  );

  await page.locator('.cm-content').fill('SELECT 1 AS a; SELECT 2 AS b;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForSelector('.script-results', { timeout: 15000 });
  await page.waitForFunction(
    () => {
      const grids = Array.from(
        document.querySelectorAll('.script-result revo-grid'),
        (element) => element.textContent ?? '',
      );
      return (
        document.querySelectorAll('.script-result').length >= 2 &&
        grids.length >= 2 &&
        grids.some((text) => text.includes('1')) &&
        grids.some((text) => text.includes('2'))
      );
    },
    null,
    { timeout: 15000 },
  );
  const multiText = await page.locator('.script-results').innerText();
  assert(
    multiText.includes('结果 1') &&
      multiText.includes('结果 2') &&
      multiText.includes('SELECT 1 AS a') &&
      multiText.includes('SELECT 2 AS b'),
    'multi-statement results should stack in statement order',
  );

  // 每个结果框的底部手柄可拖动改变高度，双击恢复按行数计算的自适应高度。
  const readFirstGridHeight = () =>
    page.evaluate(
      () =>
        document.querySelector('.script-result .grid-host')?.getBoundingClientRect()
          .height ?? 0,
    );
  const defaultGridHeight = await readFirstGridHeight();
  const resizerBox = await page
    .locator('.script-result-resizer:not(.is-top)')
    .first()
    .boundingBox();
  assert(resizerBox, 'script result resizer missing');
  const resizerCenter = {
    x: resizerBox.x + resizerBox.width / 2,
    y: resizerBox.y + resizerBox.height / 2,
  };
  await page.mouse.move(resizerCenter.x, resizerCenter.y);
  await page.mouse.down();
  await page.mouse.move(resizerCenter.x, resizerCenter.y + 80, { steps: 8 });
  await page.mouse.up();
  const grownGridHeight = await readFirstGridHeight();
  assert(
    grownGridHeight > defaultGridHeight + 40,
    `dragging resizer should grow grid: ${defaultGridHeight} -> ${grownGridHeight}`,
  );
  await page.locator('.script-result-resizer:not(.is-top)').first().dblclick();
  const resetGridHeight = await readFirstGridHeight();
  assert(
    Math.abs(resetGridHeight - defaultGridHeight) < 2,
    `double click should reset grid height: ${defaultGridHeight} -> ${resetGridHeight}`,
  );

  // 上沿：拖动第二个结果的上沿向上，第二个结果变高、第一个结果变矮。
  const readScriptGridHeights = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('.script-result .grid-host'), (element) =>
        element.getBoundingClientRect().height,
      ),
    );
  const heightsBeforeTopDrag = await readScriptGridHeights();
  const topResizerBox = await page
    .locator('.script-result-resizer.is-top')
    .nth(1)
    .boundingBox();
  assert(topResizerBox, 'script result top resizer missing');
  const topResizerCenter = {
    x: topResizerBox.x + topResizerBox.width / 2,
    y: topResizerBox.y + topResizerBox.height / 2,
  };
  await page.mouse.move(topResizerCenter.x, topResizerCenter.y);
  await page.mouse.down();
  await page.mouse.move(topResizerCenter.x, topResizerCenter.y - 80, { steps: 8 });
  await page.mouse.up();
  const heightsAfterTopDrag = await readScriptGridHeights();
  assert(
    heightsAfterTopDrag[1] > heightsBeforeTopDrag[1] + 40 &&
      heightsAfterTopDrag[0] < heightsBeforeTopDrag[0] - 40,
    `dragging top edge should grow current and shrink previous: ${JSON.stringify(
      heightsBeforeTopDrag,
    )} -> ${JSON.stringify(heightsAfterTopDrag)}`,
  );
  await page.locator('.script-result-resizer.is-top').nth(1).dblclick();
  const heightsAfterTopReset = await readScriptGridHeights();
  assert(
    Math.abs(heightsAfterTopReset[0] - heightsBeforeTopDrag[0]) < 2 &&
      Math.abs(heightsAfterTopReset[1] - heightsBeforeTopDrag[1]) < 2,
    `double click top edge should reset both grids: ${JSON.stringify(
      heightsAfterTopReset,
    )}`,
  );

  // 第一条结果的上沿：向上拖动压缩上方编辑器、第一条结果长高，卡片下沿不动。
  const firstTopHeightBefore = await readFirstGridHeight();
  const editorBoxBeforeTop = await page.locator('.editor-pane').boundingBox();
  const firstCardBottomBefore = await page.evaluate(
    () => document.querySelector('.script-result')?.getBoundingClientRect().bottom ?? 0,
  );
  const firstTopResizerBox = await page
    .locator('.script-result-resizer.is-top')
    .first()
    .boundingBox();
  assert(firstTopResizerBox, 'first script result top resizer missing');
  const firstTopCenter = {
    x: firstTopResizerBox.x + firstTopResizerBox.width / 2,
    y: firstTopResizerBox.y + firstTopResizerBox.height / 2,
  };
  await page.mouse.move(firstTopCenter.x, firstTopCenter.y);
  await page.mouse.down();
  await page.mouse.move(firstTopCenter.x, firstTopCenter.y - 60, { steps: 8 });
  await page.mouse.up();
  const firstTopHeightAfter = await readFirstGridHeight();
  const editorBoxAfterTop = await page.locator('.editor-pane').boundingBox();
  const firstCardBottomAfter = await page.evaluate(
    () => document.querySelector('.script-result')?.getBoundingClientRect().bottom ?? 0,
  );
  assert(
    firstTopHeightAfter > firstTopHeightBefore + 30,
    `first result top drag should grow its grid: ${firstTopHeightBefore} -> ${firstTopHeightAfter}`,
  );
  assert(
    editorBoxBeforeTop &&
      editorBoxAfterTop &&
      editorBoxAfterTop.height < editorBoxBeforeTop.height - 30,
    `first result top drag should shrink editor: ${editorBoxBeforeTop?.height} -> ${editorBoxAfterTop?.height}`,
  );
  assert(
    Math.abs(firstCardBottomAfter - firstCardBottomBefore) < 2,
    `first result bottom should stay fixed: ${firstCardBottomBefore} -> ${firstCardBottomAfter}`,
  );
  await page.locator('.script-result-resizer.is-top').first().dblclick();
  const firstTopHeightReset = await readFirstGridHeight();
  const editorBoxResetTop = await page.locator('.editor-pane').boundingBox();
  assert(
    Math.abs(firstTopHeightReset - firstTopHeightBefore) < 2 &&
      editorBoxBeforeTop &&
      editorBoxResetTop &&
      Math.abs(editorBoxResetTop.height - editorBoxBeforeTop.height) < 8,
    `double click first top edge should restore grid and editor: ${firstTopHeightReset}, ${editorBoxResetTop?.height}`,
  );

  // 多语句遇错停止：第一条结果保留，失败与停止说明按语句顺序显示，后续语句不执行。
  await page.locator('.cm-content').fill(
    'SELECT 10 AS ok; SELECT * FROM missing_multi; SELECT 20 AS never;',
  );
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('.script-results')?.textContent?.includes('no such table') ??
      false,
    null,
    { timeout: 15000 },
  );
  const failedScriptText = await page.locator('.script-results').innerText();
  assert(failedScriptText.includes('后续 1 条未执行'), 'script results missing stop note');
  assert(
    failedScriptText.includes('结果 1') && failedScriptText.includes('SELECT 10 AS ok'),
    'first result should remain after later failure',
  );

  // 生产连接：DELETE 无 WHERE 必须先弹确认；取消后不得执行。
  await page.locator('.cm-content').fill('DELETE FROM demo_orders;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForSelector('.danger-modal', { timeout: 5000 });
  assert(
    (await page.locator('.danger-modal').innerText()).includes('没有顶层 WHERE'),
    'danger dialog missing DELETE reason',
  );
  await page.locator('.danger-modal').getByRole('button', { name: '取消' }).click();
  await page.waitForFunction(
    () => !document.querySelector('.danger-modal'),
    null,
    { timeout: 5000 },
  );

  await page.locator('.cm-content').fill('SELECT COUNT(*) AS n FROM demo_orders;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('1500') ?? false,
    null,
    { timeout: 15000 },
  );

  await page.locator('.cm-content').fill(
    'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 200000000) SELECT sum(x) FROM cnt;',
  );
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: '取消' }).click();
  await page.waitForFunction(
    () => document.querySelector('.result-error')?.textContent?.includes('查询已取消') ?? false,
    null,
    { timeout: 15000 },
  );
  assert((await statusText(page)).includes('执行失败'), 'status bar did not show cancel failure');

  // SQLite 取消会终止 Worker：会话必须被标记失效，并给出可读原因与「重连」入口。
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('会话失败'),
    null,
    { timeout: 15000 },
  );
  await page.waitForSelector('.session-alert-error', { timeout: 15000 });
  assert(
    (await page.locator('.session-alert-error').innerText()).includes('查询已取消'),
    'session alert missing cancel reason',
  );
  assert(
    (await page.locator('.connection-item').first().getAttribute('class'))?.includes('is-active') ??
      false,
    'connection not active after cancel',
  );

  await page.getByRole('button', { name: '重连', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('SQLite 3'),
    null,
    { timeout: 15000 },
  );

  await page.locator('.cm-content').fill('SELECT 42 AS ok;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('1 行'),
    null,
    { timeout: 10000 },
  );

  // 超过 2^53 的整数必须原样返回，不能被 JS number 静默四舍五入。
  await page.locator('.cm-content').fill('SELECT 9007199254740993 AS big;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('9007199254740993') ?? false,
    null,
    { timeout: 10000 },
  );

  // 标签页 = 独立会话：标签 1 的长查询不应阻塞标签 2。
  const tabCountBeforeAdd = await page.locator('.tab').count();
  await page.locator('.tab-add').click();
  await page.waitForFunction(
    (expected) => document.querySelectorAll('.tab').length === expected,
    tabCountBeforeAdd + 1,
    { timeout: 5000 },
  );
  // 新建查询不再预填示例 SQL，编辑器应为空白。
  assert(
    (await page.locator('.cm-content').innerText()).trim() === '',
    'new query tab should start with an empty editor',
  );
  // 标签序号受此前 F12 定义标签影响，不写死「查询 N」。
  const newTabLabel = /查询 \d+/.exec(
    await page.locator('.tab.is-active').innerText(),
  )?.[0];
  assert(newTabLabel, 'new query tab label missing');
  try {
    await page.waitForFunction(
      () => document.querySelector('.statusbar')?.textContent?.includes('SQLite 3'),
      null,
      { timeout: 15000 },
    );
  } catch (error) {
    console.error('[e2e] status after new tab:', await statusText(page));
    console.error('[e2e] tabs:', await page.locator('.tab').allInnerTexts());
    console.error('[e2e] alerts:', await page.locator('.session-alert').allInnerTexts());
    throw error;
  }

  await page.locator('.cm-content').fill('SELECT 2 AS ok;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('1 行'),
    null,
    { timeout: 10000 },
  );

  await page.locator('.tab', { hasText: '查询 2' }).click();
  await page.locator('.cm-content').fill(
    'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 200000000) SELECT sum(x) FROM cnt;',
  );
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForTimeout(300);

  await page.locator('.tab', { hasText: newTabLabel }).click();
  const secondStarted = Date.now();
  await page.locator('.cm-content').fill('SELECT 3 AS ok;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('执行中'),
    null,
    { timeout: 3000 },
  );
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('1 行'),
    null,
    { timeout: 3000 },
  );
  const secondElapsed = Date.now() - secondStarted;
  assert(secondElapsed < 3000, `tab 2 was blocked by tab 1 (${secondElapsed}ms)`);
  console.log('[e2e:sqlite] independent session query ms:', secondElapsed);

  await page.locator('.tab', { hasText: newTabLabel }).click();
  await page.locator('.cm-content').fill('SELECT 4 AS ok;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('1 行'),
    null,
    { timeout: 10000 },
  );

  // MOD-04 Phase 1：右键表 → 复制 DDL，剪贴板里应是建表 SQL（不再单独开 DDL 标签）。
  const tabCountBeforeDdl = await page.locator('.tab').count();
  await page.locator('.tree-item', { hasText: 'demo_users' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制 DDL' }).click();
  await page.waitForFunction(
    () => document.querySelector('.toast')?.textContent?.includes('已复制 demo_users 的 DDL') ?? false,
    null,
    { timeout: 10000 },
  );
  assert(
    (await page.locator('.tab').count()) === tabCountBeforeDdl,
    'copy DDL should not open a new tab',
  );
  if (clipboardAvailable) {
    const ddlText = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert(ddlText.includes('CREATE TABLE demo_users'), 'copied DDL missing CREATE TABLE');
    assert(ddlText.includes('demo_users'), 'copied DDL missing table name');
  } else {
    console.warn('[e2e:sqlite] skip DDL clipboard content assertion');
  }

  // 侧栏顶部「导入 / 导出连接配置」：点击应稳定打开，随后可进入单连接导出二级菜单。
  await page.getByRole('button', { name: '导入 / 导出连接配置', exact: true }).click();
  const exportAllItem = page.getByRole('menuitem', { name: '导出全部连接', exact: true });
  await exportAllItem.waitFor({ state: 'visible', timeout: 5000 });
  assert(await exportAllItem.isEnabled(), 'export all connections should be enabled');
  await page.getByRole('menuitem', { name: '导出连接配置…', exact: true }).click();
  await page
    .getByRole('menuitem', { name: 'E2E 演示库', exact: true })
    .waitFor({ state: 'visible', timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => !document.querySelector('.context-menu'),
    null,
    { timeout: 3000 },
  );

  // 连接右键 → 导出数据库（SQLite 单库入口在连接菜单）：结构脚本包含表/视图/触发器。
  const structureExportPath = join(workDirectory, 'structure-export.sql');
  await stubSaveDialog(structureExportPath);
  await page.locator('.connection-item').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '导出数据库…', exact: true }).click();
  await page.waitForSelector('.database-export-modal', { timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelector('.database-export-section-hint')?.textContent?.includes('张表') ?? false,
    null,
    { timeout: 15000 },
  );
  // 结构导出支持选择对象：先只导出 demo_users。
  const selectedStructurePath = join(workDirectory, 'structure-selected.sql');
  await stubSaveDialog(selectedStructurePath);
  await page.getByRole('button', { name: '清空对象', exact: true }).click();
  await page
    .locator('.database-export-object-list')
    .getByRole('checkbox', { name: 'demo_users', exact: true })
    .check();
  await page.getByRole('button', { name: '导出结构', exact: true }).click();
  await page.waitForFunction(
    (path) => document.querySelector('.database-export-result')?.textContent?.includes(path) ?? false,
    selectedStructurePath,
    { timeout: 20000 },
  );
  const selectedStructure = readFileSync(selectedStructurePath, 'utf8');
  assert(
    selectedStructure.includes('CREATE TABLE demo_users'),
    'selected structure export missing selected table',
  );
  assert(
    !selectedStructure.includes('CREATE VIEW active_users'),
    'selected structure export should not include unselected view',
  );
  assert(
    selectedStructure.includes('CREATE TRIGGER trg_demo_users_after_insert'),
    'selected structure export missing trigger for selected table',
  );

  // 恢复全选后导出完整结构。
  await page.getByRole('button', { name: '全选对象', exact: true }).click();
  await stubSaveDialog(structureExportPath);
  await page.getByRole('button', { name: '导出结构', exact: true }).click();
  await page.waitForFunction(
    (path) => document.querySelector('.database-export-result')?.textContent?.includes(path) ?? false,
    structureExportPath,
    { timeout: 20000 },
  );
  const structureExport = readFileSync(structureExportPath, 'utf8');
  assert(
    structureExport.includes('CREATE TABLE demo_users'),
    'database structure export missing table',
  );
  assert(
    structureExport.includes('CREATE VIEW active_users'),
    'database structure export missing view',
  );
  assert(
    structureExport.includes('CREATE TRIGGER trg_demo_users_after_insert'),
    'database structure export missing trigger',
  );

  // 同一弹窗切到数据页：全部表 → SQL INSERT 脚本。
  const dataExportPath = join(workDirectory, 'data-export.sql');
  await stubSaveDialog(dataExportPath);
  await page.getByRole('tab', { name: '数据', exact: true }).click();
  await page.getByRole('button', { name: '导出数据', exact: true }).click();
  await page.waitForFunction(
    (path) => document.querySelector('.database-export-result')?.textContent?.includes(path) ?? false,
    dataExportPath,
    { timeout: 20000 },
  );
  const dataExport = readFileSync(dataExportPath, 'utf8');
  assert(
    dataExport.includes('INSERT INTO "demo_users"'),
    'database data export missing INSERT',
  );
  assert(
    dataExport.includes('-- 表 demo_users'),
    'database data export missing table header',
  );

  // 结构 + 数据：同一文件先 DDL 后 INSERT。
  const fullExportPath = join(workDirectory, 'full-export.sql');
  await stubSaveDialog(fullExportPath);
  await page.getByRole('tab', { name: '结构 + 数据', exact: true }).click();
  await page
    .getByRole('button', { name: '导出结构与数据', exact: true })
    .click();
  await page.waitForFunction(
    (path) => document.querySelector('.database-export-result')?.textContent?.includes(path) ?? false,
    fullExportPath,
    { timeout: 20000 },
  );
  const fullExport = readFileSync(fullExportPath, 'utf8');
  assert(
    fullExport.startsWith('-- DBCraft 数据库结构与数据导出'),
    'combined export missing combined header',
  );
  assert(
    fullExport.includes('CREATE TABLE demo_users'),
    'combined export missing structure',
  );
  assert(
    fullExport.includes('INSERT INTO "demo_users"'),
    'combined export missing data',
  );
  await page
    .locator('.database-export-modal .modal-footer')
    .getByRole('button', { name: '关闭', exact: true })
    .click();
  await page.waitForFunction(() => !document.querySelector('.database-export-modal'), null, {
    timeout: 5000,
  });

  // 大文本分块保存：首块弹一次保存对话框，后续块按顺序追加。
  const chunkedExportPath = join(workDirectory, 'chunked-export.txt');
  await stubSaveDialog(chunkedExportPath);
  const chunkedResult = await page.evaluate(async () => {
    const api = window.dbcraft;
    const requestId = 'e2e-chunked-check';
    const first = await api.export.saveChunk({
      requestId,
      suggestedName: 'chunked-export.txt',
      content: 'AAA',
      final: false,
    });
    const second = await api.export.saveChunk({
      requestId,
      content: 'BBB',
      final: true,
    });
    return { first, second };
  });
  assert(chunkedResult.first.ok, 'first chunked save failed');
  assert(chunkedResult.second.ok, 'second chunked save failed');
  assert(
    readFileSync(chunkedExportPath, 'utf8') === 'AAABBB',
    'chunked save content mismatch',
  );

  // MOD-04 Phase 3：新建表页签 → DDL 预览 → 执行 → 对象树刷新。
  await page.locator('.connection-item').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '新建表…', exact: true }).click();
  await page.waitForSelector('.table-design-tab', { timeout: 10000 });
  await page.getByPlaceholder('例如：orders').fill('e2e_created');
  await page.getByRole('button', { name: '保存并生成 DDL' }).click();
  await page.waitForSelector('.ddl-preview', { timeout: 5000 });
  assert(
    (await page.locator('.ddl-preview').inputValue()).includes('CREATE TABLE "e2e_created"'),
    'preview missing CREATE TABLE',
  );
  assert(
    (await page.locator('.table-design-db').count()) === 0,
    'SQLite should hide the database selector',
  );
  await page.locator('.table-design-tab').getByRole('button', { name: '执行 DDL' }).click();
  await page.waitForFunction(() => !document.querySelector('.table-design-tab'), null, {
    timeout: 15000,
  });
  await page.waitForFunction(
    () => document.querySelector('.object-tree-body')?.textContent?.includes('e2e_created') ?? false,
    null,
    { timeout: 15000 },
  );

  // 右击表 → 编辑表结构页签（独立会话，不能改绑当前 SQL 标签）。
  await page.locator('.tree-item', { hasText: 'e2e_created' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '编辑表结构…' }).click();
  await page.waitForSelector('.table-design-tab', { timeout: 15000 });
  assert(
    (await page.locator('.table-design-header').innerText()).includes('编辑表结构'),
    'edit structure tab missing title',
  );
  await page.locator('.table-design-tab').getByRole('button', { name: '添加列' }).click();
  await page.getByLabel('第 2 列列名').fill('e2e_struct_col');
  await page.getByLabel('第 2 列类型').fill('TEXT');
  await page.getByRole('button', { name: '保存并生成 DDL' }).click();
  await page.waitForSelector('.ddl-preview', { timeout: 5000 });
  assert(
    (await page.locator('.ddl-preview').inputValue()).includes('ADD COLUMN "e2e_struct_col"'),
    'edit structure preview missing ADD COLUMN',
  );
  await page.locator('.table-design-tab').getByRole('button', { name: '执行 DDL' }).click();
  await page.waitForFunction(() => !document.querySelector('.table-design-tab'), null, {
    timeout: 15000,
  });

  // 编辑列类型：SQLite 走整表重建（多语句 + 外键检查关闭）。
  await page.locator('.tree-item', { hasText: 'e2e_created' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '编辑表结构…' }).click();
  await page.waitForSelector('.table-design-tab', { timeout: 15000 });
  await page.getByLabel('第 2 列类型').fill('INTEGER');
  await page.getByRole('button', { name: '保存并生成 DDL' }).click();
  await page.waitForSelector('.ddl-preview', { timeout: 5000 });
  assert(
    (await page.locator('.ddl-preview').inputValue()).includes('__dbcraft_rebuild_e2e_created'),
    'edit type preview missing SQLite rebuild',
  );
  await page.locator('.table-design-tab').getByRole('button', { name: '执行 DDL' }).click();
  await page.waitForFunction(() => !document.querySelector('.table-design-tab'), null, {
    timeout: 15000,
  });

  // MOD-04：添加列统一走「编辑表结构…」页签。
  await page.locator('.tree-item', { hasText: 'e2e_created' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '编辑表结构…' }).click();
  await page.waitForSelector('.table-design-tab', { timeout: 15000 });
  await page.locator('.table-design-tab').getByRole('button', { name: '添加列' }).click();
  await page.getByLabel('第 3 列列名').fill('note');
  await page.getByLabel('第 3 列类型').fill('TEXT');
  await page.getByRole('button', { name: '保存并生成 DDL' }).click();
  await page.waitForSelector('.ddl-preview', { timeout: 5000 });
  assert(
    (await page.locator('.ddl-preview').inputValue()).includes('ADD COLUMN "note"'),
    'add column preview missing ADD COLUMN',
  );
  await page.locator('.table-design-tab').getByRole('button', { name: '执行 DDL' }).click();
  await page.waitForFunction(() => !document.querySelector('.table-design-tab'), null, {
    timeout: 15000,
  });
  await page.locator('.cm-content').fill('SELECT * FROM "e2e_created" LIMIT 1;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('note') ?? false,
    null,
    { timeout: 15000 },
  );

  // MOD-04：创建/删除索引合并到「管理索引…」。
  await page.locator('.tree-item', { hasText: 'e2e_created' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '管理索引…' }).click();
  await page.getByPlaceholder('例如：status, created_at').fill('note');
  await page.locator('.modal').getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 10000 });

  await page.locator('.cm-content').fill(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_e2e_created_note';",
  );
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('idx_e2e_created_note') ?? false,
    null,
    { timeout: 15000 },
  );

  await page.locator('.tree-item', { hasText: 'e2e_created' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '管理索引…' }).click();
  await page.getByRole('tab', { name: '删除索引', exact: true }).click();
  await page.getByPlaceholder('例如：idx_orders_status').fill('idx_e2e_created_note');
  await page.locator('.modal').getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 10000 });

  // MOD-04：删除列也走「编辑表结构…」，在 DDL 预览页确认后执行（不再要求输入表名）。
  await page.locator('.tree-item', { hasText: 'e2e_created' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '编辑表结构…' }).click();
  await page.waitForSelector('.table-design-tab', { timeout: 15000 });
  await page.locator('.table-design-tab').getByRole('button', { name: '删除第 3 列' }).click();
  await page.getByRole('button', { name: '保存并生成 DDL' }).click();
  await page.waitForSelector('.ddl-preview', { timeout: 5000 });
  await page.locator('.table-design-tab').getByRole('button', { name: '执行 DDL' }).click();
  await page.waitForFunction(() => !document.querySelector('.table-design-tab'), null, {
    timeout: 15000,
  });

  await page.locator('.cm-content').fill('SELECT * FROM "e2e_created" LIMIT 1;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => {
      const text = document.querySelector('revo-grid')?.textContent ?? '';
      return text.includes('id') && !text.includes('note');
    },
    null,
    { timeout: 15000 },
  );

  // MOD-04：重命名表与删除表（删除弹窗直接确认，不再输入名称）。
  await page.locator('.tree-item', { hasText: 'e2e_created' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重命名表…' }).click();
  await page.getByPlaceholder('例如：orders_new').fill('e2e_renamed');
  await page.locator('.modal').getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.object-tree-body')?.textContent?.includes('e2e_renamed') ?? false,
    null,
    { timeout: 15000 },
  );

  await page.locator('.tree-item', { hasText: 'e2e_renamed' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '删除表…' }).click();
  await page.locator('.modal').getByRole('button', { name: '确认删除', exact: true }).click();
  await page.waitForFunction(
    () => !(document.querySelector('.object-tree-body')?.textContent?.includes('e2e_renamed') ?? false),
    null,
    { timeout: 15000 },
  );

  // MOD-03：Ctrl+E 打开历史、搜索命中高亮、点击记录插入编辑器光标处。
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+E' : 'Control+E');
  await page.waitForSelector('.history-modal', { timeout: 10000 });
  await page.waitForSelector('.history-row', { timeout: 10000 });
  const historyText = await page.locator('.history-list').innerText();
  assert(historyText.includes('SELECT'), 'history list missing executed SQL');
  await page.getByLabel('搜索查询历史').fill('SELECT');
  await page.waitForFunction(
    () => Boolean(document.querySelector('.history-match')),
    null,
    { timeout: 5000 },
  );
  // 左侧列表选中后，右侧应显示同一条记录的完整 SQL 并做语法高亮。
  const historyRow = page.locator('.history-row', { hasText: 'SELECT' }).first();
  await historyRow.click();
  await page.waitForFunction(
    () => {
      const preview = document.querySelector('.history-preview-sql');
      return (
        Boolean(preview?.textContent?.includes('SELECT')) &&
        Boolean(preview?.querySelector('.cm-sql-keyword'))
      );
    },
    null,
    { timeout: 5000 },
  );
  const previewText = await page.locator('.history-preview-sql').innerText();
  assert(previewText.includes('SELECT'), 'history preview missing selected SQL');
  await historyRow.dblclick();
  await page.waitForFunction(
    () => !document.querySelector('.history-modal'),
    null,
    { timeout: 5000 },
  );
  const insertedSql = await page.locator('.cm-content').innerText();
  assert(insertedSql.trim().length > 0, 'history insert left editor empty');

  // 历史记录「查看执行计划」：回到原连接/原库，生成估计计划。
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+E' : 'Control+E');
  await page.waitForSelector('.history-modal', { timeout: 10000 });
  await page.getByLabel('搜索查询历史').fill('SELECT');
  await page.waitForSelector('.history-row', { timeout: 10000 });
  await page.locator('.history-row', { hasText: 'SELECT' }).first().click();
  await page.getByRole('button', { name: '查看执行计划', exact: true }).click();
  await page.waitForFunction(
    () => !document.querySelector('.history-modal'),
    null,
    { timeout: 5000 },
  );
  await page.waitForFunction(
    () =>
      Boolean(document.querySelector('.explain-view')) &&
      document.querySelectorAll('.explain-block').length >= 1,
    null,
    { timeout: 20000 },
  );
  const historyPlanText = await page.locator('.explain-block').first().innerText();
  assert(historyPlanText.includes('SELECT'), 'history plan should keep the selected SQL');

  // MOD-05 第一层：双击表打开数据页，分页浏览。
  await page.locator('.tree-item', { hasText: 'demo_users' }).dblclick();
  await page.waitForFunction(
    () => {
      const tab = document.querySelector('.tab.is-active')?.textContent ?? '';
      return tab.includes('表 ·') && tab.includes('demo_users');
    },
    null,
    { timeout: 5000 },
  );
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('200 行') ?? false,
    null,
    { timeout: 15000 },
  );
  // 表数据页直接展示网格，不再渲染 SQL 编辑器。
  assert(
    (await page.locator('.editor-pane').count()) === 0,
    'table data page should not render the SQL editor',
  );
  assert(
    ((await page.locator('.table-pager').getAttribute('data-table-sql')) ?? '').length > 0,
    'table data page should expose the generated SQL on table-pager',
  );
  // SQLite 表数据页必须可编辑（不能因为 main 触发 USE 失败而变只读）。
  assert(
    (await page.locator('revo-grid').getAttribute('readonly')) === 'false',
    'SQLite table data grid should be editable',
  );
  assert(
    !(await page.getByRole('button', { name: '新增行', exact: true }).isDisabled()),
    'SQLite table data 新增行 should be enabled',
  );
  assert(
    (await page.locator('.table-pager').innerText()).includes('第 1 页'),
    'pager missing initial page',
  );
  await page.getByRole('button', { name: '下一页' }).click();
  await page.waitForFunction(
    () => document.querySelector('.table-pager')?.textContent?.includes('第 2 页') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.textContent?.includes('200 行') ?? false,
    null,
    { timeout: 15000 },
  );

  // 排序：选择列后生成的表查询 SQL 应带 ORDER BY，方向按钮可切换。
  // 表数据页不再显示 SQL 编辑器，SQL 挂在 table-pager 的 data-table-sql 上供断言/排查。
  await page.locator('.table-pager select[aria-label="排序字段"]').selectOption('id');
  await page.waitForFunction(
    () => (document.querySelector('.table-pager')?.getAttribute('data-table-sql') ?? '').includes('ORDER BY "id" ASC'),
    null,
    { timeout: 5000 },
  );
  await page.getByRole('button', { name: '升序' }).click();
  await page.waitForFunction(
    () => (document.querySelector('.table-pager')?.getAttribute('data-table-sql') ?? '').includes('ORDER BY "id" DESC'),
    null,
    { timeout: 5000 },
  );

  // 类型化过滤：列 + 操作符 + 值生成参数化 WHERE。
  await page.locator('.table-pager select[aria-label="过滤列"]').selectOption('name');
  await page.locator('.table-pager select[aria-label="过滤操作符"]').selectOption('contains');
  await page.locator('.table-pager input[aria-label="过滤值"]').fill('user');
  await page.getByRole('button', { name: '添加条件' }).click();
  await page.waitForFunction(
    () => (document.querySelector('.table-pager')?.getAttribute('data-table-sql') ?? '').includes('WHERE "name" LIKE ? ESCAPE \'!\''),
    null,
    { timeout: 5000 },
  );
  await page.getByRole('button', { name: '清除', exact: true }).click();
  await page.waitForFunction(
    () => !(document.querySelector('.table-pager')?.getAttribute('data-table-sql') ?? '').includes('WHERE "name"'),
    null,
    { timeout: 5000 },
  );
  assert(
    ((await page.locator('.table-pager').getAttribute('data-table-sql')) ?? '').length > 0,
    'table page should expose its generated SQL',
  );

  // 列布局：隐藏列写入 localStorage，重置后清空。
  await page.locator('.grid-layout summary').click();
  const nameColumnToggle = page
    .locator('.grid-layout-columns label', { hasText: 'name' })
    .locator('input');
  await nameColumnToggle.uncheck();
  const hiddenColumns = await page.evaluate(() => {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index) ?? '';
      if (!key.startsWith('dbcraft.gridLayout.')) continue;
      return (JSON.parse(localStorage.getItem(key) ?? '{}').hidden) ?? [];
    }
    return [];
  });
  assert(hiddenColumns.includes('name'), 'column hide was not persisted');
  await page.getByRole('button', { name: '重置列宽与隐藏' }).click();
  const resetHidden = await page.evaluate(() => {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index) ?? '';
      if (!key.startsWith('dbcraft.gridLayout.')) continue;
      return (JSON.parse(localStorage.getItem(key) ?? '{}').hidden) ?? [];
    }
    return [];
  });
  assert(resetHidden.length === 0, 'column layout reset failed');
  await page.locator('.grid-layout summary').click();

  // MOD-05：从 Excel/TSV 粘贴多行多列。没有单元格焦点时从第一个可写列、
  // 行尾开始追加待提交新增行；非数字写入 REAL 列要标红。
  const pasteText =
    '用户A\ta@example.com\tactive\t2024-01-01\tabc\t备注A\n用户B\tb@example.com\tpending\t2024-01-02\t3.5\t备注B';
  if (clipboardAvailable) {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), pasteText);
    await page.getByRole('button', { name: '从 Excel 粘贴', exact: true }).click();
  } else {
    // 锁屏/无剪贴板时用合成 paste 事件验证同一条粘贴链路。
    await page.evaluate((text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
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
    }, pasteText);
  }
  await page.waitForFunction(
    () => document.querySelector('.toast')?.textContent?.includes('类型不匹配') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.waitForFunction(
    () => document.querySelector('.badge.badge-warn')?.textContent?.includes('待提交 2 项') ?? false,
    null,
    { timeout: 5000 },
  );
  // 新增行在 200 行之外，必须自动滚动过去，否则用户看不到粘贴结果。
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('用户A') ?? false,
    null,
    { timeout: 5000 },
  );
  await page.locator('button[title="丢弃本次修改并重新加载"]').click();
  await page.waitForFunction(
    () => !document.querySelector('.badge.badge-warn'),
    null,
    { timeout: 15000 },
  );

  // 表数据页不再显示 SQL 编辑器；查询超时用例切回绑定连接的 SQL 标签执行。
  await page.locator('.tab', { hasText: '查询 2' }).click();
  await page.waitForSelector('.cm-content', { timeout: 5000 });

  // 查询超时：上面把设置面板的查询超时调成了 10 秒。
  await page.locator('.cm-content').fill(
    'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 200000000) SELECT sum(x) FROM cnt;',
  );
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.result-error')?.textContent?.includes('查询超时') ?? false,
    null,
    { timeout: 20000 },
  );

  // 表子对象：约束/触发器/索引文件夹右键新建模板，具体项右键查看 SQL。
  await page
    .locator('button[aria-label="展开 demo_users 的约束、触发器和索引"]')
    .click();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.tree-detail-row')).some((row) =>
        row.textContent?.includes('idx_demo_users_status'),
      ),
    null,
    { timeout: 15000 },
  );

  const extraFolder = (label) =>
    page.locator('.tree-row.tree-muted', { hasText: label }).last();
  const openNewExtra = async (label, expected) => {
    await extraFolder(label).click({ button: 'right' });
    await page.getByRole('menuitem', { name: `新建${label}`, exact: true }).click();
    await page.waitForFunction(
      (name) =>
        document.querySelector('.tab.is-active')?.textContent?.includes(`新建${name}`) ??
        false,
      label,
      { timeout: 5000 },
    );
    const sql = await page.locator('.cm-content').innerText();
    assert(
      sql.includes(expected),
      `new ${label} template missing ${expected}: ${JSON.stringify(sql)}`,
    );
  };

  await openNewExtra('约束', 'SQLite 不支持 ALTER TABLE ADD CONSTRAINT');
  await openNewExtra('触发器', 'CREATE TRIGGER "trg_demo_users_after_insert"');
  await openNewExtra(
    '索引',
    'CREATE INDEX "idx_demo_users_column" ON "demo_users" ("column");',
  );

  const viewExtraSql = async (row, title, expected) => {
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '查看 SQL', exact: true }).click();
    await page.waitForFunction(
      (target) => {
        const active = document.querySelector('.tab.is-active')?.textContent ?? '';
        const content = document.querySelector('.cm-content')?.innerText ?? '';
        return active.includes(target.title) && content.includes(target.expected);
      },
      { title, expected },
      { timeout: 5000 },
    );
  };

  await viewExtraSql(
    page.locator('.tree-detail-row', { hasText: 'idx_demo_users_status' }),
    '索引 · idx_demo_users_status',
    'CREATE INDEX idx_demo_users_status ON demo_users(status);',
  );
  await viewExtraSql(
    page
      .locator('.tree-detail-row', { hasText: 'sqlite_autoindex_demo_users_1' })
      .first(),
    '约束 · sqlite_autoindex_demo_users_1',
    'UNIQUE ("email")',
  );
  await viewExtraSql(
    page.locator('.tree-detail-row', { hasText: 'PRIMARY KEY' }).first(),
    '约束 · PRIMARY KEY',
    'PRIMARY KEY ("id")',
  );
  await viewExtraSql(
    page.locator('.tree-detail-row', { hasText: 'trg_demo_users_after_insert' }),
    '触发器 · trg_demo_users_after_insert',
    'CREATE TRIGGER trg_demo_users_after_insert',
  );

  // 单击具体项（触发器）与右键「查看 SQL」一致，直接打开定义 SQL。
  const tabsBeforeDetailClick = await page.locator('.tab').count();
  await page
    .locator('.tree-detail-row', { hasText: 'trg_demo_users_after_insert' })
    .click();
  await page.waitForFunction(
    (expected) => document.querySelectorAll('.tab').length === expected,
    tabsBeforeDetailClick + 1,
    { timeout: 5000 },
  );
  await page.waitForFunction(
    () => {
      const active = document.querySelector('.tab.is-active')?.textContent ?? '';
      const content = document.querySelector('.cm-content')?.innerText ?? '';
      return (
        active.includes('触发器 · trg_demo_users_after_insert') &&
        content.includes('CREATE TRIGGER trg_demo_users_after_insert')
      );
    },
    null,
    { timeout: 5000 },
  );
  await page.locator('.tab.is-active .tab-close').click();

  // 外键约束的查看 SQL（内联 REFERENCES 在 SQLite 里显示为 FK_0）。
  await page
    .locator('button[aria-label="展开 demo_orders 的约束、触发器和索引"]')
    .click();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.tree-detail-row')).some((row) =>
        row.textContent?.includes('FK_0'),
      ),
    null,
    { timeout: 15000 },
  );
  await viewExtraSql(
    page.locator('.tree-detail-row', { hasText: 'FK_0' }).first(),
    '约束 · FK_0',
    'FOREIGN KEY ("user_id") REFERENCES "demo_users" ("id")',
  );

  // 对象搜索（MOD-09）：Ctrl+Shift+F 打开搜索页签，按名称/定义搜索并打开定义。
  await page.keyboard.press('Control+Shift+F');
  await page.waitForSelector('.object-search-tab', { timeout: 5000 });
  // 范围默认“单个数据库”，数据库选择器应默认到当前库（SQLite 为 main）。
  await page.waitForFunction(
    () => {
      const select = document.querySelector('.object-search-database select');
      return select instanceof HTMLSelectElement && select.value === 'main';
    },
    null,
    { timeout: 15000 },
  );
  const ignoreCaseToggle = page
    .locator('.object-search-check', { hasText: '忽略大小写' })
    .locator('input');
  assert(await ignoreCaseToggle.isChecked(), 'object search should ignore case by default');
  // 默认忽略大小写：大写关键字也应命中 demo_users 及其定义引用。
  await page.locator('.object-search-query input').fill('DEMO_USERS');
  await page.locator('.object-search-run').click();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.object-search-item')).some((item) =>
        item.textContent?.includes('demo_users'),
      ),
    null,
    { timeout: 15000 },
  );
  const searchGroups = await page.locator('.object-search-group-head').allInnerTexts();
  assert(
    searchGroups.some((text) => text.includes('视图')) &&
      searchGroups.some((text) => text.includes('触发器')),
    `object search groups missing expected types: ${searchGroups.join(' | ')}`,
  );

  // 表类型默认不勾选；勾选后应出现表分组。
  await page.locator('.object-search-chip', { hasText: '表' }).click();
  await page.locator('.object-search-run').click();
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.object-search-group-head')).some((item) =>
        item.textContent?.includes('表'),
      ),
    null,
    { timeout: 15000 },
  );

  const viewResult = page.locator('.object-search-item', { hasText: 'active_users' }).first();
  await viewResult.click();
  await page.waitForFunction(
    () =>
      document.querySelector('.object-search-code')?.textContent?.includes('CREATE VIEW') ??
      false,
    null,
    { timeout: 5000 },
  );
  await viewResult.dblclick();
  await page.waitForFunction(
    () => document.querySelector('.cm-content')?.innerText?.includes('CREATE VIEW active_users') ?? false,
    null,
    { timeout: 10000 },
  );

  // 短数据 + 长列名：双击自适应时列名本身也要完整显示（悬停时筛选按钮让出 24px）。
  await page.locator('.cm-content').fill('SELECT 1 AS a_very_long_column_name_for_autofit;');
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('revo-grid')?.textContent?.includes(
        'a_very_long_column_name_for_autofit',
      ) ?? false,
    null,
    { timeout: 15000 },
  );
  const longHeader = page
    .locator('revogr-header .rgHeaderCell', { hasText: 'a_very_long_column_name_for_autofit' })
    .first();
  await longHeader.locator('.resizable-r').dblclick();
  await page.waitForTimeout(250);
  const longHeaderFits = await page.evaluate(() => {
    const header = Array.from(document.querySelectorAll('revogr-header .rgHeaderCell')).find(
      (element) => element.textContent?.includes('a_very_long_column_name_for_autofit'),
    );
    const content = header?.querySelector('.header-content');
    return content ? content.scrollWidth <= content.clientWidth + 1 : null;
  });
  assert(longHeaderFits === true, 'autofit should not truncate long column header');

  await page.screenshot({ path: screenshotPath });
  console.log('[e2e:sqlite] passed');
  console.log('[e2e:sqlite]', await statusText(page));
} finally {
  await app.close();
  rmSync(workDirectory, { recursive: true, force: true });
}
