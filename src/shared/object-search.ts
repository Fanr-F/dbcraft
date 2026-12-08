import type {
  DatabaseType,
  ObjectSearchItem,
  ObjectSearchMatch,
  ObjectSearchType,
} from './ipc-contract';

export const OBJECT_SEARCH_TYPES: ObjectSearchType[] = [
  'procedure',
  'function',
  'view',
  'trigger',
  'table',
];

export const OBJECT_SEARCH_TYPE_LABELS: Record<ObjectSearchType, string> = {
  procedure: '存储过程',
  function: '函数',
  view: '视图',
  trigger: '触发器',
  table: '表',
};

/** 当前方言支持的对象搜索类型；SQLite 没有存储过程/函数对象。 */
export function supportedObjectSearchTypes(
  dialect: DatabaseType,
): ObjectSearchType[] {
  if (dialect === 'sqlite') return ['view', 'trigger', 'table'];
  return [...OBJECT_SEARCH_TYPES];
}

export function normalizeObjectSearchQuery(value: string): string {
  return value.trim();
}

export function objectSearchItemKey(item: ObjectSearchItem): string {
  return `${item.database}\u0000${item.type}\u0000${item.qualifiedName}`;
}

/**
 * 显示/复制用的限定名：
 * - MSSQL：schema.name
 * - MySQL 系：db.name
 * - SQLite：main 省略库名，附加库带库名
 */
export function objectSearchQualifiedName(
  dialect: DatabaseType,
  item: Pick<ObjectSearchItem, 'database' | 'schema' | 'name'>,
): string {
  if (dialect === 'mssql') {
    return item.schema ? `${item.schema}.${item.name}` : item.name;
  }
  if (dialect === 'sqlite') {
    return item.database === 'main' ? item.name : `${item.database}.${item.name}`;
  }
  return `${item.database}.${item.name}`;
}

/**
 * 名称精确 > 名称前缀 > 名称包含 > 仅定义包含。
 * ignoreCase=false 时按原始大小写比较，与数据库端查询保持一致。
 */
export function rankObjectSearchItem(
  query: string,
  item: Pick<ObjectSearchItem, 'name' | 'definitionMatched'>,
  ignoreCase = true,
): number {
  const rawNeedle = normalizeObjectSearchQuery(query);
  if (!rawNeedle) return 0;
  const needle = ignoreCase ? rawNeedle.toLowerCase() : rawNeedle;
  const name = ignoreCase ? item.name.toLowerCase() : item.name;
  if (name === needle) return 0;
  if (name.startsWith(needle)) return 1;
  if (name.includes(needle)) return 2;
  if (item.definitionMatched) return 3;
  return 4;
}

export function compareObjectSearchItems(
  query: string,
  left: ObjectSearchItem,
  right: ObjectSearchItem,
  ignoreCase = true,
): number {
  const rankDiff =
    rankObjectSearchItem(query, left, ignoreCase) -
    rankObjectSearchItem(query, right, ignoreCase);
  if (rankDiff !== 0) return rankDiff;

  const typeDiff =
    OBJECT_SEARCH_TYPES.indexOf(left.type) - OBJECT_SEARCH_TYPES.indexOf(right.type);
  if (typeDiff !== 0) return typeDiff;

  return (
    left.database.localeCompare(right.database) ||
    (left.schema ?? '').localeCompare(right.schema ?? '') ||
    left.name.localeCompare(right.name) ||
    left.qualifiedName.localeCompare(right.qualifiedName)
  );
}

/** 列表片段：折叠空白并限制长度；空片段返回 undefined。 */
export function objectSearchSnippet(
  value: string | null | undefined,
  maxLength = 240,
): string | undefined {
  if (!value) return undefined;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxLength
    ? `${collapsed.slice(0, maxLength)}…`
    : collapsed;
}

/** 过滤掉当前方言不支持的类型，并保持 UI 顺序。 */
export function normalizeObjectSearchTypes(
  dialect: DatabaseType,
  types: readonly ObjectSearchType[],
): ObjectSearchType[] {
  const supported = new Set(supportedObjectSearchTypes(dialect));
  return OBJECT_SEARCH_TYPES.filter(
    (type) => supported.has(type) && types.includes(type),
  );
}

export function isObjectSearchMatch(value: unknown): value is ObjectSearchMatch {
  return value === 'name' || value === 'name-and-definition';
}
