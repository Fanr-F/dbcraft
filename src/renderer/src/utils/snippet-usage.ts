/**
 * 片段使用频率：记录插入次数/最近使用时间，用于补全排序。
 *
 * 只存片段 id 和计数，不存 SQL；localStorage 不可用时静默降级。
 */

export const SNIPPET_USAGE_KEY = 'dbcraft:snippet-usage:v1';
const MAX_ENTRIES = 500;

export interface SnippetUsageEntry {
  count: number;
  lastUsed: number;
}

export type SnippetUsageMap = Record<string, SnippetUsageEntry>;

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadSnippetUsage(): SnippetUsageMap {
  const storage = safeStorage();
  if (!storage) return {};
  try {
    const raw = JSON.parse(storage.getItem(SNIPPET_USAGE_KEY) ?? '{}') as unknown;
    if (typeof raw !== 'object' || raw === null) return {};
    const result: SnippetUsageMap = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue;
      const entry = value as Record<string, unknown>;
      const count = Number(entry.count);
      const lastUsed = Number(entry.lastUsed);
      if (!Number.isFinite(count) || count <= 0) continue;
      if (!Number.isFinite(lastUsed) || lastUsed <= 0) continue;
      result[id] = { count: Math.min(1_000_000, Math.floor(count)), lastUsed };
    }
    return pruneSnippetUsage(result);
  } catch {
    return {};
  }
}

/** 记录一次片段插入；超出上限时淘汰最久未使用的条目。 */
export function recordSnippetUsage(id: string, now = Date.now()): void {
  if (!id) return;
  const storage = safeStorage();
  if (!storage) return;
  const usage = loadSnippetUsage();
  const existing = usage[id];
  usage[id] = {
    count: Math.min(1_000_000, (existing?.count ?? 0) + 1),
    lastUsed: now,
  };
  try {
    storage.setItem(SNIPPET_USAGE_KEY, JSON.stringify(pruneSnippetUsage(usage)));
  } catch {
    // 存储满/禁用时忽略，不影响插入。
  }
}

/**
 * 使用频率加权：次数最多贡献 40 分，最近使用最多 12 分。
 * 只用于同前缀/同类型附近的排序，不会压过完全匹配。
 */
export function snippetUsageBoost(
  usage: SnippetUsageMap,
  id: string,
  now = Date.now(),
): number {
  const entry = usage[id];
  if (!entry) return 0;
  const ageDays = Math.max(0, now - entry.lastUsed) / 86_400_000;
  const recency = ageDays < 1 ? 12 : ageDays < 7 ? 6 : ageDays < 30 ? 2 : 0;
  return Math.min(20, entry.count) * 2 + recency;
}

/** 限制条目数，按最近使用时间保留。 */
export function pruneSnippetUsage(
  usage: SnippetUsageMap,
  maxEntries = MAX_ENTRIES,
): SnippetUsageMap {
  const entries = Object.entries(usage);
  if (entries.length <= maxEntries) return usage;
  entries.sort((left, right) => right[1].lastUsed - left[1].lastUsed);
  return Object.fromEntries(entries.slice(0, maxEntries));
}
