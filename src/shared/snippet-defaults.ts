import type { SqlSnippet, SnippetDialect } from './ipc-contract';

/**
 * 内置默认片段：由本机 Redgate SQL Prompt 9 的 70 条 .sqlpromptsnippet 转换，
 * 并按 DBCraft 方言作用域改写（MSSQL / MySQL 系 / SQLite / 全部）。
 *
 * - 命名 Literal 已按 <Default> 扁平化；空默认值用可读的占位名。
 * - `$CURSOR$` 保留，插入时由编辑器定位光标。
 * - `$SELECTEDTEXT$` / `$SELECTIONSTART$` / `$SELECTIONEND$` 已移除。
 * - 没有把握改写为 MySQL/SQLite 的 T-SQL 片段只保留 mssql 版本。
 */

type SnippetSeed = Pick<SqlSnippet, 'prefix' | 'name' | 'sql' | 'dialect'>;

function snippet(
  prefix: string,
  dialect: SnippetDialect,
  name: string,
  sql: string,
): SnippetSeed {
  return { prefix, dialect, name, sql };
}

const SEEDS: SnippetSeed[] = [
  snippet('af', 'mssql', 'ALTER FUNCTION fragment', 'ALTER FUNCTION '),
  snippet('ap', 'mssql', 'ALTER PROCEDURE fragment', 'ALTER PROCEDURE '),
  snippet('at', 'all', 'ALTER TABLE fragment', 'ALTER TABLE '),
  snippet(
    'ata',
    'mssql',
    'Add column',
    'ALTER TABLE [schema].[table_name] ADD column_name INT;',
  ),
  snippet(
    'ata',
    'mysql',
    'Add column',
    'ALTER TABLE table_name ADD COLUMN column_name INT;',
  ),
  snippet(
    'ata',
    'sqlite',
    'Add column',
    'ALTER TABLE table_name ADD COLUMN column_name INT;',
  ),
  snippet(
    'atac',
    'mssql',
    'Modify column',
    'ALTER TABLE [schema].[table_name] ALTER COLUMN column_name INT;',
  ),
  snippet(
    'atac',
    'mysql',
    'Modify column',
    'ALTER TABLE table_name MODIFY COLUMN column_name INT;',
  ),
  snippet('atd', 'all', 'Drop column', 'ALTER TABLE table_name DROP COLUMN column_name;'),
  snippet(
    'atdc',
    'mssql',
    'Drop constraint',
    'ALTER TABLE [schema].[table_name] DROP CONSTRAINT constraint_name;',
  ),
  snippet(
    'atdt',
    'mssql',
    'Disable trigger',
    'ALTER TABLE [schema].[table_name] DISABLE TRIGGER trigger_name;',
  ),
  snippet(
    'atdta',
    'mssql',
    'Disable all triggers on table',
    'ALTER TABLE [schema].[table_name] DISABLE TRIGGER ALL;',
  ),
  snippet(
    'atet',
    'mssql',
    'Enable trigger',
    'ALTER TABLE [schema].[table_name] ENABLE TRIGGER trigger_name;',
  ),
  snippet(
    'ateta',
    'mssql',
    'Enable all triggers on table',
    'ALTER TABLE [schema].[table_name] ENABLE TRIGGER ALL;',
  ),
  snippet('be', 'mssql', 'BEGIN...END block', 'BEGIN\n    $CURSOR$\nEND'),
  snippet('be', 'mysql', 'BEGIN...END block', 'BEGIN\n    $CURSOR$\nEND'),
  snippet('bt', 'mssql', 'Begin transaction', 'BEGIN TRANSACTION;'),
  snippet('bt', 'mysql', 'Begin transaction', 'START TRANSACTION;'),
  snippet('bt', 'sqlite', 'Begin transaction', 'BEGIN TRANSACTION;'),
  snippet(
    'cci',
    'mssql',
    'Create non-unique clustered index',
    `CREATE CLUSTERED INDEX index_name
ON [schema].[table_name] (column_name);
-- WITH PAD_INDEX
--    | FILLFACTOR = fillfactor
--    | IGNORE_DUP_KEY
--    | DROP_EXISTING
--    | STATISTICS_NORECOMPUTE
--    | SORT_IN_TEMPDB
-- ON filegroup
GO`,
  ),
  snippet(
    'cdb',
    'mssql',
    'Create database',
    `CREATE DATABASE database_name
ON
PRIMARY (
  NAME = database_name_data,
  FILENAME = 'database_name.mdf'
)
LOG ON
(
  NAME = database_name_log,
  FILENAME = 'database_name.ldf'
);
GO`,
  ),
  snippet('cdb', 'mysql', 'Create database', 'CREATE DATABASE database_name;'),
  snippet(
    'cdbsnap',
    'mssql',
    'Create database snapshot',
    `CREATE DATABASE database_name
ON
(
  NAME = database_name_data,
  FILENAME = 'database_name.ss'
)
AS SNAPSHOT OF source_database;
GO`,
  ),
  snippet(
    'citf',
    'mssql',
    'Create inline table-valued function',
    `CREATE FUNCTION [schema].[function_name]
    (@parameter_name AS INT)
RETURNS TABLE
--WITH ENCRYPTION|SCHEMABINDING, ...
AS
RETURN ( $CURSOR$ )
GO`,
  ),
  snippet('cj', 'all', 'CROSS JOIN fragment', 'CROSS JOIN '),
  snippet(
    'cl',
    'mssql',
    'Create SQL Server login',
    `CREATE LOGIN $CURSOR$ /* Add WITH or FROM (below) as appropriate */
--WITH
--  PASSWORD = 'password' /* HASHED */ /* MUST CHANGE */
--  SID = sid
--  DEFAULT_DATABASE = database
--  DEFAULT_LANGUAGE = language
--  CHECK_EXPIRATION = ON | OFF
--  CHECK_POLICY = ON | OFF
--FROM
--  WINDOWS
--  CERTIFICATE certificate_name
--  ASYMMETRIC KEY key_name
GO`,
  ),
  snippet(
    'clrp',
    'mssql',
    'Create CLR stored procedure',
    `CREATE PROCEDURE [schema].[procedure_name]
(
    @parameter_name AS INT
)
-- WITH EXECUTE AS CALLER|SELF|OWNER| 'user_name'
AS EXTERNAL NAME [assembly].[class].[method]
GO`,
  ),
  snippet(
    'cni',
    'mssql',
    'Create non-unique nonclustered index',
    `CREATE NONCLUSTERED INDEX index_name
ON [schema].[table_name] (column_name);
-- WITH PAD_INDEX
--    | FILLFACTOR = fillfactor
--    | IGNORE_DUP_KEY
--    | DROP_EXISTING
--    | STATISTICS_NORECOMPUTE
--    | SORT_IN_TEMPDB
-- ON filegroup
GO`,
  ),
  snippet(
    'cni',
    'mysql',
    'Create index',
    'CREATE INDEX index_name ON table_name (column_name);',
  ),
  snippet(
    'cni',
    'sqlite',
    'Create index',
    'CREATE INDEX index_name ON table_name (column_name);',
  ),
  snippet(
    'cp',
    'mssql',
    'Create stored procedure',
    `CREATE PROCEDURE [schema].[procedure_name]
    @parameter_name AS INT
-- WITH ENCRYPTION, RECOMPILE, EXECUTE AS CALLER|SELF|OWNER| 'user_name'
AS
    $CURSOR$
GO`,
  ),
  snippet(
    'cp',
    'mysql',
    'Create stored procedure',
    `DELIMITER $$
CREATE PROCEDURE procedure_name()
BEGIN
    $CURSOR$
END$$
DELIMITER ;`,
  ),
  snippet(
    'csf',
    'mssql',
    'Create scalar function',
    `CREATE FUNCTION [schema].[function_name]
    (@parameter_name AS INT)
RETURNS INT
--WITH ENCRYPTION|SCHEMABINDING, ...
AS
BEGIN
    RETURN $CURSOR$
END
GO`,
  ),
  snippet(
    'csf',
    'mysql',
    'Create scalar function',
    `DELIMITER $$
CREATE FUNCTION function_name()
RETURNS INT
DETERMINISTIC
BEGIN
    RETURN $CURSOR$
END$$
DELIMITER ;`,
  ),
  snippet('ct', 'all', 'Create table', 'CREATE TABLE table_name\n(\n    $CURSOR$\n)'),
  snippet(
    'cte',
    'all',
    'WITH cte fragment',
    `WITH cte_name AS
(
    $CURSOR$
)
SELECT *
FROM cte_name`,
  ),
  snippet(
    'ctf',
    'mssql',
    'Create multi-statement table-valued function',
    `CREATE FUNCTION [schema].[function_name]
    (@parameter_name AS INT)
RETURNS @return_variable TABLE (/* table type definition */)
--WITH ENCRYPTION|SCHEMABINDING, ...
AS
BEGIN
    RETURN $CURSOR$
END
GO`,
  ),
  snippet('ctr', 'mssql', 'Commit transaction', 'COMMIT TRANSACTION;'),
  snippet('ctr', 'mysql', 'Commit transaction', 'COMMIT;'),
  snippet('ctr', 'sqlite', 'Commit transaction', 'COMMIT TRANSACTION;'),
  snippet(
    'cu',
    'mssql',
    'Create database user',
    `CREATE USER user_name
FOR LOGIN login_name;
-- FOR CERTIFICATE certificate_name
-- FOR ASYMMETRIC KEY key_name
-- WITHOUT LOGIN
-- WITH DEFAULT_SCHEMA = schema_name
GO`,
  ),
  snippet(
    'cu',
    'mysql',
    'Create database user',
    "CREATE USER 'user_name'@'host' IDENTIFIED BY 'password';",
  ),
  snippet(
    'cuci',
    'mssql',
    'Create unique clustered index',
    `CREATE UNIQUE CLUSTERED INDEX index_name
ON [schema].[table_name] (column_name);
-- WITH PAD_INDEX
--    | FILLFACTOR = fillfactor
--    | IGNORE_DUP_KEY
--    | DROP_EXISTING
--    | STATISTICS_NORECOMPUTE
--    | SORT_IN_TEMPDB
-- ON filegroup
GO`,
  ),
  snippet(
    'cuni',
    'mssql',
    'Create unique nonclustered index',
    `CREATE UNIQUE NONCLUSTERED INDEX index_name
ON [schema].[table_name] (column_name);
-- WITH PAD_INDEX
--    | FILLFACTOR = fillfactor
--    | IGNORE_DUP_KEY
--    | DROP_EXISTING
--    | STATISTICS_NORECOMPUTE
--    | SORT_IN_TEMPDB
-- ON filegroup
GO`,
  ),
  snippet(
    'cuni',
    'mysql',
    'Create unique index',
    'CREATE UNIQUE INDEX index_name ON table_name (column_name);',
  ),
  snippet(
    'cuni',
    'sqlite',
    'Create unique index',
    'CREATE UNIQUE INDEX index_name ON table_name (column_name);',
  ),
  snippet(
    'curff',
    'mssql',
    'Fast-forward read-only cursor',
    `/* declare variables */
DECLARE @variable INT;

DECLARE cursor_name CURSOR FAST_FORWARD READ_ONLY FOR SELECT 1;

OPEN cursor_name;

FETCH NEXT FROM cursor_name INTO @variable;

WHILE @@FETCH_STATUS = 0
BEGIN
    $CURSOR$

    FETCH NEXT FROM cursor_name INTO @variable;
END

CLOSE cursor_name;
DEALLOCATE cursor_name;`,
  ),
  snippet('cv', 'all', 'Create view', 'CREATE VIEW view_name AS\n    $CURSOR$'),
  snippet('dd', 'mssql', 'Drop database', 'DROP DATABASE database_name;'),
  snippet('dd', 'mysql', 'Drop database', 'DROP DATABASE database_name;'),
  snippet('df', 'all', 'DELETE FROM fragment', 'DELETE FROM table_name WHERE $CURSOR$'),
  snippet('dfn', 'mssql', 'Drop function', 'DROP FUNCTION function_name;'),
  snippet('dfn', 'mysql', 'Drop function', 'DROP FUNCTION function_name;'),
  snippet('di', 'mssql', 'Drop index', 'DROP INDEX index_name ON table_name;'),
  snippet('di', 'mysql', 'Drop index', 'DROP INDEX index_name ON table_name;'),
  snippet('di', 'sqlite', 'Drop index', 'DROP INDEX index_name;'),
  snippet('dl', 'mssql', 'Drop login', 'DROP LOGIN login_name;'),
  snippet('dp', 'mssql', 'Drop stored procedure', 'DROP PROCEDURE procedure_name;'),
  snippet('dp', 'mysql', 'Drop stored procedure', 'DROP PROCEDURE procedure_name;'),
  snippet('dt', 'all', 'Drop table', 'DROP TABLE table_name;'),
  snippet('du', 'mssql', 'Drop user', 'DROP USER user_name;'),
  snippet('du', 'mysql', 'Drop user', 'DROP USER user_name;'),
  snippet('dv', 'all', 'Drop view', 'DROP VIEW view_name;'),
  snippet('err', 'mssql', '@@ERROR function call', '@@ERROR'),
  snippet('fj', 'mssql', 'FULL JOIN fragment', 'FULL JOIN '),
  snippet('fj', 'sqlite', 'FULL JOIN fragment', 'FULL JOIN '),
  snippet('foj', 'mssql', 'FULL OUTER JOIN fragment', 'FULL OUTER JOIN '),
  snippet('foj', 'sqlite', 'FULL OUTER JOIN fragment', 'FULL OUTER JOIN '),
  snippet('gb', 'all', 'GROUP BY fragment', 'GROUP BY '),
  snippet(
    'ifs',
    'mssql',
    'IF fragment',
    'IF condition\nBEGIN\n    $CURSOR$\nEND',
  ),
  snippet('ifs', 'mysql', 'IF fragment', 'IF condition THEN\n    $CURSOR$\nEND IF;'),
  snippet('ii', 'all', 'INSERT INTO fragment', 'INSERT INTO '),
  snippet('ij', 'all', 'INNER JOIN fragment', 'INNER JOIN '),
  snippet('is', 'mssql', 'INFORMATION_SCHEMA fragment', 'INFORMATION_SCHEMA'),
  snippet('is', 'mysql', 'INFORMATION_SCHEMA fragment', 'INFORMATION_SCHEMA'),
  snippet('j', 'all', 'JOIN fragment', 'JOIN '),
  snippet('lj', 'all', 'LEFT JOIN fragment', 'LEFT JOIN '),
  snippet('loj', 'all', 'LEFT OUTER JOIN fragment', 'LEFT OUTER JOIN '),
  snippet(
    'mro',
    'mssql',
    'Retrieve 20 most recently created objects',
    `SELECT TOP 20 [name], [type], crdate
FROM sysobjects
ORDER BY crdate DESC;`,
  ),
  snippet(
    'mro',
    'mysql',
    'Retrieve 20 most recently created objects',
    `SELECT table_name, table_type, create_time
FROM information_schema.tables
ORDER BY create_time DESC
LIMIT 20;`,
  ),
  snippet('neo', 'all', 'A word from one of our sponsors', '-- I know Kung-Fu.'),
  snippet('ob', 'all', 'ORDER BY fragment', 'ORDER BY '),
  snippet('rj', 'all', 'RIGHT JOIN fragment', 'RIGHT JOIN '),
  snippet('roj', 'all', 'RIGHT OUTER JOIN fragment', 'RIGHT OUTER JOIN '),
  snippet('rt', 'mssql', 'Rollback transaction', 'ROLLBACK TRANSACTION;'),
  snippet('rt', 'mysql', 'Rollback transaction', 'ROLLBACK;'),
  snippet('rt', 'sqlite', 'Rollback transaction', 'ROLLBACK TRANSACTION;'),
  snippet('san', 'mssql', 'Change the current ANSI_NULLS setting', 'SET ANSI_NULLS ON'),
  snippet('scf', 'all', 'Count number of records returned by query', 'SELECT COUNT(*) FROM '),
  snippet('sph', 'mssql', 'Execute sp_help', 'EXEC sp_help '),
  snippet('spt', 'mssql', 'Execute sp_helptext', 'EXEC sp_helptext '),
  snippet(
    'sqi',
    'mssql',
    'Change the current QUOTED_IDENTIFIER setting',
    'SET QUOTED_IDENTIFIER ON',
  ),
  snippet('ssf', 'all', 'SELECT * FROM fragment', 'SELECT * FROM '),
  snippet('st100', 'mssql', 'SELECT top 100 rows', 'SELECT TOP 100 * FROM '),
  snippet(
    'st100',
    'mysql',
    'SELECT 100 rows',
    'SELECT *\nFROM table_name\nLIMIT 100;',
  ),
  snippet(
    'st100',
    'sqlite',
    'SELECT 100 rows',
    'SELECT *\nFROM table_name\nLIMIT 100;',
  ),
  snippet(
    'sxa',
    'mssql',
    'Change the current XACT_ABORT setting',
    'SET XACT_ABORT OFF',
  ),
  snippet(
    'tc',
    'mssql',
    'TRY ... CATCH fragment',
    `BEGIN TRY
    $CURSOR$
END TRY
BEGIN CATCH
    -- handle error
END CATCH`,
  ),
  snippet('w2', 'mssql', 'Execute sp_who2', 'EXEC sp_who2'),
  snippet('w2', 'mysql', 'Show process list', 'SHOW PROCESSLIST;'),
  snippet(
    'xpfd',
    'mssql',
    'Retrieve free space on all fixed drives',
    'EXEC master..xp_fixeddrives',
  ),
  snippet(
    'yell',
    'all',
    'Vent your frustration',
    `/*

  AAAA   AAAA   AAAA   AAAA  RRRRR   GGGG  HH  HH  ######
 AA  AA AA  AA AA  AA AA  AA RR  RR GG  GG HH  HH  ######
 AA  AA AA  AA AA  AA AA  AA RR  RR GG     HH  HH   ####
 AAAAAA AAAAAA AAAAAA AAAAAA RRRRR  GG GGG HHHHHH    ##
 AA  AA AA  AA AA  AA AA  AA RR  RR GG  GG HH  HH
 AA  AA AA  AA AA  AA AA  AA RR  RR  GGG G HH  HH    ##

*/`,
  ),
];

const QUERY_PREFIXES = new Set(
  'ssf scf cte cj ij j lj loj rj roj fj foj gb ob ii df dt dv st100'.split(' '),
);
const DDL_PREFIXES = new Set(
  'af ap at ata atac atd atdc atdt atdta atet ateta cci cdb cdbsnap citf cni cp csf ct ctf cuci cuni cv'.split(
    ' ',
  ),
);
const TRANSACTION_PREFIXES = new Set('be bt ctr rt'.split(' '));
const SYSTEM_PREFIXES = new Set(
  'cl clrp cu curff dd dfn di dl dp du err ifs is mro san sph spt sqi sxa tc w2 xpfd'.split(
    ' ',
  ),
);
const OTHER_PREFIXES = new Set('neo yell'.split(' '));

function defaultGroup(prefix: string): string {
  if (QUERY_PREFIXES.has(prefix)) return '查询';
  if (DDL_PREFIXES.has(prefix)) return 'DDL';
  if (TRANSACTION_PREFIXES.has(prefix)) return '事务';
  if (SYSTEM_PREFIXES.has(prefix)) return '系统';
  if (OTHER_PREFIXES.has(prefix)) return '其他';
  return '其他';
}

export const DEFAULT_SQL_SNIPPETS: SqlSnippet[] = SEEDS.map((item) => ({
  ...item,
  id: `builtin-${item.prefix}-${item.dialect}`,
  group: defaultGroup(item.prefix),
  enabled: true,
}));
