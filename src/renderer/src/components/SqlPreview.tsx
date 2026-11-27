import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { tokenizeSql, type SqlTokenType } from '../utils/sql-highlight';

/** 复用编辑器的高亮色：这里只挂 class，颜色仍在 styles.css 里按主题定义。 */
const TOKEN_CLASS: Record<SqlTokenType, string> = {
  keyword: 'cm-sql-keyword',
  function: 'cm-sql-function',
  string: 'cm-sql-string',
  comment: 'cm-sql-comment',
  number: 'cm-sql-number',
  identifier: '',
  operator: 'cm-sql-operator',
  whitespace: '',
};

interface MatchRange {
  start: number;
  end: number;
}

interface Segment {
  text: string;
  match: boolean;
}

/** 大小写不敏感的字面量命中区间；不解析正则。 */
function findMatches(text: string, needle: string): MatchRange[] {
  if (!needle) return [];
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const ranges: MatchRange[] = [];
  let cursor = 0;

  while (cursor <= lowerText.length - lowerNeedle.length) {
    const index = lowerText.indexOf(lowerNeedle, cursor);
    if (index < 0) break;
    ranges.push({ start: index, end: index + lowerNeedle.length });
    cursor = index + lowerNeedle.length;
  }

  return ranges;
}

/** 把单个 token 按搜索命中区间切成普通/高亮片段，命中可以跨 token 边界。 */
function splitByMatches(
  text: string,
  offset: number,
  ranges: MatchRange[],
): Segment[] {
  const segments: Segment[] = [];
  let cursor = 0;

  for (const range of ranges) {
    const start = Math.max(range.start, offset);
    const end = Math.min(range.end, offset + text.length);
    if (end <= start) continue;

    const localStart = start - offset;
    const localEnd = end - offset;
    if (localStart > cursor) {
      segments.push({ text: text.slice(cursor, localStart), match: false });
    }
    segments.push({ text: text.slice(localStart, localEnd), match: true });
    cursor = localEnd;
  }

  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }

  return segments;
}

interface SqlPreviewProps {
  sql: string;
  /** 搜索词；非空时在预览内额外高亮命中片段。 */
  highlight?: string;
  className?: string;
}

/**
 * 只读 SQL 预览：用 `tokenizeSql` 做语法高亮，不做编辑、不引入 CodeMirror 实例。
 * 用于历史记录的右侧详情，保持和编辑器一致的关键字/字符串/注释配色。
 */
export function SqlPreview({ sql, highlight = '', className }: SqlPreviewProps) {
  const tokens = useMemo(() => {
    const ranges = findMatches(sql, highlight.trim());
    let offset = 0;
    return tokenizeSql(sql).map((token) => {
      const start = offset;
      offset += token.text.length;
      return { ...token, start, segments: splitByMatches(token.text, start, ranges) };
    });
  }, [sql, highlight]);

  return (
    <pre className={`sql-preview${className ? ` ${className}` : ''}`}>
      <code>
        {tokens.map((token, index) => {
          const tokenClass = TOKEN_CLASS[token.type];
          const children: ReactNode[] =
            token.segments.length === 0
              ? [token.text]
              : token.segments.map((segment, segmentIndex) =>
                  segment.match ? (
                    <mark
                      key={`${index}-${segmentIndex}`}
                      className="history-match"
                    >
                      {segment.text}
                    </mark>
                  ) : (
                    <span key={`${index}-${segmentIndex}`}>{segment.text}</span>
                  ),
                );
          return tokenClass ? (
            <span key={index} className={tokenClass}>
              {children}
            </span>
          ) : (
            <span key={index}>{children}</span>
          );
        })}
      </code>
    </pre>
  );
}
