import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { isDatabaseSelectable } from '@shared/dialect/database-state';
import type {
  DatabaseInfo,
  DatabaseType,
  ObjectSearchItem,
  ObjectSearchResult,
  ObjectSearchType,
} from '@shared/ipc-contract';
import {
  OBJECT_SEARCH_TYPES,
  OBJECT_SEARCH_TYPE_LABELS,
  objectSearchItemKey,
  supportedObjectSearchTypes,
} from '@shared/object-search';
import type {
  ObjectSearchRuntime,
  ObjectSearchState,
  SavedConnection,
  SessionStatus,
} from '../types';
import { tokenizeSql } from '../utils/sql-highlight';
import { Icon } from './Icon';

const TYPE_ICONS: Record<ObjectSearchType, 'script' | 'view' | 'table'> = {
  procedure: 'script',
  function: 'script',
  view: 'view',
  trigger: 'script',
  table: 'table',
};

const RESULT_LIMITS = [100, 200, 500, 1000] as const;

interface PreviewState {
  key: string;
  status: 'loading' | 'ok' | 'error';
  ddl?: string;
  message?: string;
}

export interface ObjectSearchTabProps {
  dialect: DatabaseType;
  connection: SavedConnection | null;
  connectionDeleted: boolean;
  sessionStatus: SessionStatus;
  sessionMessage?: string;
  currentDatabase: string | null;
  databases: DatabaseInfo[];
  state: ObjectSearchState;
  runtime: ObjectSearchRuntime | null;
  onStateChange: (patch: Partial<ObjectSearchState>) => void;
  /** overrides 用于「加载更多」直接提高本次上限，避免 setState 后读到旧值。 */
  onRun: (overrides?: Partial<ObjectSearchState>) => void;
  onCancel: () => void;
  onReconnect: () => void;
  onSelectItem: (key: string | null) => void;
  onOpenDefinition: (item: ObjectSearchItem) => void;
  onOpenData: (item: ObjectSearchItem) => void;
  onGenerateCall: (item: ObjectSearchItem) => void;
  onCopyDdl: (item: ObjectSearchItem) => void;
  onCopyName: (item: ObjectSearchItem) => void;
  onLoadDefinition: (
    item: ObjectSearchItem,
  ) => Promise<{ ok: boolean; ddl?: string; message?: string }>;
}

function matchesDialectType(dialect: DatabaseType, type: ObjectSearchType): boolean {
  return supportedObjectSearchTypes(dialect).includes(type);
}

function itemTypeLabel(type: ObjectSearchType): string {
  return OBJECT_SEARCH_TYPE_LABELS[type];
}

function highlightText(text: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  if (!lowerNeedle || !lowerText.includes(lowerNeedle)) return text;

  const parts: ReactNode[] = [];
  let cursor = 0;
  let index = lowerText.indexOf(lowerNeedle);
  let key = 0;
  while (index >= 0) {
    if (index > cursor) parts.push(text.slice(cursor, index));
    parts.push(<mark key={`mark-${key}`}>{text.slice(index, index + needle.length)}</mark>);
    key += 1;
    cursor = index + needle.length;
    index = lowerText.indexOf(lowerNeedle, cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function renderSql(text: string, query: string): ReactNode {
  return tokenizeSql(text).map((token, index) => (
    <span key={index} className={`tok-${token.type}`}>
      {highlightText(token.text, query)}
    </span>
  ));
}

function resultCountLabel(result: ObjectSearchResult | null): string {
  if (!result || !result.ok) return '';
  return `${result.items.length}${result.truncated ? '+' : ''} 条`;
}

export function ObjectSearchTab({
  dialect,
  connection,
  connectionDeleted,
  sessionStatus,
  sessionMessage,
  currentDatabase,
  databases,
  state,
  runtime,
  onStateChange,
  onRun,
  onCancel,
  onReconnect,
  onSelectItem,
  onOpenDefinition,
  onOpenData,
  onGenerateCall,
  onCopyDdl,
  onCopyName,
  onLoadDefinition,
}: ObjectSearchTabProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const previewCache = useRef(new Map<string, PreviewState>());
  const loadDefinitionRef = useRef(onLoadDefinition);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    loadDefinitionRef.current = onLoadDefinition;
  }, [onLoadDefinition]);

  const result = runtime?.result && runtime.result.ok ? runtime.result : null;
  const resultError =
    (runtime?.result && !runtime.result.ok ? runtime.result.message : null) ??
    runtime?.error ??
    null;
  const items = result?.items ?? [];
  const selectedItem = useMemo(
    () => items.find((item) => objectSearchItemKey(item) === runtime?.selectedKey) ?? null,
    [items, runtime?.selectedKey],
  );
  const searching = runtime?.status === 'searching';
  const ready = sessionStatus === 'ready';
  const queryLength = state.query.trim().length;
  // 单库搜索：用户选中的库优先，未选时用搜索页签会话当前库。
  const selectedDatabase =
    (state.scope === 'current-database' ? state.database : undefined)?.trim() ||
    (currentDatabase ?? '').trim();
  const selectableDatabases = useMemo(
    () => databases.filter(isDatabaseSelectable),
    [databases],
  );
  const databaseNames = useMemo(
    () => selectableDatabases.map((database) => database.name),
    [selectableDatabases],
  );
  // 会话没有当前库时，默认选中列表里的第一个可访问库；与 App 的请求兜底保持一致。
  const effectiveDatabase = databaseNames.includes(selectedDatabase)
    ? selectedDatabase
    : databaseNames[0] ?? '';
  const canSearch =
    ready &&
    !connectionDeleted &&
    !searching &&
    queryLength >= 2 &&
    state.types.length > 0 &&
    (state.scope !== 'current-database' || Boolean(effectiveDatabase));

  const groups = useMemo(
    () =>
      OBJECT_SEARCH_TYPES.map((type) => ({
        type,
        items: items.filter((item) => item.type === type),
      })).filter((group) => group.items.length > 0),
    [items],
  );

  // 新结果到达后清掉上一次的预览缓存。
  useEffect(() => {
    previewCache.current.clear();
    setPreview(null);
  }, [runtime?.result]);

  useEffect(() => {
    if (!selectedItem || selectedItem.type === 'table') {
      setPreview(null);
      return;
    }
    const key = objectSearchItemKey(selectedItem);
    const cached = previewCache.current.get(key);
    if (cached) {
      setPreview(cached);
      return;
    }
    if (selectedItem.definitionUnavailable === 'no-definition') {
      setPreview({
        key,
        status: 'error',
        message: '该对象没有 SQL 定义（CLR/扩展存储过程）。',
      });
      return;
    }

    let active = true;
    setPreview({ key, status: 'loading' });
    void loadDefinitionRef
      .current(selectedItem)
      .then((loaded) => {
        if (!active) return;
        const next: PreviewState = loaded.ok && loaded.ddl
          ? { key, status: 'ok', ddl: loaded.ddl }
          : { key, status: 'error', message: loaded.message ?? '无法读取对象定义。' };
        previewCache.current.set(key, next);
        while (previewCache.current.size > 20) {
          const oldest = previewCache.current.keys().next().value;
          if (oldest === undefined) break;
          previewCache.current.delete(oldest);
        }
        setPreview(next);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const next: PreviewState = {
          key,
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        };
        previewCache.current.set(key, next);
        setPreview(next);
      });

    return () => {
      active = false;
    };
    // selectedItem 由 runtime.selectedKey/items 派生，依赖键即可避免对象引用变化导致重复请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime?.selectedKey, items]);

  const toggleType = (type: ObjectSearchType) => {
    const next = state.types.includes(type)
      ? state.types.filter((item) => item !== type)
      : [...state.types, type];
    onStateChange({ types: next });
  };

  const focusResult = (direction: 1 | -1) => {
    const container = listRef.current;
    if (!container) return;
    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[data-search-result]'),
    );
    if (rows.length === 0) return;
    const index = rows.indexOf(document.activeElement as HTMLElement);
    const next = index < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, index + direction));
    rows[next]?.focus();
    rows[next]?.scrollIntoView({ block: 'nearest' });
  };

  const selectItem = (item: ObjectSearchItem) => {
    onSelectItem(objectSearchItemKey(item));
  };

  const activateItem = (item: ObjectSearchItem, ctrlKey: boolean) => {
    if (connectionDeleted) return;
    if (item.type === 'table') {
      onOpenData(item);
      return;
    }
    if (item.definitionUnavailable === 'no-definition') return;
    if (ctrlKey && (item.type === 'procedure' || item.type === 'function')) {
      onGenerateCall(item);
      return;
    }
    if (ctrlKey && item.type === 'view') {
      onOpenData(item);
      return;
    }
    onOpenDefinition(item);
  };

  const previewText =
    preview?.status === 'ok' && preview.ddl
      ? preview.ddl.length > 200_000
        ? preview.ddl.slice(0, 200_000)
        : preview.ddl
      : '';
  const previewTruncated = Boolean(preview?.ddl && preview.ddl.length > 200_000);

  return (
    <div className="object-search-tab">
      <div className="object-search-form">
        <div className="object-search-form-row">
          <div className="object-search-title">
            <Icon name="search" size={15} />
            <span>对象搜索</span>
            {connection && <span className="object-search-connection">{connection.input.name}</span>}
          </div>
          <label className="object-search-field object-search-scope">
            <span>范围</span>
            <select
              value={state.scope}
              onChange={(event) => {
                const scope = event.target.value as ObjectSearchState['scope'];
                // 切到“所有可见库”时清掉单库选择，避免隐藏的旧库影响请求。
                onStateChange(
                  scope === 'all-databases'
                    ? { scope, database: undefined }
                    : { scope },
                );
              }}
              disabled={searching || !ready || connectionDeleted}
            >
              <option value="current-database">单个数据库</option>
              <option value="all-databases">
                {dialect === 'sqlite' ? '所有附加库' : '所有可见库'}
              </option>
            </select>
          </label>
          {state.scope === 'current-database' && (
            <label className="object-search-field object-search-database">
              <span>数据库</span>
              <select
                value={effectiveDatabase}
                onChange={(event) =>
                  onStateChange({ database: event.target.value })
                }
                disabled={
                  searching || !ready || connectionDeleted || databaseNames.length === 0
                }
              >
                {databaseNames.length === 0 && (
                  <option value="">未选择数据库</option>
                )}
                {databaseNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="object-search-check">
            <input
              type="checkbox"
              checked={state.ignoreCase}
              onChange={(event) => onStateChange({ ignoreCase: event.target.checked })}
              disabled={searching || !ready || connectionDeleted}
            />
            <span>忽略大小写</span>
          </label>
          <label className="object-search-check">
            <input
              type="checkbox"
              checked={state.includeSystemObjects}
              onChange={(event) => onStateChange({ includeSystemObjects: event.target.checked })}
              disabled={searching || !ready || connectionDeleted}
            />
            <span>包含系统对象</span>
          </label>
        </div>

        <div className="object-search-form-row object-search-query-row">
          <label className="object-search-field object-search-query">
            <span className="sr-only">搜索关键字</span>
            <input
              ref={inputRef}
              value={state.query}
              maxLength={200}
              placeholder="输入对象名、表名、字段名或 SQL 片段（至少 2 个字符）"
              onChange={(event) => onStateChange({ query: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (canSearch) onRun();
                }
                if (event.key === 'Escape') {
                  onSelectItem(null);
                }
              }}
              disabled={!ready || connectionDeleted}
            />
          </label>
          <button
            type="button"
            className="btn btn-primary object-search-run"
            onClick={() => onRun()}
            disabled={!canSearch}
          >
            <Icon name="search" size={14} />
            搜索
          </button>
          {searching && (
            <button type="button" className="btn" onClick={onCancel}>
              <Icon name="stop" size={13} />
              停止
            </button>
          )}
        </div>

        <div className="object-search-form-row object-search-options">
          <div className="object-search-type-chips" role="group" aria-label="对象类型">
            {OBJECT_SEARCH_TYPES.map((type) => {
              const enabled = matchesDialectType(dialect, type);
              const active = state.types.includes(type);
              return (
                <button
                  key={type}
                  type="button"
                  className={`object-search-chip ${active ? 'is-active' : ''}`}
                  onClick={() => toggleType(type)}
                  disabled={!enabled || searching || !ready || connectionDeleted}
                  title={
                    enabled
                      ? type === 'table'
                        ? '表只按名称匹配'
                        : itemTypeLabel(type)
                      : '当前方言不支持该对象类型'
                  }
                >
                  {itemTypeLabel(type)}
                </button>
              );
            })}
          </div>
          <label className="object-search-field">
            <span>匹配</span>
            <select
              value={state.match}
              onChange={(event) =>
                onStateChange({ match: event.target.value as ObjectSearchState['match'] })
              }
              disabled={searching || !ready || connectionDeleted}
            >
              <option value="name-and-definition">名称 + 定义</option>
              <option value="name">仅名称</option>
            </select>
          </label>
          <label className="object-search-field">
            <span>上限</span>
            <select
              value={state.limit}
              onChange={(event) => onStateChange({ limit: Number(event.target.value) })}
              disabled={searching || !ready || connectionDeleted}
            >
              {RESULT_LIMITS.map((limit) => (
                <option key={limit} value={limit}>
                  {limit}
                </option>
              ))}
            </select>
          </label>
          <span className="object-search-scope-hint">
            {selectableDatabases.length > 1
              ? `可访问 ${selectableDatabases.length} 个库`
              : '单库连接'}
          </span>
        </div>
      </div>

      {connectionDeleted && (
        <div className="session-alert session-alert-error" role="alert">
          <span className="session-alert-text">保存连接已删除，搜索页签保留但无法继续搜索。</span>
        </div>
      )}

      {!connectionDeleted && !ready && (
        <div className="session-alert session-alert-warn" role="status">
          <span className="session-alert-text">
            {sessionStatus === 'opening'
              ? '正在连接搜索会话…'
              : sessionMessage ?? '搜索会话未连接。'}
          </span>
          {sessionStatus !== 'opening' && (
            <button type="button" className="btn" onClick={onReconnect}>
              <Icon name="refresh" size={13} />
              重新连接
            </button>
          )}
        </div>
      )}

      {resultError && (
        <div className="session-alert session-alert-error" role="alert">
          <span className="session-alert-text">{resultError}</span>
        </div>
      )}

      <div className="object-search-body">
        <section className="object-search-results" aria-label="对象搜索结果">
          <div className="object-search-results-head">
            <span>
              {searching
                ? runtime?.progress
                  ? `正在搜索：${runtime.progress.database}（已扫描 ${runtime.progress.scannedDatabases}/${runtime.progress.totalDatabases}）`
                  : '正在搜索…'
                : result
                  ? `结果 ${resultCountLabel(result)}`
                  : runtime?.status === 'done'
                    ? '没有结果'
                    : '搜索结果'}
            </span>
            {result && (
              <span className="object-search-elapsed">
                {(result.elapsedMs / 1000).toFixed(2)}s
              </span>
            )}
          </div>

          {result && (result.truncated || result.skippedDatabases > 0) && (
            <div className="object-search-warning">
              {result.truncated && (
                <span>
                  结果已达到上限 {state.limit} 条，请补充关键字或缩小范围。
                </span>
              )}
              {result.skippedDatabases > 0 && (
                <span>
                  已跳过 {result.skippedDatabases} 个数据库（每次最多扫描 100 个库）。
                </span>
              )}
              {result.truncated && state.limit < 1000 && (
                <button
                  type="button"
                  className="btn btn-mini"
                  onClick={() => {
                    const nextLimit =
                      RESULT_LIMITS.find((limit) => limit > state.limit) ?? 1000;
                    onStateChange({ limit: nextLimit });
                    onRun({ limit: nextLimit });
                  }}
                  disabled={searching}
                >
                  加载更多
                </button>
              )}
            </div>
          )}

          {result?.canceled && (
            <div className="object-search-warning">
              已取消：已扫描 {result.scannedDatabases}/{result.totalDatabases} 个数据库。
            </div>
          )}

          {result && result.failures.length > 0 && (
            <details className="object-search-failures">
              <summary>{result.failures.length} 个数据库搜索失败</summary>
              <ul>
                {result.failures.map((failure) => (
                  <li key={failure.database}>
                    <strong>{failure.database}</strong>
                    {failure.code ? ` [${failure.code}]` : ''}：{failure.message}
                  </li>
                ))}
              </ul>
            </details>
          )}

          <div className="object-search-list" ref={listRef}>
            {searching && items.length === 0 && (
              <div className="object-search-empty">正在读取数据字典…</div>
            )}

            {!searching && !result && runtime?.status !== 'done' && (
              <div className="object-search-empty">
                <p>按名称或定义搜索当前连接中的数据库对象。</p>
                <p className="muted">
                  定义搜索可以按表名、字段名或业务关键字定位存储过程、函数、视图和触发器。
                </p>
              </div>
            )}

            {!searching &&
              runtime?.status === 'done' &&
              items.length === 0 &&
              !resultError &&
              (result?.failures.length ?? 0) === 0 && (
                <div className="object-search-empty">
                  <p>未找到匹配对象。</p>
                  <p className="muted">
                    可以尝试：切换「所有可见库」、勾选「包含系统对象」、
                    改用「仅名称」或缩短关键字。
                  </p>
                </div>
              )}

            {!searching &&
              result &&
              result.failures.length > 0 &&
              items.length === 0 && (
                <div className="object-search-empty">
                  <p>没有可展示的结果。</p>
                  <p className="muted">
                    {result.failures.length} 个数据库搜索失败，详见上方失败列表。
                  </p>
                </div>
              )}

            {groups.map((group) => {
              const isCollapsed = collapsed[group.type] === true;
              return (
                <div className="object-search-group" key={group.type}>
                  <button
                    type="button"
                    className="object-search-group-head"
                    aria-expanded={!isCollapsed}
                    onClick={() =>
                      setCollapsed((current) => ({
                        ...current,
                        [group.type]: !isCollapsed,
                      }))
                    }
                  >
                    <Icon
                      name="chevron"
                      size={11}
                      className={isCollapsed ? 'chevron collapsed' : 'chevron'}
                    />
                    <span>{itemTypeLabel(group.type)}</span>
                    <span className="tree-count">{group.items.length}</span>
                  </button>
                  {!isCollapsed &&
                    group.items.map((item) => {
                      const key = objectSearchItemKey(item);
                      const selected = runtime?.selectedKey === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          data-search-result
                          aria-current={selected ? 'true' : undefined}
                          className={`object-search-item ${selected ? 'is-selected' : ''}`}
                          onClick={() => selectItem(item)}
                          onDoubleClick={() => activateItem(item, false)}
                          onKeyDown={(event) => {
                            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                              event.preventDefault();
                              focusResult(event.key === 'ArrowDown' ? 1 : -1);
                              return;
                            }
                            if (event.key === 'Escape') {
                              event.preventDefault();
                              inputRef.current?.focus();
                              return;
                            }
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              activateItem(item, event.ctrlKey || event.metaKey);
                            }
                          }}
                        >
                          <span className="object-search-item-icon">
                            <Icon name={TYPE_ICONS[item.type]} size={14} />
                          </span>
                          <span className="object-search-item-content">
                            <span className="object-search-item-title">
                              <span className="object-search-item-name" title={item.qualifiedName}>
                                {item.qualifiedName}
                              </span>
                              {result && state.scope === 'all-databases' && (
                                <span className="object-search-badge">{item.database}</span>
                              )}
                              {item.nameMatched && (
                                <span className="object-search-badge is-match">名称</span>
                              )}
                              {item.definitionMatched && (
                                <span className="object-search-badge is-match">定义</span>
                              )}
                              {item.definitionUnavailable && (
                                <span className="object-search-badge is-warn">
                                  {item.definitionUnavailable === 'no-definition'
                                    ? '无 SQL 定义'
                                    : '无法读取定义'}
                                </span>
                              )}
                              {item.system && <span className="object-search-badge">系统</span>}
                              {item.extended && <span className="object-search-badge">扩展</span>}
                            </span>
                            <span className="object-search-item-sub">
                              {item.parentTable && <span>ON {item.parentTable}</span>}
                              {item.snippet && (
                                <span className="object-search-snippet">
                                  {highlightText(item.snippet, state.query)}
                                </span>
                              )}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                </div>
              );
            })}
          </div>
        </section>

        <section className="object-search-preview" aria-label="定义预览">
          {!selectedItem ? (
            <div className="object-search-preview-empty">
              <Icon name="script" size={24} />
              <p>选择一个结果查看定义</p>
              <p className="muted">单击预览，双击或 Enter 打开定义。</p>
            </div>
          ) : selectedItem.type === 'table' ? (
            <div className="object-search-preview-body">
              <div className="object-search-preview-head">
                <div>
                  <strong>{selectedItem.qualifiedName}</strong>
                  <span className="object-search-preview-meta">表</span>
                </div>
                <div className="object-search-preview-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-mini"
                    onClick={() => onOpenData(selectedItem)}
                    disabled={connectionDeleted}
                  >
                    查看数据
                  </button>
                  <button
                    type="button"
                    className="btn btn-mini"
                    onClick={() => onCopyName(selectedItem)}
                  >
                    <Icon name="copy" size={12} />
                    复制限定名
                  </button>
                </div>
              </div>
              <div className="object-search-preview-empty compact">
                <p>表没有 SQL 定义。</p>
                <p className="muted">可查看数据，或在对象树/编辑器中查看表结构。</p>
              </div>
            </div>
          ) : (
            <div className="object-search-preview-body">
              <div className="object-search-preview-head">
                <div>
                  <strong>{selectedItem.qualifiedName}</strong>
                  <span className="object-search-preview-meta">
                    {itemTypeLabel(selectedItem.type)}
                    {selectedItem.database ? ` · ${selectedItem.database}` : ''}
                    {selectedItem.schema ? ` · ${selectedItem.schema}` : ''}
                    {selectedItem.parentTable ? ` · ON ${selectedItem.parentTable}` : ''}
                  </span>
                </div>
                <div className="object-search-preview-actions">
                  {selectedItem.type === 'view' && (
                    <button
                      type="button"
                      className="btn btn-mini"
                      onClick={() => onOpenData(selectedItem)}
                      disabled={connectionDeleted}
                    >
                      查看数据
                    </button>
                  )}
                  {(selectedItem.type === 'procedure' || selectedItem.type === 'function') && (
                    <button
                      type="button"
                      className="btn btn-mini"
                      onClick={() => onGenerateCall(selectedItem)}
                      disabled={connectionDeleted}
                    >
                      生成调用 SQL
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary btn-mini"
                    onClick={() => onOpenDefinition(selectedItem)}
                    disabled={
                      connectionDeleted ||
                      selectedItem.definitionUnavailable === 'no-definition'
                    }
                    title={
                      selectedItem.definitionUnavailable === 'no-definition'
                        ? '该对象没有 SQL 定义'
                        : undefined
                    }
                  >
                    在编辑器中打开
                  </button>
                  <button
                    type="button"
                    className="btn btn-mini"
                    onClick={() => onCopyDdl(selectedItem)}
                    disabled={
                      connectionDeleted ||
                      selectedItem.definitionUnavailable === 'no-definition'
                    }
                  >
                    <Icon name="copy" size={12} />
                    复制 DDL
                  </button>
                  <button
                    type="button"
                    className="btn btn-mini"
                    onClick={() => onCopyName(selectedItem)}
                  >
                    <Icon name="copy" size={12} />
                    复制限定名
                  </button>
                </div>
              </div>

              {preview?.status === 'loading' && (
                <div className="object-search-empty">正在读取定义…</div>
              )}
              {preview?.status === 'error' && (
                <div className="object-search-preview-error">{preview.message}</div>
              )}
              {preview?.status === 'ok' && (
                <>
                  {previewTruncated && (
                    <div className="object-search-warning">
                      定义较长，已截断预览；在编辑器中打开可查看完整内容。
                    </div>
                  )}
                  <pre className="object-search-code" tabIndex={0}>
                    {renderSql(previewText, state.query)}
                  </pre>
                </>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
