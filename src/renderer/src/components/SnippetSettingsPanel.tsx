import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { SnippetDialect, SqlSnippet } from '@shared/ipc-contract';
import { DEFAULT_SQL_SNIPPETS } from '@shared/snippet-defaults';
import {
  mergeSnippets,
  parseSnippetFile,
  serializeSnippets,
  type ParsedSnippetFile,
} from '@shared/snippet-transfer';
import { snippetScopesConflict } from '@shared/settings';
import { Icon } from './Icon';

const DIALECT_LABELS: Record<SnippetDialect, string> = {
  all: '全部方言',
  mssql: 'MSSQL',
  mysql: 'MySQL 系',
  sqlite: 'SQLite',
};

const DIALECT_OPTIONS: SnippetDialect[] = ['all', 'mssql', 'mysql', 'sqlite'];

type FilterDialect = SnippetDialect | 'any';

interface SnippetDraft {
  prefix: string;
  name: string;
  group: string;
  sql: string;
  dialect: SnippetDialect;
  enabled: boolean;
}

interface SnippetSettingsPanelProps {
  snippets: SqlSnippet[];
  onChange: (snippets: SqlSnippet[]) => void;
}

function toDraft(snippet: SqlSnippet): SnippetDraft {
  return {
    prefix: snippet.prefix,
    name: snippet.name,
    group: snippet.group,
    sql: snippet.sql,
    dialect: snippet.dialect,
    enabled: snippet.enabled,
  };
}

function summary(sql: string): string {
  const firstLine = sql.split(/\r?\n/).find((line) => line.trim().length > 0) ?? '';
  const text = firstLine.replace(/\$CURSOR\$/g, '').trim();
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function validateDraft(
  draft: SnippetDraft,
  snippets: SqlSnippet[],
  editingId: string | null,
): string | null {
  const prefix = draft.prefix.trim();
  if (!/^[A-Za-z0-9_]{1,32}$/.test(prefix)) {
    return '短码需为 1–32 个字母、数字或下划线。';
  }
  if (!draft.sql.trim()) return 'SQL 不能为空。';
  if (draft.sql.length > 20_000) return 'SQL 超过 20,000 字符上限。';
  if (draft.name.trim().length > 80) return '名称不能超过 80 字符。';
  if (draft.group.trim().length > 40) return '分类不能超过 40 字符。';
  if (
    snippets.some(
      (snippet) =>
        snippet.id !== editingId &&
        snippetScopesConflict(
          { prefix, dialect: draft.dialect },
          { prefix: snippet.prefix, dialect: snippet.dialect },
        ),
    )
  ) {
    return '该短码在当前方言作用域下已存在；不同方言可以共用同一短码。';
  }
  return null;
}

export function SnippetSettingsPanel({ snippets, onChange }: SnippetSettingsPanelProps) {
  const [filter, setFilter] = useState<FilterDialect>('any');
  const [groupFilter, setGroupFilter] = useState('any');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<SnippetDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<ParsedSnippetFile | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const groups = Array.from(
    new Set(snippets.map((snippet) => snippet.group).filter(Boolean)),
  ).sort((left, right) => left.localeCompare(right, 'zh-CN'));

  const visible = snippets.filter(
    (snippet) =>
      (filter === 'any' || snippet.dialect === filter) &&
      (groupFilter === 'any' ||
        (groupFilter === '__ungrouped__'
          ? snippet.group === ''
          : snippet.group === groupFilter)),
  );

  const grouped = visible.reduce<Array<{ group: string; items: SqlSnippet[] }>>(
    (result, snippet) => {
      const group = snippet.group || '';
      const existing = result.find((item) => item.group === group);
      if (existing) {
        existing.items.push(snippet);
      } else {
        result.push({ group, items: [snippet] });
      }
      return result;
    },
    [],
  );
  grouped.sort((left, right) =>
    (left.group || '￿').localeCompare(right.group || '￿', 'zh-CN'),
  );

  const startCreate = () => {
    setEditingId('__new__');
    setDraft({
      prefix: '',
      name: '',
      group:
        groupFilter === 'any' || groupFilter === '__ungrouped__' ? '' : groupFilter,
      sql: '',
      dialect: 'all',
      enabled: true,
    });
    setFormError(null);
  };

  const startEdit = (snippet: SqlSnippet) => {
    setEditingId(snippet.id);
    setDraft(toDraft(snippet));
    setFormError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraft(null);
    setFormError(null);
  };

  const saveDraft = () => {
    if (!draft) return;
    const message = validateDraft(draft, snippets, editingId === '__new__' ? null : editingId);
    if (message) {
      setFormError(message);
      return;
    }
    const prefix = draft.prefix.trim();
    const name = draft.name.trim();
    const group = draft.group.trim();
    if (editingId === '__new__') {
      const id = `snippet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      onChange([
        ...snippets,
        { id, prefix, name, group, sql: draft.sql, dialect: draft.dialect, enabled: draft.enabled },
      ]);
    } else {
      onChange(
        snippets.map((snippet) =>
          snippet.id === editingId
            ? {
                ...snippet,
                prefix,
                name,
                group,
                sql: draft.sql,
                dialect: draft.dialect,
                enabled: draft.enabled,
              }
            : snippet,
        ),
      );
    }
    cancelEdit();
  };

  const removeSnippet = (snippet: SqlSnippet) => {
    if (!window.confirm(`删除片段「${snippet.prefix}」？点击设置底部的「保存」后生效。`)) {
      return;
    }
    onChange(snippets.filter((item) => item.id !== snippet.id));
    if (editingId === snippet.id) cancelEdit();
  };

  const restoreDefaults = () => {
    if (!window.confirm('恢复默认片段会覆盖当前片段列表（包括自定义片段），继续？')) return;
    onChange(DEFAULT_SQL_SNIPPETS.map((snippet) => ({ ...snippet })));
    cancelEdit();
  };

  const toggleEnabled = (snippet: SqlSnippet, enabled: boolean) => {
    onChange(
      snippets.map((item) => (item.id === snippet.id ? { ...item, enabled } : item)),
    );
  };

  const exportSnippets = async () => {
    const api = window.dbcraft;
    if (!api) {
      setMessage('未检测到 Electron IPC 桥接。');
      return;
    }
    const result = await api.export.save({
      suggestedName: 'dbcraft-snippets.json',
      content: serializeSnippets(snippets),
    });
    if (result.ok) {
      setMessage(`已导出 ${snippets.length} 条片段。`);
    } else if (!result.canceled) {
      setMessage(result.message);
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const parsed = parseSnippetFile(JSON.parse(await file.text()));
      if (!parsed) {
        setMessage('JSON 结构无法识别：需要 { snippets: [...] } 或片段数组。');
        return;
      }
      if (parsed.snippets.length === 0) {
        setMessage(
          parsed.skipped > 0
            ? `文件中的 ${parsed.skipped} 条片段均无效（短码/SQL/方言不合法）。`
            : '文件中没有片段。',
        );
        return;
      }
      setPendingImport(parsed);
      setMessage(null);
    } catch {
      setMessage('读取或解析 JSON 失败，请检查文件格式。');
    }
  };

  const applyMerge = () => {
    if (!pendingImport) return;
    const result = mergeSnippets(snippets, pendingImport.snippets);
    onChange(result.snippets);
    setMessage(
      `已合并 ${result.added} 条，跳过 ${result.skipped + pendingImport.skipped} 条（冲突/无效/达到上限）。`,
    );
    setPendingImport(null);
  };

  const applyOverwrite = () => {
    if (!pendingImport) return;
    const stamp = Date.now().toString(36);
    const imported = pendingImport.snippets.map((snippet, index) => ({
      ...snippet,
      id: `import-${stamp}-${index}-${snippet.prefix}-${snippet.dialect}`,
    }));
    onChange(imported);
    setMessage(
      `已覆盖为 ${imported.length} 条，跳过 ${pendingImport.skipped} 条无效条目。`,
    );
    setPendingImport(null);
  };

  if (draft) {
    return (
      <div className="snippet-panel">
        <div className="snippet-editor-head">
          <button type="button" className="btn" onClick={cancelEdit}>
            返回列表
          </button>
          <strong>{editingId === '__new__' ? '新增片段' : '编辑片段'}</strong>
        </div>

        <div className="snippet-form">
          <label className="field">
            <span>短码</span>
            <input
              autoFocus
              value={draft.prefix}
              maxLength={32}
              placeholder="如 ssf"
              onChange={(event) => setDraft({ ...draft, prefix: event.target.value })}
            />
          </label>
          <label className="field">
            <span>名称</span>
            <input
              value={draft.name}
              maxLength={80}
              placeholder="可空，用于补全弹层右侧说明"
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>
          <label className="field">
            <span>分类</span>
            <input
              list="snippet-group-options"
              value={draft.group}
              maxLength={40}
              placeholder="如 查询 / DDL / 自定义"
              onChange={(event) => setDraft({ ...draft, group: event.target.value })}
            />
            <datalist id="snippet-group-options">
              {groups.map((group) => (
                <option key={group} value={group} />
              ))}
            </datalist>
          </label>
          <label className="field">
            <span>方言</span>
            <select
              value={draft.dialect}
              onChange={(event) =>
                setDraft({ ...draft, dialect: event.target.value as SnippetDialect })
              }
            >
              {DIALECT_OPTIONS.map((dialect) => (
                <option key={dialect} value={dialect}>
                  {DIALECT_LABELS[dialect]}
                </option>
              ))}
            </select>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
            />
            启用（出现在补全中）
          </label>
          <label className="field snippet-sql-field">
            <span>SQL</span>
            <textarea
              value={draft.sql}
              maxLength={20_000}
              spellCheck={false}
              placeholder="插入文本；可用 $CURSOR$、$table_name$ 或 ${1:default}"
              onChange={(event) => setDraft({ ...draft, sql: event.target.value })}
            />
          </label>
          <p className="form-note">
            输入短码后按 Tab 或回车插入。`$CURSOR$` 定位最终光标；`$name$` 或{' '}
            <code>{'${1:default}'}</code> 会变成可 Tab 跳转的字段；`$SELECTEDTEXT$` 插入当前选区。
          </p>
          {formError && <div className="form-error">{formError}</div>}
          <div className="snippet-editor-actions">
            <button type="button" className="btn" onClick={cancelEdit}>
              取消
            </button>
            <button type="button" className="btn btn-primary" onClick={saveDraft}>
              保存片段
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="snippet-panel">
      <div className="snippet-toolbar">
        <button type="button" className="btn" onClick={startCreate}>
          <Icon name="plus" size={12} /> 新增片段
        </button>
        <button type="button" className="btn" onClick={restoreDefaults}>
          恢复默认片段
        </button>
        <button type="button" className="btn" onClick={() => fileInputRef.current?.click()}>
          导入 JSON…
        </button>
        <button type="button" className="btn" onClick={() => void exportSnippets()}>
          导出 JSON…
        </button>
        <input
          ref={fileInputRef}
          className="snippet-file-input"
          type="file"
          accept=".json,application/json"
          aria-label="导入片段 JSON"
          onChange={(event) => void handleImportFile(event)}
        />
        <span className="spacer" />
        <select
          aria-label="按方言筛选片段"
          value={filter}
          onChange={(event) => setFilter(event.target.value as FilterDialect)}
        >
          <option value="any">全部作用域</option>
          {DIALECT_OPTIONS.map((dialect) => (
            <option key={dialect} value={dialect}>
              {DIALECT_LABELS[dialect]}
            </option>
          ))}
        </select>
        <select
          aria-label="按分类筛选片段"
          value={groupFilter}
          onChange={(event) => setGroupFilter(event.target.value)}
        >
          <option value="any">全部分类</option>
          <option value="__ungrouped__">未分类</option>
          {groups.map((group) => (
            <option key={group} value={group}>
              {group}
            </option>
          ))}
        </select>
      </div>

      <p className="form-note snippet-hint">
        片段会出现在补全列表中；输入短码后按 Tab 或回车插入。默认片段来自内置转换集，可编辑、禁用或删除。
      </p>

      {pendingImport && (
        <div className="snippet-import-banner">
          <span>
            将导入 {pendingImport.snippets.length} 条，跳过 {pendingImport.skipped} 条无效条目；
            导入后仍需点设置底部「保存」。
          </span>
          <div className="snippet-import-actions">
            <button type="button" className="btn btn-primary" onClick={applyMerge}>
              合并
            </button>
            <button type="button" className="btn btn-danger" onClick={applyOverwrite}>
              覆盖
            </button>
            <button type="button" className="btn" onClick={() => setPendingImport(null)}>
              取消
            </button>
          </div>
        </div>
      )}

      {message && <p className="form-note snippet-message">{message}</p>}

      {visible.length === 0 ? (
        <div className="history-empty">没有匹配的片段</div>
      ) : (
        <div className="snippet-list">
          <div className="snippet-row snippet-row-head" aria-hidden="true">
            <span>启用</span>
            <span>短码</span>
            <span>名称</span>
            <span>方言</span>
            <span>SQL</span>
            <span />
          </div>
          {grouped.map(({ group, items }) => (
            <div className="snippet-group" key={group || '__ungrouped__'}>
              <div className="snippet-group-head">
                <span>{group || '未分类'}</span>
                <span className="snippet-group-count">{items.length}</span>
              </div>
              {items.map((snippet) => (
                <div
                  className={`snippet-row${snippet.enabled ? '' : ' is-disabled'}`}
                  key={snippet.id}
                >
                  <span>
                    <input
                      type="checkbox"
                      aria-label={`启用片段 ${snippet.prefix}`}
                      checked={snippet.enabled}
                      onChange={(event) => toggleEnabled(snippet, event.target.checked)}
                    />
                  </span>
                  <code className="snippet-prefix">{snippet.prefix}</code>
                  <span className="snippet-name">{snippet.name || '—'}</span>
                  <span>{DIALECT_LABELS[snippet.dialect]}</span>
                  <span className="snippet-sql-summary" title={snippet.sql}>
                    {summary(snippet.sql)}
                  </span>
                  <span className="snippet-row-actions">
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`编辑片段 ${snippet.prefix}`}
                      title="编辑"
                      onClick={() => startEdit(snippet)}
                    >
                      <Icon name="script" size={12} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`删除片段 ${snippet.prefix}`}
                      title="删除"
                      onClick={() => removeSnippet(snippet)}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
