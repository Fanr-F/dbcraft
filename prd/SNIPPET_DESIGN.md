# SQL 片段（Snippet）设计

> 状态：**设计稿 + P0/P1/P2 全部实现（2026-11-27/30，W-20261127-07/08、W-20261130-01/02）；剩余人工验收**
> 关联：`prd/COMPLETION_ROADMAP.md`（B2 代码片段）、`prd/PROJECT_MASTER.md`（MOD-02 编辑器 / MOD-07 设置）
> 参考：Redgate SQL Prompt 的 Snippet 交互（只参考公开行为，不复制代码、资源或词表）

## 1. 诉求与目标

用户诉求（原话）：**「就是放到补全里面，只是一个展开是短语，比如 `ssf` 展开是 `select * from`。」**

因此本功能的最小形态是：

- 在 SQL 编辑器的补全弹层里，把「短码」当作一类候选显示；
- 选中后把短码替换为一段预置 SQL；
- 例如输入 `ssf` → 候选出现「片段 ssf」→ Tab/回车 → 插入 `SELECT * FROM `。

目标：

1. 常用 SQL 骨架可以用 2–5 个字符敲出来，减少重复输入。
2. 片段与现有补全共用同一弹层、同一套键盘操作（↑↓ / Enter / Tab / Esc），不新增第二套交互。
3. 片段不依赖数据库连接：未连接、未打开会话的标签也能展开。
4. 用户可以在设置里维护自己的短码（增删改、启停、按方言过滤）。

非目标（本期不做）：

- 不做 Redgate Snippet Manager 的完整树形管理、文件夹、团队共享。
- 不做多光标占位符、选区包裹（`$SELECTION$`）——首期只做「整段替换，光标落末尾」。
- 不做 AI 生成片段、不做语法检查。
- 不改 SQL 大小写、不做格式化：片段插入文本原样使用，由用户自己决定大小写和缩进。

## 2. 范围与分期

| 阶段 | 内容 | 是否本期 |
|---|---|---|
| P0 | **内置默认片段集**：把本机 Redgate SQL Prompt 的 70 条片段转换进代码，按方言改写为 `all` / `mssql` / `mysql` / `sqlite` 作用域；不依赖 Redgate 运行时，也不做导入器 | ✅ 本期 |
| P0 | 补全候选 + 插入；未连接标签可用 | ✅ 本期 |
| P0 | **直接 Tab 展开**：弹层关闭时，光标前恰好是片段短码则 Tab 展开；否则保持缩进 | ✅ 本期 |
| P0 | 单 `$CURSOR$` 定位：插入后光标停在第一个标记处（默认片段大量依赖该标记） | ✅ 本期（已实现） |
| P0 | 设置弹窗改版为「左侧分类 + 右侧内容」，新增独立「SQL 片段」分类；片段可新增/编辑/删除/启停/按方言过滤，默认片段也出现在管理界面并可修改 | ✅ 本期 |
| P1 | 选区标记：`$SELECTEDTEXT$` 替换为当前选区，`$SELECTIONSTART$`/`$SELECTIONEND$` 插入后选中区间 | ✅ 已实现（插入 helper + 编辑器 apply/直接 Tab） |
| P1 | 导入/导出 JSON，便于备份和团队共享 | ✅ 已实现（合并/覆盖） |
| P2 | 命名 Literal 多占位 Tab 跳转（Redgate `$table_name$` 那种多段编辑） | ✅ 已实现（CodeMirror snippet 字段；默认内容为标记名） |
| P2 | 使用频率排序（localStorage 记录次数/最近使用） | ✅ 已实现（boost 加权） |
| P2 | 片段文件夹/分类（`group` 字段、分组列表、分类筛选） | ✅ 已实现（默认分组：查询/DDL/事务/系统/其他） |
| P2 | **片段展开后自动续接补全**：插入片段或 Tab 跳到 `$CURSOR$` 后，按新光标上下文主动弹一次候选（如 `ssf` 展开后直接列表）；片段字段里 Tab 先接受补全再跳字段 | ✅ 已实现 |

> 评审结论（2026-11-27 第二轮）：不做 Redgate 导入器；直接把本机 70 条 Redgate 片段转换成内置默认值，并按方言改写。片段属于补全（受「启用 SQL 补全」总开关控制），除弹层外还支持直接 Tab 展开。

## 3. 交互规格

### 3.1 候选出现条件

片段候选由补全引擎在每次补全请求时额外生成，规则：

1. **必须有输入前缀**：`context.needle.trim()` 非空时才加入片段候选；空弹层（例如手动 Ctrl+Space 或刚输入 `.`）不展示片段，避免几十条片段淹没表和关键字。单字符输入只返回短码完全相同的片段（避免 `a`/`s` 灌入大量 `at*`/`ssf` 候选），两字符及以上交给排序过滤。
2. **不在字符串/注释里出现**：`context.inLiteral === true` 时跳过。`CompletionContext` 已提供该字段。
3. **不在限定符后出现**：`context.qualifier` 非空（如 `dbo.`、`u.`）时跳过。
4. **不在通配符替换上下文中出现**：`context.wildcard === true` 时跳过。
5. **按方言作用域过滤**：片段 `dialect` 为 `all` 或等于当前编辑器的方言组（见 §3.6）时出现；没有连接/方言未知时只出现 `all` 片段。

### 3.2 候选展示

| 属性 | 取值 |
|---|---|
| `label` | 短码原文（例如 `ssf`） |
| `kind` | 新增 `'snippet'` |
| `detail` | 片段名称；未填名称时显示 SQL 首行（截断到约 60 字符） |
| `insertText` | 片段 SQL 原文 |
| `priority` | `0`（最高），仅用于同分兜底 |
| CodeMirror `type` | `'snippet'`，弹层显示「片段」类图标/样式 |

弹层示例：

```
ssf    片段 · SELECT * FROM
ssf2   片段 · SELECT * FROM WHERE
```

### 3.3 排序与冲突

- 复用现有 `rankCompletions`：短码按前缀/完全匹配排序。输入 `ssf` 时 `ssf` 是完全匹配（tier 0），自然排在前面。
- 片段类型权重建议 `completionKindScore('snippet') = 105`，位于列（120）/别名（110）之后、表（100）之前；同分时 `completionKindPriority('snippet') = 0`。
- **使用频率加成**：编辑器在 localStorage 记录每个片段 id 的插入次数与最近使用时间，候选 `boost = min(count,20) * 2 + recency`（1 天内 12、7 天内 6、30 天内 2、更早 0）。只影响同前缀/同类型附近的排序，不会压过完全匹配；localStorage 不可用时静默降级。上限 500 条，按最近使用淘汰。
- **撞名规则**：如果某个表/列/关键字与片段短码完全相同，`rankCompletions` 会按 label 去重，分高者留下；片段按上述权重会优先。风险可接受（正常对象不会叫 `ssf`），文档中说明可在设置里换短码。
- 片段之间短码大小写不敏感唯一（`SSF` 与 `ssf` 视为同一个）；加载时后者被丢弃。

### 3.4 插入行为

- 选中片段后，用 `context.replaceStart .. context.replaceEnd` 替换已输入的短码，插入 `insertText`。
- 光标默认落在插入文本末尾；不自动补分号、不自动换行、不重新缩进。
- 片段 SQL 原样插入，**不跟随关键字大小写设置**（现有 `matchCompletionCase` 只在没有 `insertText` 时使用）。
- 现有键盘行为直接复用：
  - 弹层打开时 Tab 接受候选（W-20261116-12）；
  - Enter 接受候选；
  - Esc 关闭；
  - 自动触发延迟/开关沿用补全设置。
- 撤销：插入作为一次 CodeMirror 事务进入 `history`，Ctrl+Z 可整体撤销。
- **自动续接补全**：片段插入后（弹层 apply 或直接 Tab），若光标处满足现有自动触发规则（`FROM `、`JOIN `、`WHERE `、`SELECT ` 等期望对象/列的位置），延迟 0ms 主动请求一次补全，用户不用再敲一个字符就能看到表/列候选。片段字段的默认文本被整段选中时不弹，避免把 `table_name` 当搜索词；关闭「输入时自动弹出」后也不主动弹，仍可用 Ctrl+Space。Tab 在片段字段间跳到 `$CURSOR$` 后同样会按新位置续接补全。

`$CURSOR$`（P0 已实现；命名 Literal 多占位仍 P2）：

- 默认片段集大量使用 `$CURSOR$`（如 `CREATE TABLE ... ( $CURSOR$ )`、`cte`、`cp`）。如果 P0 只删除标记、光标落末尾，展开后经常要手动回到中间，体验很差。
- P0 已支持单个 `$CURSOR$`：插入时删除全部标记，光标停在**第一个**标记的位置；没有标记时落末尾。
- 选区包裹已在 P1 实现（见 §3.4.2）；命名 Literal（`$table_name$` 等可 Tab 跳转）的多段编辑留到 P2，默认片段转换时已经把命名 Literal 扁平化为默认值。
- 该能力只影响编辑器 `apply`：可在 `CompletionCandidate` 增加可选 `cursorOffset`，或在 `apply` 里查 `insertText` 的第一个标记。

### 3.4.1 直接 Tab 展开（P0）

除了补全弹层，弹层关闭时也允许直接展开：

- 光标前是一个完整的词（`extractCompletionContext` 的 `needle`），长度 ≥2 且与某个启用片段短码完全匹配（大小写不敏感）→ Tab 替换该词并插入片段。单字符短码（如默认的 `j`）不走直接 Tab，避免误触，只能在弹层里插入。
- 有选区、光标在字符串/注释内、限定符后、或没有匹配 → 保持现有 Tab 行为（缩进/选区缩进）。
- 弹层打开时仍由 CodeMirror 的补全键位优先处理 Tab（接受当前候选），不进入直接展开分支。
- 片段字段激活后 CodeMirror 会追加一个 `Prec.highest` 的 Tab 键位（默认直接 `nextSnippetField`），会绕过编辑器的 Tab 处理。编辑器通过 `snippetKeymap` facet 覆盖该键位：Tab 先 `acceptCompletionWhenReady`，没有再跳字段，保证字段里选表/选列时 Tab 是「接受候选」而不是「跳过字段」。
- 「启用 SQL 补全」关闭时，片段与直接 Tab 展开一并关闭（片段是补全的一种）。
- 若同短码在多个方言作用域各有一条，按当前编辑器方言过滤；未连接只取 `all`。
- 直接展开不改变 `completionAutoTrigger` 的语义：自动触发只控制弹层是否自动弹出，直接 Tab 只看总开关。

### 3.4.2 选区标记（P1 已实现）

- `$SELECTEDTEXT$`：替换为编辑器当前选区文本；没有选区时替换为空字符串。
- `$SELECTIONSTART$` / `$SELECTIONEND$`：删除标记，插入完成后选中两者之间的文本；标记顺序不限（Redgate 有 `$SELECTIONEND$INT$SELECTIONSTART$` 这种反向写法）。选区偏移按插入后的文本计算。
- 选区优先于 `$CURSOR$`：同一片段同时包含两者时，插入后选中标记区间，光标落在选区末尾。
- 直接 Tab 仍要求无选区（有选区时保持缩进），但选区标记仍可在插入后生效；完成弹层 apply 时如果编辑器有选区，会把选区文本带入 `$SELECTEDTEXT$`。
- 命名 Literal（`$table_name$` 等）的多段 Tab 跳转已实现：转成 CodeMirror 字段后，插入时选中第一个字段，Tab/Shift+Tab 在字段间移动，Esc 退出；默认内容为标记名（内置片段在转换时已扁平化，不再含命名标记）。自定义片段也可直接写 CodeMirror 的 `${1:default}` 模板。字段里输入触发补全后，Tab 优先接受候选；接受完再按 Tab 才跳到下一个字段，跳到 `$CURSOR$` 后自动续接该位置的补全。

### 3.5 无连接 / 未就绪标签

- 片段候选在编辑器组装补全时直接加入，不经过 `CompletionService` 的元数据路径，也不依赖 `App.requestCompletion` 的会话 early-return。
- `SqlEditor` 每次补全时调用 `completionSnippetCandidates(current.snippets, context, dialect)`，与元数据候选一起交给 `rankCompletions`。
- 因此 `ssf` 在新建但未连接的查询标签里同样可用；但未连接时方言未知，只展示 `all` 作用域的片段。

### 3.6 方言作用域

MSSQL 与 MySQL 的语法差异（`TOP` / `LIMIT`、`GO`、方括号、`sp_` 等）不能在同一个片段里硬编码，因此片段必须按方言分组：

```ts
export type SnippetDialect =
  | 'all'    // 所有方言
  | 'mssql'  // SQL Server
  | 'mysql'  // MySQL 系：mysql / percona / mariadb 共用一份
  | 'sqlite';
```

规则：

1. **按组而不是按单个类型**：MySQL / Percona / MariaDB 共用 `mysql` 作用域，避免同一片段维护三份。
2. **补全时解析**：当前编辑器方言 `mysql`/`percona`/`mariadb` → `mysql`；`mssql` → `mssql`；`sqlite` → `sqlite`；无连接/未知 → 只取 `all`。
3. **短码可跨方言复用**：同一个短码允许在不同作用域各有一条，例如：
   - `st100`（mssql）→ `SELECT TOP 100 * FROM `
   - `st100`（mysql）→ `SELECT * FROM  LIMIT 100`
4. **同一作用域内短码唯一**（大小写不敏感）；`all` 与任何具体作用域互斥，避免同一弹层里出现两条同 label 候选。如果想把通用 `ssf` 改成 MSSQL 专用，先把原片段的作用域改掉或删除。
5. **片段 SQL 不做方言校验或改写**：用户选了 MSSQL 作用域就只在 MSSQL 编辑器出现；内容是否正确由用户负责。内置/导入映射会尽量给出合理默认值（见 §4.4）。
6. **排序与去重不受影响**：先按作用域过滤，再进入 `rankCompletions`；同一作用域内 label 已经唯一。

## 4. 数据模型与存储

### 4.1 类型

放在 `src/shared/ipc-contract.ts`（与 `AppSettings` 同文件），设置归一化在 `src/shared/settings.ts`：

```ts
/** 片段方言作用域；MySQL / Percona / MariaDB 统一为 mysql。 */
export type SnippetDialect = 'all' | 'mssql' | 'mysql' | 'sqlite';

export interface SqlSnippet {
  /** 稳定 id：内置片段用 builtin-<prefix>-<dialect>，自定义用随机 id。 */
  id: string;
  /** 触发短码；1–32 字符，仅允许字母、数字、下划线。 */
  prefix: string;
  /** 展示名称；可空。 */
  name: string;
  /** 片段文件夹/分类；空字符串表示未分类。 */
  group: string;
  /** 插入文本；1–20,000 字符。 */
  sql: string;
  /** 生效方言；all 表示全部。同一短码可在不同作用域各有一条。 */
  dialect: SnippetDialect;
  /** 关闭后仍保留，但不进入补全。 */
  enabled: boolean;
}
```

`AppSettings` 增加：

```ts
snippets: SqlSnippet[];
```

内置默认片段与用户自定义片段使用同一结构；默认片段只是 `DEFAULT_SQL_SNIPPETS` 的初始值，进入设置后与自定义片段完全等价（可编辑、可禁用、可删除）。

### 4.2 为什么放 settings，而不是新表

- 现有设置已经是元数据库 `settings` 表里的一份 JSON（`settings:get` / `settings:save` 自带 IPC 与校验），加数组不需要 migration。
- 片段数量级别（经验上几十到几百条）远小于查询历史，不需要单独 FTS/分页。
- 后续如果片段规模增长到需要独立搜索/分页/多人共享，再迁移到 `snippets` 表并提供一次性迁移；本期不做。

### 4.3 内置默认片段集（来自本机 Redgate）

评审结论：**不做 Redgate 导入器，也不保留 Redgate 兼容层**。把本机 `%LOCALAPPDATA%\Red Gate\SQL Prompt 9\Snippets` 下的 70 条片段在开发期转换成内置默认值（按方言拆分为 102 条记录），随应用一起发布；运行时只读 `snippet-defaults.ts`。

- 转换产物：`src/shared/snippet-defaults.ts`（`DEFAULT_SQL_SNIPPETS: SqlSnippet[]`）。默认片段与自定义片段同结构，可编辑、禁用、删除。
- 转换规则：
  - `<Shortcut>` → `prefix`；`<Description>`（为空用 `<Title>`）→ `name`；`Code CDATA` → `sql`。
  - 去掉首尾空行，保留内部换行/缩进；保留末尾用于续写的空格（如 `SELECT * FROM `）。
  - 命名 Literal → `<Default>`；`Default` 为空时用 `<ID>` 字面名（如 `table_name`）。
  - `$CURSOR$` 保留（P0 单光标定位，见 §3.4）；`$SELECTEDTEXT$` 置空；`$SELECTIONSTART/END$` 删除标记、保留中间文本。
  - 同一 Redgate 短码按方言拆成多条 `SqlSnippet`；`id` 为 `builtin-<prefix>-<dialect>`。
- 默认开启；「恢复默认」与「恢复默认片段」都回到这份转换结果。

> 这些内容来自用户本机 Redgate 安装，属于第三方片段。本轮按用户要求内置；如后续要公开分发安装包，需要重新评估授权/替换为自写片段。

**方言改写策略**

- 通用语法（SELECT/JOIN/GROUP BY/ORDER BY/CREATE TABLE/VIEW/CTE/DELETE/DROP TABLE 等）→ `all`，一份即可。
- T-SQL 专有（`TOP`、`GO`、方括号、`sp_`、`sys.`、`@@ERROR`、`TRY/CATCH`、CLR、快照、登录、触发器启停等）→ `mssql`，不改写成错误语法。
- MySQL 系（含 Percona/MariaDB）能等价的，改写为 `mysql` 版本；同一短码允许与 mssql 版本并存。
- SQLite 能等价的，改写为 `sqlite` 版本；不能等价的（存储过程、用户、登录、`ALTER COLUMN`、`DROP DATABASE` 等）不提供，避免出现必然报错的片段。
- 占位符统一用可读的 `table_name` / `column_name` / `index_name` 等，不再使用方括号（MSSQL 版本可保留 `[schema].[table]` 风格）。

**默认短码与作用域（70 条）**

| 短码 | 作用域 | 说明 |
|---|---|---|
| `af` | mssql | ALTER FUNCTION |
| `ap` | mssql | ALTER PROCEDURE |
| `at` | all | ALTER TABLE 片段 |
| `ata` | mssql / mysql / sqlite | 加列，MSSQL 无 `COLUMN` 关键字 |
| `atac` | mssql / mysql | MSSQL `ALTER COLUMN`，MySQL `MODIFY COLUMN` |
| `atd` | all | 删列 |
| `atdc` | mssql | 删约束 |
| `atdt` / `atdta` / `atet` / `ateta` | mssql | 触发器启停 |
| `be` | mssql / mysql | BEGIN...END 块（SQLite 无过程块） |
| `bt` | mssql / mysql / sqlite | MSSQL/SQLite `BEGIN TRANSACTION`；MySQL `START TRANSACTION` |
| `cci` | mssql | 聚集索引 |
| `cdb` | mssql / mysql | MSSQL 带文件；MySQL 简化为 `CREATE DATABASE` |
| `cdbsnap` | mssql | 数据库快照 |
| `citf` / `ctf` | mssql | 表值函数 |
| `cj` | all | CROSS JOIN |
| `cl` / `clrp` | mssql | 登录 / CLR 过程 |
| `cni` | mssql / mysql / sqlite | MSSQL 非聚集索引；MySQL/SQLite `CREATE INDEX` |
| `cp` | mssql / mysql | MySQL 版本带 `DELIMITER $$` |
| `csf` | mssql / mysql | MySQL 版本带 `DELIMITER $$` |
| `ct` | all | CREATE TABLE 骨架 |
| `cte` | all | WITH cte |
| `ctr` | mssql / mysql / sqlite | MSSQL/SQLite `COMMIT TRANSACTION`；MySQL `COMMIT` |
| `cu` | mssql / mysql | MySQL `CREATE USER 'user'@'host' IDENTIFIED BY ...` |
| `cuci` | mssql | 唯一聚集索引 |
| `cuni` | mssql / mysql / sqlite | MSSQL 唯一非聚集；MySQL/SQLite `CREATE UNIQUE INDEX` |
| `curff` | mssql | 只进只读游标 |
| `cv` | all | CREATE VIEW，去掉 `GO` |
| `dd` | mssql / mysql | DROP DATABASE |
| `df` | all | DELETE FROM |
| `dfn` | mssql / mysql | DROP FUNCTION |
| `di` | mssql / mysql / sqlite | MSSQL/MySQL 需 `ON table`，SQLite 不需要 |
| `dl` | mssql | DROP LOGIN |
| `dp` | mssql / mysql | DROP PROCEDURE |
| `dt` | all | DROP TABLE |
| `du` | mssql / mysql | DROP USER |
| `dv` | all | DROP VIEW |
| `err` | mssql | `@@ERROR` |
| `fj` / `foj` | mssql / sqlite | MySQL 不支持 FULL JOIN |
| `gb` | all | GROUP BY |
| `ifs` | mssql / mysql | MSSQL `IF ... BEGIN`；MySQL `IF ... THEN ... END IF` |
| `ii` | all | INSERT INTO |
| `ij` | all | INNER JOIN |
| `is` | mssql / mysql | INFORMATION_SCHEMA（SQLite 无） |
| `j` / `lj` / `loj` / `rj` / `roj` | all | JOIN 变体 |
| `mro` | mssql / mysql | MSSQL `sysobjects`；MySQL 查 `information_schema.tables` |
| `neo` / `yell` | all | 注释类彩蛋片段，保留 |
| `ob` | all | ORDER BY |
| `rt` | mssql / mysql / sqlite | MSSQL/SQLite `ROLLBACK TRANSACTION`；MySQL `ROLLBACK` |
| `san` | mssql | SET ANSI_NULLS |
| `scf` | all | SELECT COUNT(*) FROM |
| `sph` / `spt` | mssql | sp_help / sp_helptext |
| `sqi` | mssql | SET QUOTED_IDENTIFIER |
| `ssf` | all | SELECT * FROM |
| `st100` | mssql / mysql / sqlite | MSSQL `SELECT TOP 100`；MySQL/SQLite `LIMIT 100` |
| `sxa` | mssql | SET XACT_ABORT |
| `tc` | mssql | TRY/CATCH |
| `w2` | mssql / mysql | MSSQL `sp_who2`；MySQL `SHOW PROCESSLIST` |
| `xpfd` | mssql | xp_fixeddrives |

> 表里 `a / b` 表示同一短码按作用域拆成多条记录，不是一条片段同时属于多个方言；`all` 单独一条。

### 4.4 占位符处理（转换时）

| Redgate 标记 | 转换结果 |
|---|---|
| `$CURSOR$` | 保留；P0 插入时删除全部标记，光标停在第一个标记处 |
| `$name$`（`<Literal>` 声明） | `<Default>`；为空时用字面 `name`（去掉 `$`），作为可见占位 |
| `$SELECTEDTEXT$` | 替换为空字符串（P1 再做选区包裹） |
| `$SELECTIONSTART$` / `$SELECTIONEND$` | 删除标记，保留中间文本 |
| 未声明的 `$xxx$` | 保留原文，转换时记录告警（当前 70 条未出现） |

> 转换是一次性开发期工作，不提供运行时 XML 解析；将来若 Redgate 升级片段，重新跑转换脚本/人工更新 `snippet-defaults.ts` 即可。

### 4.5 归一化与上限

### 4.5 归一化与上限

`normalizeAppSettings` 增加 `normalizeSnippets(raw)`：

- 非数组 → 内置默认片段集；
- 丢弃非对象、`prefix`/`sql` 为空的项；
- `prefix` trim，长度 1–32，只保留 `[A-Za-z0-9_]`（不合法直接丢弃，避免正则/粘贴引入奇怪字符）；
- `sql` 长度 1–20,000，保留换行；
- `name` trim，最长 80；
- `group` trim，最长 40；空字符串表示未分类；
- `dialect` 只接受 `SnippetDialect`（`all`/`mssql`/`mysql`/`sqlite`），否则回退 `all`；
- `enabled` 仅 `false` 视为关闭；
- 短码唯一性按「短码 + 方言作用域」判断（大小写不敏感）：
  - 同一 `(prefix, dialect)` 重复时保留第一条；
  - `all` 与任意具体作用域互斥，冲突时保留第一条并丢弃后者；
  - 不同具体作用域（如 `st100/mssql` 与 `st100/mysql`）可以共存；
- 数量上限 200 条（Redgate 目录 70 条，余量足够）；总量上限约 200,000 字符（超出截断并提示，避免 settings JSON 无界增长）。

保存时设置面板做同样的校验并给出字段错误，不让非法数据落盘。

## 5. 架构落点

遵循 `AGENTS.md` 的补全分层：候选逻辑在 `packages/sql-completion`，`utils/sql-completion.ts` 只注入 AST，编辑器只负责弹层与插入。

| 文件 | 改动 |
|---|---|
| `packages/sql-completion/src/core.ts` | `CompletionKind` 增加 `'snippet'`；`completionKindPriority`/`completionKindScore` 补分支；新增 `completionSnippetCandidates(snippets, context, dialect)` |
| `packages/sql-completion/src/index.ts` | 导出片段类型与 helper |
| `src/shared/ipc-contract.ts` | `SqlSnippet` 类型、`AppSettings.snippets` |
| `src/shared/settings.ts` | `normalizeSnippets()`、默认设置与归一化（默认值引用 `snippet-defaults.ts`） |
| `src/shared/snippet-defaults.ts`（新增） | 70 条源短码转换后的内置默认值（按方言拆分为 102 条记录）：占位符扁平化、短码/名称/SQL |
| `src/renderer/src/App.tsx` | 把 `settings.snippets` 传给 `Workspace` 与设置弹窗；不改 `requestCompletion` 的会话 early-return |
| `src/renderer/src/components/Workspace.tsx` | 透传 `snippets` 给 `SqlEditor` |
| `src/renderer/src/features/editor/SqlEditor.tsx` | 补全候选里合并 `completionSnippetCandidates`；`KIND_LABELS` 增加「片段」；`completionType` 增加 `snippet`；片段用 `@codemirror/autocomplete` 的 `snippet()` 插入，支持字段 Tab/Shift+Tab；新增直接 Tab 展开键位（弹层关闭时） |
| `src/renderer/src/utils/snippet-template.ts`（新增） | 把 `$CURSOR$`/`$SELECTEDTEXT$`/选区标记/`$name$` 转成 CodeMirror snippet 模板；按文本顺序给字段编号，同名 Literal 复用字段 |
| `src/renderer/src/components/SettingsDialog.tsx` | 弹窗内部改为「左分类 + 右内容」；接入片段分类，草稿与保存逻辑扩展（含 `completionAutoTrigger` 持久化修复） |
| `src/shared/snippet-transfer.ts`（新增） | JSON 序列化/解析、合并（跳过短码+方言冲突、重分配 id）、覆盖辅助 |
| `src/renderer/src/components/SnippetSettingsPanel.tsx`（新增） | 片段列表视图 + 编辑视图；JSON 导入/导出、合并/覆盖横幅；校验短码/方言/SQL；把草稿回传给 SettingsDialog |
| `src/renderer/src/utils/snippet-usage.ts`（新增） | localStorage 记录片段 id 的插入次数/最近使用；`snippetUsageBoost` 计算排序加权，`pruneSnippetUsage` 限制 500 条 |
| `src/main/ipc/schemas.ts` | `settingsSaveSchema` 增加 `snippets`（含 `group`）与遗漏的 `completionAutoTrigger` |
| `src/renderer/src/styles.css` | 设置两栏布局、分类导航、片段列表/编辑表单、片段候选图标 |
| `scripts/test-settings.mjs` | 归一化：默认值、非法值、`(短码+方言)` 唯一、`all` 互斥、上限 |
| `scripts/test-snippets.mjs`（新增） | 默认集完整性：70 条来源均被覆盖、短码/方言唯一、作用域合法、关键变体（`st100` TOP/LIMIT、`bt`、`atac`）存在、`$CURSOR$` 标记不泄漏；JSON 往返/合并/跳过计数；Redgate 标记 → CodeMirror 模板（光标/选区/Literal/字段复用） |
| `packages/sql-completion/test/completion.test.mjs` | 候选生成：needle 为空/在字符串里/限定符/dialect 过滤/insertText；同短码跨方言、直接 Tab 查找 |
| `scripts/e2e-sqlite.mjs` | 输入 `ssf` → 弹层 → Tab；弹层关闭时 `ssf` + Tab 直接展开；设置左分类含「SQL 片段」并新增自定义片段；JSON 导入合并后展开；命名 Literal 字段选中并 Tab 跳到 `$CURSOR$` |

数据流（P0，已实现）：

```
settings.snippets (App state)
  → Workspace → SqlEditor props
  → completionSource：
      completionSnippetCandidates(settings.snippets + snippetUsageBoost, context, dialect)
      + onRequestCompletion(元数据候选) + base
      → rankCompletions(...)
  → 弹层显示 kind='snippet' 候选
  → apply / 直接 Tab：toCodeMirrorSnippet 生成模板 → CodeMirror snippet() 插入
  → 字段选中/`$CURSOR$` 最终光标；Tab/Shift+Tab 在字段间移动
  → 插入成功后 recordSnippetUsage(id) 写入 localStorage
  → 光标落定后按新上下文 startCompletion（片段展开/字段跳转自动续接补全）
```

要点：

- `completionSnippetCandidates` 是纯函数，可直接在 Node 测试，不依赖 React/IPC。
- 不把片段塞进 `CompletionService` 的元数据 provider，避免「无连接就不能用」和污染元数据缓存。
- 设置保存链路不变：`settings:save` 的 JSON 自动带上 `snippets`；默认片段来自 `snippet-defaults.ts`，不需要新增 IPC 或运行时读取 Redgate 目录。
- 设置弹窗改版只重排内部结构：各分类仍使用同一份草稿 state，底部保存/取消语义不变；片段分类的列表/编辑状态放在 `SnippetSettingsPanel` 内部，避免 `SettingsDialog` 继续膨胀。

## 6. 设置界面改版（左分类 + 右内容）

评审结论：**继续使用现有模态设置弹窗**，不改成独立页签/全屏页；只重排弹窗内部结构。

### 6.1 布局

```
┌ 设置 ─────────────────────────────────────────────── ✕ ┐
│ 通用        │  编辑器                                   │
│ 编辑器      │  字号      [13 px ▾]                      │
│ 补全        │  字体      [默认 ▾]                       │
│ SQL 片段    │  Tab 宽度  [2 ▾]                          │
│ 查询历史    │  格式化关键字大小写 [大写 ▾]              │
│ 执行与连接  │                                           │
│ 表数据      │                                           │
│ 快捷键      │                                           │
│ 数据与备份  │                                           │
├─────────────┴───────────────────────────────────────────┤
│ [取消] [恢复默认]                          [保存]       │
└─────────────────────────────────────────────────────────┘
```

- 弹窗宽度从 780px 提升到约 1120px；`max-height: 92vh` 不变。
- `.settings-body` 左右两栏：左侧固定宽约 180px 的分类导航，右侧可滚动内容区。
- 分类切换只改变右侧内容，不关闭弹窗；当前分类高亮（复用历史弹窗的 `.is-selected` 风格）。
- 底部「取消 / 恢复默认 / 保存」保持全局语义：所有分类共享一份草稿，只有「保存」写入 `settings:save`。
- 关闭/取消时有未保存改动，沿用现有行为（直接取消）；是否增加「未保存确认」不在本期范围。
- 右侧内容继续用现有 `.field` / `.check` / `.form-note` 样式，不引入新的表单组件库。

### 6.2 分类与内容映射

| 分类 | 内容（均为现有设置项，除 SQL 片段） |
|---|---|
| 通用 | 主题（深色/浅色/跟随系统） |
| 编辑器 | 编辑器字号、字体、Tab 宽度、格式化关键字大小写 |
| 补全 | 启用 SQL 补全、输入时自动弹出、自动补全延迟、FROM/JOIN 表名自动加别名 |
| SQL 片段 | 新增：片段管理（见 6.3） |
| 查询历史 | 记录查询历史、60 秒合并、默认脱敏、保留条数 |
| 执行与连接 | 查询超时、连接/测试超时 |
| 表数据 | 默认自动提交、提交前确认 |
| 快捷键 | 可编辑的快捷键映射；删除现有重复的只读快捷键说明区，或合并为同一分类下的说明 |
| 数据与备份 | 本地数据目录、目录迁移、导出诊断日志、打开日志目录、备份/恢复元数据库、重置应用数据、本地统计与清空历史 |

> 默认打开「通用」；也可以记住上次停留的分类（localStorage，非必须）。

### 6.3 SQL 片段分类

右侧内容分「列表视图」和「编辑视图」两种状态，不另开弹窗：

**列表视图**

- 顶部工具栏：`新增片段`、`恢复默认片段`、`导入 JSON…` / `导出 JSON…`。默认片段已内置；导入文件格式为 `{ version, exportedAt, snippets }` 或裸数组，导入后先显示「合并 / 覆盖 / 取消」横幅，合并会跳过短码+方言冲突，覆盖替换当前草稿，最终仍需点设置底部「保存」。
- 表格列：启用（checkbox）、短码、名称、方言、SQL 摘要（首行/60 字符）、操作（编辑/删除）。
- 列表按 `group` 分组显示文件夹标题（默认：查询/DDL/事务/系统/其他；空值显示「未分类」），支持按分类筛选；新增片段会继承当前分类筛选值。
- 列表顶部提供方言筛选（全部/MSSQL/MySQL 系/SQLite/全部方言），内置 70 条后便于查找；筛选只影响显示，不影响保存。
- 默认片段也会出现在列表中，可编辑、可删除、可禁用；「恢复默认片段」仅重置为内置默认集，不影响其他设置。
- 删除先改草稿并在保存时落盘；是否二次确认按现有删除交互（建议直接删草稿，点「取消」可放弃）。

**编辑视图**

- 点击「编辑」或「新增」后，右侧内容切换为表单：
  - 短码（必填，1–32 字符，`[A-Za-z0-9_]`，大小写不敏感唯一）
  - 名称（可空，≤80 字符）
  - 分类（可空，≤40 字符；输入框带已有分类候选）
  - 方言（全部 / MSSQL / MySQL 系（含 Percona/MariaDB）/ SQLite）
  - SQL（多行文本框，1–20,000 字符；可包含 `$CURSOR$`，P1 生效）
  - 启用（checkbox）
- 按钮：`保存片段`（写回草稿并回到列表）、`取消`（放弃本次行编辑）。
- 字段错误就地显示（短码重复/非法、SQL 为空）；保存设置时再做一次整体校验，阻止非法配置落盘。

### 6.4 草稿与保存

- 片段列表并入 `SettingsDialog` 的本地 state（与主题、字号等一致），增删改只改草稿。
- 「保存」时把 `snippets` 与其他设置一起 `settings:save`；校验失败则留在设置页并显示错误。
- 「取消」丢弃全部草稿（含片段改动）。
- 「恢复默认」（底部）恢复到 `DEFAULT_APP_SETTINGS`，片段也回到内置的 70 条转换结果；分类内的「恢复默认片段」只重置片段。
- 未保存判断需要把 `snippets` 纳入比较（建议数组按 id/prefix 排序后 JSON 比较，避免顺序抖动）。

## 7. 测试与验收

自动化：

1. `npm run test:settings`：默认片段、非法 prefix/sql 丢弃、`(短码 + 方言)` 唯一、`all` 与具体作用域互斥、200 条上限、旧 settings（无 `snippets`）回退默认。
2. `npm run test:snippets`：默认集完整性——70 条来源都有对应记录；短码 + 方言唯一、作用域合法、分组非空、SQL 非空；关键变体存在（`st100` 的 MSSQL TOP / MySQL-SQLite LIMIT、`bt` 的 START TRANSACTION、`atac` 的 ALTER/MODIFY COLUMN）；转换后不残留 `$table_name$` 等命名 Literal；`$CURSOR$` 只出现在 SQL 中、不会泄漏到 UI；JSON 序列化/解析往返、裸数组、非法结构、合并冲突与跳过计数；Redgate 标记 → CodeMirror 模板（光标/选区/命名 Literal/字段复用/已有 `${}` 透传）；使用频率 boost/淘汰。
3. `npm run test:completion-core`：`ssf` + `needle='ssf'` 生成候选；`insertText` 正确；空 needle / 字符串内 / `u.` 限定符 / 方言不匹配时不生成；`st100` 在 MSSQL 与 MySQL 编辑器分别只出现各自版本；`$CURSOR$`、`$SELECTEDTEXT$`、`$SELECTIONSTART/END$` 的偏移与选中区间。
4. `npm run test:sql-completion`：确保现有补全行为不受影响（排序、去重、大小写）。
5. `npm run typecheck`、`npm run typecheck:completion`、`npm run build`。
6. `npm run e2e:sqlite` 新增：
   - 打开查询标签，清空编辑器，输入 `ssf`；
   - 等待 `.cm-tooltip-autocomplete`，断言列表含 `ssf`；
   - 按 Tab（或 Enter），断言 `.cm-content` 含 `SELECT * FROM`；
   - 展开后不再输入，断言补全弹层自动出现且包含 `demo_users`（片段展开自动续接补全）；
   - 按 Esc 关闭弹层后再输入 `ssf` + Tab，断言直接展开且同样自动出现表候选；
   - 在未连接标签重复一次，确认 `all` 片段仍可用。
7. `npm run e2e:sqlite` 设置改版与 JSON 导入：
   - 打开设置，断言左栏分类包含「SQL 片段」；
   - 进入「SQL 片段」，断言默认 `ssf`、`st100` 出现在列表中，分组标题包含「查询」「DDL」；
   - 新增一个自定义片段（如 `zzz` → `SELECT 1`）并保存；
   - 回到编辑器输入 `zzz` → Tab，断言插入 `SELECT 1`；
   - 新增命名 Literal 片段 `fld` → `SELECT $CURSOR$ FROM $table_name$`，保存后在编辑器输入 `fld` → Tab，断言 `table_name` 字段被选中；输入 `demo_u` 等候选前缀，断言弹层出现 `demo_users`；Tab 先接受补全（而不是跳字段），断言文本变为 `FROM demo_users`；再按 Tab 跳到 `$CURSOR$`，断言自动出现 `demo_users` 的列补全；Esc 后输入 `*`，得到 `SELECT * FROM demo_users`；
   - 导入一个临时 JSON（`qqq` → `SELECT 42`），点「合并」并保存，回到编辑器 `qqq` + Tab 断言插入；
   - 插入 `ssf` 后断言 `dbcraft:snippet-usage:v1` 记录了对应片段 id 与次数；
   - 重开设置，确认自定义片段仍在列表中（删除路径由手工验收覆盖）。

手工验收（真实 Electron）：

- 设置弹窗左右两栏在最小窗口宽度（1080px）下不出现横向滚动；
- 各分类切换后字段值不丢失，修改任一分类后「保存」可用，取消后原值恢复；
- 浅色/深色主题下片段候选与设置列表可读；
- 自动触发关闭时，`ssf` + Ctrl+Space 仍能出现片段；弹层关闭时 `ssf` + Tab 直接展开；
- 短码与表名撞名时的表现符合 §3.3；
- 片段多行 SQL 插入后缩进/换行符合原文，`$CURSOR$` 定位正确；
- 命名 Literal 片段插入后第一个字段选中，Tab/Shift+Tab 可在字段间移动，Esc 退出；`${1:default}` 原生模板也能用；字段里选候选时 Tab 先接受候选，再按 Tab 才跳字段；
- `ssf` 等以 `FROM ` 结尾的片段展开后立即出现表候选，`$CURSOR$` 位于 `WHERE ` 后时立即出现列候选；关闭「输入时自动弹出」后不再自动弹；
- 默认片段可编辑、删除、禁用；「恢复默认片段」只影响片段；
- 方言覆盖：MSSQL 编辑器中 `st100` 是 TOP，MySQL/SQLite 编辑器中是 LIMIT；`ssf` 三种方言都出现。

## 8. 风险与取舍

| 风险 | 说明 | 缓解 |
|---|---|---|
| 候选噪音 | 片段出现在所有上下文 | 只在有输入前缀时出现；默认片段集合保持精简 |
| 与对象撞名 | 表/关键字恰好等于短码 | 片段优先，短码可改；文档说明 |
| 设置 JSON 膨胀 | 大量长 SQL 存进 settings | 单条 20k、总量 200k、200 条上限 |
| 光标位置 | 片段中间需要落光标（`cte`、`ct`、`cp`） | P0 支持单个 `$CURSOR$`，多占位符 P1 |
| 方言改写 | 70 条 T-SQL 片段改写成 MySQL/SQLite 可能出现语法偏差 | 只改写有把握的；不确定的保持 mssql；手工验收关键片段 |
| 第三方内容 | 默认片段来自本机 Redgate 安装 | 已按用户决定内置；公开分发前需重新评估授权或替换自写片段 |
| 直接 Tab 误触 | 表名/列名恰好等于短码时 Tab 展开而非缩进 | 仅完全匹配时展开；弹层打开时优先接受候选；短码可改 |

## 9. 评审结论与剩余待确认

已确认（2026-11-27）：

1. 自定义片段本期做；片段属于补全，受「启用 SQL 补全」总开关控制。
2. 默认片段：把本机 Redgate SQL Prompt 的 70 条片段转换成内置默认值，**不做导入器、不保留 Redgate 兼容层**；按方言改写（见 §4.3）。
3. 支持直接 Tab 展开（弹层关闭时，短码完全匹配则展开），P0。
4. `$CURSOR$` 支持；多个标记删除全部、光标取第一个。单光标定位已在 P0 实现。
5. JSON 导入/导出需要，排 P1；导入时提供「合并 / 覆盖」。
6. 设置继续用现有模态弹窗；弹窗内部改为左侧分类、右侧内容；SQL 片段是独立分类，分类名称/顺序按 §6.2。
7. 底部「恢复默认」包含片段（回到内置 70 条源短码 / 102 条记录）；「恢复默认片段」只重置片段。
8. 片段按方言作用域区分：`all` / `mssql` / `mysql`（MySQL 系共用）/ `sqlite`；同一短码可在不同作用域各有一条，补全按当前编辑器方言过滤（§3.6）。

已实现（P0，W-20261127-07）：默认片段集、补全候选、直接 Tab、`$CURSOR$` 单光标、设置两栏 + 片段管理、方言过滤、恢复默认、`test:snippets`/`test:settings`/`test:completion-core`/`e2e:sqlite`。
已实现（P1，W-20261127-08）：JSON 导入/导出（合并/覆盖）、选区标记 `$SELECTEDTEXT$`/`$SELECTIONSTART/END$`。
已实现（P2，W-20261130-01）：命名 Literal 多占位 Tab 跳转（`$name$` → CodeMirror snippet 字段；默认内容为标记名），支持 `${1:default}` 原生模板。
已实现（P2，W-20261130-02）：使用频率排序（localStorage 次数/最近使用 + boost）、片段文件夹/分类（`group` 字段、分组列表、分类筛选、默认分组）。

剩余待确认 / 暂缓：

1. **默认短码与作用域表**：§4.3 的 70 条映射是否认可；尤其是 `ata`/`atac`/`cni`/`cuni`/`bt`/`ctr`/`rt`/`st100` 的方言变体。
2. **彩蛋片段**：`neo`、`yell` 是否保留（当前保留，只有输入短码才会出现）。
3. **人工验收**：MySQL/MSSQL 方言改写、浅色主题、1080px 最小窗口、JSON 导出系统对话框。
4. **已知限制**：内置片段的 Redgate Literal 默认值在转换时已扁平化（用户可用 `${1:default}` 自定义）；`$SELECTEDTEXT$` 没有专用「包裹选区」入口。

实现顺序回顾：类型/归一化 + 默认集 → 补全 helper + 单测 → 直接 Tab + `$CURSOR$` → 编辑器接线 → 设置弹窗改版 + 片段管理 → 命名 Literal/JSON/选区 → 使用频率/分类 → E2E/文档。
