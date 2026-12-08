# 数据库导出（Database Export）

> 状态：已实现（2026-12-08；`typecheck` / `test:database-export` / `test:export` / `build` / `e2e:sqlite` 通过，待真实 Electron 人工验收）
> 关联：MOD-01 连接管理、MOD-04 UI DDL、M04-09 库级 DDL
> 本文是本次功能重定义的依据；实现细节与变更记录见 `prd/PROJECT_MASTER.md` §6。

## 1. 背景与诉求

原实现把「生成库级 DDL」放在保存连接右键菜单里，并且只能作用于当前活动标签的会话。问题是：

- 多库连接（MSSQL / MySQL / Percona / MariaDB）里，「库级」动作属于某个数据库节点，而不是连接本身。
- 原入口只能生成结构脚本，不能导出数据。
- 原入口要求先切到该连接，并且依赖活动标签，不符合对象树按数据库操作的直觉。

本次重新定义：

1. 非 SQLite 连接：数据库节点右键新增「导出数据库…」；连接右键也可进入，但先选择目标数据库。
2. SQLite 连接：只有一个数据库，入口放在连接右键「导出数据库…」（数据库固定为 `main`）。
3. 导出分为「结构」和「数据」两类。
4. 数据导出支持全部表、勾选部分表、或一条自定义 SQL。
5. 删除连接右键原有的「生成库级 DDL」入口，不保留旧语义。

## 2. 交互设计

### 2.1 入口

| 方言 | 入口 | 目标数据库 |
| --- | --- | --- |
| SQLite | 连接右键 →「导出数据库…」 | `main` |
| MySQL / Percona / MariaDB / MSSQL | 数据库节点右键 →「导出数据库…」 | 被右键的数据库 |
| MySQL / Percona / MariaDB / MSSQL | 连接右键 →「导出数据库…」 | 弹窗内选择（列出该会话可见库） |

对象树右键菜单只在 browse 会话 `ready` 后出现，因此数据库节点入口天然要求对象树已连接；连接右键入口不依赖对象树，
但会先打开临时导出会话读取可见库。导出本身不复用 browse 会话，见 §4。

### 2.2 弹窗

标题：`导出数据库`，右侧显示数据库名胶囊；副标题：连接名 + 方言。

从连接右键进入且连接有多个可见库时，弹窗先显示「选择要导出的数据库」列表（标记当前库），选中后才切换到导出配置；
只有一个可见库时直接进入。数据库节点右键仍直接带入被右键的库。

弹窗采用「左侧模式导航 + 右侧配置 + 底部操作栏」：

- 左侧模式导航（三个模式，可带数量徽标）：
  - **结构**：表 / 视图 / 存储过程
  - **数据**：全部表 / 选择表 / SQL
  - **结构 + 数据**：一个 `.sql` 文件
- 右侧内容根据模式切换：
  - **结构**
    - 对象列表：按表 / 视图 / 存储过程分组，逐个勾选；默认全选，支持「全选对象 / 清空对象」和按名称筛选。
    - 显示对象统计：表 / 视图 / 存储过程数量，以及「已选 N / M 个对象」。
    - 开关卡片「包含触发器」，逐表读取所选表的触发器。
    - 至少选择一个对象才能导出。
  - **数据**
    - 数据来源卡片：全部表（显示表数量）、选择表（已选数量）、SQL 查询。
    - 选择表时显示表列表、全选 / 清空和名称筛选。
    - 输出格式卡片：SQL 脚本（默认）、CSV、JSON、Excel。
    - 多表导出只允许 SQL 脚本；选择超过一张表时 CSV / JSON / Excel 置灰并提示。
    - SQL 格式 + 自定义 SQL 时显示「目标表名」输入框，默认 `export_data`。
  - **结构 + 数据**
    - 结构部分显示已选对象数量和「调整对象」按钮，对象列表默认折叠。
    - 数据来源与「数据」页签一致。
    - 只支持 SQL 脚本，不提供 CSV / JSON / Excel。
- 底部操作栏：
  - 左侧显示本次导出摘要（对象数 / 数据来源 / 格式），导出中改为进度文字。
  - 右侧固定「关闭」「取消导出」「导出结构 / 导出数据 / 导出结构与数据」。
  - 导出错误和成功路径显示在内容区与底部之间的状态栏，切换模式时清除上一次结果。
  - 无论哪种模式，成功后弹窗保持打开，方便继续导出另一类内容；用户手动关闭弹窗。

## 3. 结构导出

### 3.1 范围

- 只处理用户在结构对象列表中勾选的对象；默认全选，未勾选任何对象时拒绝导出。
- 表：`schema.get` 返回的 `type === 'table'` 对象，逐个调用 `ddl.get`。
- 视图：`type === 'view'`。
- 存储过程：`type === 'procedure'`。
- 触发器（可选）：对每张表调用 `schema.tableExtras`，再对每个触发器调用 `schema.tableExtraDdl(..., 'trigger', name)`。
- 跳过 MSSQL 表值函数 / DMF（`type === 'function'`）和扩展存储过程（`extended === true`），因为它们没有可导出的 SQL 定义。
- 不包含系统对象（`includeSystemObjects: false`）。

### 3.2 脚本格式

```
-- DBCraft 数据库结构导出
-- 连接：<连接名>
-- 数据库：<数据库名>
-- 生成时间：<ISO 时间>
-- 说明：按对象定义生成；依赖顺序、自增/IDENTITY 与方言差异需人工检查。

-- table <对象名>
<DDL>;

-- view <对象名>
<DDL>;

-- procedure <对象名>
<DDL>;
```

单个对象读取失败时写入注释：

```
-- 无法生成 <对象名> 的 DDL：<错误信息>
```

结构导出不因单个对象失败而整体中止，这与原有库级 DDL 行为一致。

### 3.3 已知边界

- 外键依赖顺序不重排，回放脚本可能需要手动调整顺序。
- MySQL 存储过程/触发器内部的 `;` 不自动包 `DELIMITER`，直接整段执行可能失败；脚本用于查看和编辑，不承诺一键回放。
- MSSQL 的 IDENTITY 列、MySQL 的自增列会原样出现在 DDL 中，但不额外生成 `SET IDENTITY_INSERT`。
- 不导出权限、用户、备份、字符集等服务器级配置。

## 4. 会话模型

导出弹窗使用**独立的临时导出会话**，不进入标签区：

- `sessionId` 形如 `export-<connectionId>-<序号>`。
- 打开方式与普通标签一致：`connection.open(sessionId, connectionId)`。
- 连接右键入口：建连后调用 `schema.databases` 列出可见库；单库直接选中，多库等待用户在弹窗中选库；
  选择完成后才执行 `USE`，因此建连后到选库之间不会读取任何库对象。
- 非 SQLite：选定后立即 `schema.useDatabase(sessionId, database)`，后续 `schema.get` / `ddl.get` / 数据查询都不再传 `database`。
  - 这避开了 MSSQL 跨库表 DDL 的已知限制（`ddl.get` 带 `database` 时拒绝表结构）。
- SQLite：不切库；`schema.get` / `ddl.get` / `tableExtras` 显式传 `database`，数据查询按 `main` / ATTACH 库限定。
- 关闭弹窗时调用 `session.close(sessionId)`。
- 打开过程中关闭弹窗会标记取消：建连完成后立即关闭，不留下悬空会话。

不采用 browse 会话的原因：自定义 SQL 需要目标库上下文，直接对 browse 会话执行 `USE` 会改变对象树当前库；临时导出会话也不会与对象树刷新、查询执行互相阻塞。

## 5. 数据导出

### 5.1 来源

- **全部表**：当前库所有 `type === 'table'` 对象。
- **选择表**：用户勾选的表集合；未选任何表时拒绝导出。
- **SQL 查询**：用户输入的单条查询。主进程 `query:execute` 仍是单语句路径；返回多个结果集时拒绝，避免静默只导出一部分。

### 5.2 读取

- 每张表生成：

  ```sql
  SELECT * FROM <限定表名>;
  ```

  - 非 SQLite：`<库>.<表>`，MSSQL 为 `[库].[schema].[表]`。
  - MSSQL 的 `schema()` 对 dbo 对象返回短名（如 `aaa_rename`），导出前必须用 `tableReferenceName` 补回 `dbo.aaa_rename` 再交给 `buildTableSelectSql`；否则会生成 `[库].[表]`，SQL Server 报 `Invalid object name '库.表'`。
  - SQLite：`main` 不限定；ATTACH 库使用 `"库"."表"`。
- 使用 `query:execute`，`source: 'export'`，`timeoutMs: 0`（导出不套用编辑器 30 秒超时），由「取消」按钮调用 `query:cancel`。
- 逐表串行执行，不并发，避免压垮连接和打乱进度。
- 任一表读取失败时整体中止，不保存部分数据文件。

### 5.3 输出

- **SQL 脚本**：每个表前写 `-- 表 <表名>（N 行）`，表数据使用 `toSqlInsert` 生成 `INSERT INTO ... VALUES ...;`。
  - 自定义 SQL 使用「目标表名」；为空时回退 `export_data`。
  - 空表只写注释，不写空 INSERT。
- **CSV / JSON / Excel**：只支持单结果集（单张表或自定义 SQL）。
  - CSV 复用 `toCsv`：UTF-8 BOM + CRLF、逗号分隔、NULL 为空字段。
  - JSON 复用 `toJson`。
  - Excel 走 `export:save-xlsx`。

### 5.4 文件命名

- 结构：`<连接名>-<数据库名>-structure.sql`。
- 结构 + 数据：`<连接名>-<数据库名>-full.sql`。
- 数据 SQL（多表）：`<连接名>-<数据库名>-data.sql`。
- 数据 SQL（单表）：`<表名>.sql`。
- 自定义 SQL 的 SQL 格式：`<目标表名>.sql`。
- CSV / JSON / Excel：`<表名或连接名-数据库名>.csv|json|xlsx`。
- 所有文件名经过非法字符替换（`\ / : * ? " < > |`）。

### 5.5 结构 + 数据

- 先生成结构脚本（使用结构对象选择），再按数据来源读取数据，追加到同一个 `.sql`。
- 结构脚本头部标题改为「DBCraft 数据库结构与数据导出」，说明「结构在前、数据在后」。
- 数据部分每个表前仍写 `-- 表 <表名>（N 行）`，然后输出 INSERT。
- 任意数据表读取失败会整体中止，不保存部分文件；结构单对象失败仍写入注释。
- 自定义 SQL 只影响数据部分，结构仍导出整个库的对象。

### 5.6 大文件保存

- 结构 / 数据 / 合并导出的文本统一走 `renderer/src/utils/export-save.ts` 的 `saveExportText`。
- 主进程新增 `export:save-chunk`：首块携带 `suggestedName` 并弹出保存对话框，后续块按 4 MB 追加，末块 `final: true` 关闭文件。
- 这样避开了旧 `export:save` 的 `content` 50 MB 上限；结果导出（CSV/JSON/SQL）也复用同一路径。
- 分块使用 `shared/export/chunks.ts` 的 `splitTextChunks`，不会把 UTF-16 代理对拆到两个块里。
- 建议文件名上限提高到 255；`safeFileBase` 截断到 100 字符，给后缀留空间。
- 中途失败或取消会通知主进程删除未完成的文件；应用退出时 `abortAllTextExports` 清理残留写流。
- Excel（`.xlsx`）仍走 `export:save-xlsx`，有自己的行列上限，不走文本分块。

### 5.7 已知边界

- 结果集不设行数上限，全部行会读入内存再写入文件；超大表需要用户在 SQL 侧限制范围，或改用现有表数据页的流式 CSV 导出。
- 不生成 `DELETE` / `TRUNCATE` / 事务包裹，脚本默认是追加 INSERT。
- 自增/IDENTITY 列、计算列、二进制/BLOB 的还原能力受驱动和 `toSqlInsert` 限制。
- 数据导出会以 `source=export` 写入查询历史（与现有「加载全部结果」一致），但日志仍不记录 SQL 文本。

## 6. 错误与取消

- 建连失败 / `USE` 失败：弹窗显示错误，不进入可导出状态。
- 结构导出中单个对象失败：写入失败注释，继续。
- 数据导出中任一表失败：中止并显示错误，不保存文件。
- 取消：
  - 结构导出在对象之间检查取消标记；正在进行的元数据调用无法中断。
  - 数据导出会调用 `query:cancel`；SQLite 取消会终止 Worker 并使导出会话失效，需要关闭后重新打开导出。
- 保存对话框取消不视为错误。

## 7. 涉及文件（计划 / 实现）

- `prd/DATABASE_EXPORT.md`：本文件。
- `src/shared/export/database.ts`：结构脚本包裹、限定表名、文件名清理等纯逻辑。
- `src/renderer/src/components/DatabaseExportDialog.tsx`：导出弹窗。
- `src/renderer/src/components/Sidebar.tsx`：数据库右键、连接右键（非 SQLite 先选库，SQLite 直接 `main`）入口，移除「生成库级 DDL」。
- `src/renderer/src/App.tsx`：临时导出会话生命周期、连接级选库（`schema:databases` → `USE`）、弹窗挂载、移除旧函数。
- `src/renderer/src/styles.css`：弹窗与表列表样式。
- `scripts/test-database-export.mjs`、`package.json`：纯逻辑测试。
- `prd/PROJECT_MASTER.md`、`prd/FEATURE_MATRIX.md`、`README.md`、`AGENTS.md`：文档同步。

## 8. 验证

已通过：

- `npm run typecheck`
- `npm run test:database-export`
- `npm run test:export`
- `npm run build`
- `npm run e2e:sqlite`（stub 保存对话框，断言结构脚本含表/视图/触发器；清空对象后只勾选 `demo_users`，结构文件只含该表且不含 `active_users` 视图；数据脚本含 `INSERT INTO "demo_users"`，合并脚本同时含 `CREATE TABLE demo_users` 与 `INSERT INTO "demo_users"`；另直接调用 `export:save-chunk` 验证多块按顺序追加为 `AAABBB`）
- Playwright 真实 Electron 截图检查「结构 / 数据 / 结构 + 数据」三种布局（临时截图未入库）

待人工：
- 人工（真实 Electron）：
  - SQLite 连接右键导出结构 / 数据 / 结构 + 数据。
  - 非 SQLite 连接右键导出：多库连接先出现选库列表（当前库有标记），选库后结构与数据来自目标库；单库连接直接进入。
  - MSSQL 或 MySQL 多库连接：在两个数据库节点分别导出，确认不互相污染、不改对象树当前库。
  - 全表 / 部分表 / 自定义 SQL 三种数据来源。
  - 多表时 CSV / JSON / Excel 置灰。
  - 取消导出、关闭弹窗后会话被回收。

## 9. 未纳入本次范围

- 数据库备份 / 恢复（`.bak`、`mysqldump`、`sqlite3 .backup`）。
- 导出到多个文件或 ZIP 打包。
- 含 `CREATE DATABASE` / `USE` 的服务器级完整 dump（本次只合并单库的结构与数据）。
- 依赖排序、事务包裹、`IDENTITY_INSERT` 等可回放性增强。
- 权限、用户、服务器级对象。
