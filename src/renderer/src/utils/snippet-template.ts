/**
 * 把 Redgate 风格的片段标记转换成 CodeMirror snippet 模板。
 *
 * 支持：
 * - `$CURSOR$` → 最终光标位置（CodeMirror `${0}`）；
 * - `$SELECTEDTEXT$` → 当前选区文本；
 * - `$SELECTIONSTART$` / `$SELECTIONEND$` → 把中间文本变成可 Tab 跳转的字段；
 * - `$table_name$` 等命名标记 → 可 Tab 跳转字段，默认内容为标记名；
 * - 已写好的 CodeMirror `${1:default}` 模板原样保留。
 */

const SELECTED_SENTINEL = '\u0000DBCRAFT_SELECTED_TEXT\u0000';
const CURSOR_SENTINEL = '\u0000DBCRAFT_CURSOR\u0000';
const FIELD_SENTINEL_PREFIX = '\u0001DBCRAFT_FIELD_';
const FIELD_SENTINEL_SUFFIX = '\u0001';
const FIELD_SENTINEL_PATTERN = /\u0001DBCRAFT_FIELD_(\d+)\u0001/g;

const SELECTION_START = '$SELECTIONSTART$';
const SELECTION_END = '$SELECTIONEND$';
const MAX_SELECTION_FIELDS = 50;

export interface SnippetTemplateOptions {
  /** 当前选区文本；用于 `$SELECTEDTEXT$`。 */
  selectedText?: string;
  /** 命名 Literal 的默认值；未提供时使用标记名。 */
  literals?: Record<string, string>;
}

function escapeBraces(text: string): string {
  return text.replace(/[{}]/g, (char) => `\\${char}`);
}

function fieldSentinel(index: number): string {
  return `${FIELD_SENTINEL_PREFIX}${index}${FIELD_SENTINEL_SUFFIX}`;
}

/** 把选区标记对替换成字段占位符，返回剩余文本。 */
function replaceSelectionPairs(
  template: string,
  fields: string[],
  selectedText: string,
): string {
  let text = template;
  let guard = 0;

  while (guard < MAX_SELECTION_FIELDS) {
    guard += 1;
    const startIndex = text.indexOf(SELECTION_START);
    const endIndex = text.indexOf(SELECTION_END);
    if (startIndex < 0 && endIndex < 0) break;

    if (startIndex < 0 || (endIndex >= 0 && endIndex < startIndex)) {
      // Redgate 有些片段写成 END ... START；保留中间文本并变成一个字段。
      if (endIndex < 0) {
        text = text.replace(SELECTION_START, '');
        continue;
      }
      const nextStart = text.indexOf(
        SELECTION_START,
        endIndex + SELECTION_END.length,
      );
      if (nextStart < 0) {
        text = text.replace(SELECTION_END, '');
        continue;
      }
      const content = text.slice(endIndex + SELECTION_END.length, nextStart);
      const index = fields.length;
      fields.push(escapeBraces(content).split(SELECTED_SENTINEL).join(selectedText));
      text =
        text.slice(0, endIndex) +
        fieldSentinel(index) +
        text.slice(nextStart + SELECTION_START.length);
    } else {
      const nextEnd = text.indexOf(
        SELECTION_END,
        startIndex + SELECTION_START.length,
      );
      if (nextEnd < 0) {
        text = text.replace(SELECTION_START, '');
        continue;
      }
      const content = text.slice(startIndex + SELECTION_START.length, nextEnd);
      const index = fields.length;
      fields.push(escapeBraces(content).split(SELECTED_SENTINEL).join(selectedText));
      text =
        text.slice(0, startIndex) +
        fieldSentinel(index) +
        text.slice(nextEnd + SELECTION_END.length);
    }
  }

  return text
    .split(SELECTION_START)
    .join('')
    .split(SELECTION_END)
    .join('');
}

/** 把 Redgate 标记/CodeMirror 模板统一成 CodeMirror snippet 模板。 */
export function toCodeMirrorSnippet(
  sql: string,
  options: SnippetTemplateOptions = {},
): string {
  const selectedText = escapeBraces(options.selectedText ?? '');
  const literals = options.literals ?? {};
  const fields: string[] = [];

  let text = sql.split('$SELECTEDTEXT$').join(SELECTED_SENTINEL);
  text = replaceSelectionPairs(text, fields, selectedText);

  // `$CURSOR$` 只保留第一个，作为最终光标位置。
  let cursorReplaced = false;
  text = text.replace(/\$CURSOR\$/g, () => {
    if (cursorReplaced) return '';
    cursorReplaced = true;
    return CURSOR_SENTINEL;
  });

  // 命名 Literal：同名复用同一个字段编号。
  const namedFields = new Map<string, number>();
  text = text.replace(/\$([A-Za-z_][A-Za-z0-9_]*)\$/g, (match, name: string) => {
    if (name === 'SELECTEDTEXT' || name.startsWith('SELECTION')) return match;
    let index = namedFields.get(name);
    if (index === undefined) {
      index = fields.length;
      fields.push(escapeBraces(literals[name] ?? name));
      namedFields.set(name, index);
    }
    return fieldSentinel(index);
  });

  // 按文本出现顺序编号，保证 Tab 顺序与视觉顺序一致。
  const order = new Map<number, number>();
  for (const match of text.matchAll(FIELD_SENTINEL_PATTERN)) {
    const id = Number(match[1]);
    if (!order.has(id)) order.set(id, order.size + 1);
  }

  text = text.split(SELECTED_SENTINEL).join(selectedText);

  text = text.replace(FIELD_SENTINEL_PATTERN, (_match, rawId: string) => {
    const id = Number(rawId);
    const seq = order.get(id);
    if (seq === undefined) return '';
    const fallback = fields[id] ?? '';
    return `\${${seq}:${fallback}}`;
  });

  return text.split(CURSOR_SENTINEL).join('${0}');
}
