import type {
  ObjectSearchItem,
  ObjectSearchMatch,
  ObjectSearchType,
} from '../../../shared/ipc-contract';
import { quoteIdent } from '../../../shared/dialect/identifiers.ts';
import { objectSearchSnippet } from '../../../shared/object-search.ts';

export interface SqliteObjectSearchQuery {
  sql: string;
  params: Array<string | number>;
}

export interface SqliteObjectSearchOptions {
  database: string;
  query: string;
  types: ObjectSearchType[];
  match: ObjectSearchMatch;
  /** 缺省 true；false 时 SQLite 默认的 BINARY 比较就是大小写敏感。 */
  ignoreCase?: boolean;
  includeSystemObjects: boolean;
  limit: number;
}

const SQLITE_TYPES: Partial<Record<ObjectSearchType, string>> = {
  table: 'table',
  view: 'view',
  trigger: 'trigger',
};

export function buildSqliteObjectSearchQuery(
  options: SqliteObjectSearchOptions,
): SqliteObjectSearchQuery {
  const sqliteTypes = [
    ...new Set(
      options.types
        .map((type) => SQLITE_TYPES[type])
        .filter((type): type is string => Boolean(type)),
    ),
  ];
  if (sqliteTypes.length === 0 || options.limit <= 0) {
    return { sql: '', params: [] };
  }

  const prefix =
    options.database === 'main'
      ? ''
      : `${quoteIdent('sqlite', options.database)}.`;
  const definitionFlag = options.match === 'name-and-definition' ? 1 : 0;
  const includeSystemFlag = options.includeSystemObjects ? 1 : 0;
  const fetchLimit = options.limit + 1;
  const ignoreCase = options.ignoreCase !== false;
  const nameHit = ignoreCase
    ? 'instr(lower(name), lower(?)) > 0'
    : 'instr(name, ?) > 0';
  const definitionPos = ignoreCase
    ? 'instr(lower(sql), lower(?))'
    : 'instr(sql, ?)';

  const sql = `SELECT name AS object_name,
       type AS object_type,
       tbl_name AS parent_table,
       ${nameHit} AS name_matched,
       ? = 1 AND type IN ('view', 'trigger')
         AND ${definitionPos} > 0 AS definition_matched,
       CASE WHEN ? = 1 AND type IN ('view', 'trigger')
                  AND ${definitionPos} > 0
            THEN substr(
                   sql,
                   max(${definitionPos} - 60, 1),
                   240)
       END AS snippet,
       CASE WHEN type IN ('view', 'trigger') AND sql IS NULL THEN 1 ELSE 0 END
         AS definition_missing
FROM ${prefix}sqlite_master
WHERE type IN (${sqliteTypes.map((type) => `'${type}'`).join(', ')})
  AND (name NOT LIKE 'sqlite_%' OR ? = 1)
  AND (
    ${nameHit}
    OR (? = 1 AND type IN ('view', 'trigger')
              AND ${definitionPos} > 0)
  )
ORDER BY name_matched DESC, object_type, object_name
LIMIT ?`;

  return {
    sql,
    params: [
      options.query,
      definitionFlag,
      options.query,
      definitionFlag,
      options.query,
      options.query,
      includeSystemFlag,
      options.query,
      definitionFlag,
      options.query,
      fetchLimit,
    ],
  };
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function number(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

export function mapSqliteObjectSearchRows(
  rows: unknown[][],
  options: SqliteObjectSearchOptions,
): ObjectSearchItem[] {
  return rows.map((row) => {
    const name = text(row[0]).trim();
    const typeValue = text(row[1]).trim();
    const parentTable = text(row[2]).trim();
    const nameMatched = number(row[3]) === 1;
    const definitionMatched = number(row[4]) === 1;
    const snippet = objectSearchSnippet(text(row[5]));
    const definitionMissing = number(row[6]) === 1;

    const type: ObjectSearchType =
      typeValue === 'view' ? 'view' : typeValue === 'trigger' ? 'trigger' : 'table';

    return {
      database: options.database,
      name,
      qualifiedName:
        options.database === 'main' ? name : `${options.database}.${name}`,
      type,
      nameMatched,
      definitionMatched,
      ...(snippet ? { snippet } : {}),
      ...(definitionMissing && type !== 'table'
        ? { definitionUnavailable: 'no-definition' as const }
        : {}),
      ...(parentTable && type === 'trigger' ? { parentTable } : {}),
      ...(name.toLowerCase().startsWith('sqlite_') ? { system: true } : {}),
    };
  });
}
