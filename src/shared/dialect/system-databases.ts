import type { DatabaseType } from '../ipc-contract';

/** 各方言的系统库名称；比较时不区分大小写。 */
export const SYSTEM_DATABASES: Partial<Record<DatabaseType, string[]>> = {
  mssql: ['master', 'model', 'msdb', 'tempdb'],
  mysql: ['information_schema', 'mysql', 'performance_schema', 'sys'],
  percona: ['information_schema', 'mysql', 'performance_schema', 'sys'],
  mariadb: ['information_schema', 'mysql', 'performance_schema', 'sys'],
};

export function isSystemDatabase(dialect: DatabaseType, name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (SYSTEM_DATABASES[dialect] ?? []).some(
    (system) => system.toLowerCase() === normalized,
  );
}
