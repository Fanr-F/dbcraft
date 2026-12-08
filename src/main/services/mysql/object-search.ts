import type {
  DatabaseType,
  ObjectSearchItem,
  ObjectSearchMatch,
  ObjectSearchType,
} from '../../../shared/ipc-contract';
import { isSystemDatabase } from '../../../shared/dialect/system-databases.ts';
import { objectSearchSnippet } from '../../../shared/object-search.ts';

export interface MysqlObjectSearchQuery {
  key: 'tables' | 'routines' | 'triggers';
  sql: string;
  params: Array<string | number>;
}

export interface MysqlObjectSearchOptions {
  database: string;
  dialect: DatabaseType;
  query: string;
  types: ObjectSearchType[];
  match: ObjectSearchMatch;
  /** 缺省 true；false 时用 BINARY 做大小写敏感比较。 */
  ignoreCase?: boolean;
  includeSystemObjects: boolean;
  limit: number;
}

export function buildMysqlObjectSearchQueries(
  options: MysqlObjectSearchOptions,
): MysqlObjectSearchQuery[] {
  const queries: MysqlObjectSearchQuery[] = [];
  const definitionFlag = options.match === 'name-and-definition' ? 1 : 0;
  const fetchLimit = Math.max(1, options.limit + 1);
  const ignoreCase = options.ignoreCase !== false;
  const nameHit = (column: string) =>
    ignoreCase
      ? `LOCATE(LOWER(?), LOWER(${column})) > 0`
      : `LOCATE(BINARY ?, BINARY ${column}) > 0`;
  const definitionPos = (column: string) =>
    ignoreCase
      ? `LOCATE(LOWER(?), LOWER(${column}))`
      : `LOCATE(BINARY ?, BINARY ${column})`;

  const tableTypes: string[] = [];
  if (options.types.includes('table')) tableTypes.push('BASE TABLE');
  if (options.types.includes('view')) tableTypes.push('VIEW');
  if (options.includeSystemObjects && options.types.includes('view')) {
    tableTypes.push('SYSTEM VIEW');
  }
  if (tableTypes.length > 0) {
    const viewTypes = options.includeSystemObjects
      ? "('VIEW', 'SYSTEM VIEW')"
      : "('VIEW')";
    queries.push({
      key: 'tables',
      sql: `SELECT t.TABLE_NAME AS object_name,
       t.TABLE_TYPE AS object_type,
       ${nameHit('t.TABLE_NAME')} AS name_matched,
       ? = 1
         AND t.TABLE_TYPE IN ${viewTypes}
         AND v.VIEW_DEFINITION IS NOT NULL
         AND ${definitionPos('v.VIEW_DEFINITION')} > 0 AS definition_matched,
       CASE WHEN ? = 1
                  AND t.TABLE_TYPE IN ${viewTypes}
                  AND v.VIEW_DEFINITION IS NOT NULL
                  AND ${definitionPos('v.VIEW_DEFINITION')} > 0
            THEN SUBSTRING(
                   v.VIEW_DEFINITION,
                   GREATEST(${definitionPos('v.VIEW_DEFINITION')} - 60, 1),
                   240)
       END AS snippet,
       CASE WHEN t.TABLE_TYPE IN ${viewTypes} AND v.VIEW_DEFINITION IS NULL
            THEN 1 ELSE 0 END AS definition_missing
FROM information_schema.TABLES t
LEFT JOIN information_schema.VIEWS v
  ON v.TABLE_SCHEMA = t.TABLE_SCHEMA AND v.TABLE_NAME = t.TABLE_NAME
WHERE t.TABLE_SCHEMA = ?
  AND t.TABLE_TYPE IN (${tableTypes.map((type) => `'${type}'`).join(', ')})
  AND (
    ${nameHit('t.TABLE_NAME')}
    OR (? = 1
        AND t.TABLE_TYPE IN ${viewTypes}
        AND v.VIEW_DEFINITION IS NOT NULL
        AND ${definitionPos('v.VIEW_DEFINITION')} > 0)
  )
ORDER BY name_matched DESC, object_name
LIMIT ?`,
      params: [
        options.query,
        definitionFlag,
        options.query,
        definitionFlag,
        options.query,
        options.query,
        options.database,
        options.query,
        definitionFlag,
        options.query,
        fetchLimit,
      ],
    });
  }

  const routineTypes: string[] = [];
  if (options.types.includes('procedure')) routineTypes.push('PROCEDURE');
  if (options.types.includes('function')) routineTypes.push('FUNCTION');
  if (routineTypes.length > 0) {
    queries.push({
      key: 'routines',
      sql: `SELECT ROUTINE_NAME AS object_name,
       ROUTINE_TYPE AS object_type,
       ${nameHit('ROUTINE_NAME')} AS name_matched,
       ? = 1
         AND ROUTINE_DEFINITION IS NOT NULL
         AND ${definitionPos('ROUTINE_DEFINITION')} > 0 AS definition_matched,
       CASE WHEN ? = 1
                  AND ROUTINE_DEFINITION IS NOT NULL
                  AND ${definitionPos('ROUTINE_DEFINITION')} > 0
            THEN SUBSTRING(
                   ROUTINE_DEFINITION,
                   GREATEST(${definitionPos('ROUTINE_DEFINITION')} - 60, 1),
                   240)
       END AS snippet,
       ROUTINE_DEFINITION IS NULL AS definition_missing
FROM information_schema.ROUTINES
WHERE ROUTINE_SCHEMA = ?
  AND ROUTINE_TYPE IN (${routineTypes.map((type) => `'${type}'`).join(', ')})
  AND (
    ${nameHit('ROUTINE_NAME')}
    OR (? = 1
        AND ROUTINE_DEFINITION IS NOT NULL
        AND ${definitionPos('ROUTINE_DEFINITION')} > 0)
  )
ORDER BY name_matched DESC, object_name
LIMIT ?`,
      params: [
        options.query,
        definitionFlag,
        options.query,
        definitionFlag,
        options.query,
        options.query,
        options.database,
        options.query,
        definitionFlag,
        options.query,
        fetchLimit,
      ],
    });
  }

  if (options.types.includes('trigger')) {
    queries.push({
      key: 'triggers',
      sql: `SELECT TRIGGER_NAME AS object_name,
       EVENT_OBJECT_TABLE AS parent_table,
       ${nameHit('TRIGGER_NAME')} AS name_matched,
       ? = 1
         AND ACTION_STATEMENT IS NOT NULL
         AND ${definitionPos('ACTION_STATEMENT')} > 0 AS definition_matched,
       CASE WHEN ? = 1
                  AND ACTION_STATEMENT IS NOT NULL
                  AND ${definitionPos('ACTION_STATEMENT')} > 0
            THEN SUBSTRING(
                   ACTION_STATEMENT,
                   GREATEST(${definitionPos('ACTION_STATEMENT')} - 60, 1),
                   240)
       END AS snippet,
       ACTION_STATEMENT IS NULL AS definition_missing
FROM information_schema.TRIGGERS
WHERE TRIGGER_SCHEMA = ?
  AND (
    ${nameHit('TRIGGER_NAME')}
    OR (? = 1
        AND ACTION_STATEMENT IS NOT NULL
        AND ${definitionPos('ACTION_STATEMENT')} > 0)
  )
ORDER BY name_matched DESC, object_name
LIMIT ?`,
      params: [
        options.query,
        definitionFlag,
        options.query,
        definitionFlag,
        options.query,
        options.query,
        options.database,
        options.query,
        definitionFlag,
        options.query,
        fetchLimit,
      ],
    });
  }

  return queries;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function number(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

export function mapMysqlObjectSearchRows(
  key: MysqlObjectSearchQuery['key'],
  rows: unknown[][],
  options: MysqlObjectSearchOptions,
): ObjectSearchItem[] {
  const systemDatabase = isSystemDatabase(options.dialect, options.database);

  return rows.map((row) => {
    const name = text(row[0]).trim();
    const objectType = key === 'tables' ? text(row[1]).trim().toUpperCase() : '';
    const parentTable = key === 'triggers' ? text(row[1]).trim() : '';
    const matchOffset = 2;
    const nameMatched = number(row[matchOffset]) === 1;
    const definitionMatched = number(row[matchOffset + 1]) === 1;
    const snippet = objectSearchSnippet(text(row[matchOffset + 2]));
    const definitionMissing = number(row[matchOffset + 3]) === 1;

    const type: ObjectSearchType =
      key === 'tables'
        ? objectType === 'VIEW' || objectType === 'SYSTEM VIEW'
          ? 'view'
          : 'table'
        : key === 'routines'
          ? text(row[1]).trim().toUpperCase() === 'PROCEDURE'
            ? 'procedure'
            : 'function'
          : 'trigger';

    const isSystem =
      systemDatabase || objectType === 'SYSTEM VIEW';

    return {
      database: options.database,
      name,
      qualifiedName: `${options.database}.${name}`,
      type,
      nameMatched,
      definitionMatched,
      ...(snippet ? { snippet } : {}),
      ...(definitionMissing && type !== 'table'
        ? { definitionUnavailable: 'unavailable' as const }
        : {}),
      ...(parentTable ? { parentTable } : {}),
      ...(isSystem ? { system: true } : {}),
    };
  });
}
