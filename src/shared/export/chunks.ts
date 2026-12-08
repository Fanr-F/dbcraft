/**
 * 按 UTF-16 长度切分文本，避免把代理对拆到两个块里。
 * 主进程逐块按 UTF-8 写文件，拆开的 lone surrogate 会变成替换字符。
 */
export function splitTextChunks(text: string, chunkSize: number): string[] {
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
    throw new Error('chunkSize 必须是正数。');
  }

  const chunks: string[] = [];
  let offset = 0;
  do {
    let end = Math.min(offset + chunkSize, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        end -= 1;
      }
    }
    if (end <= offset) {
      // chunkSize=1 且正好落在代理对中间时，整对保留在同一个块里。
      end = Math.min(offset + 2, text.length);
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  } while (offset < text.length);

  return chunks;
}
