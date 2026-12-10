import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DATABASE_TYPE_LABELS,
  type DatabaseInfo,
  type DatabaseType,
  type QueryCell,
  type QueryColumn,
  type SchemaObject,
} from '@shared/ipc-contract';
import { isDatabaseSelectable } from '@shared/dialect/database-state';
import { toCsv, toJson, toSqlInsert } from '@shared/export/formats';
import {
  buildDatabaseStructureScript,
  buildTableSelectSql,
  safeFileBase,
  tableReferenceName,
  type DatabaseDdlFailure,
  type DatabaseDdlSection,
} from '@shared/export/database';
import { saveExportText } from '../utils/export-save';
import { Icon, type IconName } from './Icon';

type ExportTab = 'structure' | 'data' | 'combined';
type DataSourceMode = 'all' | 'selected' | 'sql';
type DataFormat = 'sql' | 'csv' | 'json' | 'xlsx';
type ExportStatus = 'opening' | 'selecting' | 'ready' | 'error';

interface DatabaseExportDialogProps {
  connectionId: string;
  connectionName: string;
  /** 已选目标库；连接级入口选择前为空字符串。 */
  database: string;
  /** 连接级入口读取到的可见库，用于选择步骤。 */
  databases: DatabaseInfo[];
  dialect: DatabaseType;
  sessionId: string;
  status: ExportStatus;
  statusMessage?: string;
  onNotice: (kind: 'info' | 'error', text: string) => void;
  /** 连接级入口选中目标库后由 App 执行 USE 并进入 ready。 */
  onSelectDatabase: (database: string) => void;
  onClose: () => void;
}

interface ExportDataset {
  tableName: string;
  columns: QueryColumn[];
  rows: QueryCell[][];
}

interface ExportProgress {
  label: string;
  current: number;
  total: number;
}

class ExportCanceledError extends Error {
  constructor() {
    super('导出已取消。');
    this.name = 'ExportCanceledError';
  }
}

const FORMAT_TITLES: Record<DataFormat, string> = {
  sql: 'SQL 脚本',
  csv: 'CSV',
  json: 'JSON',
  xlsx: 'Excel',
};

const FORMAT_HINTS: Record<DataFormat, string> = {
  sql: 'INSERT 语句',
  csv: 'Excel 兼容',
  json: '数组对象',
  xlsx: '单工作表',
};

const FORMAT_ICONS: Record<DataFormat, IconName> = {
  sql: 'script',
  csv: 'table',
  json: 'copy',
  xlsx: 'table',
};

function objectSelectionKey(object: Pick<SchemaObject, 'type' | 'name'>): string {
  return `${object.type}\u0000${object.name}`;
}

export function DatabaseExportDialog({
  connectionId,
  connectionName,
  database,
  databases,
  dialect,
  sessionId,
  status,
  statusMessage,
  onNotice,
  onSelectDatabase,
  onClose,
}: DatabaseExportDialogProps) {
  // 导出会 USE 目标库，恢复中/镜像 secondary 不进入选择列表。
  const selectableDatabases = databases.filter(isDatabaseSelectable);
  const [tab, setTab] = useState<ExportTab>('structure');
  const [combinedObjectsOpen, setCombinedObjectsOpen] = useState(false);
  const [objects, setObjects] = useState<SchemaObject[] | null>(null);
  const [objectsLoading, setObjectsLoading] = useState(false);
  const [objectsError, setObjectsError] = useState<string | null>(null);
  const [includeTriggers, setIncludeTriggers] = useState(true);
  const [selectedObjects, setSelectedObjects] = useState<Record<string, boolean>>({});
  const [objectFilter, setObjectFilter] = useState('');
  const [sourceMode, setSourceMode] = useState<DataSourceMode>('all');
  const [selectedTables, setSelectedTables] = useState<Record<string, boolean>>({});
  const [tableFilter, setTableFilter] = useState('');
  const [format, setFormat] = useState<DataFormat>('sql');
  const [customSql, setCustomSql] = useState('');
  const [targetTable, setTargetTable] = useState('export_data');
  const [busy, setBusy] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const objectsRef = useRef<SchemaObject[] | null>(null);
  const objectsPromiseRef = useRef<Promise<SchemaObject[]> | null>(null);
  const busyRef = useRef(false);
  const cancelRequested = useRef(false);
  const currentQueryId = useRef<string | null>(null);
  const querySeq = useRef(0);

  const tableObjects = (objects ?? []).filter((object) => object.type === 'table');
  const viewObjects = (objects ?? []).filter((object) => object.type === 'view');
  const procedureObjects = (objects ?? []).filter((object) => object.type === 'procedure');
  const selectableObjects = (objects ?? []).filter(
    (object) => object.type !== 'function' && !object.extended,
  );
  const objectSelected = (object: SchemaObject) =>
    selectedObjects[objectSelectionKey(object)] !== false;
  const selectedObjectCount = selectableObjects.filter(objectSelected).length;
  const normalizedObjectFilter = objectFilter.trim().toLowerCase();
  const filteredObjects = normalizedObjectFilter
    ? selectableObjects.filter((object) =>
        object.name.toLowerCase().includes(normalizedObjectFilter),
      )
    : selectableObjects;
  const objectGroups = [
    { type: 'table' as const, label: '表', items: filteredObjects.filter((o) => o.type === 'table') },
    { type: 'view' as const, label: '视图', items: filteredObjects.filter((o) => o.type === 'view') },
    {
      type: 'procedure' as const,
      label: '存储过程',
      items: filteredObjects.filter((o) => o.type === 'procedure'),
    },
  ];
  const selectedCount = tableObjects.filter((table) => selectedTables[table.name]).length;
  const dataTableCount =
    sourceMode === 'all'
      ? tableObjects.length
      : sourceMode === 'selected'
        ? selectedCount
        : 1;
  const multipleTables = sourceMode !== 'sql' && dataTableCount > 1;
  const normalizedTableFilter = tableFilter.trim().toLowerCase();
  const filteredTableObjects = normalizedTableFilter
    ? tableObjects.filter((table) =>
        table.name.toLowerCase().includes(normalizedTableFilter),
      )
    : tableObjects;
  const structureReady = Boolean(objects) && selectedObjectCount > 0;
  const dataSourceReady =
    sourceMode === 'sql'
      ? customSql.trim().length > 0
      : Boolean(objects) &&
        (sourceMode === 'all' ? tableObjects.length > 0 : selectedCount > 0);
  const canExport =
    !busy &&
    status === 'ready' &&
    (tab === 'structure'
      ? structureReady
      : tab === 'data'
        ? dataSourceReady && !(multipleTables && format !== 'sql')
        : structureReady && dataSourceReady);
  const sourceSummary =
    sourceMode === 'all'
      ? `全部表（${tableObjects.length}）`
      : sourceMode === 'selected'
        ? `已选 ${selectedCount} 张表`
        : 'SQL 查询';
  const exportSummary =
    tab === 'structure'
      ? `${selectedObjectCount} 个结构对象 · SQL 脚本`
      : tab === 'data'
        ? `${sourceSummary} · ${FORMAT_TITLES[format]}`
        : `${selectedObjectCount} 个结构对象 + ${sourceSummary} · SQL 脚本`;
  const primaryLabel =
    tab === 'structure'
      ? '导出结构'
      : tab === 'data'
        ? '导出数据'
        : '导出结构与数据';

  const selectTab = (next: ExportTab) => {
    if (next === tab) return;
    setTab(next);
    setError(null);
    setResult(null);
  };

  const runPrimary = () => {
    if (tab === 'structure') void runStructure();
    else if (tab === 'data') void runData();
    else void runCombined();
  };

  const ddlOptions = dialect === 'sqlite' && database !== 'main' ? { database } : {};

  const loadObjects = useCallback(async (): Promise<SchemaObject[]> => {
    if (objectsRef.current) return objectsRef.current;
    if (objectsPromiseRef.current) return objectsPromiseRef.current;
    const api = window.dbcraft;
    if (!api) throw new Error('未检测到 Electron IPC 桥接。');

    setObjectsLoading(true);
    setObjectsError(null);
    const promise = (async () => {
      const response =
        dialect === 'sqlite'
          ? await api.schema.get(sessionId, {
              includeSystemObjects: false,
              database,
            })
          : await api.schema.get(sessionId, { includeSystemObjects: false });
      if (!response.ok) throw new Error(response.message);
      objectsRef.current = response.objects;
      setObjects(response.objects);
      return response.objects;
    })();

    objectsPromiseRef.current = promise;
    try {
      return await promise;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setObjectsError(message);
      throw cause;
    } finally {
      objectsPromiseRef.current = null;
      setObjectsLoading(false);
    }
  }, [database, dialect, sessionId]);

  useEffect(() => {
    if (status !== 'ready') return;
    void loadObjects().catch(() => undefined);
  }, [loadObjects, status]);

  useEffect(() => {
    if (!objects) return;
    setSelectedTables((current) => {
      const next: Record<string, boolean> = {};
      for (const object of objects) {
        if (object.type !== 'table') continue;
        next[object.name] = current[object.name] ?? true;
      }
      return next;
    });
  }, [objects]);

  useEffect(() => {
    if (!objects) return;
    setSelectedObjects((current) => {
      const next: Record<string, boolean> = {};
      for (const object of objects) {
        if (object.type === 'function' || object.extended) continue;
        const key = objectSelectionKey(object);
        next[key] = current[key] ?? true;
      }
      return next;
    });
  }, [objects]);

  useEffect(() => {
    if (multipleTables && format !== 'sql') setFormat('sql');
  }, [format, multipleTables]);

  const throwIfCanceled = () => {
    if (cancelRequested.current) throw new ExportCanceledError();
  };

  const cancelExport = () => {
    cancelRequested.current = true;
    setCanceling(true);
    setProgress((current) =>
      current ? { ...current, label: '正在取消…' } : current,
    );
    const requestId = currentQueryId.current;
    if (requestId) void window.dbcraft?.query.cancel(requestId);
  };

  const executeDataSet = async (sql: string, label: string): Promise<ExportDataset> => {
    const api = window.dbcraft;
    if (!api) throw new Error('未检测到 Electron IPC 桥接。');
    querySeq.current += 1;
    const requestId = `${sessionId}-export-${querySeq.current}`;
    currentQueryId.current = requestId;
    try {
      const response = await api.query.execute({
        requestId,
        sessionId,
        sql,
        timeoutMs: 0,
        connectionId,
        connectionName,
        dialect,
        database,
        source: 'export',
      });
      throwIfCanceled();
      if (!response.ok) {
        throw new Error(`${label}：${response.error.message}`);
      }
      const sets = response.result.resultSets ?? [response.result];
      if (sets.length > 1) {
        throw new Error(`${label}：返回了多个结果集，请分开导出。`);
      }
      const first = sets[0];
      if (!first || first.columns.length === 0) {
        throw new Error(`${label}：语句没有返回结果集。`);
      }
      return { tableName: label, columns: first.columns, rows: first.rows };
    } finally {
      currentQueryId.current = null;
    }
  };

  const saveText = async (content: string, suggestedName: string) => {
    const response = await saveExportText(content, suggestedName);
    if (!response.ok) {
      if (response.canceled) {
        setResult('已取消保存。');
        return;
      }
      throw new Error(response.message ?? '导出失败。');
    }
    setResult(`已导出到 ${response.path ?? '文件'}`);
    onNotice('info', `已导出到 ${response.path ?? '文件'}`);
  };

  const saveXlsx = async (dataset: ExportDataset, suggestedName: string) => {
    const api = window.dbcraft;
    if (!api) throw new Error('未检测到 Electron IPC 桥接。');
    const response = await api.export.saveXlsx({
      suggestedName,
      columns: dataset.columns.map((column) => column.name),
      rows: dataset.rows,
    });
    if (!response.ok) {
      if (response.canceled) {
        setResult('已取消保存。');
        return;
      }
      throw new Error(response.message);
    }
    setResult(`已导出到 ${response.path}`);
    onNotice('info', `已导出到 ${response.path}`);
  };

  const handleFailure = (cause: unknown) => {
    if (cause instanceof ExportCanceledError) {
      setResult('已取消导出。');
      return;
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    setError(message);
  };

  const collectStructureSections = async (
    report: (progress: ExportProgress) => void,
  ): Promise<{ sections: DatabaseDdlSection[]; failures: DatabaseDdlFailure[] }> => {
    const api = window.dbcraft;
    if (!api) throw new Error('未检测到 Electron IPC 桥接。');
    const list = await loadObjects();
    const targets = list.filter(
      (object) =>
        object.type !== 'function' &&
        !object.extended &&
        objectSelected(object),
    );
    if (targets.length === 0) {
      throw new Error('请至少选择一个结构对象。');
    }
    const tables = targets.filter((object) => object.type === 'table');
    const total = targets.length + (includeTriggers ? tables.length : 0);
    let done = 0;
    const sections: DatabaseDdlSection[] = [];
    const failures: DatabaseDdlFailure[] = [];

    for (const object of targets) {
      throwIfCanceled();
      report({
        label: `正在读取 ${object.type} ${object.name}…`,
        current: done,
        total,
      });
      const response = await api.ddl.get(
        sessionId,
        object.name,
        object.type,
        ddlOptions,
      );
      if (
        response.ok &&
        (object.type === 'table' ||
          object.type === 'view' ||
          object.type === 'procedure')
      ) {
        sections.push({
          kind: object.type,
          name: object.name,
          ddl: response.ddl,
        });
      } else if (!response.ok) {
        failures.push({ name: object.name, message: response.message });
      }
      done += 1;
    }

    if (includeTriggers) {
      for (const table of tables) {
        throwIfCanceled();
        report({
          label: `正在读取触发器 · ${table.name}…`,
          current: done,
          total,
        });
        const extras = await api.schema.tableExtras(sessionId, database, table.name);
        if (extras.ok) {
          for (const trigger of extras.extras.triggers) {
            throwIfCanceled();
            const response = await api.schema.tableExtraDdl(
              sessionId,
              database,
              table.name,
              'trigger',
              trigger.name,
            );
            const triggerName = `${table.name}.${trigger.name}`;
            if (response.ok) {
              sections.push({
                kind: 'trigger',
                name: triggerName,
                ddl: response.ddl,
              });
            } else {
              failures.push({ name: triggerName, message: response.message });
            }
          }
        } else {
          failures.push({
            name: `${table.name} 的触发器`,
            message: extras.message,
          });
        }
        done += 1;
      }
    }

    return { sections, failures };
  };

  const collectDataDatasets = async (
    report: (progress: ExportProgress) => void,
  ): Promise<ExportDataset[]> => {
    const datasets: ExportDataset[] = [];
    if (sourceMode === 'sql') {
      const sql = customSql.trim();
      if (!sql) throw new Error('请输入要导出的 SQL。');
      report({ label: '正在执行 SQL 查询…', current: 0, total: 1 });
      const dataset = await executeDataSet(sql, 'SQL 查询');
      datasets.push({
        ...dataset,
        tableName: targetTable.trim() || 'export_data',
      });
      report({ label: 'SQL 查询完成。', current: 1, total: 1 });
      return datasets;
    }

    const list = await loadObjects();
    const allTables = list.filter((object) => object.type === 'table');
    const tables =
      sourceMode === 'all'
        ? allTables
        : allTables.filter((table) => selectedTables[table.name]);
    if (tables.length === 0) {
      throw new Error(
        sourceMode === 'all'
          ? '当前库没有可导出的表。'
          : '请至少选择一张表。',
      );
    }
    for (let index = 0; index < tables.length; index += 1) {
      throwIfCanceled();
      report({
        label: `正在读取 ${tables[index].name}（${index + 1}/${tables.length}）…`,
        current: index,
        total: tables.length,
      });
      // MSSQL 的 dbo 对象在 schema() 里是短名，必须补回 dbo 再拼 SELECT / INSERT，
      // 否则 `[库].[表]` 会被 SQL Server 解析成缺少 schema 的两段名。
      const targetName = tableReferenceName(dialect, tables[index]);
      const dataset = await executeDataSet(
        buildTableSelectSql(dialect, database, targetName),
        tables[index].name,
      );
      datasets.push({ ...dataset, tableName: targetName });
    }
    return datasets;
  };

  const buildDataScriptLines = (
    datasets: ExportDataset[],
    withHeader: boolean,
  ): string[] => {
    const lines: string[] = [];
    if (withHeader) {
      lines.push(
        '-- DBCraft 数据导出',
        `-- 连接：${connectionName}`,
        `-- 数据库：${database}`,
        `-- 生成时间：${new Date().toISOString()}`,
        '',
      );
    }
    for (const dataset of datasets) {
      lines.push(`-- 表 ${dataset.tableName}（${dataset.rows.length} 行）`);
      lines.push(
        dataset.rows.length > 0
          ? toSqlInsert(dialect, dataset.tableName, dataset.columns, dataset.rows)
          : '-- 无数据',
      );
      lines.push('');
    }
    return lines;
  };

  const runStructure = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setCanceling(false);
    setError(null);
    setResult(null);
    cancelRequested.current = false;
    try {
      const { sections, failures } = await collectStructureSections(setProgress);
      throwIfCanceled();
      setProgress({ label: '正在写入文件…', current: 0, total: 0 });
      const script = buildDatabaseStructureScript({
        connectionName,
        database,
        generatedAt: new Date().toISOString(),
        sections,
        failures,
      });
      await saveText(
        script,
        `${safeFileBase(`${connectionName}-${database}`)}-structure.sql`,
      );
    } catch (cause) {
      handleFailure(cause);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setCanceling(false);
      setProgress(null);
    }
  };

  const runData = async () => {
    if (busyRef.current) return;
    if (multipleTables && format !== 'sql') {
      setError('多表导出仅支持 SQL 脚本。');
      return;
    }

    busyRef.current = true;
    setBusy(true);
    setCanceling(false);
    setError(null);
    setResult(null);
    cancelRequested.current = false;
    try {
      const datasets = await collectDataDatasets(setProgress);
      const single = datasets[0];
      if (!single) throw new Error('没有可导出的数据。');

      if (format === 'sql') {
        const filename =
          datasets.length === 1
            ? `${safeFileBase(single.tableName, 'data')}.sql`
            : `${safeFileBase(`${connectionName}-${database}`)}-data.sql`;
        await saveText(buildDataScriptLines(datasets, true).join('\n'), filename);
      } else if (format === 'csv') {
        await saveText(
          toCsv(single.columns, single.rows),
          `${safeFileBase(single.tableName, 'data')}.csv`,
        );
      } else if (format === 'json') {
        await saveText(
          toJson(single.columns, single.rows),
          `${safeFileBase(single.tableName, 'data')}.json`,
        );
      } else {
        await saveXlsx(
          single,
          `${safeFileBase(single.tableName, 'data')}.xlsx`,
        );
      }
    } catch (cause) {
      handleFailure(cause);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setCanceling(false);
      setProgress(null);
    }
  };

  const runCombined = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setCanceling(false);
    setError(null);
    setResult(null);
    cancelRequested.current = false;
    try {
      const { sections, failures } = await collectStructureSections(setProgress);
      throwIfCanceled();
      const datasets = await collectDataDatasets(setProgress);
      throwIfCanceled();
      setProgress({ label: '正在写入文件…', current: 0, total: 0 });
      const structureScript = buildDatabaseStructureScript({
        connectionName,
        database,
        generatedAt: new Date().toISOString(),
        sections,
        failures,
        title: 'DBCraft 数据库结构与数据导出',
        note: '结构在前、数据在后；依赖顺序、自增/IDENTITY 与方言差异需人工检查。',
      });
      const dataLines = buildDataScriptLines(datasets, false);
      await saveText(
        `${structureScript.trimEnd()}\n\n${dataLines.join('\n')}`,
        `${safeFileBase(`${connectionName}-${database}`)}-full.sql`,
      );
    } catch (cause) {
      handleFailure(cause);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setCanceling(false);
      setProgress(null);
    }
  };

  const setAllSelected = (checked: boolean) => {
    setSelectedTables(
      Object.fromEntries(tableObjects.map((table) => [table.name, checked])),
    );
  };

  const setAllObjects = (checked: boolean) => {
    setSelectedObjects(
      Object.fromEntries(
        selectableObjects.map((object) => [objectSelectionKey(object), checked]),
      ),
    );
  };

  const objectIcon = (type: SchemaObject['type']): IconName =>
    type === 'table' ? 'table' : type === 'view' ? 'view' : 'script';

  const renderSourceOption = (
    mode: DataSourceMode,
    icon: IconName,
    title: string,
    description: string,
  ) => (
    <button
      type="button"
      className={`database-export-option ${sourceMode === mode ? 'is-active' : ''}`}
      aria-pressed={sourceMode === mode}
      disabled={busy}
      onClick={() => setSourceMode(mode)}
    >
      <span className="database-export-option-icon">
        <Icon name={icon} size={15} />
      </span>
      <strong>{title}</strong>
      <small>{description}</small>
    </button>
  );

  /** 结构页签与「结构 + 数据」共用的对象选择控件。 */
  const renderStructureObjects = () => (
    <div className="database-export-selection">
      <div className="database-export-list-head">
        <span className="database-export-list-count">
          已选 {selectedObjectCount} / {selectableObjects.length} 个对象
        </span>
        <div className="database-export-list-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => setAllObjects(true)}
          >
            全选对象
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => setAllObjects(false)}
          >
            清空对象
          </button>
        </div>
      </div>
      <label className="database-export-search">
        <Icon name="search" size={13} />
        <input
          value={objectFilter}
          disabled={busy}
          placeholder="筛选对象名…"
          onChange={(event) => setObjectFilter(event.target.value)}
        />
      </label>
      <div className="database-export-list database-export-object-list">
        {selectableObjects.length === 0 && (
          <span className="pane-hint">没有可导出的对象。</span>
        )}
        {selectableObjects.length > 0 && filteredObjects.length === 0 && (
          <span className="pane-hint">没有匹配的对象。</span>
        )}
        {objectGroups.map(
          (group) =>
            group.items.length > 0 && (
              <div className="database-export-object-group" key={group.type}>
                <div className="database-export-object-group-title">
                  {group.label}（{group.items.length}）
                </div>
                {group.items.map((object) => (
                  <label
                    className="database-export-object-row"
                    key={objectSelectionKey(object)}
                  >
                    <input
                      type="checkbox"
                      checked={objectSelected(object)}
                      disabled={busy}
                      onChange={(event) =>
                        setSelectedObjects((current) => ({
                          ...current,
                          [objectSelectionKey(object)]: event.target.checked,
                        }))
                      }
                    />
                    <Icon name={objectIcon(object.type)} size={13} />
                    <span className="database-export-object-name">
                      {object.name}
                    </span>
                  </label>
                ))}
              </div>
            ),
        )}
      </div>
    </div>
  );

  /** 数据页签与「结构 + 数据」共用的数据来源控件。 */
  const renderDataSources = (showTargetTable: boolean) => (
    <>
      <div className="database-export-option-grid database-export-source-grid">
        {renderSourceOption(
          'all',
          'table',
          '全部表',
          `${tableObjects.length} 张表`,
        )}
        {renderSourceOption(
          'selected',
          'filter',
          '选择表',
          `已选 ${selectedCount} / ${tableObjects.length}`,
        )}
        {renderSourceOption('sql', 'script', 'SQL 查询', '自定义 SELECT')}
      </div>

      {sourceMode === 'selected' && (
        <div className="database-export-selection">
          <div className="database-export-list-head">
            <span className="database-export-list-count">
              已选 {selectedCount} / {tableObjects.length} 张表
            </span>
            <div className="database-export-list-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => setAllSelected(true)}
              >
                全选表
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => setAllSelected(false)}
              >
                清空表
              </button>
            </div>
          </div>
          <label className="database-export-search">
            <Icon name="search" size={13} />
            <input
              value={tableFilter}
              disabled={busy}
              placeholder="筛选表名…"
              onChange={(event) => setTableFilter(event.target.value)}
            />
          </label>
          <div className="database-export-list database-export-table-list">
            {tableObjects.length === 0 && (
              <span className="pane-hint">没有可导出的表。</span>
            )}
            {tableObjects.length > 0 && filteredTableObjects.length === 0 && (
              <span className="pane-hint">没有匹配的表。</span>
            )}
            {filteredTableObjects.map((table) => (
              <label className="database-export-object-row" key={table.name}>
                <input
                  type="checkbox"
                  checked={Boolean(selectedTables[table.name])}
                  disabled={busy}
                  onChange={(event) =>
                    setSelectedTables((current) => ({
                      ...current,
                      [table.name]: event.target.checked,
                    }))
                  }
                />
                <Icon name="table" size={13} />
                <span className="database-export-object-name">{table.name}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      {sourceMode === 'sql' && (
        <>
          <label className="field">
            <span>SQL 查询</span>
            <textarea
              className="database-export-sql"
              value={customSql}
              disabled={busy}
              placeholder="SELECT * FROM ..."
              onChange={(event) => setCustomSql(event.target.value)}
            />
          </label>
          {showTargetTable && (
            <label className="field">
              <span>目标表名</span>
              <input
                value={targetTable}
                disabled={busy}
                placeholder="export_data"
                onChange={(event) => setTargetTable(event.target.value)}
              />
            </label>
          )}
        </>
      )}
    </>
  );

  const modes: Array<{
    key: ExportTab;
    icon: IconName;
    title: string;
    description: string;
    badge: number | null;
  }> = [
    {
      key: 'structure',
      icon: 'script',
      title: '结构',
      description: '表 / 视图 / 存储过程',
      badge: objects ? selectedObjectCount : null,
    },
    {
      key: 'data',
      icon: 'table',
      title: '数据',
      description: '全部表 / 选择表 / SQL',
      badge: objects ? tableObjects.length : null,
    },
    {
      key: 'combined',
      icon: 'database',
      title: '结构 + 数据',
      description: '一个 .sql 文件',
      badge: null,
    },
  ];

  return (
    <div
      className="modal-backdrop"
      onMouseDown={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="modal database-export-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="database-export-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-header database-export-header">
          <div className="database-export-heading">
            <div className="database-export-title-row">
              <h2 id="database-export-title">导出数据库</h2>
              <span className="database-export-db-chip">
                <Icon name="database" size={12} />
                {database || '选择数据库'}
              </span>
            </div>
            <p>
              {connectionName} · {DATABASE_TYPE_LABELS[dialect]}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭"
            disabled={busy}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>

        <div className="modal-body database-export-body">
          <nav
            className="database-export-nav"
            role="tablist"
            aria-label="导出方式"
          >
            {modes.map((mode) => (
              <button
                key={mode.key}
                type="button"
                role="tab"
                id={`database-export-tab-${mode.key}`}
                aria-label={mode.title}
                aria-controls="database-export-panel"
                aria-selected={tab === mode.key}
                className={`database-export-mode ${
                  tab === mode.key ? 'is-active' : ''
                }`}
                disabled={busy || status !== 'ready'}
                onClick={() => selectTab(mode.key)}
              >
                <span className="database-export-mode-icon">
                  <Icon name={mode.icon} size={16} />
                </span>
                <span className="database-export-mode-text">
                  <strong>{mode.title}</strong>
                  <small>{mode.description}</small>
                </span>
                {mode.badge !== null && (
                  <span className="database-export-mode-badge">
                    {mode.badge}
                  </span>
                )}
              </button>
            ))}
          </nav>

          <div
            className="database-export-content"
            id="database-export-panel"
            role="tabpanel"
            aria-labelledby={`database-export-tab-${tab}`}
          >
            {status === 'opening' && (
              <div className="database-export-state">
                <p className="pane-hint">
                  {database
                    ? `正在切换到数据库 ${database}…`
                    : '正在建立导出会话…'}
                </p>
              </div>
            )}

            {status === 'error' && (
              <div className="form-error">
                {statusMessage ?? '导出会话不可用，请关闭后重试。'}
              </div>
            )}

            {status === 'selecting' && (
              <div className="database-export-panel">
                <section className="database-export-section">
                  <div className="database-export-section-title">
                    选择要导出的数据库
                  </div>
                  <div className="database-export-section-hint">
                    已连接到 {connectionName}；选择后会切换到该库并读取对象。
                  </div>
                  <div className="database-export-list database-export-db-list">
                    {selectableDatabases.map((item) => (
                      <button
                        key={item.name}
                        type="button"
                        className="database-export-db-row"
                        onClick={() => onSelectDatabase(item.name)}
                      >
                        <Icon name="database" size={13} />
                        <span className="database-export-object-name">
                          {item.name}
                        </span>
                        {item.current && (
                          <span className="database-export-db-current">
                            当前库
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </section>
              </div>
            )}

            {status === 'ready' && (
              <>
                {objectsError && (
                  <div className="form-error database-export-objects-error">
                    {objectsError}
                    <button
                      type="button"
                      className="btn"
                      disabled={objectsLoading}
                      onClick={() => void loadObjects().catch(() => undefined)}
                    >
                      重试
                    </button>
                  </div>
                )}

                {tab === 'structure' && (
                  <div className="database-export-panel">
                    <section className="database-export-section">
                      <div className="database-export-section-head">
                        <div>
                          <div className="database-export-section-title">
                            选择对象
                          </div>
                          <div className="database-export-section-hint">
                            {objects
                              ? `${tableObjects.length} 张表 · ${viewObjects.length} 个视图 · ${procedureObjects.length} 个存储过程`
                              : '正在加载对象…'}
                          </div>
                        </div>
                      </div>
                      {objectsLoading && !objects && (
                        <div className="database-export-state">
                          正在加载对象…
                        </div>
                      )}
                      {objects && renderStructureObjects()}
                      <label className="database-export-toggle">
                        <input
                          type="checkbox"
                          checked={includeTriggers}
                          disabled={busy}
                          onChange={(event) =>
                            setIncludeTriggers(event.target.checked)
                          }
                        />
                        <span>
                          <strong>包含触发器</strong>
                          <small>逐表读取所选表的触发器定义</small>
                        </span>
                      </label>
                    </section>
                    <p className="form-note">
                      单个对象读取失败会写入失败注释，不影响其他对象；依赖顺序与方言差异需人工检查。
                    </p>
                  </div>
                )}

                {tab === 'data' && (
                  <div className="database-export-panel">
                    <section className="database-export-section">
                      <div className="database-export-section-title">
                        数据来源
                      </div>
                      {renderDataSources(format === 'sql')}
                    </section>

                    <section className="database-export-section">
                      <div className="database-export-section-title">
                        输出格式
                      </div>
                      <div className="database-export-option-grid database-export-format-grid">
                        {(Object.keys(FORMAT_TITLES) as DataFormat[]).map(
                          (value) => {
                            const disabled =
                              busy || (multipleTables && value !== 'sql');
                            return (
                              <button
                                key={value}
                                type="button"
                                className={`database-export-option ${
                                  format === value ? 'is-active' : ''
                                }`}
                                aria-pressed={format === value}
                                disabled={disabled}
                                onClick={() => setFormat(value)}
                              >
                                <span className="database-export-option-icon">
                                  <Icon
                                    name={FORMAT_ICONS[value]}
                                    size={15}
                                  />
                                </span>
                                <strong>{FORMAT_TITLES[value]}</strong>
                                <small>{FORMAT_HINTS[value]}</small>
                              </button>
                            );
                          },
                        )}
                      </div>
                      {multipleTables && (
                        <p className="pane-hint">
                          多表导出仅支持 SQL 脚本。
                        </p>
                      )}
                    </section>

                    <p className="form-note export-sensitive-note">
                      导出文件将包含完整表数据；如包含密码、令牌或个人数据，请妥善保管并在必要时脱敏。
                    </p>
                    <p className="form-note">
                      导出会读取全部行并写入单个文件，可能占用较多内存；超大表请先在 SQL
                      里用 WHERE / LIMIT 限制范围。
                    </p>
                  </div>
                )}

                {tab === 'combined' && (
                  <div className="database-export-panel">
                    <section className="database-export-section">
                      <div className="database-export-section-head">
                        <div>
                          <div className="database-export-section-title">
                            结构
                          </div>
                          <div className="database-export-section-hint">
                            已选 {selectedObjectCount} / {selectableObjects.length}{' '}
                            个对象
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={busy || !objects}
                          onClick={() =>
                            setCombinedObjectsOpen((current) => !current)
                          }
                        >
                          {combinedObjectsOpen ? '收起对象' : '调整对象'}
                        </button>
                      </div>
                      {combinedObjectsOpen &&
                        objects &&
                        renderStructureObjects()}
                      <label className="database-export-toggle">
                        <input
                          type="checkbox"
                          checked={includeTriggers}
                          disabled={busy}
                          onChange={(event) =>
                            setIncludeTriggers(event.target.checked)
                          }
                        />
                        <span>
                          <strong>包含触发器</strong>
                          <small>逐表读取所选表的触发器定义</small>
                        </span>
                      </label>
                    </section>

                    <section className="database-export-section">
                      <div className="database-export-section-title">
                        数据
                      </div>
                      {renderDataSources(true)}
                    </section>

                    <p className="form-note export-sensitive-note">
                      导出文件将包含完整表数据；如包含密码、令牌或个人数据，请妥善保管并在必要时脱敏。
                    </p>
                    <p className="form-note">
                      结构在前、数据在后；依赖顺序、自增/IDENTITY 与方言差异需人工检查。
                      导出会读取全部行并写入单个文件，超大表请先在 SQL 里用 WHERE /
                      LIMIT 限制范围。
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {(error || result) && (
          <div className="database-export-statusbar">
            {error && <div className="database-export-error">{error}</div>}
            {result && <div className="database-export-result">{result}</div>}
          </div>
        )}

        <footer className="modal-footer database-export-footer">
          <span className="database-export-footer-summary">
            {status === 'selecting'
              ? '请选择要导出的数据库'
              : status === 'ready'
                ? busy && progress
                  ? `${progress.label}${
                      progress.total > 0
                        ? `（${Math.min(progress.current + 1, progress.total)}/${progress.total}）`
                        : ''
                    }`
                  : exportSummary
                : ''}
          </span>
          <div className="database-export-footer-actions">
            {busy && (
              <button
                type="button"
                className="btn btn-danger"
                disabled={canceling}
                onClick={cancelExport}
              >
                {canceling ? '正在取消…' : '取消导出'}
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={onClose}
            >
              关闭
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canExport}
              onClick={runPrimary}
            >
              {busy ? '导出中…' : primaryLabel}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
