/**
 * 执行计划的小型方言无关工具。
 *
 * 这里只放主进程和纯逻辑测试都会用到的字符串判断，不涉及任何 IPC 或驱动。
 */

/** 去掉语句末尾的分号与空白；`EXPLAIN` 前缀不能再跟分号。 */
export function stripExplainSemicolon(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '');
}

/**
 * MySQL 系是否因为服务器不支持 `EXPLAIN FORMAT=JSON` 而失败。
 *
 * 只识别明确的“格式不支持”错误；普通语法错误、对象不存在、权限错误不能降级，
 * 否则第二次 `EXPLAIN` 会用新的错误覆盖原始错误。
 */
export function isExplainJsonUnsupported(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /FORMAT\s*=\s*JSON|JSON\s+(?:format|output)?\s*(?:is\s+)?not\s+supported|unknown\s+format/i.test(
    message,
  );
}

/**
 * MySQL / MariaDB 在 EXPLAIN 后会把改写后的语句作为 Note 1003 返回，
 * 形如「1003: select#1 改写后的 SELECT」。这只是计划器回显，不是用户需要的警告。
 */
export function isExplainRewriteNote(code: number, message: string): boolean {
  return code === 1003 && /^\s*\/\* select#\d+ \*\//.test(message);
}

/** MSSQL SHOWPLAN 权限不足：属于会话级失败，脚本循环应停止后续语句。 */
export function isShowplanPermissionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /SHOWPLAN\s+permission\s+denied/i.test(message);
}

/** 去掉注释与字符串/引号标识符，避免把字面量里的 INTO/FOR UPDATE 当成语法。 */
function stripSqlNoise(sql: string): string {
  return sql
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
    .replace(/`(?:``|[^`])*`/g, '``')
    .replace(/\[(?:\]\]|[^\]])*\]/g, '[]')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/#[^\n]*/g, ' ');
}

/**
 * 实际执行计划会真正执行 SQL。P1 只允许只读 SELECT：
 * - 拒绝 WITH（MSSQL 的 WITH ... UPDATE/DELETE 可能写数据）；
 * - 拒绝 SELECT ... INTO（建表/写文件）与 FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE（加锁）。
 * 这不是权限边界，最终仍由数据库权限与只读连接限制兜底。
 */
export function isActualExplainStatement(sql: string): boolean {
  const cleaned = sql
    .replace(/^\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\s)+/g, '')
    .trim();
  const first = (cleaned.split(/\s+/)[0] ?? '').toLowerCase();
  if (first !== 'select') return false;
  const body = stripSqlNoise(cleaned);
  if (/\binto\b/i.test(body)) return false;
  if (/\bfor\s+(?:update|share)\b/i.test(body)) return false;
  if (/\block\s+in\s+share\s+mode\b/i.test(body)) return false;
  return true;
}
