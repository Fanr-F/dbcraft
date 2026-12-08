import type { DatabaseType, DdlObjectKind } from '../../../shared/ipc-contract';

/**
 * F12「转到定义」的纯词法解析。
 *
 * 只负责从光标处提取对象名（裸标识符 / `[]` / `""` / 反引号、多段限定名），
 * 以及给出「关系 / 例程 / 函数」提示；对象是否存在、如何读 DDL 由调用方决定。
 * 光标在字符串、注释或变量（`@p1`）里时返回 null。
 */

export type DefinitionHint = 'relation' | 'routine' | 'function';

export interface DefinitionTarget {
  /** 去引号后的分段，例如 `dbo.My Proc` → ['dbo', 'My Proc']。 */
  parts: string[];
  /** 原文（保留引号与空白），用于提示。 */
  raw: string;
  hint: DefinitionHint | null;
}

/** 按方言拆出的查询目标。 */
export interface DefinitionQuery {
  database?: string;
  /** 仅 MSSQL 有 schema。 */
  schema?: string;
  name: string;
}

/** 候选类型只需要类型与 schema 即可参与选择。 */
export interface DefinitionCandidateLike {
  type: DdlObjectKind;
  schema?: string;
}

/** MSSQL 的 `schema()` 对 dbo 返回短名（`sp_x`），非 dbo 返回 `schema.name`。 */
export function definitionObjectBaseName(
  dialect: DatabaseType,
  object: { name: string; schema?: string },
): string {
  if (dialect !== 'mssql' || !object.schema) return object.name;
  const prefix = `${object.schema}.`;
  return object.name.toLowerCase().startsWith(prefix.toLowerCase())
    ? object.name.slice(prefix.length)
    : object.name;
}

/**
 * 读取 DDL 用的限定名。
 * MSSQL 跨库时 `OBJECT_ID('[db].[name]')` 会把 db 当成 schema，必须补回 `dbo`/原 schema。
 */
export function qualifiedDefinitionName(
  dialect: DatabaseType,
  object: { name: string; schema?: string },
): string {
  if (dialect !== 'mssql' || !object.schema) return object.name;
  const prefix = `${object.schema}.`;
  return object.name.toLowerCase().startsWith(prefix.toLowerCase())
    ? object.name
    : `${object.schema}.${object.name}`;
}

const QUOTED_PART =
  '(?:\\[(?:[^\\]]|\\]\\])*\\]|"(?:[^"]|"")*"|`(?:[^`]|``)*`)';
const BARE_PART = '[\\p{L}\\p{N}_$#@]+';
const IDENT_PART = `(?:${QUOTED_PART}|${BARE_PART})`;
/** 允许 `db..object`（省略 schema）这种中间空段。 */
const CHAIN_RE = new RegExp(
  `${IDENT_PART}(?:\\s*\\.\\s*${IDENT_PART}?)*`,
  'gu',
);
const MAX_PARTS = 4;
const MAX_RAW_LENGTH = 512;

type LexState = 'code' | 'string' | 'comment' | 'identifier';

/** 跳过 `[x]` / `"x"` / `` `x` ``，返回闭合符号所在下标（未闭合时返回文本末尾）。 */
function skipQuoted(text: string, start: number, close: string): number {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === close) {
      if (text[index + 1] === close) {
        index += 2;
        continue;
      }
      return index;
    }
    index += 1;
  }
  return text.length - 1;
}

/** 跳过块注释；支持 SQL Server 的嵌套注释，返回闭合 `/` 的下标。 */
function skipBlockComment(text: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    if (text[index] === '/' && text[index + 1] === '*') {
      depth += 1;
      index += 2;
      continue;
    }
    if (text[index] === '*' && text[index + 1] === '/') {
      depth -= 1;
      index += 2;
      if (depth <= 0) return index - 1;
      continue;
    }
    index += 1;
  }
  return text.length - 1;
}

/** 光标处是否位于字符串 / 注释 / 引号标识符内部。 */
function stateAt(text: string, pos: number): LexState {
  let index = 0;
  while (index < pos) {
    const char = text[index];
    if (char === "'") {
      const end = skipQuoted(text, index, "'");
      if (pos <= end) return 'string';
      index = end + 1;
      continue;
    }
    if (char === '-' && text[index + 1] === '-') {
      const newline = text.indexOf('\n', index + 2);
      const end = newline === -1 ? text.length : newline;
      if (pos <= end) return 'comment';
      index = end + 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = skipBlockComment(text, index);
      if (pos <= end) return 'comment';
      index = end + 1;
      continue;
    }
    if (char === '[' || char === '"' || char === '`') {
      const end = skipQuoted(text, index, char === '[' ? ']' : char);
      if (pos <= end) return 'identifier';
      index = end + 1;
      continue;
    }
    index += 1;
  }
  return 'code';
}

/** 拆开一段限定名；保留 `db..object` 中间的空段，引号内的点不当分隔符。 */
function splitParts(raw: string): string[] {
  const parts: string[] = [];
  let current = '';
  let index = 0;

  const push = () => {
    parts.push(current);
    current = '';
  };

  while (index < raw.length) {
    const char = raw[index];
    if (char === '.') {
      push();
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '[' || char === '"' || char === '`') {
      const close = char === '[' ? ']' : char;
      index += 1;
      while (index < raw.length) {
        if (raw[index] === close) {
          if (raw[index + 1] === close) {
            current += close;
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        current += raw[index];
        index += 1;
      }
      continue;
    }
    const start = index;
    while (index < raw.length && raw[index] !== '.' && !/\s/.test(raw[index]!)) {
      index += 1;
    }
    current += raw.slice(start, index);
  }
  push();
  return parts;
}

/** 根据前一个关键字 / 后面的 `(` 猜测对象类别，用于同名表与存储过程之间的取舍。 */
function hintAt(text: string, start: number, end: number): DefinitionHint | null {
  const before = text.slice(Math.max(0, start - 160), start).replace(/[\s(]+$/, '');
  const word = /([\p{L}_]+)$/u.exec(before)?.[1]?.toUpperCase() ?? '';
  if (
    word === 'EXEC' ||
    word === 'EXECUTE' ||
    word === 'CALL' ||
    word === 'PROCEDURE' ||
    word === 'PROC' ||
    word === 'FUNCTION'
  ) {
    return 'routine';
  }
  const after = text.slice(end, end + 40).replace(/^\s+/, '');
  if (after.startsWith('(')) return 'function';
  if (
    word === 'FROM' ||
    word === 'JOIN' ||
    word === 'UPDATE' ||
    word === 'INTO' ||
    word === 'TABLE' ||
    word === 'VIEW' ||
    word === 'TRUNCATE' ||
    word === 'REFERENCES'
  ) {
    return 'relation';
  }
  return null;
}

/**
 * 提取光标处的对象名。光标恰好落在标识符末尾（常见于刚输完名字）也算命中。
 * 变量、临时表、超过四段的名字返回 null。
 */
export function extractDefinitionTarget(
  text: string,
  pos: number,
): DefinitionTarget | null {
  if (!text || pos < 0 || pos > text.length) return null;
  const state = stateAt(text, pos);
  if (state === 'string' || state === 'comment') return null;

  for (const match of text.matchAll(CHAIN_RE)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const end = start + raw.length;
    if (pos < start || pos > end) continue;
    if (raw.length > MAX_RAW_LENGTH) return null;
    const parts = splitParts(raw);
    if (parts.length === 0 || parts.length > MAX_PARTS) return null;
    // `a.` / `db..` 这类末尾空段表示名称还没写完，不当作对象。
    if (parts[parts.length - 1] === '') return null;
    if (
      parts.some(
        (part) => part.startsWith('@') || part.startsWith('#'),
      )
    ) {
      return null;
    }
    return { parts, raw, hint: hintAt(text, start, end) };
  }
  return null;
}

/**
 * 按方言把分段名映射为查询目标：
 * - MSSQL：`name` / `schema.name` / `database.schema.name`；`database..name` 的
 *   空 schema 按 SQL Server 默认 schema `dbo` 处理
 * - MySQL 系 / SQLite：`name` / `database.name`
 */
export function resolveDefinitionQuery(
  target: DefinitionTarget,
  dialect: DatabaseType,
  defaultDatabase?: string,
): DefinitionQuery | null {
  const parts = target.parts;
  if (parts.length === 0 || parts.length > 3) return null;

  if (dialect === 'mssql') {
    if (parts.length === 1) {
      return defaultDatabase
        ? { database: defaultDatabase, name: parts[0]! }
        : { name: parts[0]! };
    }
    if (parts.length === 2) {
      return defaultDatabase
        ? { database: defaultDatabase, schema: parts[0], name: parts[1]! }
        : { schema: parts[0], name: parts[1]! };
    }
    return {
      database: parts[0],
      schema: parts[1] || 'dbo',
      name: parts[2]!,
    };
  }

  if (parts.length > 2 || parts.some((part) => part.length === 0)) return null;
  if (parts.length === 2) return { database: parts[0], name: parts[1]! };
  return defaultDatabase
    ? { database: defaultDatabase, name: parts[0]! }
    : { name: parts[0]! };
}

/** 候选类型的优先顺序；提示命不中时退化为全部候选。 */
export function definitionTypeOrder(
  hint: DefinitionHint | null,
): DdlObjectKind[] {
  if (hint === 'routine') return ['procedure', 'function'];
  if (hint === 'function') return ['function', 'procedure'];
  if (hint === 'relation') return ['table', 'view', 'function'];
  return ['table', 'view', 'procedure', 'function', 'trigger'];
}

/** 从同名候选中挑一个：先按提示的类型优先，再优先 dbo（MSSQL）。 */
export function chooseDefinitionCandidate<T extends DefinitionCandidateLike>(
  candidates: readonly T[],
  hint: DefinitionHint | null,
  dialect?: DatabaseType,
): T | null {
  if (candidates.length === 0) return null;
  const order = definitionTypeOrder(hint);
  const rankOf = (type: DdlObjectKind): number => {
    const index = order.indexOf(type);
    return index === -1 ? order.length : index;
  };
  const bestRank = Math.min(...candidates.map((item) => rankOf(item.type)));
  const typed = candidates.filter((item) => rankOf(item.type) === bestRank);
  if (dialect === 'mssql') {
    const dbo = typed.filter(
      (item) => (item.schema ?? '').toLowerCase() === 'dbo',
    );
    if (dbo.length > 0) return dbo[0] ?? null;
  }
  return typed[0] ?? null;
}
