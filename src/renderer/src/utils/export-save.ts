import { splitTextChunks } from '@shared/export/chunks';

const CHUNK_SIZE = 4 * 1024 * 1024;

export interface SaveExportTextResult {
  ok: boolean;
  canceled?: boolean;
  message?: string;
  path?: string;
}

/**
 * 大文本导出：按 4 MB 分块写入主进程，避开 `export:save` 的 50 MB 单条上限。
 * 首块携带文件名并弹出保存对话框；中途失败会通知主进程删除已写入的部分。
 */
export async function saveExportText(
  content: string,
  suggestedName: string,
): Promise<SaveExportTextResult> {
  const api = window.dbcraft;
  if (!api) {
    return { ok: false, message: '未检测到 Electron IPC 桥接。' };
  }

  const requestId = `save-${crypto.randomUUID()}`;
  const chunks = splitTextChunks(content, CHUNK_SIZE);
  let result: SaveExportTextResult = { ok: false, message: '导出未开始。' };
  let sentAny = false;

  try {
    for (let index = 0; index < chunks.length; index += 1) {
      const first = index === 0;
      const final = index === chunks.length - 1;
      const response = await api.export.saveChunk({
        requestId,
        ...(first ? { suggestedName } : {}),
        content: chunks[index],
        final,
      });
      if (!response.ok) {
        if (!first && !response.canceled) {
          await api.export.saveChunk({ requestId, abort: true }).catch(() => undefined);
        }
        return response;
      }
      result = { ok: true, ...(response.path ? { path: response.path } : {}) };
      sentAny = true;
    }
  } catch (cause) {
    if (sentAny) {
      await api.export.saveChunk({ requestId, abort: true }).catch(() => undefined);
    }
    return {
      ok: false,
      message: cause instanceof Error ? cause.message : String(cause),
    };
  }

  return result;
}
