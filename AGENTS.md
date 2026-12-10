# AGENTS.md

DBCraft 是 Windows 桌面数据库客户端（Electron 45 + React 18 + TypeScript + RevoGrid Core）。
当前 M1 开发中：SQLite / MySQL / Percona / MariaDB / MSSQL 均已接真实查询；MOD-08 MSSQL Agent 已实现主路径（左侧对象树展开作业 + 详情页签、启停/脚本）。

## 常用命令

- 安装：`npm install`（要求 Node.js 22.12+）
- Electron 45 不自动下载二进制；若 `node_modules/electron/dist` 不存在：

  ```powershell
  $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
  node node_modules/electron/install.js
  ```

- 开发：`npm run dev`
- 类型检查：`npm run typecheck`（项目没有 lint / formatter）
- 危险语句检查测试：`npm run test:safety`（纯 Node，不启动 Electron）
- 分组树测试：`npm run test:groups`（纯 Node，不启动 Electron）
- DDL 生成器测试：`npm run test:ddl`（纯 Node，不启动 Electron）
- 导出格式测试：`npm run test:export`（纯 Node，不启动 Electron）
- 查询历史测试：`npm run test:history`（纯 Node，不启动 Electron）
- 错误映射测试：`npm run test:errors`（纯 Node，不启动 Electron）
- 连接导入导出测试：`npm run test:connection-export`（纯 Node，不启动 Electron）
- 超时配置测试：`npm run test:timeouts`（纯 Node，不启动 Electron）
- 分页 SQL 测试：`npm run test:pagination`（纯 Node，不启动 Electron）
- 设置解析测试：`npm run test:settings`（纯 Node，不启动 Electron）
- SQL 片段默认集测试：`npm run test:snippets`（纯 Node，不启动 Electron）
- SQL 高亮词法测试：`npm run test:sql-highlight`（纯 Node，不启动 Electron）
- SQL 格式化测试：`npm run test:sql-format`（纯 Node，不启动 Electron）
- SQL 补全测试：`npm run test:sql-completion`（DBCraft 包装层 + AST 注入，纯 Node，不启动 Electron）
- 补全内核测试：`npm run test:completion-core`（`packages/sql-completion`，纯 Node）
- 补全内核类型检查：`npm run typecheck:completion`
- 补全元数据缓存测试：`npm run test:metadata`（纯 Node，不启动 Electron）
- SQL 括号匹配测试：`npm run test:sql-brackets`（纯 Node，不启动 Electron）
- SQL 脱敏测试：`npm run test:sql-mask`（纯 Node，不启动 Electron）
- SQL 脚本分句测试：`npm run test:sql-script`（纯 Node，不启动 Electron）
- XLSX 生成测试：`npm run test:xlsx`（纯 Node，校验 ZIP/OOXML 结构）
- SQLite 重建表测试：`npm run test:sqlite-rebuild`（纯 Node + 内存 SQLite）
- CHECK 提取测试：`npm run test:checks`（纯 Node，不启动 Electron）
- 表格编辑 DML 测试：`npm run test:dml`（纯 Node + 内存 SQLite，覆盖参数化、乐观锁、主键保护）
- MSSQL 值/分页 SQL 测试：`npm run test:mssql`（纯 Node，不连接数据库）
- Excel/TSV 粘贴测试：`npm run test:table-paste`（纯 Node，不启动 Electron）
- 表子对象模板/创建 SQL 测试：`npm run test:table-extras`（纯 Node，不启动 Electron）
- 对象搜索测试：`npm run test:object-search`（纯 Node，覆盖类型/排序/片段与 MSSQL/MySQL/SQLite 查询构造器）
- 转到定义解析测试：`npm run test:sql-definition`（纯 Node，覆盖标识符提取、方言拆分与候选选择）
- 执行计划解析/布局测试：`npm run test:explain-plan`（纯 Node，覆盖 Showplan XML、MySQL JSON、表格计划、布局与降级判断）
- 数据库导出测试：`npm run test:database-export`（纯 Node，覆盖结构脚本、限定表名与文件名清理）
- MSSQL 真实实例联调：`npm run check:mssql`（读取 `.env.local`，建删临时表，需 SQL Server）
- MSSQL 执行计划联调：`npm run check:mssql-explain`（读取 `.env.local`，验证 Showplan XML、UPDATE 不执行、失败后会话恢复、并行计划与 DOP）
- MSSQL Agent 联调：`npm run check:mssql-agent`（读取 `.env.local`，创建/启动/停止/删除测试作业，需 Agent 服务）
- MSSQL 多库联调：`npm run check:mssql-multidb`（列出数据库、跨库对象、切换库、约束/触发器/索引，需 SQL Server）
- MySQL / MariaDB 会话联调：`npm run check:mysql` / `npm run check:mariadb`
  （默认 127.0.0.1:3307/3308，root 空密码；建删临时库，可用 `DBCRAFT_MYSQL_*` / `DBCRAFT_MARIADB_*` 覆盖）
- Logo：`npm run logo`（从 `resources/icon.svg` 生成 `resources/icon.png`、`resources/icon.ico` 和 `src/renderer/src/assets/logo.svg`；改图标只改 SVG 后重跑）
- README 主界面截图：`node --no-warnings scripts/capture-screenshots.mjs`（需先 `npm run build`；用临时演示库启动真实 Electron，输出 `docs/screenshots/main.png`）
- 构建：`npm run build`（先 typecheck，产物在 `out/`）
- 冒烟：`npm run smoke`（构建后检查窗口与 preload 桥接）
- 自测：`npm run self-test`（纯逻辑 + typecheck + build + e2e:sqlite；可加 `-- --with-mssql` / `-- --with-mysql` / `-- --with-mariadb`）
- SQLite E2E：`npm run e2e:sqlite`（自动构建、建临时库、启动 Electron）
- MySQL E2E：`npm run e2e:mysql`（需 `spikes/mysql-auth/scripts/setup.ps1` 启动的 127.0.0.1:3307 实例）
- MSSQL E2E：`npm run e2e:mssql`（读取 `.env.local`，会建删临时表，需 SQL Server）
- 演示库：`npm run demo:db` → `samples/demo.db`（被 `.gitignore` 忽略）
- `npm run pack` / `npm run dist` / `npm run dist:portable` / `npm run dist:portable:store`：
  `pack`、`dist:portable`（压缩，约 103MB，启动约 7s）、`dist:portable:store`（不压缩，约 348MB，
  启动约 3s）已验证可生成；`portable` 每次启动都会自解压到 `%TEMP%`，启动慢是预期行为。
  NSIS `dist` 未重新验证；离线环境可能因下载打包工具失败

## 架构不变量

- **保存连接只是配置**。每个 SQL 标签 = 一个 session = 一个物理连接；`sessionId` 就是标签 id。
  对象搜索页签同样使用自己的 session，不与对象树 `browse-<connectionId>` 或查询标签共享。
  不要引入连接池，也不要按保存连接复用 session。
  PRD v0.20 起 v1.0 目标是「服务器 → 连接配置」模型；当前实现仍是扁平保存连接，
  在服务器实体完成前不要按服务器级 UI 验收；「一个标签一个物理连接」不变。
  PRD v0.20 的 Q27 规则：保存连接是配置（类），session 是运行时对象；编辑保存只改配置，不重连/不改写已打开 tab；
  关闭左侧树，双击连接重连；双击连接只打开左侧树，右击 →「查询」才创建 tab + session；删除连接不强制关闭已有 session。
  启动恢复标签时不再静默建连（W-20261118-05）：标签保持「未连接」，由标签右键「连接 / 重连」或首次执行按需建立 session；
  新增启动/恢复逻辑时不要重新引入自动批量建连。
  左侧树显示的是 browse 会话，树上的删除/重命名/表结构/复制 DDL 等动作作用在活动标签上，活动标签可能未连接：
  `switchDatabase` 必须先 `ensureTabSession` 再 `USE`，主进程返回「会话未打开/会话已失效」时要强制重连并重试一次
  （W-20261207-05）；不要再新增直接调用 `schema.useDatabase` / `ddl.execute` 而不确保会话的树操作路径。
- `src/shared/ipc-contract.ts` 是 IPC 唯一契约；新增/修改通道时同步更新
  `src/main/ipc/schemas.ts`、`src/main/ipc/router.ts`、`src/preload/index.ts`。
- `src/main/services/ConnectionManager.ts` 持有 sessions；`DatabaseSession` 是驱动接口；
  SQLite / MySQL / MariaDB / MSSQL 适配器分别在 `services/` 下。
- 渲染进程只能通过 `window.dbcraft` 访问主进程；保持 `contextIsolation`、`sandbox`、CSP，
  不要把 Node 或数据库驱动引入 renderer。
- UI 图标统一走 `components/Icon.tsx` 的 `<Icon name>`：内部是名称到 Lucide 组件的映射
  （`strokeWidth=1.7`，保留原 `<Icon name>` 调用方式），新增图标直接换 Lucide 组件，不要手绘 SVG 路径；
  执行计划专用图标在 `components/ParallelIcon.tsx`（Lucide `GitFork`）与 `components/PlanIcon.tsx`
  （Lucide `Workflow`）。`lucide-react` 由 Vite 打进渲染层，按项目约定保持在 `devDependencies`
  （W-20261209-19/20）。
- SQL 编辑器内核是 CodeMirror 6（`@codemirror/lang-sql`），不要换回 textarea + 高亮层；
  补全内核已抽到 workspace 包 `packages/sql-completion`（`@dbcraft/sql-completion`）：
  `core.ts` 放方言无关的上下文/候选/排序/匹配，`dialects.ts` 放方言策略，
  `provider.ts` 定义元数据接口，`engine.ts` 组装候选；编辑器只负责弹层与插入。
  `src/renderer/src/utils/sql-completion.ts` 只是包装层，唯一职责是注入
  `utils/sql-analysis.ts` 的 AST 分析器；不要再把方言分支或元数据 IPC 写回包装层/App。
  函数候选（`kind: 'function'`，没有 `insertText`）插入时自动补 `()` 并把光标放在括号中间；
  用户已输入 `(` 或候选自带括号时不要重复添加。函数插入、多字段片段与普通候选都走
  `SqlEditor` 的同一个 `apply`，新增候选类型时注意不要破坏光标定位。
  语句上下文优先由 `utils/sql-analysis.ts`（`node-sql-parser`，按方言懒加载 chunk）提取表/别名/CTE；
  解析失败或解析器尚未加载时回退 `extractCompletionContext` 的扫描实现，不要让补全依赖解析成功。
  补全元数据缓存统一走 `utils/metadata-store.ts`：用户/系统分区、loading Promise 合并、错误退避、
  generation 失效；通过 `CompletionMetadataProvider` 注入引擎，不要在 `App.tsx` 里重新建列/对象/外键缓存。
  系统分区懒加载，DDL 只失效用户分区。
  F12「转到定义」：词法提取在 `utils/sql-definition.ts`（纯逻辑，覆盖裸标识符、`[]`/`""`/反引号、
  多段限定名、字符串/注释/变量/临时表过滤）；App 侧先复用补全元数据缓存，缺失时走
  `search:objects`（MySQL 函数/触发器、MSSQL 标量函数/系统对象）再 `ddl:get`，在新标签打开，
  不要新增 IPC 或在渲染层拼方言 SQL。执行中的标签拒绝解析；不写历史、不切对象树当前库。
  默认快捷键 F12（`AppSettings.shortcuts.definition`，可在设置改键）；编辑器右键「转到定义」用
  `posAtCoords` 取右键落点后走同一入口，不要另写一套解析。开发期 DevTools 用 Ctrl+Shift+I。
  MSSQL `schema()` 对 dbo 返回短名；传给 `ddl:get` 前必须用 `qualifiedDefinitionName` 补回 schema
  （`EXEC fanr.dbo.sp_aaa` 要构造 `[fanr].[dbo].[sp_aaa]`，否则 `OBJECT_ID('[fanr].[sp_aaa]')`
  会把库名当 schema）。MSSQL `database..name` 的空 schema 按 `dbo` 处理；末尾空段（`a.`）不跳转，
  MySQL/SQLite 拒绝空段。
  SQL 片段是补全的一类候选：默认集在 `src/shared/snippet-defaults.ts`（由本机 Redgate 片段转换、按方言拆分，不要改成运行时导入第三方目录）；
  候选生成用 `completionSnippetCandidates` / `findSnippetForPrefix`（`packages/sql-completion`），
  编辑器负责合并候选、`$CURSOR$` 定位与弹层关闭时的直接 Tab；片段存 `AppSettings.snippets`，
  受「启用 SQL 补全」总开关控制。设置弹窗为左分类 + 右内容，片段管理在 `SnippetSettingsPanel`。
  JSON 导入/导出在 `shared/snippet-transfer.ts`（合并按短码+方言冲突跳过）；Redgate 标记
  （`$CURSOR$`/`$SELECTEDTEXT$`/`$SELECTIONSTART$`/`$SELECTIONEND$`/`$name$`）统一由
  `utils/snippet-template.ts` 转成 CodeMirror snippet 模板，编辑器用 `@codemirror/autocomplete` 的
  `snippet()` 插入并依赖其字段/Tab 跳转，不要自己维护多区间状态。
  片段使用频率存 localStorage（`utils/snippet-usage.ts`，只存 id/次数，不存 SQL）；分类是 `SqlSnippet.group`，
  默认分组在 `snippet-defaults.ts`，设置列表按 group 分组并支持筛选。
  片段展开/字段跳到 `$CURSOR$` 后按新上下文自动 `startCompletion`（`reopenCompletionAfterSnippet`），
  不要再让用户多敲一个字符才看到候选；片段字段激活时 CodeMirror 的 `snippetKeymap` 是 `Prec.highest`，
  必须用 `snippetKeymap.of` 覆盖成「先接受补全、再 `nextSnippetField`」，否则字段里的 Tab 会绕过编辑器键位直接跳字段。
  DBCC 子命令/`WITH` 选项是 T-SQL 命令而不是目录对象，词表在包的 `core.ts` 的
  `DBCC_COMMANDS` / `DBCC_OPTIONS`；`DBCC ` 与 `DBCC ... WITH ` 分别标记为 `dbcc` / `dbcc-with`，
  不要试图从 `sys.all_objects` 查 DBCC。
  方言关键字快照在 `packages/sql-completion/src/keywords.ts`，由 `@codemirror/lang-sql` 的
  dialect spec 生成（`npm run sync:keywords`）；不要另维护一份不完整的 T-SQL 关键字表；
  MSSQL `sys.`/`dbo.` 的候选来自 `sys.all_objects`（系统对象开关只影响对象树展示，补全需要完整词表）；
  常规 FROM/JOIN 只加载用户对象，系统对象通过 `sys.`/`INFORMATION_SCHEMA.` 或 EXEC 进入，避免数千个系统对象淹没用户表。
  MySQL 的 `sys`/`information_schema`/`mysql`/`performance_schema` 是系统**库**：显式写 `库.` 时
  必须走 `loadAllObjects`（用户 + 系统），不能被用户对象过滤器清空；`information_schema` 的目录名
  是大写（`TABLES`/`COLUMNS`），`getTableMeta` 在该库下做大小写不敏感匹配；`SYSTEM VIEW` 按 `view` 返回。
  排序时词段匹配优先于贪心子序列：`sys.file` 必须保留 `host_summary_by_file_io`
  （贪心子序列会先命中 `io` 的 `i` 导致 `l` 失败，不能因此丢弃候选）。
  限定符下多段输入的首段也可以从任意词段开始：`sys.file_io` 命中
  `host_summary_by_file_io`；非限定符输入仍要求首段命中名字第一段。
  格式化优先走 `sql-formatter`，MySQL `DELIMITER` 例程脚本因第三方会拆坏 `END$$`/`DELIMITER ;`
  而走 `utils/sql-format.ts` 的本地保守实现；改格式化后跑 `npm run test:sql-format`。
  PRD 附录 A.2 / Q20 仍写 Monaco，属未同步的文档偏差（见 PROJECT_MASTER D-1），不要据此回退。
- 驱动分工：MySQL / Percona 用 `mysql2`；MariaDB 用 `mariadb`（`ed25519` 只能走它）；
  MSSQL 直接用 `tedious` 的单个 `Connection`（一个标签一个物理连接，不用 `mssql` 的池包装），
  参数占位符是 `@p1`/`@p2`（`mssql` 包只保留给探活脚本）。
  单个 `Connection` 同一时刻只能有一个 Request，`MssqlSession.run` 已用 Promise 队列串行化；
  补全会并发请求多张表的列元数据，不要绕过这个队列直接 `execSql`。
  MSSQL 事务控制必须走 `MssqlSession.beginTransaction/commitTransaction/rollbackTransaction`
  （tedious 原生 API，已接入同一队列）；不要用 `session.query('BEGIN TRANSACTION')` /
  `COMMIT` / `ROLLBACK`——execSql 把批处理包在 EXECUTE 里，结束时事务仍打开会报错误 266。
  `executeQuery` / `executeQueryScript` 已由 `runStatement` 按语句文本路由；
  渲染层 `transactionAction` 解析前要剥掉末尾分号，否则 `COMMIT;` / `ROLLBACK;` 不会更新事务面板。
  Percona 与 MySQL 共用代码路径，但还没有真实 Percona 实例验证。
- MSSQL 值保真：连接固定 `useUTC: true`，datetime/date/time 按 UTC 分量拼回字符串，不做应用层时区转换；
  `datetimeoffset` 由驱动归一化为时间点（原始偏移丢失），`decimal` 超过 15 位有效数字会丢精度，
  `datetime2` 只保留到毫秒——这些是驱动限制，不要假装已完全保真。
  MSSQL 的 `sys.objects.type` 是 `char(2)`，读取后必须 trim。
  MSSQL 元数据读取（`objectInfo` / `columnInfo`）必须走 `sys.all_objects` / `sys.all_columns`：
  `sys.objects` / `sys.columns` 不包含 `sys` schema 下的系统视图，否则 `sys.objects.`、`sys.databases` 和 DMV 补全拿不到列。
  `schema()` 同时收录表值函数/DMF（`IF`/`TF`/`FT` → `SchemaObject.type='function'`）；
  补全按视图参与 FROM/JOIN，对象树暂不展示（不要把它们塞进 `table`/`view` 类型）。
  `X`（扩展存储过程，如 `sys.sp_executesql`）按 `procedure` 返回并标记 `extended: true`；
  扩展存储过程没有 SQL 定义，`getDdl` 和 DDL 导出必须跳过，不能生成伪造的 CREATE TABLE。
- MSSQL 命名实例：`instanceName` 与 `port` 互斥；命名实例走 SQL Browser（UDP 1434），
  `normalizeMssqlAddress`（`shared/mssql-address.ts`）负责 `host\instance` / `host:port` 归一化。
  联调脚本可用 `DBCRAFT_MSSQL_INSTANCE=MSSQLSERVER` 覆盖；默认实例路径已于 2016 SP2 真机回归。
- MSSQL Agent：查询/脚本生成在 `services/mssql/agent-queries.ts`（纯逻辑、可用 Node 联调），
  历史记录与 IPC 包装在 `services/mssql/agent.ts`；生命周期操作写 `source=agent-control` 历史，
  作业配置只生成 `sp_update_job*` 脚本、不直接改。UI 入口是对象树的 `SQL Server Agent → 作业`，
  展开后在树中直接列出作业（单击选中、双击打开详情页签）；不再单独开作业列表页签。
  树内 Agent 使用该连接的 browse 会话（`browse-<connectionId>`），展开已连接的 MSSQL 连接即可查看，
  不要求先打开查询标签；作业缓存/折叠状态按保存连接 id 区分，不要改回依赖 `activeTab.id`，
  也不要为了显示 Agent 自动创建查询标签。
- 多数据库对象树：MSSQL / MySQL 系由 `DatabaseSession.databases()` 列出可见库、`useDatabase()` 切库、
  `schema({ database })` 跨库取表/视图/存储过程、`tableExtras(database, table)` 取约束/触发器/索引；
  `SchemaObject.type` 含 `procedure`。UI 入口是 `components/ObjectTree.tsx`，数据库/表子对象按需加载；
  单击表仍填入 SELECT 查询、双击表打开表数据；单击视图/存储过程直接读取 DDL 打开「定义 · 名称」，
  单击约束/触发器/索引等同右键「查看 SQL」；不要把这些点击改回生成 SELECT/EXEC（W-20261208-07）。
  连接节点下不再显示「新建表 / 新建视图 / 执行 SQL 脚本 / 刷新对象」快捷图标行；新建表、刷新对象树走连接右键，
  新建视图走数据库/文件夹右键；连接右键的「执行 SQL 脚本…」「复制连接名」已按用户要求删除（W-20261208-19）；
  「导出连接配置 / 导出全部连接 / 导入连接…」已移到侧栏顶部新建连接旁的配置菜单（W-20261208-20/21），
  连接右键不再保留连接配置导入/导出；该按钮的 click 必须 `stopPropagation`，否则同一次点击会冒泡到
  `ContextMenu` 的 window click 监听并立即关闭；单连接导出是二级菜单，`ContextMenu` 会先 `onClose` 再
  `onSelect`，要用绝对坐标重新 set state，不能依赖当时已置空的 state。不要把这一行图标或这些旧菜单项加回来。
  展开状态由 `Sidebar` 受控并按连接存 `localStorage`（表子对象展开键不跨重启），不要在 `ObjectTree` 内改回组件局部状态；
  表数据页把所属库写入 `QueryTab.table.database`，查询/元数据/DML 前用 `ensureDatabase` 切回该库。
  对象树刷新（顶部「刷新对象」、DDL 成功后的自动刷新、重新展开连接/库节点）必须重载会话**已加载的所有库**，
  不能只刷当前库：树可以同时展开多个库，只刷 `currentDatabase` 会让非当前库里新建的视图/表一直停在旧缓存，
  只能断开重连才出现（`loadDatabases` 里的 `reloadLoadedDatabases`，W-20261207-02/03）。
  展开即刷新：重新展开连接走 `Sidebar.expandConnection` → `onRefreshBrowse`；展开已加载过的数据库节点、
  以及展开「表 / 视图 / 存储过程」文件夹都走 `ObjectTree.onReloadDatabase` → `reloadBrowseDatabase`
  （只强刷该库对象、不清表子对象缓存），不要改回只渲染缓存或只按需加载。
  MySQL 补全的系统库/列路径已在 MySQL 8.4 真实实例回归；MySQL / MariaDB 多库对象树其余路径仍需真实实例回归。
  左侧对象树宽度由 `.app-body` 的 `--sidebar-width` CSS 变量控制：`App` 在 `Sidebar` 与 `Workspace`
  之间渲染 `.sidebar-splitter`（拖动调整、双击复位 260px，范围 180px～min(720px, 容器一半)，
  宽度存 localStorage），不要把 `.sidebar` 写死回 260px，也不要重新加 `border-right`
  （分隔线由分隔条绘制，否则会出现双线，W-20261209-14）。
  表子对象的「新建」模板在 `shared/dialect/table-extra-templates.ts`，只打开查询、不自动执行；
  具体项「查看 SQL」走 `schema:table-extra-ddl` → `DatabaseSession.tableExtraDdl(database, table, kind, name)`，
  渲染层用 browse session 读取后打开新查询。MySQL 系共用 `services/mysql/table-extra-ddl.ts`，
  不要把这些方言查询/拼装写回渲染层或 App；DDL 查询用 `database` 参数跨库，不能依赖会话当前库。
  SQLite 约束随 `CREATE TABLE` 定义，没有可执行的 `ALTER TABLE ADD CONSTRAINT`，查看时返回子句/重建脚手架而不是伪造 ALTER；MSSQL 的 XML/SPATIAL/HASH 索引无法可靠还原时只返回说明注释。
  MSSQL 的 `CREATE TRIGGER ... ON` 只能写 `[schema].[table]`（带数据库名非法）；外键 `REFERENCES` 不能跨库，也只能写 `[schema].[table]`。
- MSSQL 数据库状态与镜像：`DatabaseInfo` 可选 `state` / `stateDesc` / `accessible` / `readOnly` / `mirroring`；
  `MssqlSession.databases()` 第一段查 `sys.databases`（`HAS_DBACCESS = 1 OR state <> 0`，包含恢复中/镜像 secondary），
  第二段单独读 `sys.database_mirroring`，视图不可读时静默降级为只有状态；对象树在库名后括号显示
  `(主体，已同步)` / `(镜像，恢复中，已同步)` 等镜像/异常状态，普通在线库不显示括号；
  不可访问库置灰、不可展开。
  所有会 `USE` 或跨库读取的入口（查询下拉、表设计、对象搜索、数据库导出、补全、F12）必须过滤
  `accessible === false`；不要改回 `state = 0` 过滤，也不要把不可访问库塞进选择列表。
- 执行计划：入口只在查询编辑器（工具栏「执行计划」下拉、编辑器右键、`shortcuts.explain` 默认 `Ctrl+Shift+E`），
  结果显示在现有结果区「结果 / 执行计划」切换里；不新开标签、不复用对象树/搜索会话。
  `query:explain` 接收渲染层按方言分好的 `statements: string[]`，主进程
  `executeExplainScript` 逐条分析：单条普通错误继续下一条，取消/超时/连接失效/SHOWPLAN 权限不足才停止；
  结果按语句顺序纵向堆叠。默认估计计划（不执行用户 SQL）；实际计划（MSSQL `SET STATISTICS XML`、
  MySQL `EXPLAIN ANALYZE`、MariaDB `ANALYZE FORMAT=JSON`）已实现，但**只允许只读 SELECT**：
  `isActualExplainStatement` 拒绝 `WITH`、`SELECT ... INTO`、`FOR UPDATE` / `FOR SHARE` /
  `LOCK IN SHARE MODE`；`ConnectionManager` 在开始前整体校验，任何一条不符合都不执行；
  实际计划执行前二次确认，只读连接拒绝，SQLite 拒绝。MSSQL 实际计划用 `rowFilter` 只保留
  Showplan XML 行，不把查询结果集读进内存；MySQL 实际计划是缩进树文本（`normalizeMysqlAnalyzeText`），
  MariaDB 是 JSON（`r_rows` / `r_total_time_ms` / `r_loops`）。
  MSSQL 的 `SET SHOWPLAN_XML` / `SET STATISTICS XML` 必须走 `connection.execSqlBatch`
  （`execSql` 走 `sp_executesql`，SET 不会留在会话上），且 `ON → SQL → OFF` 必须作为一个原子
  `enqueue` 单元；OFF 失败用 `planCapture` 标记在下一次查询前自愈。MySQL 系默认
  `EXPLAIN FORMAT=JSON`，只在错误明确指向 JSON 格式不支持时退回传统 `EXPLAIN`；
  SQLite 只做 `EXPLAIN QUERY PLAN` 表格计划。
  计划不写查询历史，日志不记录 SQL。渲染层 `ExplainPlanView` 负责堆叠计划块与
  `图形 / 树 / 原始 / 表格` 切换；`utils/explain-plan.ts` 归一化，`utils/plan-layout.ts` 做
  根在左、叶子在右的 tidy tree 布局；`ExplainPlanGraph` 用 DOM 卡片 + SVG 连线（方案 A），
  不引入 React Flow / dagre / elkjs。MSSQL 的 `MissingIndexes` 在 `normalizeMssqlShowplan` 里
  解析为建议 SQL（只展示/复制，不自动执行）；原始计划支持复制与 `saveExportText` 保存
  （`.sqlplan` / `.json` / `.txt`）。计划块标题只保留「导出 SVG」，不再提供把原始计划文本
  打开成新标签的「显示」按钮（W-20261209-11）；原始计划在「原始」视图查看/复制/保存，
  不要重新引入 `onShowPlanText` / `App.showPlanText` 或在渲染层改写计划内容。计划页支持「对比上次」（`PlanCompareView`，比较节点数/代价/
  行数/警告/缺失索引与新增/移除节点）、节点搜索与代价阈值过滤（只加 class，不改布局）、
  选中节点的子树高亮；>1000 节点自动折叠深层节点；图形视图用 `utils/plan-svg.ts` 直接导出
  SVG，不序列化 DOM。连线宽度在 `plan-layout.ts` 的 `edgeWidth` 里按行数对数映射到 1.25～4px
  （同计划内相对比例 × 绝对行数阻尼），箭头 marker 用 `userSpaceOnUse` 固定尺寸、连线圆头，
  不要改回 `sqrt(rows)` 的 1～8px 粗线，否则粗线配小箭头很难看（W-20261210-01）。`ExplainPlanGraph` 的平移走原生滚动的 `scrollLeft/scrollTop`（`.plan-graph-viewport`），
  缩放仍用 transform；计划放大超出视口时必须保留左右/上下滚动条，不要再把外层设成 `overflow: hidden`
  裁掉超宽内容（W-20261209-05）。图形内不要再放浮动控件条/提示遮住节点：滚轮缩放、拖拽/滚动条平移，
  双击空白处适配视图；导出 SVG 放在计划块标题（W-20261209-07）。MySQL / MariaDB 的 `readWarnings` 过滤 EXPLAIN 计划器回显
  （`Code=1003` 的 `/* select#N */ ...` Note），结果区不再展示；判断逻辑在
  `shared/dialect/explain.ts` 的 `isExplainRewriteNote`，不要在渲染层按文本二次过滤。
  MSSQL 并行计划在 `normalizeMssqlShowplan` 里按 `RelOp/@Parallel`（`1`/`true`）或
  `PhysicalOp="Parallelism"` 标记节点；实际计划的 `QueryPlan/@DegreeOfParallelism` 作为 DOP，
  估计计划通常没有 DOP，只能显示「并行」不能臆造并行度。摘要固定输出「并行计划 是/否」，
  计划块/图形/树/节点详情显示并行徽标；图形节点用 `components/ParallelIcon.tsx`（Lucide `GitFork`）
  加 `is-parallel` 左侧亮条区分串行节点，计划入口/空状态用 `components/PlanIcon.tsx`（Lucide `Workflow`），
  不要再手绘 SVG，也不要往图形工具栏加图例/提示（W-20261209-06/19）；`lucide-react` 属于渲染层依赖，
  由 Vite 打包，按项目约定放在 `devDependencies`；
  不要在渲染层重新抠 XML，也不要只加文字而不给图形区分。
  查询历史的「查看执行计划」复用 `prepareHistoryTab` 回到原连接/原库。
  节点详情固定显示在计划块右侧（`.explain-main` 左块右栏），不要再放回底部横条；列表单列、长谓词换行。
  MSSQL 详情解析统一放在 `normalizeMssqlShowplan`：RelOp 估算属性、Object 的 IndexKind/Storage、
  Predicate/Residual/SeekPredicates/HashKeys/OrderBy/GroupBy/OutputList/OuterReferences/DefinedValues、
  RunTime 每线程汇总（CPU/读取/执行次数/线程）和 QueryPlan 的 QueryTimeStats/MemoryGrantInfo/WaitStats
  摘要；不要在组件里重新抠 XML，也不要只展示 Parallel 0/1（W-20261209-09）。
  MSSQL 节点的「代价占比」模拟 SSMS：`operatorCost = 本节点 EstimatedTotalSubtreeCost − 直接子节点子树代价之和`，
  `costPercent = operatorCost / 根节点 EstimatedTotalSubtreeCost`，根节点不再是固定 100%；
  MySQL / SQLite 保留子树代价归一化。不要改用 `EstimateIO + EstimateCPU`——它们是**单次执行**代价，
  嵌套循环内侧节点按 rebinds 重复执行时会全部显示 0%。Showplan 本身没有百分比字段，
  不要声称数据库直接返回了百分比（W-20261209-12）。
  改动后跑 `npm run test:explain-plan`、`npm run typecheck`、`npm run e2e:sqlite`；
  MSSQL/MySQL 计划改动再跑 `check:mssql-explain` / `check:mysql`。
- 数据库导出（结构 / 数据）：入口是非 SQLite 的数据库右键「导出数据库…」，以及连接右键同名入口
  （非 SQLite 先选择数据库，SQLite 直接 `main`）；不要再把入口放回连接右键的「生成库级 DDL」。
  连接级入口由 `openDatabaseExport(connectionId, database?)` 处理：不带库时先建临时会话并
  `schema:databases` 列出可见库，单库自动选中，多库在 `DatabaseExportDialog` 的 `selecting` 状态里选择，
  选中后 `USE` 再进入 `ready`；读取库列表/`USE` 失败要关闭临时会话并显示错误。
  导出弹窗使用自己的临时会话 `export-<connectionId>-<n>`，不复用 tab 或 browse 会话；非 SQLite 建连后先 `USE` 目标库，
  MSSQL 跨库表 DDL 因此不触发 `ddl.get` 的跨库限制；SQLite 通过 `database` 参数访问 `main`/ATTACH 库；关闭弹窗时关闭会话。
  结构导出 = 用户勾选的表 / 视图 / 存储过程 +（可选）所选表的触发器；默认全选，跳过表值函数/DMF 与扩展存储过程；
  数据导出支持全部表 / 勾选表 / 自定义 SQL，多表只允许 SQL INSERT 脚本，CSV/JSON/Excel 只支持单结果集。
  「结构 + 数据」页签先导出结构与所选来源的数据，合并为单个 `.sql`（`-full.sql`）；
  结构范围固定为整个库，数据来源与数据页签共用，导出逻辑复用 `collectStructureSections` / `collectDataDatasets`。
  表数据查询用 `SELECT * FROM <限定表名>`（`shared/export/database.ts` 的 `buildTableSelectSql`），不要手写方言分支；
  MSSQL `SchemaObject.name` 对 dbo 是短名，导出前必须用 `tableReferenceName` 补回 `schema.表` 再拼 SELECT / INSERT，
  否则会生成 `[库].[表]`，SQL Server 报 `Invalid object name '库.表'`；
  导出查询 `timeoutMs: 0`、`source: 'export'`，由取消按钮调用 `query:cancel`；不要把它接回 30 秒编辑器超时。
  结构脚本包裹、失败注释与文件名清理在 `shared/export/database.ts`，改动后跑 `npm run test:database-export`。
- 对象搜索（MOD-09）：搜索页签（`search-<n>`）拥有自己的会话，`sessionId` 就是标签 id；
  不要复用 `browse-<connectionId>` 会话，也不要为搜索打开/切换对象树。关闭搜索页签会关闭自己的物理连接。
  搜索 SQL 由 `DatabaseSession.searchObjects` + 各方言 `object-search.ts` 生成，渲染层不拼方言 SQL；
  只读元数据，不写查询历史，日志不记录关键字/SQL/定义；`DdlObjectKind` 含 `function`/`trigger`，
  `getDdl` 支持 `{ database }` 跨库读取。对象搜索是元数据检索，默认 200/最多 1000 条，和查询结果「不设行数上限」不冲突。
  范围支持「单个数据库 / 所有可见库」：单库搜索用请求的 `currentDatabase` 指定目标库，
  不要为此对搜索会话执行 `USE`，也不要改对象树当前库；数据库下拉选项来自该搜索会话的 `databases()`。
  匹配默认忽略大小写（`ignoreCase`，缺省 true）；关闭时方言查询必须真正大小写敏感
  （MSSQL `Latin1_General_100_BIN2`、MySQL `BINARY`、SQLite 默认 BINARY），
  客户端 `rankObjectSearchItem` / `compareObjectSearchItems` 也要同步，不能只改 SQL。
  快捷键：格式化默认 `Shift+Alt+F`，`Ctrl+Shift+F` 为对象搜索；旧设置会自动迁移。
  左侧连接右键「对象搜索…」和数据库右键「在数据库中搜索…」都走 `openObjectSearch`，不要另建入口或直接创建搜索 session。
- 结果值保真：`dateStrings`、`bigNumberStrings`、`jsonStrings`；不要做时区转换，
  也不要把 DECIMAL 转成 number。
- 结果集不设行数上限：查询与导出默认加载全部行，不要再引入 `maxRows`/`resolveRowLimit`/截断逻辑。
  大结果集内存随行数增长，需在 SQL 侧用 `WHERE` / `LIMIT` 控制范围；不要把它描述成「安全地无限加载」。
  表格数据页仍有 50/200/500 行分页，那是浏览分页，不是查询结果截断。
  `query:execute` 仍是单语句路径，SQLite 直接多语句会被明确拒绝；
  编辑器多语句走 `query:execute-script`：渲染层按方言分句（`;` / MSSQL `GO` / MySQL `DELIMITER`），
  主进程逐条执行、遇错停止，每条语句一个结果区块（SELECT 一张网格，非查询/错误显示执行状态），
  结果按语句顺序纵向堆叠；不要用简单 split 绕过。
  大文本结果导出（CSV/JSON/SQL）走 `renderer/src/utils/export-save.ts` 的 `saveExportText`，
  通过 `export:save-chunk` 按 4 MB 分块写入主进程，不要退回 `export:save`（单条 content 上限 50 MB、
  建议文件名上限 120）；分块用 `shared/export/chunks.ts` 的 `splitTextChunks`，不能把代理对拆开。
  主进程退出时 `abortAllTextExports` 删除未完成的半截文件。
- 查询默认 30 秒超时，设置面板可调（0/10/30/60/120 秒，通过 `QueryRequest.timeoutMs` 下发并覆盖
  `DBCRAFT_QUERY_TIMEOUT_MS`，0 关闭）；连接/测试超时优先读
  `DBCRAFT_CONNECT_TIMEOUT_MS`，未设置时用设置面板的 `connectTimeoutMs`（默认 8000）。超时复用 cancel，
  SQLite 会终止 Worker 并让会话失效，UI 必须保留重连入口。新增执行路径也要考虑超时与取消。
- 取消：MySQL/MariaDB 用控制连接执行 `KILL QUERY`；SQLite 终止该标签的 Worker，会话失效需重连。
  被 KILL 的语句可能仍成功返回（例如 `SLEEP` 返回 1），必须用 `requestId` 的 canceled 标记覆盖响应。
- 日志统一走 `src/main/logging/logger.ts`（主进程）与 `src/renderer/src/logging.ts`（渲染进程，
  经 `log:write` 汇入主进程）。`npm run dev` 默认 `debug`，打包后 `info`，可用 `DBCRAFT_LOG_LEVEL` 覆盖。
  开发日志在项目根 `logs/`（已 gitignore），打包后写 userData；可用 `DBCRAFT_LOG_DIR` 覆盖。
  日志不得记录 SQL 文本、密码或连接串；约定见 `prd/PROJECT_MASTER.md` §3.8「日志约定」。
- 表数据页只是带分页上下文的 SQL 标签：双击表生成 `SELECT * ... LIMIT/OFFSET`，每页 50/200/500，
  可下拉或点击列头排序（`ORDER BY`），过滤生成参数化 `LIKE ? ESCAPE '!'`；分页/排序/过滤 SQL 用
  `buildTablePageQuery`（`shared/dialect/identifiers.ts`），不要手写方言分支，也不要把过滤值拼进 SQL。
  表数据页**不渲染 SQL 编辑器**（`Workspace` 对 `activeTab.table` 隐藏 editor-pane），打开即看数据网格；
  刷新用 table-pager 的「刷新」按钮重新执行带参数的 `tab.sql`。生成的 SQL 挂在
  `.table-pager[data-table-sql]` 上供 E2E/排查，不要再通过 `.cm-content` 断言表页 SQL。
  表数据标签不显示数据库下拉，而是绑定打开时的 `table.database`；`runQuery` 因 `sessions` 快照过期
  重新 `openTabSession` 时必须带上 `tab.table.database`（或 `currentDatabaseByTab`），
  否则 MSSQL 会退回连接默认库，跨库表数据页报 `Invalid object name`。
- 表数据编辑走 `table:apply`：渲染层先改本地行，提交时由主进程 `applyTableEdits` 在一个事务内
  执行；DML 必须用 `shared/dialect/dml.ts` 生成参数化语句，列名先在 `schema:table` 元数据白名单里
  校验，不要在渲染层或主进程手拼字面量。UPDATE 必须带被修改列的原始值做乐观锁；UPDATE/DELETE
  影响 0 行按冲突整体回滚。主键与生成列只读；无主键表默认只读，只有显式开启
  `allowNoPrimaryKeyInsert` 时才允许 INSERT（主进程仍会校验 edit 全为 insert）。
  改动后跑 `npm run test:dml`。
- Excel/TSV 粘贴由 `ResultGrid` 在 `.workspace` 的 **捕获阶段**监听原生 `paste`，再交给
  `App.pasteTableCells`；不要依赖 RevoGrid 的 `beforepasteapply`/clipboard 组件——空表或
  翻页/排序后没有内部焦点时 overlay 会卸载，事件根本不会触发。编辑器/输入框保留浏览器原生粘贴，
  其余区域 `preventDefault` + `stopPropagation` 后由上层处理；超出当前行时追加待提交新增行，
  不能依赖 RevoGrid 直接改内部 source（那部分不会进入待提交状态/撤销栈）。
  粘贴解析与类型校验在 `src/shared/table-paste.ts`，改动后跑 `npm run test:table-paste`。
  表数据页打开后会自动聚焦网格宿主（延迟聚焦 + 首次 pointerdown 取消），避免焦点停在对象树。
  粘贴监听挂在 `.workspace` 上，所以焦点在标签栏/工具栏按钮时也能处理；焦点在对象树（workspace 外）
  时不会冒泡到监听器。未点选单元格（或数据刷新后没有内部焦点）时粘贴按行尾追加，
  用户点选/方向键移动后按当前单元格改写；工具栏「从 Excel 粘贴」始终追加到行尾。
  不能吞掉输入框/单元格编辑器/SQL 编辑器的原生粘贴。
- 结果网格默认不固定列（`emptyLayout().pinned = 0`）。RevoGrid 的固定列是独立视口，
  鼠标拖选无法跨越 `colPinStart` / `rgCol` 边界；`getFocused()` / `getSelectedRange()` / `setrange`
  的 x 是**视口内坐标**，有固定列时必须用 `viewportOffset(colType) + 可见列下标` 换算，
  粘贴起点、F2、复制/导出都走换算后的全局列。拖选范围监听 `setrange`——`beforerange`
  只在自动填充路径发出，鼠标拖选收不到；网格右键菜单必须先 `stopPropagation`，
  否则会被菜单挂载的 `window` contextmenu 监听立即关闭；右键落在已选区域内时保留多格选区。
  空结果时组件只渲染占位、没有 `revo-grid`，绑定网格 DOM 监听器的 effect 要有 `columns` 依赖。
- 列宽自适应按 Excel 习惯：双击列头右边界（RevoGrid 的 `.resizable-r`，事件 `headerdblclick`）
  按列头与当前数据内容测量宽度，查询结果和表数据页都生效；测量在 `ResultGrid`
  里用 canvas + 已渲染数据单元格的字体/内边距，不要启用 RevoGrid 内置 `autoSizeColumn`——
  它按字符数估算，且 `setCustomSizes` 不触发 `aftercolumnresize`，不会写回本地布局记忆。
  列头测量要按 `text-transform` 处理大小写，并按悬停时筛选按钮展开的 24px 让位预留
  （`.header-content` 的 `margin-right: 24px`），否则列名在悬停时仍会被省略；列头内边距要取
  `.header-content` 而不是 `.rgHeaderCell`（浅色/material 主题的 `0 15px` 内边距在内容元素上）；
  列头点击处理要忽略 `.resizable` 手柄，避免双击自适应被当成排序/选列。
- 普通查询结果取消 RevoGrid 本地排序：单击列头选中整列（`selectColumn` → `setCellsFocus` 覆盖全部行，
  同步 `selectedRange`），右键「复制区域（TSV）」/「导出选中区域…」即可复制或导出整列；
  表数据页仍由 `onHeaderClick` 触发服务端 `ORDER BY`、支持 Shift 多列排序。`Workspace` 只在
  `activeTab.table` 时传 `onHeaderClick`，不要在查询结果里传一个空实现——那会把列头点击吞掉。
  网格右键菜单按 `event.target` 的 `data-rgrow`/`data-rgcol` + 视口 `col-type` 定位单元格，
  不要只依赖 React `focusedCell`（列头选列后网格内部焦点为空，菜单会打不开）。
- 结果工具栏只放标题和状态提示（行数/耗时、脚本进度），不要再加「查看单元格 / 复制单元格 /
  复制列名 / 导出」这类操作按钮；复制/查看/导出统一走网格右键菜单
  （`复制区域（TSV）` / `复制单元格` / `查看单元格…` / `导出选中区域…`）。
  「复制列名」入口已按用户要求移除，不要重新引入。
  右键只负责打开菜单：在 revo-grid 宿主捕获阶段拦掉 `button === 2` 的 `mousedown`
  （`stopPropagation`），否则 RevoGrid 会把右键当成一次 focus，把拖选/整列高亮收缩成单格；
  菜单目标单元格按 `event.target` 计算，不依赖这次 focus。
  只读结果（`editable === false`）里超过 120 字符的字符串单元格双击直接打开
  `CellViewerDialog`，与右键「查看单元格…」同一入口；`cellProperties` 会加
  `grid-cell-long` 光标并在 title 末尾提示「双击查看完整内容」。这是对网格裁切长文本
  （例如手动 `EXPLAIN FORMAT=JSON` 的 JSON）的补偿，不要再往结果工具栏加按钮。
- 生产连接（`env === 'prod'`）执行 `DROP` / `TRUNCATE` / 无顶层 `WHERE` 的 `UPDATE`、`DELETE` 前必须经过
  `src/shared/dialect/safety.ts` 的检查与确认弹窗；改动检查逻辑后跑 `npm run test:safety`。
  该检查在渲染层执行，属于防误操作，不是权限边界；不要把它描述成数据库级保护。
- 连接配置持久化在主进程元数据库 `<userData>/dbcraft-meta.db`（`src/main/storage/metadata.ts`）。
  密码经 `safeStorage` 加密后存 BLOB，只在主进程 `openSessionById` 内解密，**不回传渲染层**；
  渲染层持有连接 id 与不含密码的配置。不要新增明文密码落盘路径，也不要把密码写进日志。
- SQLite 打开遇到锁/权限错误会回退 `readonly`，会话标记 `isReadOnly`；UI 只把它当提示并禁用建表，
  不要宣称这是写保护（数据库仍会拒绝写入并返回原生错误）。
- 开发/测试启动（`e2e:sqlite`、`smoke`）通过 `--user-data-dir` 指向临时目录，不要污染真实 `%APPDATA%`。
- UI DDL 的删除列/表/视图/存储过程/触发器不再要求输入对象名（W-20261207-06），但必须保留危险确认弹窗、
  生成 SQL 预览和不可撤销提示（`TableActionDialog` 主按钮「确认删除」、`TableDesignTab` 删除列警告）；
  重命名/加列/删列/索引先生成 SQL 预览，再走 `ddl:execute`，不要直接执行未经预览的语句。
  `prd/PRD.md` 仍写着「输入对象名确认」，属文档偏差，不要据此把输入框加回来。
- 查询历史由主进程在 `executeQuery` 内写入元数据库（内存队列 + 定时落库，关闭元数据库前 flush；
  SQL 文本本地明文保存，符合 PRD；但日志仍不得记录 SQL 文本）。关闭标签经 `history:record`
  以 `status=saved` / `source=closed-tab` 写入：同连接同 SQL 已有记录时覆盖最近一条（只刷新来源与时间，
  保留原执行状态/耗时/行数），没有匹配记录时才新增，避免同一 SQL 出现「执行 + 关闭」两条。
  去重/淘汰/搜索/脱敏在 `storage/history-store.ts`，改动后跑 `npm run test:history`。

## 构建 / 测试细节

- 没有 CI、lint；现有门槛是 `typecheck` + `test:safety` + `test:groups` + `test:ddl` + `test:dml` + `test:export` + `test:history` + `test:errors` + `test:connection-export` + `test:timeouts` + `test:pagination` + `test:settings` + `test:snippets` + `test:sql-highlight` + `test:sql-format` + `test:sql-completion` + `test:completion-core` + `typecheck:completion` + `test:metadata` + `test:sql-brackets` + `test:sql-mask` + `test:sql-script` + `test:xlsx` + `test:sqlite-rebuild` + `test:checks` + `test:mssql` + `test:table-paste` + `test:table-extras` + `test:object-search` + `test:sql-definition` + `test:explain-plan` + `test:database-export` + `build` + `e2e:sqlite`。
- 纯逻辑模块（`shared/dialect/safety.ts`、`shared/dialect/ddl.ts`、`shared/table-paste.ts`、`renderer/src/utils/groups.ts`）
  由 Node 类型剥离直接跑测试；这些模块内部 import 其他 `.ts` 文件时要写显式 `.ts` 后缀
  （`tsconfig.json` 已开启 `allowImportingTsExtensions`）。
- SQLite 查询在 `src/main/workers/sqlite-worker.ts`，它是 main 的第二个 Rollup input。
  改 worker 后必须跑 `npm run e2e:sqlite`。
- `better-sqlite3` 13 是 N-API 预编译，Electron 45 可直接加载，不要加 `@electron/rebuild`。
- `asarUnpack: out/main/**` 是为了让 worker 及其共享 chunk 一起解包；不要只解包 `sqlite-worker.js`。
- electron-builder 只把 `dependencies` 复制进 asar。渲染层依赖（React / CodeMirror / RevoGrid /
  `node-sql-parser` / `sql-formatter`）已由 Vite 打进 `out/renderer`，只被 `scripts/` 使用的 `mssql`
  也是联调工具，它们必须留在 `devDependencies`，不要移回 `dependencies`（会把整包再复制一份，
  `node-sql-parser` 单包就 89MB）；主进程运行时依赖只有 `better-sqlite3`/`mariadb`/`mysql2`/`tedious`/`zod`。
  `portable` target 每次启动都会把整个 `win-unpacked` 自解压到 `%TEMP%`，启动慢是预期行为；
  日常使用用 NSIS 安装版或解压一次的目录，不要把 portable 的耗时当主进程性能问题排查。
- MySQL / MariaDB 手工验证可启动便携实例：

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File spikes/mysql-auth/scripts/setup.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File spikes/mysql-auth/scripts/teardown.ps1
  ```

  端口 `3307` / `3308`；凭据见 `spikes/mysql-auth/README.md`（root 空密码；ed_user / Spike!Pass123）。
- `spikes/` 是参考原型，不要 import 到 `src/`。

## 文档记录（强制）

- **每次改动都必须记录**：代码、脚本、配置、文档。改完在 `prd/PROJECT_MASTER.md` §6「变更记录」末尾追加一条
  （编号 `W-YYYYMMDD-NN`），写清诉求、变更、涉及文件、验证结果、遗留/风险；不要改写历史条目。
- UI 改动同时维护 `prd/PROJECT_MASTER.md` §5 的勾选状态；没在真实 Electron 里点过只能标“进行中/未真机验收”，
  不能写“已完成”。
- 状态变化同步 `prd/PROJECT_MASTER.md` §3；需求取舍不擅自改 `prd/PRD.md`，偏差写进状态文档和变更记录。
- 文档索引在 `README.md`「文档」一节；项目主文档为 `prd/PROJECT_MASTER.md`。

## 环境坑

- Windows PowerShell 5.1 会把 UTF-8 无 BOM 的 `.ps1` 按 ANSI 解码；中文注释可能吞掉换行并导致语法错误。
  `.ps1` 保持 ASCII，或写成 UTF-8 BOM。
- GitHub 访问不稳定，git 配置了 github 专用代理。push 报 TLS / handshake 错误时依次尝试：

  ```powershell
  git -c "http.https://github.com.proxy=" push origin main
  git -c http.sslBackend=openssl push origin main
  ```

- `prd/PRD.md` / `prd/TECH_DESIGN.md` 可能滞后；以 `package.json`、`scripts/` 和源码为准。
