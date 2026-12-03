/**
 * 从 resources/icon.svg 生成应用图标：
 * - resources/icon.png（1024×1024，透明圆角）
 * - resources/icon.ico（16/24/32/48/64/128/256，PNG 压缩条目）
 * - src/renderer/src/assets/logo.svg（左上角品牌位使用）
 *
 * 运行：npm run logo
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electron from 'electron';
import { _electron as electronLauncher } from 'playwright-core';

const projectRoot = resolve(import.meta.dirname, '..');
const svgPath = join(projectRoot, 'resources', 'icon.svg');
const pngPath = join(projectRoot, 'resources', 'icon.png');
const icoPath = join(projectRoot, 'resources', 'icon.ico');
const rendererLogoPath = join(projectRoot, 'src', 'renderer', 'src', 'assets', 'logo.svg');
const sizes = [256, 128, 64, 48, 32, 24, 16];
const svg = readFileSync(svgPath, 'utf8');

function pageFor(size) {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
      svg { display: block; width: ${size}px; height: ${size}px; }
    </style>
  </head>
  <body>${svg}</body>
</html>`;
}

function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  const payloads = [];
  let offset = 6 + images.length * 16;
  for (const { size, buffer } of images) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(buffer.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += buffer.length;
    entries.push(entry);
    payloads.push(buffer);
  }
  return Buffer.concat([header, ...entries, ...payloads]);
}

const workDirectory = mkdtempSync(join(tmpdir(), 'dbcraft-logo-'));
const userDataDirectory = join(workDirectory, 'user-data');
mkdirSync(userDataDirectory, { recursive: true });
writeFileSync(
  join(workDirectory, 'package.json'),
  JSON.stringify({ name: 'dbcraft-logo-render', version: '1.0.0', main: 'main.cjs' }),
);
writeFileSync(
  join(workDirectory, 'main.cjs'),
  `const { app, BrowserWindow } = require('electron');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    x: -10000,
    y: -10000,
    useContentSize: true,
    frame: false,
    show: true,
    transparent: true,
    backgroundColor: '#00000000',
    paintWhenInitiallyHidden: true,
    webPreferences: { offscreen: false, backgroundThrottling: false },
  });
  void win.loadURL('about:blank');
});
`,
);

const app = await electronLauncher.launch({
  executablePath: electron,
  args: [`--user-data-dir=${userDataDirectory}`, '.'],
  cwd: workDirectory,
});

try {
  const page = await app.firstWindow();
  const png = await (async () => {
    await page.setContent(pageFor(1024));
    return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: 1024, height: 1024 } });
  })();
  writeFileSync(pngPath, png);

  const images = [];
  for (const size of sizes) {
    await page.setContent(pageFor(size));
    const buffer = await page.screenshot({
      omitBackground: true,
      clip: { x: 0, y: 0, width: size, height: size },
    });
    images.push({ size, buffer });
  }
  writeFileSync(icoPath, buildIco(images));

  mkdirSync(join(projectRoot, 'src', 'renderer', 'src', 'assets'), { recursive: true });
  copyFileSync(svgPath, rendererLogoPath);

  console.log(`[logo] wrote ${pngPath}`);
  console.log(`[logo] wrote ${icoPath} (${sizes.join(', ')} px)`);
  console.log(`[logo] wrote ${rendererLogoPath}`);
} finally {
  await app.close();
  rmSync(workDirectory, { recursive: true, force: true });
}
