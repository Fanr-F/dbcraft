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

/** MSSQL SHOWPLAN 权限不足：属于会话级失败，脚本循环应停止后续语句。 */
export function isShowplanPermissionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /SHOWPLAN\s+permission\s+denied/i.test(message);
}
