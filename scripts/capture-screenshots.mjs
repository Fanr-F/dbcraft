// 为 README 生成主界面截图：用临时演示库启动真实 Electron，保存连接、执行一条联表
// 查询后截取整窗，写到 docs/screenshots/main.png。运行前需先 `npm run build`。
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

const projectRoot = resolve(import.meta.dirname, '..');
const workDirectory = mkdtempSync(join(tmpdir(), 'dbcraft-shots-'));
const databasePath = join(workDirectory, 'demo.db');
const outputDirectory = join(projectRoot, 'docs', 'screenshots');
mkdirSync(outputDirectory, { recursive: true });

const seed = spawnSync(
  process.execPath,
  [join(projectRoot, 'scripts', 'create-demo-db.mjs'), databasePath],
  { cwd: projectRoot, encoding: 'utf8' },
);
if (seed.status !== 0) {
  throw new Error(`seed failed: ${seed.stderr || seed.stdout}`);
}

const app = await electron.launch({
  args: [`--user-data-dir=${workDirectory}`, '.'],
  cwd: projectRoot,
});

try {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="app-shell"]', { timeout: 15000 });

  // 新建一个 SQLite 连接并打开对象树。
  await page.getByRole('button', { name: '新建连接', exact: true }).first().click();
  await page.locator('.type-card', { hasText: 'SQLite' }).click();
  await page.getByPlaceholder('例如：本地开发库').fill('DBCraft 演示库');
  await page.getByPlaceholder('选择或粘贴 .db / .sqlite 文件路径').fill(databasePath);
  await page.locator('.field', { hasText: '环境' }).locator('select').selectOption('prod');
  await page.getByRole('button', { name: '保存', exact: true }).click();

  await page.locator('.connection-item').first().click();
  await page.waitForFunction(
    () => (document.querySelector('.object-tree-body')?.textContent ?? '').includes('demo_users'),
    null,
    { timeout: 15000 },
  );

  // 右击连接 →「查询」，输入一条联表查询并执行。
  await page.locator('.connection-item').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '查询', exact: true }).click();
  await page.waitForSelector('.cm-content', { timeout: 10000 });
  // 启动时自带一个空的「查询 1」标签，关掉它让截图只保留演示查询。
  const initialTabClose = page.locator('.tab-close[aria-label^="关闭 查询 1"]');
  if ((await initialTabClose.count()) > 0) {
    await initialTabClose.first().click();
  }
  await page.locator('.cm-content').fill(`SELECT u.id,
       u.name,
       u.email,
       COUNT(o.id) AS order_count,
       SUM(o.total) AS total_spent
FROM demo_users u
LEFT JOIN demo_orders o ON o.user_id = u.id
GROUP BY u.id, u.name, u.email
ORDER BY total_spent DESC
LIMIT 50;`);
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.statusbar')?.innerText?.includes('50 行') ?? false,
    null,
    { timeout: 15000 },
  );
  await page.locator('revo-grid').waitFor({ timeout: 10000 });
  await page.waitForFunction(
    () => document.querySelector('revo-grid')?.textContent?.includes('User') ?? false,
    null,
    { timeout: 15000 },
  );
  // 等「连接已保存」提示消失后再截，避免遮挡右下角。
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15000 });
  await page.screenshot({ path: join(outputDirectory, 'main.png') });
} finally {
  await app.close();
  rmSync(workDirectory, { recursive: true, force: true });
}

console.log(`screenshots written to ${outputDirectory}`);
