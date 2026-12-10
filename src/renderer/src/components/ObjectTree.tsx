import { useEffect, useRef, useState } from 'react';
import type {
  DatabaseInfo,
  DatabaseType,
  DdlObjectKind,
  SchemaObject,
  TableExtras,
} from '@shared/ipc-contract';
import {
  databaseStateLabel,
  databaseStateSeverity,
  databaseStatusText,
  isDatabaseAccessible,
  mirroringRoleLabel,
  mirroringSafetyLevelLabel,
  mirroringStateLabel,
  mirroringStateSeverity,
} from '@shared/dialect/database-state';
import { isSystemDatabase } from '@shared/dialect/system-databases';
import { Icon } from './Icon';

/** 树中除表/视图/存储过程外，可以弹右键菜单的节点。 */
export type ObjectTreeContextTarget =
  | {
      type: 'database';
      database: string;
      current: boolean;
      /** 不可访问的库（恢复中/镜像 secondary 等）只展示，不允许操作。 */
      accessible?: boolean;
    }
  | {
      type: 'folder';
      database: string;
      folder: 'tables' | 'views' | 'procedures';
    }
  | { type: 'schema'; database: string; schema: string }
  | {
      type: 'extras';
      database: string;
      table: string;
      folder: 'constraints' | 'triggers' | 'indexes';
    }
  | {
      type: 'detail';
      database: string;
      table: string;
      detailKind: 'constraint' | 'trigger' | 'index';
      name: string;
      /** 触发器在非 dbo schema 下的限定名；显示/复制仍用 name。 */
      qualifiedName?: string;
      /** 触发器当前是否禁用（MSSQL）。 */
      disabled?: boolean;
      /** 当前方言是否支持单独启用/禁用触发器。 */
      canToggle?: boolean;
    };

interface ObjectTreeProps {
  dialect: DatabaseType;
  query: string;
  databases: DatabaseInfo[];
  currentDatabase: string | null;
  objectsByDatabase: Record<string, SchemaObject[]>;
  /** 当前库对象的兜底（数据库列表还没返回时）。 */
  schemaObjects: SchemaObject[];
  loadingDatabase: string | null;
  /** 数据库列表或当前库对象正在加载。 */
  loading: boolean;
  tableExtras: Record<string, TableExtras>;
  tableExtrasLoadingKey: string | null;
  /** 展开状态由 Sidebar 按连接保存，收起再展开时不会丢。 */
  expanded: Record<string, boolean>;
  onToggleExpanded: (key: string, defaultValue?: boolean) => void;
  onSelectDatabase: (database: string) => void;
  /** 搜索时按需加载其他数据库的对象。 */
  onLoadDatabase?: (database: string) => void;
  /** 展开已加载过的库时强制重载该库对象（展开即刷新）。 */
  onReloadDatabase?: (database: string) => void;
  onLoadTableExtras: (database: string, table: string) => void;
  onOpenTable: (name: string, database?: string) => void;
  onOpenTableData: (name: string, kind: 'table' | 'view', database?: string) => void;
  /** 单击视图/存储过程：读取 DDL 打开定义（不生成 SELECT/EXEC）。 */
  onOpenDefinition: (
    name: string,
    kind: DdlObjectKind,
    database?: string,
    schema?: string,
  ) => void;
  /** 单击约束/触发器/索引：等同于右键「查看 SQL」。 */
  onOpenDetail: (
    database: string,
    table: string,
    detailKind: 'constraint' | 'trigger' | 'index',
    name: string,
  ) => void;
  onTableContextMenu: (
    event: React.MouseEvent,
    name: string,
    kind: DdlObjectKind,
    database?: string,
    schema?: string,
    extended?: boolean,
  ) => void;
  onNodeContextMenu: (event: React.MouseEvent, target: ObjectTreeContextTarget) => void;
}

/** 与 App 的缓存键保持一致：数据库名 + 表名。 */
function extrasKey(database: string, table: string): string {
  return `${database}\u0000${table}`;
}

function isMultiDatabase(dialect: DatabaseType): boolean {
  return dialect === 'mssql' || dialect === 'mysql' || dialect === 'percona' || dialect === 'mariadb';
}

function databaseStatusClass(database: DatabaseInfo): string {
  const severity = database.mirroring
    ? mirroringStateSeverity(database.mirroring.state)
    : databaseStateSeverity(database.state);
  return [
    database.mirroring ? 'is-mirror' : '',
    severity === 'normal' || severity === 'muted' ? '' : `is-${severity}`,
  ]
    .filter(Boolean)
    .join(' ');
}

function databaseStatusTitle(database: DatabaseInfo, system: boolean): string {
  const lines = [
    system ? `${database.name}（系统数据库，默认收起）` : database.name,
  ];
  if (database.state) {
    lines.push(
      `状态：${databaseStateLabel(database.state)}${
        database.stateDesc ? `（${database.stateDesc}）` : ''
      }`,
    );
  }
  if (database.mirroring) {
    lines.push(`镜像：${mirroringRoleLabel(database.mirroring.role)}`);
    lines.push(`同步：${mirroringStateLabel(database.mirroring.state)}`);
    lines.push(`安全级别：${mirroringSafetyLevelLabel(database.mirroring.safetyLevel)}`);
    if (database.mirroring.partnerName) {
      lines.push(`伙伴：${database.mirroring.partnerName}`);
    }
    if (database.mirroring.witnessName) {
      const witnessState = database.mirroring.witnessState;
      const witnessLabel =
        witnessState === 'connected'
          ? '已连接'
          : witnessState === 'disconnected'
            ? '已断开'
            : witnessState === 'unknown'
              ? '未知'
              : '';
      lines.push(
        `见证：${database.mirroring.witnessName}${
          witnessLabel ? `（${witnessLabel}）` : ''
        }`,
      );
    }
  }
  if (!isDatabaseAccessible(database)) {
    lines.push('该数据库当前不可访问；恢复或故障转移完成前不能展开。');
  }
  return lines.join('\n');
}

export function ObjectTree({
  dialect,
  query,
  databases,
  currentDatabase,
  objectsByDatabase,
  schemaObjects,
  loadingDatabase,
  loading,
  tableExtras,
  tableExtrasLoadingKey,
  expanded,
  onToggleExpanded,
  onSelectDatabase,
  onLoadDatabase,
  onReloadDatabase,
  onLoadTableExtras,
  onOpenTable,
  onOpenTableData,
  onOpenDefinition,
  onOpenDetail,
  onTableContextMenu,
  onNodeContextMenu,
}: ObjectTreeProps) {
  const [objectLimits, setObjectLimits] = useState<Record<string, number>>({});
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const normalizedQuery = query.trim().toLowerCase();
  const requestedDatabases = useRef(new Set<string>());
  const lazyRequested = useRef(new Set<string>());

  const matches = (name: string) =>
    normalizedQuery.length === 0 || name.toLowerCase().includes(normalizedQuery);

  const open = (key: string, defaultValue = false) => expanded[key] ?? defaultValue;
  const toggle = (key: string, defaultValue = false) => onToggleExpanded(key, defaultValue);

  /** 默认只展开当前库；系统库即使当前也默认收起，搜索时全部展开。 */
  const defaultDatabaseOpen = (database: DatabaseInfo) =>
    isDatabaseAccessible(database) &&
    (normalizedQuery.length > 0 ||
      (database.current && !isSystemDatabase(dialect, database.name)));

  const showDatabaseLayer = isMultiDatabase(dialect);
  const current = currentDatabase ?? databases.find((item) => item.current)?.name ?? 'main';

  useEffect(() => {
    if (!normalizedQuery) {
      requestedDatabases.current.clear();
      return;
    }
    if (!onLoadDatabase) return;
    for (const database of databases) {
      if (!isDatabaseAccessible(database)) continue;
      if (database.name === current) continue;
      if (objectsByDatabase[database.name]) continue;
      if (requestedDatabases.current.has(database.name)) continue;
      requestedDatabases.current.add(database.name);
      onLoadDatabase(database.name);
    }
  }, [normalizedQuery, databases, objectsByDatabase, current, onLoadDatabase]);

  /**
   * 默认展开或从上次会话恢复为展开的数据库也要加载对象，
   * 否则树处于展开状态却显示「表 0」，看起来像表丢了。
   * 显式展开/点击仍会绕过这里的去重，允许失败后重试。
   */
  useEffect(() => {
    if (!onLoadDatabase) return;
    for (const database of databases) {
      if (!isDatabaseAccessible(database)) continue;
      const dbKey = `db:${database.name}`;
      if (!(expanded[dbKey] ?? defaultDatabaseOpen(database))) continue;
      if (objectsByDatabase[database.name]) continue;
      if (loadingDatabase === database.name) continue;
      if (lazyRequested.current.has(database.name)) continue;
      lazyRequested.current.add(database.name);
      onLoadDatabase(database.name);
    }
    // defaultDatabaseOpen 由下面这些状态派生，随依赖一起更新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    databases,
    objectsByDatabase,
    loadingDatabase,
    expanded,
    normalizedQuery,
    current,
    onLoadDatabase,
  ]);

  /** 键盘导航只在这棵树内移动，不跨连接。 */
  const visibleRows = (): HTMLElement[] => {
    const container = containerRef.current;
    if (!container) return [];
    return Array.from(container.querySelectorAll<HTMLElement>('[data-tree-row]')).filter(
      (row) => row.offsetParent !== null,
    );
  };

  const focusRow = (row: HTMLElement | undefined, event: React.KeyboardEvent) => {
    if (!row) return;
    event.preventDefault();
    row.focus();
    row.scrollIntoView({ block: 'nearest' });
  };

  const expandControl = (row: HTMLElement): HTMLElement | null =>
    row.querySelector<HTMLElement>('[data-tree-chevron]') ??
    row.closest('.tree-row')?.querySelector<HTMLElement>('[data-tree-chevron]') ??
    null;

  const handleTreeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      ![
        'ArrowDown',
        'ArrowUp',
        'ArrowLeft',
        'ArrowRight',
        'Home',
        'End',
        'Enter',
        ' ',
      ].includes(event.key)
    ) {
      return;
    }
    const rows = visibleRows();
    if (rows.length === 0) return;
    const active = document.activeElement as HTMLElement | null;
    const index = active ? rows.indexOf(active) : -1;

    switch (event.key) {
      case 'ArrowDown':
        focusRow(rows[index < 0 ? 0 : Math.min(index + 1, rows.length - 1)], event);
        return;
      case 'ArrowUp':
        focusRow(rows[index < 0 ? 0 : Math.max(index - 1, 0)], event);
        return;
      case 'Home':
        focusRow(rows[0], event);
        return;
      case 'End':
        focusRow(rows[rows.length - 1], event);
        return;
      case 'ArrowRight': {
        if (index < 0) {
          focusRow(rows[0], event);
          return;
        }
        const row = rows[index];
        const state = row.getAttribute('aria-expanded');
        if (state === 'false') {
          event.preventDefault();
          (expandControl(row) ?? row).click();
          return;
        }
        if (state === 'true') {
          const depth = Number(row.dataset.depth ?? '0');
          const child = rows
            .slice(index + 1)
            .find((item) => Number(item.dataset.depth ?? '0') > depth);
          focusRow(child, event);
        }
        return;
      }
      case 'ArrowLeft': {
        if (index < 0) {
          focusRow(rows[0], event);
          return;
        }
        const row = rows[index];
        if (row.getAttribute('aria-expanded') === 'true') {
          event.preventDefault();
          (expandControl(row) ?? row).click();
          return;
        }
        const depth = Number(row.dataset.depth ?? '0');
        const parent = [...rows.slice(0, index)]
          .reverse()
          .find((item) => Number(item.dataset.depth ?? '0') < depth);
        focusRow(parent, event);
        return;
      }
      case 'Enter':
      case ' ': {
        if (index >= 0) {
          event.preventDefault();
          rows[index].click();
        }
        return;
      }
    }
  };

  const objectsOf = (database: string): SchemaObject[] =>
    objectsByDatabase[database] ?? (database === current ? schemaObjects : []);

  const tableContextMenu = (
    event: React.MouseEvent,
    name: string,
    kind: DdlObjectKind,
    database: string,
    schema?: string,
    extended?: boolean,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    onTableContextMenu(event, name, kind, database, schema, extended);
  };

  const nodeContextMenu = (event: React.MouseEvent, target: ObjectTreeContextTarget) => {
    event.preventDefault();
    event.stopPropagation();
    onNodeContextMenu(event, target);
  };

  const objectLabel = (table: SchemaObject) => {
    if (table.schema && table.name.startsWith(`${table.schema}.`)) {
      return table.name.slice(table.schema.length + 1);
    }
    return table.name;
  };

  const selectObject = (key: string) => setSelectedKey(key);

  /** 双击会触发两次 click；同一对象 400ms 内只打开一次定义。 */
  const recentOpen = useRef<{ key: string; at: number } | null>(null);
  const openOnce = (key: string, action: () => void) => {
    const now = Date.now();
    if (recentOpen.current?.key === key && now - recentOpen.current.at < 400) {
      return;
    }
    recentOpen.current = { key, at: now };
    action();
  };

  const renderTableRow = (table: SchemaObject, database: string, depth = 2) => {
    const rowKey = `${database}\u0000${table.type}\u0000${table.name}`;
    const selected = selectedKey === rowKey;

    if (table.type === 'procedure') {
      return (
        <button
          key={`proc-${database}-${table.name}`}
          type="button"
          data-tree-row
          data-depth={depth}
          tabIndex={-1}
          className={`tree-row tree-item tree-child-${depth} ${
            selected ? 'is-selected' : ''
          }`}
          title={`打开存储过程 ${table.name} 的定义`}
          onClick={() => {
            selectObject(rowKey);
            openOnce(`definition:${database}:${table.name}`, () =>
              onOpenDefinition(table.name, 'procedure', database, table.schema),
            );
          }}
          onContextMenu={(event) =>
            tableContextMenu(
              event,
              table.name,
              'procedure',
              database,
              table.schema,
              table.extended,
            )
          }
        >
          <Icon name="script" size={14} />
          <span>{objectLabel(table)}</span>
        </button>
      );
    }

    const isTable = table.type === 'table';
    const key = extrasKey(database, table.name);
    const extras = tableExtras[key];
    const extrasOpen = isTable && open(`extras:${key}`);
    const extrasLoading = tableExtrasLoadingKey === key;
    const folders = [
      { key: `constraints:${key}`, label: '约束', count: extras?.constraints.length ?? 0 },
      { key: `triggers:${key}`, label: '触发器', count: extras?.triggers.length ?? 0 },
      { key: `indexes:${key}`, label: '索引', count: extras?.indexes.length ?? 0 },
    ];

    return (
      <div key={`${table.type}-${database}-${table.name}`} className="tree-branch">
        <div
          className={`tree-row tree-item tree-child-${depth} tree-table-row ${
            selected ? 'is-selected' : ''
          }`}
        >
          {isTable && (
            <button
              type="button"
              className="tree-chevron-btn"
              tabIndex={-1}
              data-tree-chevron
              aria-label={`展开 ${table.name} 的约束、触发器和索引`}
              aria-expanded={extrasOpen}
              title="约束 / 触发器 / 索引"
              onClick={() => {
                const willOpen = !open(`extras:${key}`);
                toggle(`extras:${key}`);
                if (willOpen && !extras && !extrasLoading) onLoadTableExtras(database, table.name);
              }}
            >
              <Icon
                name="chevron"
                size={11}
                className={extrasOpen ? 'chevron' : 'chevron collapsed'}
              />
            </button>
          )}
          <button
            type="button"
            className="tree-label-btn"
            tabIndex={-1}
            data-tree-row
            data-depth={depth}
            aria-expanded={isTable ? extrasOpen : undefined}
            title={
              isTable
                ? `查询 ${table.name}（双击查看数据）`
                : `打开视图 ${table.name} 的定义`
            }
            onClick={() => {
              selectObject(rowKey);
              if (isTable) {
                onOpenTable(table.name, database);
              } else {
                openOnce(`definition:${database}:${table.name}`, () =>
                  onOpenDefinition(table.name, 'view', database, table.schema),
                );
              }
            }}
            onDoubleClick={
              isTable
                ? () => onOpenTableData(table.name, 'table', database)
                : undefined
            }
            onContextMenu={(event) =>
              tableContextMenu(
                event,
                table.name,
                table.type as DdlObjectKind,
                database,
                table.schema,
              )
            }
          >
            <Icon name={table.type === 'view' ? 'view' : 'table'} size={14} />
            <span>{objectLabel(table)}</span>
          </button>
        </div>

        {isTable && extrasOpen && (
          <div className="tree-branch">
            {extrasLoading && (
              <div className={`tree-empty tree-child-${depth + 1}`}>正在加载表子对象…</div>
            )}
            {folders.map((folder) => {
              if (!extras) return null;
              const openFolder = open(folder.key, true);
              return (
                <div key={folder.key}>
                  <button
                    type="button"
                    className={`tree-row tree-item tree-child-${depth + 1} tree-muted`}
                    data-tree-row
                    data-depth={depth + 1}
                    tabIndex={-1}
                    aria-expanded={openFolder}
                    onClick={() => toggle(folder.key, true)}
                    onContextMenu={(event) =>
                      nodeContextMenu(event, {
                        type: 'extras',
                        database,
                        table: table.name,
                        folder: folder.key.startsWith('constraints:')
                          ? 'constraints'
                          : folder.key.startsWith('triggers:')
                            ? 'triggers'
                            : 'indexes',
                      })
                    }
                  >
                    <Icon
                      name="chevron"
                      size={11}
                      className={openFolder ? 'chevron' : 'chevron collapsed'}
                    />
                    <Icon name="folder" size={13} />
                    <span>{folder.label}</span>
                    <span className="tree-count">{folder.count}</span>
                  </button>
                  {openFolder &&
                    folder.key.startsWith('constraints:') &&
                    extras.constraints.map((constraint) => (
                      <div
                        key={`${folder.key}-${constraint.name}`}
                        className={`tree-row tree-child-${depth + 2} tree-detail-row`}
                        title={`${constraint.kind} ${constraint.name}（点击查看 SQL）`}
                        onClick={() =>
                          openOnce(
                            `detail:${database}:${table.name}:constraint:${constraint.name}`,
                            () =>
                              onOpenDetail(
                                database,
                                table.name,
                                'constraint',
                                constraint.name,
                              ),
                          )
                        }
                        onContextMenu={(event) =>
                          nodeContextMenu(event, {
                            type: 'detail',
                            database,
                            table: table.name,
                            detailKind: 'constraint',
                            name: constraint.name,
                          })
                        }
                      >
                        <span>{constraint.name}</span>
                        <span className="tree-count">{constraint.kind}</span>
                      </div>
                    ))}
                  {openFolder &&
                    folder.key.startsWith('triggers:') &&
                    extras.triggers.map((trigger) => (
                      <div
                        key={`${folder.key}-${trigger.name}`}
                        className={`tree-row tree-child-${depth + 2} tree-detail-row`}
                        title={`${trigger.name}（点击查看触发器 SQL）`}
                        onClick={() =>
                          openOnce(
                            `detail:${database}:${table.name}:trigger:${trigger.name}`,
                            () =>
                              onOpenDetail(
                                database,
                                table.name,
                                'trigger',
                                trigger.name,
                              ),
                          )
                        }
                        onContextMenu={(event) =>
                          nodeContextMenu(event, {
                            type: 'detail',
                            database,
                            table: table.name,
                            detailKind: 'trigger',
                            name: trigger.name,
                            ...(table.schema &&
                            trigger.name.indexOf('.') < 0 &&
                            table.schema !== 'dbo'
                              ? { qualifiedName: `${table.schema}.${trigger.name}` }
                              : {}),
                            disabled: trigger.disabled,
                            canToggle: dialect === 'mssql',
                          })
                        }
                      >
                        <span>{trigger.name}</span>
                        {trigger.disabled && <span className="agent-job-tag">禁用</span>}
                      </div>
                    ))}
                  {openFolder &&
                    folder.key.startsWith('indexes:') &&
                    extras.indexes.map((index) => (
                      <div
                        key={`${folder.key}-${index.name}`}
                        className={`tree-row tree-child-${depth + 2} tree-detail-row`}
                        title={`${index.columns.join(', ')}（点击查看索引 SQL）`}
                        onClick={() =>
                          openOnce(
                            `detail:${database}:${table.name}:index:${index.name}`,
                            () =>
                              onOpenDetail(
                                database,
                                table.name,
                                'index',
                                index.name,
                              ),
                          )
                        }
                        onContextMenu={(event) =>
                          nodeContextMenu(event, {
                            type: 'detail',
                            database,
                            table: table.name,
                            detailKind: 'index',
                            name: index.name,
                          })
                        }
                      >
                        <span>{index.name}</span>
                        <span className="tree-count">
                          {index.unique ? 'UNIQUE' : 'INDEX'}
                        </span>
                      </div>
                    ))}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderObjectFolders = (database: string, objects: SchemaObject[]) => {
    const filtered = objects.filter((object) => matches(object.name));
    const tables = filtered.filter((object) => object.type === 'table');
    const views = filtered.filter((object) => object.type === 'view');
    const procedures = filtered.filter((object) => object.type === 'procedure');

    /** MSSQL 按 schema 分组；其他方言保持原有平铺结构。 */
    const renderItems = (folderKey: string, items: SchemaObject[]) => {
      if (dialect !== 'mssql') {
        return items.map((item) => renderTableRow(item, database));
      }

      const groups = new Map<string, SchemaObject[]>();
      for (const item of items) {
        const schema = item.schema || 'dbo';
        groups.set(schema, [...(groups.get(schema) ?? []), item]);
      }

      return [...groups.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([schema, schemaItems]) => {
          const schemaKey = `schema:${folderKey}:${database}:${schema}`;
          const schemaOpen = open(
            schemaKey,
            normalizedQuery.length > 0 || groups.size === 1,
          );
          return (
            <div className="tree-branch" key={schemaKey}>
              <button
                type="button"
                className="tree-row tree-item tree-child-2 tree-muted"
                data-tree-row
                data-depth={2}
                tabIndex={-1}
                aria-expanded={schemaOpen}
                title={`schema ${schema}`}
                onClick={() =>
                  toggle(schemaKey, normalizedQuery.length > 0 || groups.size === 1)
                }
                onContextMenu={(event) =>
                  nodeContextMenu(event, { type: 'schema', database, schema })
                }
              >
                <Icon
                  name="chevron"
                  size={11}
                  className={schemaOpen ? 'chevron' : 'chevron collapsed'}
                />
                <Icon name="folder" size={12} />
                <span>{schema}</span>
                <span className="tree-count">{schemaItems.length}</span>
              </button>
              {schemaOpen &&
                schemaItems.map((item) => renderTableRow(item, database, 3))}
            </div>
          );
        });
    };

    const folder = (
      key: 'tables' | 'views' | 'procedures',
      label: string,
      count: number,
      items: SchemaObject[],
    ) => {
      const folderKey = `${key}:${database}`;
      const openFolder = open(folderKey, true);
      const limit = objectLimits[folderKey] ?? 200;
      const visibleItems = items.slice(0, limit);
      return (
        <div className="tree-branch" key={folderKey}>
          <button
            type="button"
            className="tree-row tree-item tree-child tree-muted"
            data-tree-row
            data-depth={1}
            tabIndex={-1}
            aria-expanded={openFolder}
            onClick={() => {
              const willOpen = !openFolder;
              toggle(folderKey, true);
              // 展开「表 / 视图 / 存储过程」时也重新拉取，避免外部新建对象后
              // 收起再展开仍是旧列表。
              if (willOpen) {
                if (onReloadDatabase) onReloadDatabase(database);
                else onLoadDatabase?.(database);
              }
            }}
            onContextMenu={(event) =>
              nodeContextMenu(event, { type: 'folder', database, folder: key })
            }
          >
            <Icon
              name="chevron"
              size={11}
              className={openFolder ? 'chevron' : 'chevron collapsed'}
            />
            <Icon name="folder" size={13} />
            <span>{label}</span>
            <span className="tree-count">{count}</span>
          </button>
          {openFolder && (
            <>
              {renderItems(folderKey, visibleItems)}
              {items.length > visibleItems.length && (
                <button
                  type="button"
                  className="tree-row tree-item tree-child-2 tree-muted"
                  onClick={() =>
                    setObjectLimits((current) => ({
                      ...current,
                      [folderKey]: limit + 200,
                    }))
                  }
                >
                  显示更多（剩余 {items.length - visibleItems.length}）
                </button>
              )}
            </>
          )}
        </div>
      );
    };

    return (
      <>
        {folder('tables', '表', tables.length, tables)}
        {folder('views', '视图', views.length, views)}
        {dialect !== 'sqlite' &&
          folder('procedures', '存储过程', procedures.length, procedures)}
      </>
    );
  };

  if (!showDatabaseLayer) {
    if (loading && objectsOf(current).length === 0) {
      return <div className="tree-empty">正在加载对象…</div>;
    }
    return (
      <div
        className="object-tree-body"
        role="tree"
        aria-label="数据库对象树"
        tabIndex={0}
        ref={containerRef}
        onKeyDown={handleTreeKeyDown}
        onFocus={(event) => {
          if (event.target === containerRef.current) {
            const first = visibleRows()[0];
            first?.focus();
          }
        }}
      >
        {renderObjectFolders(current, objectsOf(current))}
      </div>
    );
  }

  // 搜索时展示所有数据库；未加载的库按需加载后参与过滤。
  const visibleDatabases = databases;

  return (
    <div
      className="object-tree-body"
      role="tree"
      aria-label="数据库对象树"
      tabIndex={0}
      ref={containerRef}
      onKeyDown={handleTreeKeyDown}
      onFocus={(event) => {
        if (event.target === containerRef.current) {
          const first = visibleRows()[0];
          first?.focus();
        }
      }}
    >
      {visibleDatabases.length === 0 ? (
        <div className="tree-empty">{loading ? '正在加载数据库…' : '没有可访问的数据库'}</div>
      ) : (
        visibleDatabases.map((database) => {
          const dbKey = `db:${database.name}`;
          const system = isSystemDatabase(dialect, database.name);
          const accessible = isDatabaseAccessible(database);
          const statusText = databaseStatusText(database);
          // 只默认展开当前库；系统库默认收起，避免 master/mysql/sys 一打开就淹没用户库。
          const defaultOpen = defaultDatabaseOpen(database);
          const dbOpen = accessible && open(dbKey, defaultOpen);
          const objects = objectsOf(database.name);
          const isLoading = loadingDatabase === database.name;
          // 展开箭头只负责展开；非当前库可能还没缓存对象，需要按需跨库加载，
          // 否则会显示成“表 0 / 视图 0”，看起来像库里的表丢了。
          const ensureDatabaseObjects = () => {
            if (!accessible) return;
            if (objectsByDatabase[database.name]) return;
            if (loadingDatabase === database.name) return;
            onLoadDatabase?.(database.name);
          };
          /** 用户主动展开：没有缓存就加载，有缓存则强制重载（展开即刷新）。 */
          const expandDatabaseObjects = () => {
            if (!accessible) return;
            if (loadingDatabase === database.name) return;
            if (objectsByDatabase[database.name] && onReloadDatabase) {
              onReloadDatabase(database.name);
              return;
            }
            ensureDatabaseObjects();
          };
          return (
            <div className="tree-branch" key={database.name}>
              <div
                className={`tree-row tree-item ${database.current ? 'is-current' : ''} ${
                  system && !database.current ? 'tree-system' : ''
                } ${accessible ? '' : 'is-inaccessible'}`}
              >
                <button
                  type="button"
                  className="tree-chevron-btn"
                  tabIndex={-1}
                  data-tree-chevron
                  aria-label={`${dbOpen ? '收起' : '展开'} ${database.name}`}
                  aria-expanded={dbOpen}
                  disabled={!accessible}
                  onClick={() => {
                    if (!accessible) return;
                    toggle(dbKey, defaultOpen);
                    if (!dbOpen) expandDatabaseObjects();
                  }}
                >
                  <Icon
                    name="chevron"
                    size={11}
                    className={dbOpen ? 'chevron' : 'chevron collapsed'}
                  />
                </button>
                <button
                  type="button"
                  className="tree-label-btn"
                  tabIndex={-1}
                  data-tree-row
                  data-depth={0}
                  aria-expanded={dbOpen}
                  aria-disabled={!accessible}
                  title={databaseStatusTitle(database, system)}
                  onClick={() => {
                    if (!accessible) return;
                    const wasOpen = dbOpen;
                    if (!dbOpen) toggle(dbKey, defaultOpen);
                    if (!database.current) {
                      onSelectDatabase(database.name);
                      // 点库名也会展开；已有缓存时顺带强制刷新，没缓存时由切库加载。
                      if (!wasOpen && objectsByDatabase[database.name]) {
                        expandDatabaseObjects();
                      }
                    } else if (!wasOpen) {
                      expandDatabaseObjects();
                    } else {
                      // 当前库也可能因为连接时还没加载到对象而缺缓存。
                      ensureDatabaseObjects();
                    }
                  }}
                  onContextMenu={(event) =>
                    nodeContextMenu(event, {
                      type: 'database',
                      database: database.name,
                      current: database.current,
                      accessible,
                    })
                  }
                >
                  <Icon name="database" size={14} />
                  <span className="tree-db-name">{database.name}</span>
                  {statusText && (
                    <span className={`tree-db-status ${databaseStatusClass(database)}`}>
                      ({statusText})
                    </span>
                  )}
                  {database.current && <span className="tree-count">当前</span>}
                  {system && !database.current && (
                    <span className="tree-count">系统</span>
                  )}
                </button>
              </div>
              {dbOpen &&
                (isLoading ? (
                  <div className="tree-empty tree-child">正在加载对象…</div>
                ) : (
                  renderObjectFolders(database.name, objects)
                ))}
            </div>
          );
        })
      )}
    </div>
  );
}
