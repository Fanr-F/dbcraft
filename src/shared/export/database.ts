import type { DatabaseType } from '../ipc-contract.ts';
import { quoteIdent } from '../dialect/identifiers.ts';

export type DatabaseExportObjectKind = 'table' | 'view' | 'procedure' | 'trigger';

export interface DatabaseDdlSection {
  kind: DatabaseExportObjectKind;
  name: string;
  ddl: string;
}

export interface DatabaseDdlFailure {
  name: string;
  message: string;
}

export interface DatabaseStructureScriptOptions {
  connectionName: string;
  database: string;
  generatedAt: string;
  sections: DatabaseDdlSection[];
  failures?: DatabaseDdlFailure[];
  /** 默认「DBCraft 数据库结构导出」；合并导出时改为结构与数据。 */
  title?: string;
  /** 头部说明；默认提示依赖顺序与方言差异。 */
  note?: string;
}

/** 确保每条 DDL 以分号结束；空定义原样返回，由调用方决定是否跳过。 */
export function ensureStatementTerminator(ddl: string): string {
  const trimmed = ddl.trim();
  if (!trimmed) return '';
  return /;\s*$/.test(trimmed) ? trimmed : `${trimmed};`;
}

/**
 * 结构导出脚本：头部注释 + 按对象顺序追加 DDL + 失败注释。
 * 不做依赖排序，也不为 MySQL 例程补 DELIMITER；脚本用于查看/编辑，不承诺一键回放。
 */
export function buildDatabaseStructureScript(
  options: DatabaseStructureScriptOptions,
): string {
  const lines = [
    `-- ${options.title ?? 'DBCraft 数据库结构导出'}`,
    `-- 连接：${options.connectionName}`,
    `-- 数据库：${options.database}`,
    `-- 生成时间：${options.generatedAt}`,
    `-- 说明：${options.note ?? '按对象定义生成；依赖顺序、自增/IDENTITY 与方言差异需人工检查。'}`,
    '',
  ];

  for (const section of options.sections) {
    lines.push(`-- ${section.kind} ${section.name}`);
    lines.push(ensureStatementTerminator(section.ddl));
    lines.push('');
  }

  for (const failure of options.failures ?? []) {
    lines.push(`-- 无法生成 ${failure.name} 的 DDL：${failure.message}`, '');
  }

  return lines.join('\n');
}

/**
 * 导出用的对象名。MSSQL `schema()` 对 dbo 返回短名，直接拼 `[库].[表]`
 * 会被 SQL Server 当成 `[库].[对象]`、缺少 schema；这里补回 `schema.表`。
 * 非 dbo 的 `Object.name` 已经是 `schema.table`，不要重复拼接。
 */
export function tableReferenceName(
  type: DatabaseType,
  object: { name: string; schema?: string },
): string {
  if (type !== 'mssql' || !object.schema) return object.name;
  return object.name.includes('.')
    ? object.name
    : `${object.schema}.${object.name}`;
}

/**
 * 生成导出用的全表查询。
 * 非 SQLite 由临时导出会话先 USE 目标库，但这里仍显式限定库名，
 * 避免调用方忘记切库时导出到错误的库；MSSQL 会拼成 [库].[schema].[表]。
 */
export function buildTableSelectSql(
  type: DatabaseType,
  database: string | undefined,
  table: string,
): string {
  const target = quoteIdent(type, table);
  const db = database?.trim();
  if (!db) return `SELECT * FROM ${target};`;
  // SQLite 的 main 是默认库，不需要限定；ATTACH 库需要 "库"."表"。
  if (type === 'sqlite' && db === 'main') return `SELECT * FROM ${target};`;
  return `SELECT * FROM ${quoteIdent(type, db)}.${target};`;
}

/**
 * 保存对话框建议的文件名主体；非法字符替换为下划线。
 * 限制 100 字符，给 `-structure.sql` / `-data.sql` / 扩展名留出空间，
 * 避免连接名 + 库名过长时触发主进程的 suggestedName 长度校验。
 */
export function safeFileBase(
  name: string,
  fallback = 'database',
  maxLength = 100,
): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, maxLength);
}
