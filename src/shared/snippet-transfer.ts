import type { SqlSnippet } from './ipc-contract';
import { normalizeSnippets, snippetScopesConflict } from './settings.ts';

export const SNIPPET_FILE_VERSION = 1;

export interface SnippetFile {
  version: number;
  exportedAt: string;
  snippets: SqlSnippet[];
}

export interface ParsedSnippetFile {
  snippets: SqlSnippet[];
  /** 文件里存在但归一化时被丢弃的条目数。 */
  skipped: number;
}

/** 生成导出 JSON；包含默认片段与自定义片段。 */
export function serializeSnippets(snippets: SqlSnippet[]): string {
  const file: SnippetFile = {
    version: SNIPPET_FILE_VERSION,
    exportedAt: new Date().toISOString(),
    snippets,
  };
  return JSON.stringify(file, null, 2);
}

/**
 * 解析导入 JSON：支持 `{ version, exportedAt, snippets }` 或裸数组。
 * 返回 null 表示结构不可识别。
 */
export function parseSnippetFile(raw: unknown): ParsedSnippetFile | null {
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>;
    if (!Array.isArray(record.snippets)) return null;
    list = record.snippets;
  } else {
    return null;
  }

  const normalized = normalizeSnippets(list);
  return {
    snippets: normalized,
    skipped: list.length - normalized.length,
  };
}

/** 合并导入：保留现有片段，跳过短码/方言冲突与重复；导入项重新分配 id。 */
export function mergeSnippets(
  existing: SqlSnippet[],
  imported: SqlSnippet[],
): { snippets: SqlSnippet[]; added: number; skipped: number } {
  const stamp = Date.now().toString(36);
  const result = [...existing];
  let added = 0;
  let skipped = 0;

  for (const [index, snippet] of imported.entries()) {
    if (result.length >= 200) {
      skipped += 1;
      continue;
    }
    if (result.some((item) => snippetScopesConflict(item, snippet))) {
      skipped += 1;
      continue;
    }
    result.push({
      ...snippet,
      id: `import-${stamp}-${index}-${snippet.prefix}-${snippet.dialect}`,
    });
    added += 1;
  }

  return { snippets: result, added, skipped };
}
