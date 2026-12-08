import type {
  ObjectSearchItem,
  ObjectSearchMatch,
  ObjectSearchType,
} from '../../../shared/ipc-contract';
import { objectSearchSnippet } from '../../../shared/object-search.ts';

export interface MssqlObjectSearchQuery {
  sql: string;
  params: Array<string | number>;
}

export interface MssqlObjectSearchOptions {
  database: string;
  query: string;
  types: ObjectSearchType[];
  match: ObjectSearchMatch;
  /** 缺省 true；false 时用 BIN2 做大小写敏感的逐字符比较。 */
  ignoreCase?: boolean;
  includeSystemObjects: boolean;
  limit: number;
}

/** sys.all_objects.type → 搜索类型；扩展/CLR 过程归入存储过程/函数。 */
const TYPE_CODES: Record<ObjectSearchType, string[]> = {
  procedure: ['P', 'PC', 'X'],
  function: ['FN', 'IF', 'TF', 'FS', 'FT', 'AF'],
  view: ['V'],
  trigger: ['TR'],
  table: ['U'],
};

const NO_DEFINITION_TYPES = new Set(['PC', 'FS', 'FT', 'AF', 'X', 'TA']);

function quoteMssql(name: string): string {
  return `[${name.replace(/]/g, ']]')}]`;
}

export function buildMssqlObjectSearchQuery(
  options: MssqlObjectSearchOptions,
): MssqlObjectSearchQuery {
  const codes = [...new Set(options.types.flatMap((type) => TYPE_CODES[type] ?? []))];
  if (codes.length === 0 || options.limit <= 0) {
    return { sql: '', params: [] };
  }

  const prefix = `${quoteMssql(options.database)}.`;
  const definitionFlag = options.match === 'name-and-definition' ? 1 : 0;
  const fetchLimit = options.limit + 1;
  const ignoreCase = options.ignoreCase !== false;
  // 忽略大小写用 LOWER 两端归一化；关闭时用 BIN2 强制逐字符比较，
  // 避免数据库本身是 CI 排序规则时“大小写敏感”开关不起作用。
  const nameHit = ignoreCase
    ? 'CHARINDEX(LOWER(@p1), LOWER(o.name))'
    : 'CHARINDEX(@p1 COLLATE Latin1_General_100_BIN2, o.name COLLATE Latin1_General_100_BIN2)';
  const definitionHit = ignoreCase
    ? 'CHARINDEX(LOWER(@p1), LOWER(m.definition))'
    : 'CHARINDEX(@p1 COLLATE Latin1_General_100_BIN2, m.definition COLLATE Latin1_General_100_BIN2)';
  const filters: string[] = [];
  if (!options.includeSystemObjects) {
    filters.push('o.is_ms_shipped = 0');
    filters.push("s.name NOT IN ('sys', 'INFORMATION_SCHEMA')");
  }

  const sql = `SELECT s.name AS schema_name,
       o.name AS object_name,
       o.type AS object_type,
       o.is_ms_shipped AS is_ms_shipped,
       CASE WHEN ${nameHit} > 0 THEN 1 ELSE 0 END AS name_matched,
       CASE WHEN @p2 = 1
                 AND m.definition IS NOT NULL
                 AND ${definitionHit} > 0
            THEN 1 ELSE 0 END AS definition_matched,
       CASE WHEN @p2 = 1
                 AND m.definition IS NOT NULL
                 AND ${definitionHit} > 0
            THEN SUBSTRING(
                   m.definition,
                   CASE WHEN ${definitionHit} > 60
                        THEN ${definitionHit} - 60
                        ELSE 1 END,
                   240)
       END AS snippet,
       CASE WHEN m.definition IS NULL THEN 1 ELSE 0 END AS definition_missing,
       parent.name AS parent_table
FROM ${prefix}sys.all_objects o
JOIN ${prefix}sys.schemas s ON s.schema_id = o.schema_id
LEFT JOIN ${prefix}sys.sql_modules m ON m.object_id = o.object_id
LEFT JOIN ${prefix}sys.objects parent ON parent.object_id = o.parent_object_id
WHERE ${filters.length > 0 ? `${filters.join(' AND ')} AND ` : ''}o.type IN (${codes
    .map((code) => `'${code}'`)
    .join(', ')})
  AND (o.type <> 'TR' OR o.parent_object_id <> 0)
  AND (
    ${nameHit} > 0
    OR (@p2 = 1 AND m.definition IS NOT NULL AND ${definitionHit} > 0)
  )
ORDER BY name_matched DESC, o.type, s.name, o.name
OFFSET 0 ROWS FETCH NEXT @p3 ROWS ONLY`;

  return { sql, params: [options.query, definitionFlag, fetchLimit] };
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function number(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

export function mapMssqlObjectSearchRows(
  rows: unknown[][],
  options: MssqlObjectSearchOptions,
): ObjectSearchItem[] {
  return rows.map((row) => {
    const schema = text(row[0]).trim();
    const name = text(row[1]).trim();
    const typeCode = text(row[2]).trim();
    const system = number(row[3]) === 1;
    const nameMatched = number(row[4]) === 1;
    const definitionMatched = number(row[5]) === 1;
    const snippet = objectSearchSnippet(text(row[6]));
    const definitionMissing = number(row[7]) === 1;
    const parentTable = text(row[8]).trim();

    const type: ObjectSearchType =
      typeCode === 'U'
        ? 'table'
        : typeCode === 'V'
          ? 'view'
          : typeCode === 'TR'
            ? 'trigger'
            : typeCode === 'P' || typeCode === 'PC' || typeCode === 'X'
              ? 'procedure'
              : 'function';

    return {
      database: options.database,
      ...(schema ? { schema } : {}),
      name,
      qualifiedName: schema ? `${schema}.${name}` : name,
      type,
      nameMatched,
      definitionMatched,
      ...(snippet ? { snippet } : {}),
      ...(definitionMissing && type !== 'table'
        ? {
            definitionUnavailable: NO_DEFINITION_TYPES.has(typeCode)
              ? ('no-definition' as const)
              : ('unavailable' as const),
          }
        : {}),
      ...(parentTable ? { parentTable } : {}),
      ...(typeCode === 'X' ? { extended: true } : {}),
      ...(system ? { system: true } : {}),
    };
  });
}
