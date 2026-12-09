/**
 * 应用设置解析的纯逻辑测试。
 *
 * 运行：npm run test:settings
 */
import {
  DEFAULT_APP_SETTINGS,
  normalizeAppSettings,
} from '../src/shared/settings.ts';
import { matchesShortcut, normalizeShortcut } from '../src/renderer/src/utils/shortcuts.ts';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

assert(
  normalizeAppSettings({ theme: 'light' }).theme === 'light',
  'light theme rejected',
);
assert(
  normalizeAppSettings({ editorFontSize: 14 }).editorFontSize === 14,
  'font size rejected',
);
assert(
  normalizeAppSettings({ editorFontSize: 99 }).editorFontSize === 13,
  'invalid font size should fall back',
);
assert(
  normalizeAppSettings({ historyRetention: 5000 }).historyRetention ===
    5000,
  'history retention rejected',
);
assert(
  normalizeAppSettings({ historyRetention: 123 }).historyRetention ===
    10000,
  'invalid retention should fall back',
);
assert(
  normalizeAppSettings({ historyRetention: 0 }).historyRetention === 0,
  'unlimited retention rejected',
);
assert(
  normalizeAppSettings({ queryTimeoutMs: 0 }).queryTimeoutMs === 0,
  'zero timeout should be preserved',
);
assert(
  normalizeAppSettings({ queryTimeoutMs: 30_000 }).queryTimeoutMs ===
    30_000,
  'timeout setting rejected',
);
assert(
  normalizeAppSettings({ queryTimeoutMs: 1234 }).queryTimeoutMs ===
    30_000,
  'invalid timeout should fall back',
);
assert(
  normalizeAppSettings({ connectTimeoutMs: 5000 }).connectTimeoutMs ===
    5000,
  'connect timeout rejected',
);
assert(
  normalizeAppSettings({ connectTimeoutMs: 1234 }).connectTimeoutMs ===
    8000,
  'invalid connect timeout should fall back',
);
assert(
  normalizeAppSettings(null).connectTimeoutMs === DEFAULT_APP_SETTINGS.connectTimeoutMs,
  'missing connect timeout should default',
);
assert(
  normalizeAppSettings({ historyEnabled: false }).historyEnabled === false,
  'history disable rejected',
);
assert(
  normalizeAppSettings({}).historyEnabled === true,
  'history should default to enabled',
);
assert(
  normalizeAppSettings({ historyDedupe: false }).historyDedupe === false,
  'history dedupe disable rejected',
);
assert(
  normalizeAppSettings({}).historyDedupe === true,
  'history dedupe should default to enabled',
);
assert(
  normalizeAppSettings({ historyMask: false }).historyMask === false,
  'history mask disable rejected',
);
assert(
  normalizeAppSettings({}).historyMask === true,
  'history mask should default to enabled',
);
assert(
  normalizeAppSettings({ gridAutoCommit: true }).gridAutoCommit === true,
  'grid auto commit should be accepted',
);
assert(
  normalizeAppSettings({}).gridAutoCommit === false,
  'grid auto commit should default to off',
);
assert(
  normalizeAppSettings({ gridConfirmCommit: true }).gridConfirmCommit ===
    true,
  'grid commit confirm should be accepted',
);
assert(
  normalizeAppSettings({}).gridConfirmCommit === false,
  'grid commit confirm should default to off',
);
assert(
  normalizeAppSettings({
    editorFontFamily: 'consolas',
    editorTabSize: 4,
    sqlKeywordCase: 'lower',
    completionEnabled: false,
    completionAutoTrigger: false,
    completionDelayMs: 300,
  }).editorFontFamily === 'consolas' &&
    normalizeAppSettings({
        editorTabSize: 4,
    }).editorTabSize === 4 &&
    normalizeAppSettings({
        sqlKeywordCase: 'lower',
    }).sqlKeywordCase === 'lower' &&
    normalizeAppSettings({
        completionEnabled: false,
    }).completionEnabled === false &&
    normalizeAppSettings({
        completionAutoTrigger: false,
    }).completionAutoTrigger === false &&
    normalizeAppSettings({
        completionAutoTrigger: 'no',
    }).completionAutoTrigger === true &&
    normalizeAppSettings({
        completionDelayMs: 300,
    }).completionDelayMs === 300,
  'editor/completion settings should normalize',
);
assert(
  normalizeAppSettings({ editorTabSize: 3 }).editorTabSize === 2 &&
    normalizeAppSettings({ editorFontFamily: 'x' }).editorFontFamily ===
      'default' &&
    normalizeAppSettings({ completionDelayMs: 42 }).completionDelayMs === 0,
  'invalid editor/completion settings should fall back',
);
assert(
  normalizeAppSettings({}).completionTableAlias === false &&
    normalizeAppSettings({ completionTableAlias: true }).completionTableAlias === true &&
    normalizeAppSettings({ completionTableAlias: 'yes' }).completionTableAlias === false,
  'completion table alias should normalize',
);
assert(
  normalizeAppSettings({ theme: 'neon' }).theme === 'dark',
  'unknown theme should fall back',
);
assert(
  normalizeAppSettings({}).theme === 'dark',
  'missing theme should default to dark',
);
assert(
  normalizeAppSettings(null).theme === DEFAULT_APP_SETTINGS.theme,
  'null settings should fall back',
);

assert(
  normalizeAppSettings({}).shortcuts.run ===
    DEFAULT_APP_SETTINGS.shortcuts.run,
  'shortcuts should default',
);
assert(
  normalizeAppSettings({
    shortcuts: { run: 'Ctrl+R' },
  }).shortcuts.run === 'Ctrl+R',
  'custom shortcut rejected',
);
assert(
  normalizeAppSettings({
    shortcuts: { run: 123 },
  }).shortcuts.run === DEFAULT_APP_SETTINGS.shortcuts.run,
  'invalid shortcut should fall back',
);
assert(
  DEFAULT_APP_SETTINGS.shortcuts.format === 'Shift+Alt+F',
  'format shortcut should default to Shift+Alt+F',
);
assert(
  DEFAULT_APP_SETTINGS.shortcuts.objectSearch === 'Ctrl+Shift+F',
  'object search shortcut should default to Ctrl+Shift+F',
);
assert(
  DEFAULT_APP_SETTINGS.shortcuts.explain === 'Ctrl+Shift+E',
  'explain shortcut should default to Ctrl+Shift+E',
);
assert(
  normalizeAppSettings({ shortcuts: {} }).shortcuts.explain === 'Ctrl+Shift+E',
  'missing explain shortcut should default',
);
assert(
  DEFAULT_APP_SETTINGS.shortcuts.definition === 'F12',
  'definition shortcut should default to F12',
);
assert(
  normalizeAppSettings({ shortcuts: { definition: 'Shift+F12' } }).shortcuts
    .definition === 'Shift+F12',
  'custom definition shortcut rejected',
);
assert(
  normalizeAppSettings({ shortcuts: {} }).shortcuts.definition === 'F12',
  'missing definition shortcut should default',
);
assert(
  normalizeAppSettings({ shortcuts: { format: 'Ctrl+Shift+F' } }).shortcuts
    .format === 'Shift+Alt+F',
  'legacy format shortcut should migrate',
);
assert(
  normalizeAppSettings({
    shortcuts: { format: 'Ctrl+Shift+F', objectSearch: 'Ctrl+Alt+F' },
  }).shortcuts.format === 'Ctrl+Shift+F',
  'explicit object search shortcut should keep format unchanged',
);
assert(normalizeShortcut('ctrl+enter') === 'Ctrl+Enter', 'shortcut normalization failed');
assert(normalizeShortcut('shift+ctrl+f') === 'Ctrl+Shift+F', 'shortcut modifier order wrong');
assert(
  matchesShortcut(
    { key: 'Enter', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
    'Ctrl+Enter',
  ),
  'Ctrl+Enter should match',
);
assert(
  !matchesShortcut(
    { key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false },
    'Ctrl+Enter',
  ),
  'Enter without Ctrl should not match',
);
assert(
  matchesShortcut(
    { key: ' ', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
    'Ctrl+Space',
  ),
  'Ctrl+Space should match',
);

// 片段：默认集、缺失回退、非法条目、方言唯一性与 all 互斥。
const defaultSnippets = normalizeAppSettings({}).snippets;
assert(defaultSnippets.length >= 70, 'default snippets should cover Redgate sources');
assert(
  defaultSnippets.some(
    (snippet) => snippet.prefix === 'ssf' && snippet.dialect === 'all',
  ),
  'ssf should be an all-dialect default',
);
assert(
  defaultSnippets.some(
    (snippet) => snippet.prefix === 'st100' && snippet.dialect === 'mssql',
  ),
  'st100 mssql default missing',
);
assert(
  defaultSnippets.some(
    (snippet) => snippet.prefix === 'st100' && snippet.dialect === 'mysql',
  ),
  'st100 mysql default missing',
);

const customSnippets = normalizeAppSettings({
  snippets: [
    {
      id: 's1',
      prefix: '  ssf  ',
      name: '  test  ',
      group: '  DDL  ',
      sql: 'SELECT 1 ',
      dialect: 'mssql',
      enabled: false,
    },
  ],
}).snippets;
assert(customSnippets.length === 1, 'custom snippet should normalize');
assert(customSnippets[0].prefix === 'ssf', 'snippet prefix should trim');
assert(customSnippets[0].name === 'test', 'snippet name should trim');
assert(customSnippets[0].group === 'DDL', 'snippet group should trim');
assert(customSnippets[0].sql === 'SELECT 1 ', 'snippet sql trailing space should be preserved');
assert(customSnippets[0].enabled === false, 'snippet enabled=false should be preserved');

assert(
  normalizeAppSettings({ snippets: [] }).snippets.length === 0,
  'explicit empty snippet list should stay empty',
);
assert(
  normalizeAppSettings({
    snippets: [{ prefix: 'bad prefix', sql: 'SELECT 1', dialect: 'all' }],
  }).snippets.length === 0,
  'invalid prefix should be dropped',
);
assert(
  normalizeAppSettings({
    snippets: [{ prefix: 'bad', sql: '   ', dialect: 'all' }],
  }).snippets.length === 0,
  'empty sql should be dropped',
);
assert(
  normalizeAppSettings({
    snippets: [
      { prefix: 'x', sql: 'SELECT 1', dialect: 'all' },
      { prefix: 'X', sql: 'SELECT 2', dialect: 'mssql' },
    ],
  }).snippets.length === 1,
  'all and specific scopes should conflict',
);
assert(
  normalizeAppSettings({
    snippets: [
      { prefix: 'st100', sql: 'SELECT TOP 100 * FROM ', dialect: 'mssql' },
      { prefix: 'ST100', sql: 'SELECT * FROM  LIMIT 100', dialect: 'mysql' },
    ],
  }).snippets.length === 2,
  'same prefix should coexist across mssql/mysql',
);
const fallbackDialect = normalizeAppSettings({
  snippets: [{ prefix: 'x', sql: 'SELECT 1', dialect: 'oracle' }],
}).snippets;
assert(
  fallbackDialect.length === 1 && fallbackDialect[0].dialect === 'all',
  'unknown snippet dialect should fall back to all',
);

console.log('settings check passed');
