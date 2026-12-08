# DBCraft — 数据库对象搜索设计（MOD-09）

| 项目 | 内容 |
|---|---|
| 文档状态 | 已实现主路径（W-20261207-08）；MariaDB/Percona 与 UI 人工验收待补 |
| 关联需求 | 「对数据库中的自定义存储过程、自定义函数、视图等对象进行搜索」 |
| 建议优先级 | P0，作为 v1.0 增补模块；评审通过后再同步 `PRD.md` §0.2 / §2.4 |
| 目标读者 | 产品、研发、测试 |
| 创建日期 | 2026-12-07 |
| 代码基线 | `9c6d050` |
| 前置阅读 | `prd/PRD.md` §3.2 / §3.3、`prd/PROJECT_MASTER.md` §2（会话模型）、`src/shared/ipc-contract.ts`、`src/main/services/DatabaseSession.ts` |

> 本文是独立设计稿，不直接改写 `prd/PRD.md`。主路径已按 W-20261207-08 实现，并补充了 `FEATURE_MATRIX.md` MOD-09 行与 `PROJECT_MASTER.md` §6 记录；是否把 MOD-09 正式并入 PRD v1.0 P0 仍待评审。

---

## 0. 一句话方案

> 实现状态（2026-12-07）：搜索页签、名称/定义搜索、跨库、预览、打开定义、复制 DDL、生成调用、查看数据、进度/取消/失败降级已落地；SQLite E2E、MySQL 8.0.44 与 MSSQL 2016 SP2 真实实例 SQL 验证通过。搜索页签已改为独立会话（W-20261207-12），不再复用对象树 browse 会话。MariaDB/Percona 真实实例、MySQL/MSSQL UI 人工验收与大实例性能仍待补。

在**当前连接**内新增一个独立的「对象搜索」页签：按**对象名称**或**定义文本**搜索存储过程、函数、视图、触发器、表，默认只搜当前库，可切换所有可见库；结果按类型分组，选中后预览定义，并可**在编辑器中打开、复制 DDL、生成调用 SQL、查看表/视图数据**。

搜索只读元数据，不执行用户 SQL、不写查询历史、不记录关键字或定义；搜索页签拥有自己的会话（`sessionId` 就是标签 id），不复用对象树的 `browse-<connectionId>` 会话，也不阻塞正在执行 SQL 的标签。

---

## 1. 背景与目标

### 1.1 用户问题

开发人员排查逻辑时，经常需要回答：

- 这个存储过程/函数在哪个库里？定义是什么？
- 某个表、字段被哪些视图、存储过程、函数、触发器引用？
- 某个业务规则写在哪个视图或过程中？
- 当前库之外的其他库里，有没有同名或相关对象？

现有左侧对象树搜索只做**已加载对象的名称过滤**，存在三个限制：

1. 不搜索定义文本，无法按表名/字段名/业务关键字定位逻辑；
2. 函数在对象树中不展示（MSSQL `SchemaObject.type='function'` 已存在但对象树未渲染；MySQL 系 `schema()` 也尚未返回函数）；
3. 跨库搜索需要先按需加载所有数据库的对象，数据量大时慢且不完整。

### 1.2 设计原则

| 原则 | 说明 |
|---|---|
| **只读元数据** | 只查数据字典（`sys.*` / `information_schema` / `sqlite_master`），不查表数据，不执行用户 SQL，不改库、不加锁、不写历史。 |
| **先定位，后编辑** | 搜索结果只负责找到对象；修改仍回到编辑器（打开定义、复制 DDL、生成调用 SQL），不新增对象管理向导。 |
| **方言封装在主进程** | 搜索 SQL 由 `DatabaseSession.searchObjects()` 的方言实现生成；渲染层不拼方言 SQL，也不解析数据库元数据。 |
| **不依赖对象树缓存** | 直接查数据库，结果完整；对象树缓存可能只加载了部分库或已过期，不能作为搜索数据源。 |
| **独立搜索会话** | 搜索页签使用自己的会话（`sessionId` 就是标签 id），不复用 `browse-<connectionId>`，也不占用正在执行 SQL 的标签会话；关闭页签即关闭该连接。 |
| **默认收敛** | 默认当前库、默认代码对象（存储过程/函数/视图/触发器）、默认不包含系统对象；避免大实例上第一次搜索就扫全库。 |
| **不制造假结果** | 定义读不到就明确标记「无权限或已加密」，不显示空定义、不伪造 DDL；单库失败返回部分结果并列出失败原因。 |

### 1.3 与对象树搜索的分工

| 能力 | 左侧对象树搜索（现有） | 对象搜索（本设计） |
|---|---|---|
| 数据源 | 已加载的 `SchemaObject[]` 缓存 | 数据库数据字典实时查询 |
| 匹配范围 | 对象名称 | 对象名称 + 定义文本 |
| 对象类型 | 已加载的表/视图/存储过程（+ Agent 作业） | 存储过程/函数/视图/触发器/表 |
| 跨库 | 搜索时按需加载所有库 | 显式选择「当前库 / 所有可见库」 |
| 结果形态 | 过滤树节点 | 独立结果列表 + 定义预览 + 操作 |
| 用途 | 快速在树中定位 | 查逻辑、查引用、看定义 |

对象树搜索保留不变；在对象树搜索框按 `Enter` 可直接带着当前关键字打开对象搜索页签，作为两个入口的衔接。

---

## 2. 范围

### 2.1 v1 范围（本设计）

- 当前连接内搜索，**不跨保存连接**。
- 范围：当前库（默认）／所有可见库（上限 100 个库）。
- 对象类型：存储过程、函数、视图、触发器、表；按方言能力启用。
- 匹配：对象名称、定义文本（存储过程/函数/视图/触发器）；表只按名称匹配。
- 结果：分组列表、匹配片段、定义预览、打开编辑器、复制 DDL、生成调用 SQL、查看数据。
- 表类型只提供「查看数据 / 复制限定名」，不加载表 DDL 预览（表 DDL 继续走对象树/编辑器，避免为表再扩展整套跨库元数据查询）。
- 方言：SQLite、MySQL、Percona、MariaDB、MSSQL。
- 取消、进度、单库失败降级、结果上限与「加载更多」。

### 2.2 非目标（v1 不做）

- 不搜索表数据行、不搜索 `INFORMATION_SCHEMA`/系统表的数据。
- 不搜索数据库内置函数（SQLite 内置函数、MySQL 内置函数、MSSQL 系统函数均不在库内定义中）。
- 不支持正则、通配符、多词布尔（AND/OR/NOT）、大小写开关。
- 不跨保存连接、不跨服务器搜索。
- 不搜索索引、约束、序列、同义词、事件、Agent 作业。
- 不提供搜索结果导出、保存搜索、最近搜索历史、在对象树中定位（均为 v1.x）。
- 不新增运行时依赖，不引入全文索引或本地对象缓存库。
- 不改变对象树对函数的展示策略；函数只在搜索结果中出现，对象树展示函数另行评估。

### 2.3 v1.x 候选

- 跨连接/跨服务器搜索；
- 正则与多词布尔；
- 最近搜索（仅本地）、保存搜索；
- 结果导出 CSV/JSON；
- 在对象树中定位、按修改时间过滤；
- DDL 触发器/服务器级触发器、序列、同义词；
- 搜索结果与对象树联动高亮。

---

## 3. 产品形态与入口

### 3.1 入口

| 入口 | 行为 |
|---|---|
| 顶部工具栏「搜索」按钮 | 为当前活动连接打开/聚焦对象搜索页签；无活动连接时提示先选择连接。 |
| 快捷键 `Ctrl/Cmd + Shift + F` | 同上；在任意焦点区域生效（输入框内也不拦截文本编辑以外的行为）。 |
| 左侧对象树搜索框按 `Enter` | 携带当前关键字，为该连接打开对象搜索页签。 |
| 对象树数据库/文件夹右键「在数据库中搜索…」 | 预填范围（当前库/该库）与类型（存储过程/视图等），打开搜索页签。 |
| 已有搜索页签 | 同一连接只保留一个搜索页签；再次打开时聚焦并带入新关键字，不新开重复页签。 |

> **快捷键冲突（必须先处理）**：当前代码默认把 `Ctrl+Shift+F` 绑定为「格式化」（`src/shared/settings.ts`），而 `PRD.md` §3.2 已把 `Ctrl+Shift+F` 保留给全局搜索、格式化默认是 `Shift+Alt+F`。本设计采用 PRD 口径：
> - 新增 `ShortcutAction = 'objectSearch'`，默认 `Ctrl+Shift+F`；
> - `format` 默认改为 `Shift+Alt+F`；
> - 对已保存的旧设置做一次迁移：`shortcuts.format === 'Ctrl+Shift+F'` 且未显式配置 `objectSearch` 时，把 `format` 迁移为 `Shift+Alt+F`；
> - 设置面板增加「对象搜索」项，继续走现有冲突检测。

### 3.2 页签布局

```
┌────────────────────────────────────────────────────────────────────────────┐
│ 对象搜索   连接：<连接名>   范围：[当前库 ▾]   类型：[✓过程][✓函数][✓视图]… │
│ [ 输入对象名、表名、字段名或 SQL 片段…                         ] [搜索]     │
│ 匹配：[名称+定义 ▾]   [ ] 包含系统对象        已扫描 3/8 个库 · 0.42s       │
├──────────────────────────────────┬─────────────────────────────────────────┤
│ 结果 128 条（显示前 200）         │ 定义预览                                │
│ ▾ 存储过程 52                     │ dbo.usp_GetOrder                        │
│   dbo.usp_GetOrder      名称     │ ┌─────────────────────────────────────┐ │
│   …WHERE o.CustomerId = @id…      │ │ CREATE PROCEDURE [dbo].[usp_Get...] │ │
│   dbo.usp_Sync            定义   │ │ ...                                 │ │
│ ▾ 函数 18                         │ │ WHERE o.CustomerId = @id            │ │
│ ▾ 视图 31                         │ │ ...                                 │ │
│ ▾ 触发器 27                       │ └─────────────────────────────────────┘ │
│                                   │ [在编辑器中打开] [复制 DDL] [查看数据]  │
│ 达到上限，[加载更多]              │ [生成调用 SQL] [复制限定名]             │
└──────────────────────────────────┴─────────────────────────────────────────┘
```

- 左侧结果列表与右侧预览分栏；窄窗口（< 900px）时上下排列，预览在下方。
- 搜索页签不渲染 SQL 编辑器、不渲染结果网格；`Workspace` 增加 `kind === 'object-search'` 分支。
- 页签标题：有关键字时为 `搜索 · <关键字>`（截断 40 字符），无关键字时为 `对象搜索`。
- 搜索页签不进入崩溃恢复草稿（与 Agent 详情、表设计页签一致）；重启后需要重新打开。
- 关闭页签时取消正在执行的搜索，并关闭搜索页签自己的会话；对象树会话不受影响。

### 3.3 搜索页签生命周期

1. 打开时解析当前连接，创建/复用搜索页签自己的会话（`sessionId` 就是标签 id），不读取 `browseSessionId(connectionId)`。
2. 会话不存在时调用 `openTabSession(tab, connectionId)`（或 `ensureTabSession`）；连接期间页面显示连接状态。
3. 会话失败时，不显示假空态；显示原生错误 +「重新连接」按钮，重连只重建搜索页签自己的会话。
4. 搜索页签保存自己的表单状态（关键字、范围、类型、匹配方式、是否含系统对象）；不写入崩溃恢复草稿。
5. 搜索结果、选中项、进度和预览缓存提升到 App 的按标签运行时状态（类似现有 `runs`），切换标签再回来不丢失；关闭标签时清理。
6. 连接被删除时，页签保留并标记「连接已删除」，结果与预览仍可查看（来自内存），但搜索/重新搜索/打开编辑器禁用。

---

## 4. 搜索条件

| 字段 | 默认值 | 规则 |
|---|---|---|
| 关键字 | 空 | 必填；去首尾空白后长度 2–200；按**字面子串**匹配，`%`、`_`、`[`、`'` 等不解释为通配符或语法。 |
| 范围 | 单个数据库 | 两个选项：`current-database`（单个数据库，可在下方数据库下拉中选择任意可见库，默认搜索页签会话当前库）/ `all-databases`（所有可见库）。选择单个库时请求带 `currentDatabase`，主进程只扫描该库；不要求会话执行 `USE`。 |
| 对象类型 | 代码对象 | 存储过程、函数、视图、触发器默认勾选；表默认不勾选（表名已有对象树搜索，避免结果被表淹没）。用户可手动勾选表。类型选择按连接记住。 |
| 匹配方式 | 名称+定义 | `name` / `name-and-definition`；表的定义匹配不适用，始终只按名称。 |
| 忽略大小写 | 是 | 默认开启；关闭后名称和定义都按大小写精确比较（MSSQL `BIN2`、MySQL `BINARY`、SQLite 默认 `BINARY`），客户端排序/排名同步按原始大小写。 |
| 包含系统对象 | 否 | 关闭时跳过系统库/系统对象；打开时才进入 `master/msdb/model/tempdb`、`mysql/performance_schema/sys/information_schema`、`sqlite_%` 等。 |
| 结果上限 | 200 | 可选 100/200/500/1000；默认 200。 |

补充规则：

- **不自动搜索**：输入不触发查询；`Enter`、点击「搜索」或 `Ctrl/Cmd+Enter` 才执行。避免定义搜索在每次按键时扫库。
- **IME 保护**：输入法组合输入中（`event.isComposing`）不触发搜索。
- **最小长度**：少于 2 个非空白字符时按钮禁用，提示「至少输入 2 个字符」。
- **类型为空**：至少选择一种当前方言支持的类型，否则不发起搜索。
- **方言不支持的类型**：SQLite 隐藏存储过程/函数；表/视图/触发器可用。切换连接后按新方言重置不可用类型。
- **大小写**：不做 UI 开关；匹配行为遵循数据库/方言的排序规则（见 §7.5）。同一关键字在大小写敏感与不敏感库上结果可能不同，这是预期行为。
- **空白**：关键字内部空格保留为字面量；首尾空白去除；不拆分多词。
- **持久化**：范围/类型/匹配方式/系统对象开关按 `connectionId` 存 `localStorage`（`dbcraft.objectSearch.prefs.v1`）；**关键字不持久化**，避免把可能敏感的 SQL 片段长期留在本地。

---

## 5. 结果列表

### 5.1 分组与排序

结果按对象类型分组，组顺序固定：

1. 存储过程（`procedure`）
2. 函数（`function`）
3. 视图（`view`）
4. 触发器（`trigger`）
5. 表（`table`）

组内排序（从高到低）：

1. 名称精确匹配（忽略大小写）
2. 名称前缀匹配
3. 名称包含匹配
4. 仅定义包含匹配
5. 同分时：数据库名 → schema 名 → 对象名（`localeCompare`）

一个对象同时命中名称和定义时只出现一次，显示「名称 + 定义」两个标记；排序按名称命中优先。

> SQL 层用 `ORDER BY name_matched DESC, type, schema, name` 做初步收敛；主进程合并所有库后，用共享纯函数重新排序并截断，保证跨库结果顺序稳定。

### 5.2 结果行

每行展示：

- 类型图标 + 类型名（存储过程/函数/视图/触发器/表）；
- 对象名：MSSQL 为 `schema.name`；MySQL 系为 `name`，库名单独显示；SQLite 为 `name`，附加库时显示 `库.name`；
- 数据库徽标（跨库搜索时显示）；
- 匹配标记：`名称` / `定义`（同时命中显示两个）；
- 定义命中时显示单行片段（最多 240 字符，折叠换行与连续空白，前后加省略号）；
- 触发器显示 `ON <父表>`（可取到时）；
- 定义不可读时显示 `无定义权限` 或 `无 SQL 定义` 标签；
- 系统对象（包含系统对象时）显示 `系统` 标签。

片段中的关键字用 `<mark>` 高亮；若因数据库排序规则导致应用层找不到精确位置，则不高亮，但仍显示片段。

选中项与预览缓存的键统一为 `database + '\0' + type + '\0' + qualifiedName`，避免不同库同名对象互相覆盖。

### 5.3 结果上限与「加载更多」

- 默认总上限 200；可选 100/200/500/1000。这与「查询结果不设行数上限」不冲突：对象搜索是元数据检索，需要上限和「加载更多」控制扫描/内存成本。
- 单库查询也使用同一上限（每库最多返回 `limit` 条），保证不会因某个大库把内存撑爆。
- 任一库或全局结果被截断时，`truncated = true`，页脚提示：
  > 「结果达到上限 200 条；请补充关键字、缩小范围或减少对象类型。[加载更多]」
- 「加载更多」把上限 +200（最多 1000）并重新执行搜索；保留当前选中对象（若仍存在）。
- 跨库搜索的库数量上限 100：超过时按「当前库优先，其余按名称排序」取前 100，结果中返回 `skippedDatabases`，页脚提示「已跳过 N 个数据库」。

### 5.4 状态与错误

| 状态 | 展示 |
|---|---|
| 未输入 | 显示使用提示与示例（如 `CustomerId`、`usp_`、`CREATE VIEW`）。 |
| 搜索中 | 显示进度「已扫描 3/8 个库」、已用时、允许「停止」；搜索按钮禁用。 |
| 有结果 | 分组列表；页脚显示总数/耗时/扫描库数；有失败库时显示可展开的「N 个数据库搜索失败」。 |
| 无结果 | 「未找到匹配对象」+ 建议：切换「所有库」、勾选「包含系统对象」、改用「仅名称」、缩短关键字。 |
| 会话未连接 | 显示「对象树会话未连接」+「重新连接」；不显示空结果。 |
| 全部失败 | 显示原生错误 + 提示；不显示「0 条结果」。 |
| 部分失败 | 保留成功库的结果；失败库逐条列出数据库名、原生错误码/消息、通用提示。 |
| 取消 | 保留已返回的部分结果，标记「已取消（扫描了 N/M 个库）」。 |

### 5.5 键盘与无障碍

- `↑` / `↓`：在结果行之间移动；`Home` / `End` 到首/尾。
- `Enter`：打开当前对象的定义（表则查看数据）。
- `Ctrl/Cmd + Enter`：表/视图查看数据；存储过程/函数生成调用 SQL。
- `Esc`：焦点回到关键字输入框。
- 结果列表使用 `role="listbox"` / `role="option"` 或等价的可访问语义，`aria-selected` 标记当前项；搜索表单的输入框、下拉、复选框均有 label。
- 高亮颜色在深浅主题下都满足对比度要求；`mark` 不改变文字大小。

---

## 6. 定义预览与操作

### 6.1 预览

- 选中结果后按需加载完整定义；加载期间显示骨架/「正在读取定义…」。
- 预览只读，不做编辑器实例：用现有 `utils/sql-highlight.ts` 的 `tokenizeSql` 渲染带语法色的 `<pre>`，再叠加关键字 `<mark>`。这样避免为每次选择创建一个 CodeMirror 实例。
- 保留原始换行与缩进；预览头部显示对象类型、库、schema、父表（触发器）、匹配数量。
- 表结果不加载定义预览：预览区显示「表没有 SQL 定义；可查看数据或在对象树/编辑器中查看表结构」，并突出「查看数据」入口。
- 预览最多显示 200 KB；超过时截断并提示「定义较长，已截断预览；在编辑器中打开可查看完整内容」。完整定义仍在内存缓存中，复制/打开使用完整文本。
- 预览请求带序号/取消标记：快速切换选中项时，旧请求的结果不能覆盖新选中项。
- 定义按「连接 + 库 + 类型 + 限定名」在搜索页签内缓存；点击「刷新」或重新搜索时清空。缓存只保留最近 20 个对象或当前选中项，避免用户连续点开大量长定义后内存持续增长。

### 6.2 操作

| 操作 | 适用类型 | 行为 |
|---|---|---|
| **在编辑器中打开** | 存储过程、函数、视图、触发器（有定义时） | 通过 `ddl:get` 取定义，创建新的 SQL 标签并带出完整定义；**不自动执行**，不改写搜索页签。 |
| **复制 DDL** | 有定义的存储过程/函数/视图/触发器 | 复制当前完整定义/`SHOW CREATE` 结果到剪贴板。 |
| **生成调用 SQL** | 存储过程、函数 | 存储过程：MSSQL `EXEC [schema].[name];`，MySQL 系 `CALL \`db\`.\`name\`();`；函数：MSSQL `SELECT [schema].[name]();`，MySQL 系 `SELECT \`db\`.\`name\`();`。打开新查询标签，不自动执行。 |
| **查看数据** | 表、视图 | 打开表数据页签，绑定结果所属数据库（`table.database`），走现有分页/排序/过滤链路。 |
| **复制限定名** | 全部 | 复制显示用的限定名（MSSQL `schema.name`；MySQL 系 `db.name`；SQLite 附加库 `db.name`，`main` 省略库名）。 |
| **在对象树中定位** | v1.x | 预留，不在 v1 实现。 |

规则：

- 所有「打开/生成」操作都只创建草稿标签，**不自动执行**；SQL 文本进入现有草稿保存机制，但不写查询历史（未执行）。
- 「在编辑器中打开」使用新标签 + 新 session（符合「一个 SQL 标签 = 一个物理连接」）；不复用 browse 会话执行用户 SQL。
- 表结果默认只按名称匹配；操作只提供「查看数据 / 复制限定名」，不加载表 DDL 预览，避免跨库表 DDL 需要额外扩展 `getTableDetail` 等元数据路径。
- 扩展存储过程/CLR 对象：可以复制名称、生成调用 SQL，但「打开定义/复制 DDL」禁用，并提示「没有 SQL 定义」。
- `definitionUnavailable` 只用于列表提示，不绝对禁用动作：MySQL 的 `information_schema` 定义可能为 `NULL`，但 `SHOW CREATE` 仍可能成功；点击预览/打开时以 `ddl:get` 的实际结果为准。只有明确无 SQL 定义的 CLR/扩展对象才直接禁用。

### 6.3 定义不可读

| 标记 | 含义 | UI 文案 |
|---|---|---|
| `unavailable` | 对象本应有定义，但当前账号读不到，或对象已加密 | 「无法读取定义：当前账号可能缺少定义查看权限（MSSQL 需要 `VIEW DEFINITION`；MySQL 需要对应例程/视图权限），或对象使用 `WITH ENCRYPTION` 加密。」 |
| `no-definition` | CLR、扩展存储过程、无 SQL 定义的对象 | 「该对象没有 SQL 定义（CLR/扩展存储过程）。」 |

- 名称搜索结果仍保留；定义搜索不会命中这些对象。
- 不通过猜测权限或查询系统角色来自定义权限判断；原样展示数据库错误，再附一句通用提示。

### 6.4 触发器父表

- MySQL：`information_schema.TRIGGERS.EVENT_OBJECT_TABLE`。
- MSSQL：`sys.all_objects.parent_object_id` 关联 `sys.objects`；DDL 触发器可能没有父表，父表为空。
- SQLite：`sqlite_master.tbl_name`。
- 结果行和预览头部显示 `ON <父表>`；没有父表时不显示。

---

## 7. 方言支持

### 7.1 支持矩阵

| 对象类型 | SQLite | MySQL / Percona / MariaDB | MSSQL |
|---|---|---|---|
| 表 | `sqlite_master.type='table'` | `information_schema.TABLES`（`BASE TABLE`） | `sys.all_objects.type='U'` |
| 视图 | `sqlite_master.type='view'` | `information_schema.TABLES`（`VIEW`） | `sys.all_objects.type='V'` |
| 存储过程 | 不支持（隐藏） | `information_schema.ROUTINES`（`PROCEDURE`） | `P` / `PC`（`PC` 为 CLR，无 SQL 定义） |
| 函数 | 不支持（隐藏） | `information_schema.ROUTINES`（`FUNCTION`） | `FN`（标量）、`IF`（内联表值）、`TF`（多语句表值）；`FS`/`FT`/`AF` 为 CLR，无 SQL 定义 |
| 触发器 | `sqlite_master.type='trigger'` | `information_schema.TRIGGERS` | `TR`（DML 触发器）；DDL/服务器级触发器 v1.x |
| 定义来源 | `sqlite_master.sql` | `ROUTINES.ROUTINE_DEFINITION` / `TABLES.VIEW_DEFINITION` / `TRIGGERS.ACTION_STATEMENT` | `sys.sql_modules.definition` |
| 跨库 | `PRAGMA database_list` 的附加库（跳过 `temp`） | `TABLE_SCHEMA` / `ROUTINE_SCHEMA` / `TRIGGER_SCHEMA` | `[db].sys.*` 三段名 |
| 系统对象过滤 | `name NOT LIKE 'sqlite_%'` | 系统库排除（默认） | `is_ms_shipped = 0`，排除 `sys` / `INFORMATION_SCHEMA` schema |

> Percona 与 MySQL 共用代码路径；MariaDB 共用 `services/mysql/object-search.ts`。需要分别用真实实例回归，不能因为代码路径相同就宣称已验证。

### 7.2 MSSQL

- 数据源：`sys.all_objects` + `sys.schemas` + `sys.sql_modules`；`sys.all_objects` 能包含 `sys` schema 下的系统对象，但搜索默认用 `is_ms_shipped = 0` 和 schema 过滤排除它们。
- 对象类型映射：`U`→表，`V`→视图，`P`/`PC`→存储过程，`FN`/`IF`/`TF`→函数，`FS`/`FT`/`AF`→函数（CLR，无 SQL 定义），`TR`→触发器（v1 仅 DML）。
- 跨库：为每个数据库生成一条查询，使用 `[db].sys.all_objects`、`[db].sys.sql_modules`；查询结果不依赖 `USE`，不改变对象树会话当前库。
- 匹配：使用 `CHARINDEX(@query, name/definition)`，不解释通配符；大小写/重音遵循列的排序规则。
- 定义：`sys.sql_modules.definition` 为 `NULL` 时标记 `unavailable`（无 `VIEW DEFINITION` 权限或加密），不做“加密/权限”二选一猜测。
- 扩展存储过程 `X`：名称搜索可命中，标记 `no-definition`；默认 `is_ms_shipped=0` 时通常只剩用户创建的扩展过程。
- DDL 触发器：不做专门区分；`parentTable` 为空即可。服务器级触发器（`sys.server_triggers`）不在 v1 范围。

### 7.3 MySQL / Percona / MariaDB

- 库列表来自 `SHOW DATABASES`（现有 `databases()`）；默认排除 `information_schema`、`mysql`、`performance_schema`、`sys`。
- 每个库按选中的类型分别查询：
  - 表/视图：`information_schema.TABLES`，`TABLE_TYPE IN ('BASE TABLE','VIEW')`；包含系统对象时把 `SYSTEM VIEW` 也按视图纳入；
  - 存储过程/函数：`information_schema.ROUTINES`，`ROUTINE_TYPE IN ('PROCEDURE','FUNCTION')`；
  - 触发器：`information_schema.TRIGGERS`。
- 匹配：`LOCATE(LOWER(?), LOWER(column)) > 0`，显式忽略大小写；定义/名称按 `information_schema` 的排序规则处理。若发现 `LOWER()` 在目标实例上的行为不符合预期，再退回 `LOCATE` 并记录差异。
- 定义：`ROUTINE_DEFINITION` / `VIEW_DEFINITION` / `ACTION_STATEMENT`；为 `NULL` 时标记 `unavailable`（通常是权限不足）。视图定义没有 `SHOW CREATE VIEW` 的完整 `CREATE` 前缀，预览/打开时通过 `ddl:get` 走 `SHOW CREATE`。
- `lower_case_table_names` 影响名称大小写与显示，不影响“按字面包含”的匹配语义；结果中保留数据库返回的原始名称。
- MariaDB 的 `SEQUENCE` 等 `TABLE_TYPE` 不在 v1 类型中，遇到时忽略。

### 7.4 SQLite

- 库列表来自 `PRAGMA database_list`（现有 `databases()`），跳过 `temp`；`main` 是默认当前库，附加库通过 `ATTACH` 出现。
- 每个库查询 `"<db>".sqlite_master`，类型限定 `table` / `view` / `trigger`；默认过滤 `sqlite_%`。
- SQLite 没有存储过程/函数对象：隐藏对应类型；数据库内置函数和 `sqlite3_create_function` 注册的函数不在库内，不参与搜索。
- 定义来自 `sqlite_master.sql`；`sql IS NULL` 时标记 `no-definition`（如内部对象）。
- 触发器父表来自 `tbl_name`。
- 大小写：`instr(lower(...), lower(?))` 仅对 ASCII 可靠；非 ASCII 大小写不保证。文档和 UI 不宣称完整 Unicode 大小写支持。

### 7.5 匹配、排序规则与 Unicode

- 统一使用**字面子串**匹配，不支持 `%`、`_` 或正则。
- 大小写/重音比较交给数据库：
  - MSSQL：列排序规则；
  - MySQL 系：`LOWER()` + `information_schema` 排序规则（显式忽略大小写）；
  - SQLite：`lower()` 仅 ASCII 可靠。
- 应用层排序使用 `toLocaleLowerCase()` 做近似比较，只影响展示顺序，不影响“是否命中”。
- 不做应用层时区、编码或字符集转换。

---

## 8. 架构与数据流

### 8.1 总览

```
Renderer (ObjectSearchTab)
  │  search.objects(request)
  ▼
Preload / IPC (search:objects, search:cancel, search:progress)
  │
  ▼
ConnectionManager.searchObjects(request)
  │ 1. 取搜索页签自己的会话，校验 alive
  │ 2. 解析数据库列表、过滤系统库、上限 100
  │ 3. 逐库调用 session.searchObjects({ database, ... })
  │ 4. 合并、排序、截断、收集失败
  │ 5. 发送 progress 事件
  ▼
DatabaseSession.searchObjects(options)
  ├─ MssqlSession  → services/mssql/object-search.ts
  ├─ MysqlSession  → services/mysql/object-search.ts
  ├─ MariaSession  → services/mysql/object-search.ts
  └─ SqliteSession → services/sqlite/object-search.ts
```

### 8.2 会话选择

- 搜索页签绑定 `connectionId`，并拥有自己的会话：`sessionId` 就是页签 id（`search-<n>`），与查询标签一致，遵循「一个页签一个物理连接」。
- 原因：
  1. 不共享对象树 `browse-<connectionId>` 会话，搜索不会占用树的连接；
  2. 不阻塞正在执行 SQL 的标签会话；
  3. 关闭搜索页签只关闭自己的连接，不影响对象树和其他标签。
- 搜索前确保页签会话 ready（`ensureTabSession`）；会话不存在时 `openTabSession` 建立，不自动批量建连。
- 搜索不改变对象树会话的当前库：所有查询都带 `database` 参数或三段名；单库搜索的 `currentDatabase` 来自搜索状态（可选任意可见库），从树上「在数据库中搜索…」只是写入该状态，不执行 `USE`。
- 如果搜索页签会话不存在、失败或已失效：显示连接状态与「重新连接」，只重建该页签的会话（不展开对象树）。

### 8.3 DatabaseSession 接口

在 `src/main/services/DatabaseSession.ts` 增加：

```ts
import type {
  ObjectSearchItem,
  ObjectSearchMatch,
  ObjectSearchType,
} from '../../shared/ipc-contract';

export interface DatabaseSession {
  // ...现有成员
  /**
   * 在指定数据库内按名称/定义搜索对象。
   * 不执行 USE，不改变会话当前库；只读元数据。
   * 返回的 items 必须填写 database；qualifiedName 由方言实现或
   * ConnectionManager 用共享 helper 生成。
   */
  searchObjects(options: ObjectSearchDatabaseOptions): Promise<ObjectSearchDatabaseResult>;
}

/** 主进程内部类型：放在 DatabaseSession.ts，不跨 IPC。 */
export interface ObjectSearchDatabaseOptions {
  database: string;
  query: string;
  types: ObjectSearchType[];
  match: ObjectSearchMatch;
  ignoreCase: boolean;
  includeSystemObjects: boolean;
  /** 本库最多返回多少条；调用方用 limit+1 或 SQL LIMIT 判断截断。 */
  limit: number;
}

export interface ObjectSearchDatabaseResult {
  items: ObjectSearchItem[];
  /** 本库是否因 limit 被截断。 */
  truncated: boolean;
}
```

实现文件：

| 方言 | 文件 | 说明 |
|---|---|---|
| MSSQL | `src/main/services/mssql/object-search.ts` | 纯 SQL 构造/行映射，不 import 驱动；`MssqlSession.searchObjects` 调用并执行。 |
| MySQL / Percona | `src/main/services/mysql/object-search.ts` | MySQL 与 Percona 共用；`MysqlSession.searchObjects` 调用。 |
| MariaDB | `src/main/services/mysql/object-search.ts` | `MariaSession.searchObjects` 复用同一构造器。 |
| SQLite | `src/main/services/sqlite/object-search.ts` | `SqliteSession.searchObjects` 调用。 |

> SQL 构造器保持纯函数（只 import 类型和常量），便于用 Node 类型剥离直接测试；不要在这三个文件里 import `mysql2` / `mariadb` / `tedious` / `better-sqlite3`。

### 8.4 ConnectionManager 编排

新增：

```ts
export async function searchObjects(
  request: ObjectSearchRequest,
  onProgress?: (progress: ObjectSearchProgress) => void,
): Promise<ObjectSearchResult>;

export function cancelObjectSearch(requestId: string): boolean;
```

职责：

1. 取 `sessions.get(request.sessionId)`；不存在/失效返回 `{ ok: false, message }`。
2. 同一 `sessionId` 只允许一个搜索：新搜索开始时把旧搜索标记为取消（不跨会话共享）。
3. 解析数据库列表：
   - `scope='current-database'`：`request.currentDatabase`，否则 `session.databases()` 中 `current=true` 的库；
   - `scope='all-databases'`：`session.databases()`，当前库排最前，其余按名称排序；
   - 不包含系统对象时用共享 `isSystemDatabase(dialect, name)` 过滤**非当前库**；当前库始终参与搜索（用户可能正停在 `master`/`mysql` 上排查）；
   - 最多 100 个库；`skippedDatabases` 记录被跳过的数量。
4. 按方言能力过滤 `types`（SQLite 去掉 procedure/function）；为空时返回明确错误。
5. 逐库调用 `session.searchObjects`：
   - 每库最多 `request.limit` 条；
   - 记录耗时、失败原因；单库失败不阻塞其他库（SQLite 会话失效时停止）；
   - 每完成一个库发送 `ObjectSearchProgress`；
   - 检查取消标记；取消后停止并返回部分结果。
6. 合并后由 `shared/object-search.ts` 的纯函数：
   - 生成 `qualifiedName`；方言实现未填 `database` 时补全；
   - 排序、截断到 `request.limit`；
   - 计算 `truncated` / `canceled` / `elapsedMs`。
7. 记录日志：`dialect`、`scope`、库数量、结果数量、耗时、失败库数；**不记录关键字、SQL 文本或定义**。

超时：

- 每个库的搜索查询沿用连接的查询超时设置（默认 30 秒，0 表示不自动取消）。
- 超时后记录该库失败；MSSQL/MySQL 可通过会话取消中断当前查询；SQLite 取消会终止 Worker 并使搜索页签的会话失效，搜索立即停止，由 UI 提示重连（与普通查询取消的现有行为一致）。
- 用户点击「停止」时，先设置取消标记；在途查询未返回时显示「正在停止…」，返回后不再启动下一个库。不为了“立即停止”而无条件终止 SQLite Worker。

### 8.5 IPC 契约

在 `src/shared/ipc-contract.ts` 增加：

```ts
export type ObjectSearchType =
  | 'procedure'
  | 'function'
  | 'view'
  | 'trigger'
  | 'table';

export type ObjectSearchScope = 'current-database' | 'all-databases';
export type ObjectSearchMatch = 'name' | 'name-and-definition';

export interface ObjectSearchRequest {
  sessionId: string;
  /** 用于取消与进度关联；渲染层生成。 */
  requestId: string;
  query: string;
  scope: ObjectSearchScope;
  types: ObjectSearchType[];
  match: ObjectSearchMatch;
  /** 是否忽略大小写；缺省 true。 */
  ignoreCase?: boolean;
  includeSystemObjects?: boolean;
  /** 当前库；不传时由主进程从 databases() 取 current。 */
  currentDatabase?: string;
  /** 总上限；默认 200，最大 1000。 */
  limit?: number;
  /** 仅用于日志/排查，不写历史。 */
  connectionId?: string;
  connectionName?: string;
}

export interface ObjectSearchItem {
  database: string;
  /** MSSQL 的 schema；MySQL 系与 SQLite 省略。 */
  schema?: string;
  /** 对象名（不含 schema / 库名）。 */
  name: string;
  /** 显示、复制用的限定名：MSSQL schema.name；MySQL 系 db.name；SQLite main 省略库名。 */
  qualifiedName: string;
  type: ObjectSearchType;
  nameMatched: boolean;
  definitionMatched: boolean;
  /** 定义命中片段；最多 240 字符；名称命中时为 undefined。 */
  snippet?: string;
  /** 定义不可读；可读时省略。 */
  definitionUnavailable?: 'unavailable' | 'no-definition';
  /** 触发器的父表。 */
  parentTable?: string;
  /** MSSQL 扩展存储过程。 */
  extended?: boolean;
  /** 所属系统库/系统对象（包含系统对象时展示标签）。 */
  system?: boolean;
}

export interface ObjectSearchFailure {
  database: string;
  message: string;
  code?: string | null;
}

export interface ObjectSearchProgress {
  requestId: string;
  database: string;
  scannedDatabases: number;
  totalDatabases: number;
  matched: number;
}

export type ObjectSearchResult =
  | {
      ok: true;
      items: ObjectSearchItem[];
      truncated: boolean;
      scannedDatabases: number;
      totalDatabases: number;
      skippedDatabases: number;
      failures: ObjectSearchFailure[];
      canceled: boolean;
      elapsedMs: number;
    }
  | { ok: false; message: string; canceled?: boolean };
```

> `ObjectSearchDatabaseOptions` / `ObjectSearchDatabaseResult` 属于主进程内部类型，放在 `src/main/services/DatabaseSession.ts`，不进入 `ipc-contract.ts`；它们的字段见 §8.3。

新增 IPC 通道：

```ts
searchObjects: 'search:objects',
searchCancel: 'search:cancel',
searchProgress: 'search:progress',
```

`DBCraftApi` 增加：

```ts
search: {
  objects: (request: ObjectSearchRequest) => Promise<ObjectSearchResult>;
  cancel: (requestId: string) => Promise<boolean>;
  /** 返回取消订阅函数。 */
  onProgress: (handler: (progress: ObjectSearchProgress) => void) => () => void;
};
```

同步修改：

- `src/main/ipc/schemas.ts`：`objectSearchSchema`（query 1–200、types 枚举数组、scope/match 枚举、limit 1–1000、requestId/sessionId 非空）。
- `src/main/ipc/router.ts`：`handle(IPC_CHANNELS.searchObjects, ...)`，校验失败返回 `{ ok: false, message }`；`search:cancel` 返回 boolean。
- `src/preload/index.ts`：`search.objects/cancel/onProgress`；进度使用 `ipcRenderer.on`，返回移除监听函数。
- 主进程通过 `webContents.send(IPC_CHANNELS.searchProgress, progress)` 发送进度；发送前检查窗口未销毁。

### 8.6 渲染层结构

新增 `src/renderer/src/components/ObjectSearchTab.tsx`：

- Props：连接信息、方言、`sessionId`（搜索页签约会话）、会话状态、当前库、数据库列表、受控运行时状态（表单、结果、选中项、进度、状态）、执行搜索/取消搜索回调、打开定义/查看数据/生成调用/复制 DDL 回调、重连回调、运行时状态变更回调。
- App 持有 `objectSearchRuns: Record<tabId, ObjectSearchRuntime>`（结果、选中项、进度、状态、requestId），**并负责发起搜索请求、订阅进度、取消**；组件只负责渲染与交互。这样切换标签导致组件卸载时，搜索仍能完成并写回运行时，不会丢结果或卡在「搜索中」。
- 组件内部保留短生命周期的预览加载标记/请求序号；预览结果可放回运行时缓存。
- 负责：表单校验、触发 `onRunSearch(state)` / `onCancelSearch()`、结果排序展示、预览加载、键盘导航。
- 不直接拼方言 SQL；不直接调用 `session.query`；不直接持有搜索 Promise。

`Workspace.tsx`：

- 增加 `isObjectSearchTab = activeTab.kind === 'object-search'` 分支，渲染 `<ObjectSearchTab ... />`，不渲染 SQL 编辑器/结果网格。
- 标签栏、状态点、关闭按钮沿用现有逻辑。
- 搜索页签不显示执行按钮、数据库下拉、事务面板。

`App.tsx`：

- `QueryTab` 增加：

```ts
kind?: 'agent-detail' | 'table-design' | 'object-search';
objectSearch?: ObjectSearchState;

export interface ObjectSearchState {
  query: string;
  scope: ObjectSearchScope;
  /** 单库搜索时指定的数据库；空值回退到会话当前库。 */
  database?: string;
  types: ObjectSearchType[];
  match: ObjectSearchMatch;
  ignoreCase: boolean;
  includeSystemObjects: boolean;
}
```

- App 增加按标签保存的搜索运行时（与 `runs` 同级）：

```ts
interface ObjectSearchRuntime {
  status: 'idle' | 'searching' | 'done' | 'error';
  result: ObjectSearchResult | null;
  selectedKey: string | null;
  /** 仅保存当前请求的进度，完成后清空。 */
  progress: ObjectSearchProgress | null;
  requestId: string | null;
  error: string | null;
}
```

  搜索页签切换、隐藏时不卸载运行时；关闭标签时删除对应项并取消在途请求。

- 新增 `openObjectSearch(connectionId, prefill?, database?)`：
  - 查找同连接已有 `kind === 'object-search'` 的标签；有则更新/聚焦，无则创建；
  - 确保搜索页签自己的会话 ready（`openTabSession` / `ensureTabSession`），不打开对象树；
  - 从树上指定库发起搜索时，把目标库写入搜索状态的 `database`，执行时随 `currentDatabase` 下发，不对会话执行 `USE`；
  - 设置活动标签。
- 新增 `runObjectSearch(tabId, state)` / `cancelObjectSearch(tabId)`：
  - 生成 `requestId`，调用 `window.dbcraft.search.objects`；
  - 全局订阅一次 `search.onProgress`，按 `requestId` 更新对应标签的运行时；
  - 结果/失败写回 `objectSearchRuns[tabId]`；请求结束清空 `requestId`；
  - 关闭标签或重新搜索前取消旧请求。
- 搜索页签复用现有标签的按需建连逻辑（`openTabSession` / `ensureTabSession`），不借用 `ensureBrowseSession`。
- 搜索页签的 `connectionSnapshot` 沿用现有标签快照逻辑；连接删除后保留展示。
- 关闭搜索页签时调用 `search.cancel(currentRequestId)`，并 `session:close` 关闭搜索页签自己的会话；对象树会话不受影响。
- 全局快捷键监听 `objectSearch`，打开/聚焦搜索页签。
- 提供 `openSearchDefinition(item)`、`openSearchData(item)`、`generateSearchCall(item)`、`copySearchDdl(item)` 等回调，复用现有 `openQueryForConnection` / `openTableDataFromBrowse` / `ddl:get`。

`Toolbar.tsx`：

- 新增搜索图标按钮，`title="搜索数据库对象（Ctrl+Shift+F）"`；无活动连接时禁用。

`SettingsDialog.tsx` / `src/shared/settings.ts`：

- `ShortcutAction` 增加 `'objectSearch'`；默认 `Ctrl+Shift+F`；`format` 默认改为 `Shift+Alt+F`；旧默认迁移见 §3.1。
- 设置面板增加「对象搜索」快捷键项，继续使用冲突检测。

### 8.7 进度与取消

- 进度事件只携带 `requestId` + 计数，不携带 SQL 或定义。
- 渲染层只处理当前 `requestId` 的事件；旧搜索的迟到进度忽略。
- 关闭页签、切换连接、重新搜索前先取消旧请求。
- 取消结果：`ok: true` + `canceled: true` + 已返回的部分结果；UI 明确提示已取消。

### 8.8 错误映射

- 复用现有 `QueryError` 映射/提示逻辑（错误码、SQLSTATE、errno、retryable、connectionClosed）。
- 单库失败：`ObjectSearchFailure` 保存数据库名、原生消息、错误码；UI 展示可展开列表。
- 会话失效：返回 `ok: false`，提示重新连接；不把失效会话的「0 条」当成结果。
- 权限不足：不预探测角色；原样展示数据库错误 + 通用提示（MSSQL `VIEW DEFINITION`、MySQL 对应权限）。
- 超时：按数据库失败记录，附「可在设置中调整查询超时」提示。

---

## 9. DDL 预览依赖

搜索结果要「打开定义/复制 DDL」，现有 `ddl:get` 需要扩展。

### 9.1 DdlObjectKind 扩展

```ts
export type DdlObjectKind =
  | 'table'
  | 'view'
  | 'procedure'
  | 'function'
  | 'trigger';
```

同步：

- `src/shared/ipc-contract.ts` 的 `DdlObjectKind` 与 `DBCraftApi.ddl.get` 签名；
- `src/main/ipc/schemas.ts` 的 kind 枚举；
- `src/main/ipc/router.ts` 传递 `database`；
- `src/preload/index.ts` 的 `ddl.get(sessionId, name, kind, options?)`；
- `src/main/services/ConnectionManager.ts` 的 `getDdl`；
- `DatabaseSession.getDdl` 与四个方言实现；
- 渲染层 `fetchDdl` / 复制 DDL 的类型分支。

新增可选参数：

```ts
export interface DdlGetOptions {
  /** 目标数据库；不传时使用会话当前库。 */
  database?: string;
}
```

`DBCraftApi.ddl.get`：

```ts
get: (
  sessionId: string,
  name: string,
  kind: DdlObjectKind,
  options?: DdlGetOptions,
) => Promise<DdlGetResult>;
```

### 9.2 各方言实现

| 方言 | 表 | 视图 | 存储过程 | 函数 | 触发器 |
|---|---|---|---|---|---|
| MSSQL | 现有生成逻辑 | `[db].sys.sql_modules` | `[db].sys.sql_modules` | `[db].sys.sql_modules` | `[db].sys.sql_modules` |
| MySQL 系 | `SHOW CREATE TABLE` | `SHOW CREATE VIEW` | `SHOW CREATE PROCEDURE` | `SHOW CREATE FUNCTION` | `SHOW CREATE TRIGGER` |
| SQLite | `sqlite_master.sql` | `sqlite_master.sql` | 不支持 | 不支持 | `sqlite_master.sql` |

要点：

- MSSQL 跨库时不能只把 `OBJECT_ID` 换成三段名：`objectInfo` 要查目标库的 `[db].sys.all_objects` / `[db].sys.schemas`，定义要读目标库的 `[db].sys.sql_modules`；只改 `OBJECT_ID` 会让 `sys.sql_modules` 仍查当前库而读不到定义。
- MySQL 系跨库时必须把库名作为标识符拼在对象名前（`` `db`.`name` ``），不能把 `db.name` 当成一个标识符整体引用。
- SQLite 跨附加库使用 `"db".sqlite_master`；`kind='trigger'` 时 `type='trigger'`。
- CLR/扩展存储过程在 MSSQL `objectInfo` 中识别后抛出「没有 SQL 定义」，不生成伪造的 `CREATE TABLE`。
- 表 DDL 仍供对象树/编辑器使用；对象搜索的表结果不调用 `getDdl`（见 §6.2），因此不需要为表扩展跨库元数据。
- 现有对象树调用 `ddl:get` 不传 `database`，保持当前库行为；搜索页签对代码对象总是传 `item.database`。

### 9.3 触发器 DDL 的特殊性

- MSSQL：`sys.sql_modules` 的 definition 是完整 `CREATE TRIGGER`；名称用 `schema.trigger`。
- MySQL：`SHOW CREATE TRIGGER` 返回原始创建语句（列索引 2）；库名用反引号限定。
- SQLite：`sqlite_master.sql` 为完整 `CREATE TRIGGER`；附加库用 `"db".sqlite_master`。

---

## 10. 性能、资源、权限与安全

### 10.1 查询成本

| 方言 | 每次搜索的成本 |
|---|---|
| MSSQL | 每个库 1 条 `sys.all_objects` + `sys.sql_modules` 查询（按选中的类型收窄）；跨库 = 库数条查询。 |
| MySQL 系 | 每个库最多 3 条 `information_schema` 查询（表/视图、例程、触发器）；未选中的类型不发查询。 |
| SQLite | 每个附加库 1 条 `sqlite_master` 查询；本地文件，通常很快。 |

- 定义搜索会对 `definition`/`ROUTINE_DEFINITION`/`ACTION_STATEMENT` 做子串扫描；大实例可能耗时数秒，默认当前库限制范围。
- v1 按库遍历，换取进度、取消与单库失败隔离；若实测「100 库 × 3 条 MySQL 查询」过慢，可在保证结果一致的前提下改为按对象类型一次查多个 schema（`IN (...)`），作为实现期优化。
- 结果片段由 SQL 侧截取（240 字符），**不把完整定义传到渲染层**；只有选中预览时才通过 `ddl:get` 取完整定义。
- 不缓存跨次搜索结果；搜索页签内只缓存已预览的定义。

### 10.2 结果与内存

- 总上限 200（可调至 1000）；每库上限同 `limit`。
- 每个结果项只含名称、限定名、类型、匹配标记、240 字符片段；不随对象数量增长保存完整定义。
- 结果列表使用普通滚动；v1 不引入虚拟列表；上限 1000 条在可接受范围内。

### 10.3 超时与取消

- 每个库查询使用连接的查询超时设置（默认 30 秒）。
- 搜索中允许「停止」；停止在库批次之间生效，已返回结果保留。
- 超时/取消的会话副作用与现有普通查询一致：MSSQL/MySQL 取消当前请求；SQLite 终止 Worker，搜索页签的会话失效，UI 显示重连入口。
- 搜索使用独立会话，不再与对象树刷新排队；对象树浏览和搜索可以并行。

### 10.4 权限

- 只使用当前连接账号能看到的元数据；`databases()` 已过滤无权限/离线的库。
- 名称可见但定义不可读时，保留名称结果并标记 `unavailable`，不把权限问题伪装成「没有该对象」。
- 不查询角色、不猜测权限、不做自定义授权判断。
- 系统对象默认排除；打开「包含系统对象」后可能出现大量结果和更大扫描成本，UI 提示。

### 10.5 日志与查询历史

- **不写查询历史**：搜索是内部元数据查询，不进入 `executeQuery` 的历史记录链路。用户从结果点击「查看数据」会像普通表数据页一样执行 SELECT 并写历史，这是用户主动操作，与搜索本身区分。
- **日志禁止记录关键字、SQL 文本、定义文本**；只记录方言、范围、库数量、结果数、耗时、失败库数。
- 搜索页签的「在编辑器中打开」只创建草稿，不执行；草稿按现有规则本地保存（`localStorage`），这与普通 SQL 标签一致。
- 不新增遥测或远程上报。

### 10.6 只读与生产连接

- 搜索是只读操作，不触发生产危险语句确认。
- 只读连接（`readOnly`）允许搜索；打开表数据仍遵循现有只读规则。
- 搜索不修改对象、不切换数据库、不创建临时对象。

### 10.7 数据隐私

- 定义文本可能包含业务逻辑、表名、注释甚至敏感字面量；只在本地进程/内存/界面中处理。
- 预览截断只影响显示，不影响「在编辑器中打开」拿到完整文本。
- 不把搜索结果写入元数据库、不写入日志、不发送到外部服务。

---

## 11. 边界与已知限制

| 限制 | 说明 | 处理 |
|---|---|---|
| SQLite 无存储过程/函数 | SQLite 库内没有存储过程/函数对象 | 隐藏对应类型；UI 说明「SQLite 不支持存储过程/函数」。 |
| SQLite 大小写 | `lower()` 仅 ASCII 可靠；非 ASCII 大小写不保证 | 文档标注；不做虚假承诺。 |
| MSSQL 定义权限 | 无 `VIEW DEFINITION` 或 `WITH ENCRYPTION` 时定义为 `NULL` | 标记 `unavailable`，名称结果保留。 |
| MySQL 定义权限 | `information_schema` 可能返回 `NULL` 定义 | 标记 `unavailable`；预览走 `SHOW CREATE` 也可能失败，原样提示。 |
| CLR/扩展过程 | 没有 SQL 定义 | 标记 `no-definition`；禁用打开定义/复制 DDL，保留调用/复制名称。 |
| 系统对象 | 数量大、定义多、通常不需要 | 默认排除；显式打开后才搜索。 |
| 跨库 >100 | 元数据查询可能非常慢 | 只取当前库 + 前 99 个，提示跳过数量。 |
| 搜索结果快照 | 搜索后数据库发生变化不会自动更新 | 提供「重新搜索」；不宣称实时。 |
| 跨连接 | 不同连接/服务器 | v1 不支持；避免把敏感定义混在一起。 |
| 正则/多词 | 只做字面子串 | v1.x；避免引入不可控的扫描成本。 |
| 搜索结果导出 | 不提供 | v1.x。 |
| 触发器范围 | 仅 DML 触发器；DDL/服务器级触发器 | v1.x；`parentTable` 为空时不显示。 |
| Percona/MariaDB 真机 | 共用代码路径 | 实现后必须分别用真实实例回归；不能只跑 MySQL。 |
| 大定义 | 预览显示截断 200 KB，但 `ddl:get` 仍会返回完整文本 | 提示并提供完整打开/复制；极端大定义若影响 IPC/渲染，再增加预览上限参数或分片。 |
| 与对象树同步 | 搜索不修改树、不自动定位 | v1.x 提供「在对象树中定位」。 |

---

## 12. 验收标准（AC）

- **AC-01 入口**：Given 有活动连接，When 按 `Ctrl/Cmd+Shift+F` 或点击工具栏搜索，Then 打开该连接的对象搜索页签；无活动连接时提示而不是打开空页签。
- **AC-02 当前库名称搜索**：Given 当前库有存储过程/函数/视图/触发器，When 输入名称片段并搜索（范围=当前库、匹配=名称+定义），Then 结果按类型分组展示，名称命中的对象带「名称」标记。
- **AC-03 定义搜索**：Given 某存储过程/视图/函数的定义包含 `CustomerId`，When 搜索 `CustomerId`，Then 对象出现在结果中、带「定义」标记和包含关键字的片段，关键字高亮。
- **AC-04 表只按名称**：Given 勾选「表」类型，When 搜索只出现在表定义/数据中的词，Then 表不因定义命中出现；表名命中时出现。
- **AC-05 跨库范围**：Given 连接可见多个用户库，When 范围=所有可见库，Then 结果包含其他库的对象并显示数据库徽标；系统库默认不出现在结果中；打开「包含系统对象」后才出现。
- **AC-06 预览**：Given 选中一个存储过程/函数/视图/触发器结果，When 预览加载完成，Then 显示完整定义、语法高亮、关键字高亮；Given 选中表结果，Then 预览提示表没有 SQL 定义，并提供「查看数据」入口。
- **AC-07 在编辑器中打开**：Given 可读定义的对象，When 双击或点击「在编辑器中打开」，Then 创建新的 SQL 标签并带出完整定义，不自动执行，搜索页签与结果保留。
- **AC-08 定义不可读**：Given 当前账号没有定义权限或对象已加密，When 搜索命中名称，Then 结果保留并标记 `无定义权限/无法读取定义`，点击预览显示原因，不显示伪造 DDL，不崩溃。
- **AC-09 SQLite**：Given SQLite 连接，When 打开搜索页签，Then 不显示存储过程/函数类型；表/视图/触发器可按名称和定义搜索；附加库在「所有库」范围内可见。
- **AC-10 MySQL 系**：Given MySQL/MariaDB 连接，When 搜索存储过程、函数、视图、触发器，Then 结果来自 `information_schema` 对应对象；Percona 与 MariaDB 使用同一路径并有真实实例回归记录。
- **AC-11 MSSQL**：Given MSSQL 连接，When 搜索函数（`FN`/`IF`/`TF`）、存储过程、视图、DML 触发器，Then 结果正确；CLR/扩展过程标记无 SQL 定义；系统对象默认排除。
- **AC-12 取消与部分结果**：Given 跨库搜索进行中，When 点击「停止」，Then 停止后续库、保留已返回结果、标记已取消；未扫描库不显示为「0 条」。
- **AC-13 单库失败**：Given 某个库无权限或查询失败，When 搜索完成，Then 其他库的结果正常展示，失败库在「N 个数据库搜索失败」中列出原生错误，UI 不崩溃、不假空。
- **AC-14 上限与加载更多**：Given 结果超过默认 200 条，When 搜索完成，Then 显示截断提示；点击「加载更多」后上限增加并重新搜索，最多 1000。
- **AC-15 会话与连接**：Given 搜索页签的会话未连接/已失效，When 打开搜索页签，Then 显示连接状态与「重新连接」，不自动批量建连；搜索使用自己的会话，不占用对象树 browse 会话，也不阻塞正在执行 SQL 的标签。
- **AC-16 只读与历史**：Given 生产或只读连接，When 搜索/预览/打开定义，Then 不触发危险语句确认、不执行 SQL、不写查询历史；日志中不出现关键字、SQL 文本或定义。
- **AC-17 快捷键冲突**：Given 旧设置中 `format=Ctrl+Shift+F`，When 升级后首次启动，Then `format` 迁移为 `Shift+Alt+F`，`objectSearch=Ctrl+Shift+F`；设置面板可改且冲突检测生效。
- **AC-18 空态与校验**：Given 关键字少于 2 字符或未选任何类型，When 点击搜索，Then 不发起请求并提示原因；无结果时显示建议而不是空白。

---

## 13. 测试计划

### 13.1 纯逻辑测试（Node，不启动 Electron）

新增 `scripts/test-object-search.mjs`，建议 `npm run test:object-search`：

- 关键字规范化/长度校验；
- 方言支持类型过滤（SQLite 去掉 procedure/function）；
- 系统库过滤（MSSQL/MySQL 系/SQLite）；
- 结果排序：名称精确 > 前缀 > 包含 > 仅定义；同分按类型/库/schema/名称；
- 合并多库结果、截断、`skippedDatabases`；
- `qualifiedName` 生成（MSSQL/MySQL/SQLite，`main` 省略）；
- 片段折叠/截断/高亮范围；
- `definitionUnavailable` 映射；
- 查询构造器快照（MSSQL/MySQL/SQLite 各一组）；
- 设置迁移：旧 `format` 默认迁移、冲突检测。

### 13.2 方言集成/真机

| 环境 | 场景 |
|---|---|
| SQLite（临时库） | 创建表、视图、触发器；按名称/定义搜索；附加库；打开定义；取消；无存储过程/函数。 |
| MySQL 8.x | 创建存储过程、函数、视图、触发器；当前库/所有库；权限不足；`lower_case_table_names`；`SHOW CREATE` 预览。 |
| MariaDB 10.x | 同上；验证 `ed25519` 连接下的元数据读取。 |
| Percona | 共用 MySQL 路径，至少跑一次搜索回归。 |
| MSSQL 2016 SP2+ | 创建 `FN`/`IF`/`TF`、存储过程、视图、DML 触发器；跨库；`VIEW DEFINITION` 权限；`WITH ENCRYPTION`；系统对象开关；CLR/扩展过程提示。 |

建议脚本：

- `check:mssql-object-search`（读取 `.env.local`，建删临时对象）；
- 扩展现有 `check:mysql` / `check:mariadb`；
- 扩展 `e2e:sqlite`：创建视图/触发器，打开搜索页签，执行搜索，断言分组/片段/预览/打开编辑器。

### 13.3 E2E（SQLite 最小闭环）

1. 启动临时库，执行 SQL 创建 `search_demo` 表、`search_demo_view` 视图、`search_demo_trigger` 触发器。
2. 通过快捷键/工具栏打开对象搜索页签。
3. 搜索 `search_demo`，断言结果按类型分组、名称命中。
4. 搜索视图中出现的字段名，断言定义命中片段。
5. 单击结果，断言预览包含 `CREATE VIEW`/`CREATE TRIGGER`。
6. 双击/按钮打开定义，断言新标签内容、未自动执行。
7. 搜索 `zzz_no_match`，断言空态建议。

### 13.4 手工验收

- 深/浅主题下的高亮、选中、禁用状态；
- 窄窗口上下布局；
- 键盘导航与 IME 输入；
- 大库（>1000 对象）当前库搜索的耗时与取消；
- 跨库搜索进度、失败库展开；
- 只读/生产连接；
- 搜索期间执行另一个标签的 SQL，确认互不阻塞。

---

## 14. 实施顺序与风险

### 14.1 建议顺序

1. **契约与纯逻辑**：`ipc-contract.ts` 类型、`shared/object-search.ts`、`scripts/test-object-search.mjs`。
2. **方言查询构造器**：MSSQL / MySQL / SQLite 三个 `object-search.ts` + 快照测试。
3. **会话实现**：四个 session 的 `searchObjects`；真机/临时库联调。
4. **ConnectionManager + IPC + preload**：编排、进度、取消、失败降级。
5. **DDL 扩展**：`DdlObjectKind`、`getDdl(database)`、触发器/函数定义读取。
6. **渲染层**：`ObjectSearchTab`、`Workspace` 分支、`App` 打开/回调、工具栏、快捷键/设置迁移。
7. **E2E 与文档**：扩展 `e2e:sqlite`，补 `FEATURE_MATRIX`、`PROJECT_MASTER`、`AGENTS.md` 命令与不变量。

### 14.2 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 定义扫描慢 | 大实例首次搜索等待长 | 默认当前库、类型收敛、结果上限、进度与取消；文档说明。 |
| MySQL 定义权限 | 结果为 `unavailable` | 不伪造定义；预览走 `SHOW CREATE`；原样提示权限。 |
| MSSQL 跨库 DDL | 三段名/`sys.sql_modules` 用错库 | 单测覆盖 `[db].sys.sql_modules`；真机跨库用例。 |
| SQLite 取消副作用 | 终止 Worker 使搜索页签会话失效 | 停止按钮优先在库批次间生效；仅超时/强制取消才终止；UI 提供重连。 |
| 快捷键迁移 | 用户习惯的格式化键变化 | 仅迁移旧默认值；设置面板可改；变更记录说明。 |
| 搜索页签多一条连接 | 每个搜索页签一个物理连接 | 与「一个页签一个物理连接」一致；关闭页签即释放；不共享对象树连接。 |
| 排序规则差异 | 同一关键字在不同库命中不同 | 明确遵循数据库排序规则；应用层排序只影响展示。 |
| 结果上限偏置 | 某库 200 条占满全局 | 每库独立上限 + 全局排序；截断提示引导缩小范围。 |
| 触发器类型混淆 | DDL 触发器/CLR 触发器定义差异 | v1 仅 DML `TR`；CLR/扩展标记无定义；父表为空时如实展示。 |

---

## 附录 A：SQL 草案

> 以下为方向性草图，参数占位符按现有驱动习惯：MSSQL `@p1`…，MySQL 系 `?`，SQLite `?`。实现时由纯函数构造，并补类型收窄/权限/系统对象过滤。

### A.1 MSSQL（单个数据库）

```sql
SELECT s.name AS schema_name,
       o.name,
       o.type,
       CASE WHEN CHARINDEX(@p1, o.name) > 0 THEN 1 ELSE 0 END AS name_matched,
       CASE WHEN @p2 = 1
                 AND m.definition IS NOT NULL
                 AND CHARINDEX(@p1, m.definition) > 0
            THEN 1 ELSE 0 END AS definition_matched,
       CASE WHEN @p2 = 1
                 AND m.definition IS NOT NULL
                 AND CHARINDEX(@p1, m.definition) > 0
            THEN SUBSTRING(
                   m.definition,
                   CASE WHEN CHARINDEX(@p1, m.definition) > 60
                        THEN CHARINDEX(@p1, m.definition) - 60
                        ELSE 1 END,
                   240)
       END AS snippet,
       CASE WHEN m.definition IS NULL THEN 1 ELSE 0 END AS definition_missing,
       parent.name AS parent_table
FROM sys.all_objects o
JOIN sys.schemas s ON s.schema_id = o.schema_id
LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id
LEFT JOIN sys.objects parent ON parent.object_id = o.parent_object_id
WHERE o.is_ms_shipped = 0                    -- includeSystemObjects=true 时去掉
  AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA')  -- includeSystemObjects=true 时去掉
  AND o.type IN (/* 按选中类型生成：U,V,P,PC,X,FN,IF,TF,FS,FT,AF,TR */)
  AND (
    CHARINDEX(@p1, o.name) > 0
    OR (@p2 = 1 AND m.definition IS NOT NULL AND CHARINDEX(@p1, m.definition) > 0)
  )
ORDER BY name_matched DESC, o.type, s.name, o.name
OFFSET 0 ROWS FETCH NEXT @p3 ROWS ONLY;
```

跨库时把 `sys.*` 替换为 `[db].sys.*`；结果中的 `database` 由主进程补。

### A.2 MySQL 系（单个数据库，按类别）

```sql
-- 表 / 视图
SELECT TABLE_NAME AS name,
       TABLE_TYPE,
       LOCATE(LOWER(?), LOWER(TABLE_NAME)) > 0 AS name_matched,
       ? = 1 AND TABLE_TYPE = 'VIEW' AND VIEW_DEFINITION IS NOT NULL
         AND LOCATE(LOWER(?), LOWER(VIEW_DEFINITION)) > 0 AS definition_matched,
       CASE WHEN ? = 1 AND TABLE_TYPE = 'VIEW' AND VIEW_DEFINITION IS NOT NULL
                  AND LOCATE(LOWER(?), LOWER(VIEW_DEFINITION)) > 0
            THEN SUBSTRING(
                   VIEW_DEFINITION,
                   GREATEST(LOCATE(LOWER(?), LOWER(VIEW_DEFINITION)) - 60, 1),
                   240)
       END AS snippet,
       TABLE_TYPE = 'VIEW' AND VIEW_DEFINITION IS NULL AS definition_missing
FROM information_schema.TABLES
WHERE TABLE_SCHEMA = ?
  AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')  -- includeSystemObjects=true 时追加 'SYSTEM VIEW'
  AND (
    LOCATE(LOWER(?), LOWER(TABLE_NAME)) > 0
    OR (? = 1 AND TABLE_TYPE = 'VIEW' AND VIEW_DEFINITION IS NOT NULL
              AND LOCATE(LOWER(?), LOWER(VIEW_DEFINITION)) > 0)
  )
ORDER BY name_matched DESC, name
LIMIT ?;

-- 存储过程 / 函数
SELECT ROUTINE_NAME AS name,
       ROUTINE_TYPE,
       LOCATE(LOWER(?), LOWER(ROUTINE_NAME)) > 0 AS name_matched,
       ? = 1 AND ROUTINE_DEFINITION IS NOT NULL
         AND LOCATE(LOWER(?), LOWER(ROUTINE_DEFINITION)) > 0 AS definition_matched,
       CASE WHEN ? = 1 AND ROUTINE_DEFINITION IS NOT NULL
                  AND LOCATE(LOWER(?), LOWER(ROUTINE_DEFINITION)) > 0
            THEN SUBSTRING(
                   ROUTINE_DEFINITION,
                   GREATEST(LOCATE(LOWER(?), LOWER(ROUTINE_DEFINITION)) - 60, 1),
                   240)
       END AS snippet,
       ROUTINE_DEFINITION IS NULL AS definition_missing
FROM information_schema.ROUTINES
WHERE ROUTINE_SCHEMA = ?
  AND ROUTINE_TYPE IN ('PROCEDURE', 'FUNCTION')
  AND (
    LOCATE(LOWER(?), LOWER(ROUTINE_NAME)) > 0
    OR (? = 1 AND ROUTINE_DEFINITION IS NOT NULL
              AND LOCATE(LOWER(?), LOWER(ROUTINE_DEFINITION)) > 0)
  )
ORDER BY name_matched DESC, name
LIMIT ?;

-- 触发器
SELECT TRIGGER_NAME AS name,
       EVENT_OBJECT_TABLE AS parent_table,
       LOCATE(LOWER(?), LOWER(TRIGGER_NAME)) > 0 AS name_matched,
       ? = 1 AND ACTION_STATEMENT IS NOT NULL
         AND LOCATE(LOWER(?), LOWER(ACTION_STATEMENT)) > 0 AS definition_matched,
       CASE WHEN ? = 1 AND ACTION_STATEMENT IS NOT NULL
                  AND LOCATE(LOWER(?), LOWER(ACTION_STATEMENT)) > 0
            THEN SUBSTRING(
                   ACTION_STATEMENT,
                   GREATEST(LOCATE(LOWER(?), LOWER(ACTION_STATEMENT)) - 60, 1),
                   240)
       END AS snippet,
       ACTION_STATEMENT IS NULL AS definition_missing
FROM information_schema.TRIGGERS
WHERE TRIGGER_SCHEMA = ?
  AND (
    LOCATE(LOWER(?), LOWER(TRIGGER_NAME)) > 0
    OR (? = 1 AND ACTION_STATEMENT IS NOT NULL
              AND LOCATE(LOWER(?), LOWER(ACTION_STATEMENT)) > 0)
  )
ORDER BY name_matched DESC, name
LIMIT ?;
```

> 参数位置较多，实现时建议由构造器按固定顺序生成参数数组，并用测试锁定；不要把 `?` 顺序散落在 session 代码里。

### A.3 SQLite（单个附加库）

```sql
SELECT name,
       type,
       tbl_name AS parent_table,
       instr(lower(name), lower(?)) > 0 AS name_matched,
       ? = 1 AND instr(lower(sql), lower(?)) > 0 AS definition_matched,
       CASE WHEN ? = 1 AND instr(lower(sql), lower(?)) > 0
            THEN substr(
                   sql,
                   max(instr(lower(sql), lower(?)) - 60, 1),
                   240)
       END AS snippet,
       sql IS NULL AS definition_missing
FROM "main".sqlite_master
WHERE type IN ('table', 'view', 'trigger')
  AND (name NOT LIKE 'sqlite_%' OR ? = 1)
  AND (
    instr(lower(name), lower(?)) > 0
    OR (? = 1 AND instr(lower(sql), lower(?)) > 0)
  )
ORDER BY name_matched DESC, type, name
LIMIT ?;
```

> `main` 换成当前遍历的附加库名（用 `quoteIdent('sqlite', database)` 引用）。`lower()` 仅 ASCII 可靠，按 §7.5 说明。

### A.4 DDL 读取

```sql
-- MSSQL：目标库的 sql_modules
SELECT definition
FROM [db].sys.sql_modules
WHERE object_id = OBJECT_ID(N'[db].[schema].[name]');

-- MySQL 系
SHOW CREATE PROCEDURE `db`.`proc`;
SHOW CREATE FUNCTION  `db`.`func`;
SHOW CREATE VIEW      `db`.`view`;
SHOW CREATE TRIGGER   `db`.`trigger`;

-- SQLite
SELECT sql FROM "db".sqlite_master WHERE name = ? AND type = 'trigger';
```

---

## 附录 B：预计涉及文件

### B.1 契约 / 共享

- `src/shared/ipc-contract.ts`：搜索类型、`DdlObjectKind` 扩展、`DBCraftApi.search` / `ddl.get` 签名、IPC 通道。
- `src/shared/object-search.ts`（新增）：关键字校验、类型能力、系统库判断、排序、限定名、片段处理。
- `src/shared/dialect/system-databases.ts`（新增）：从 `ObjectTree.tsx` 抽出的系统库表，主进程/渲染层共用。
- `src/shared/settings.ts`：新增 `objectSearch` 快捷键、格式化默认迁移。
- `scripts/test-object-search.mjs`（新增）、`package.json`（新增 `test:object-search`）。

### B.2 主进程

- `src/main/services/DatabaseSession.ts`：`searchObjects`。
- `src/main/services/mssql/MssqlSession.ts`、`src/main/services/mssql/object-search.ts`（新增）。
- `src/main/services/mysql/MysqlSession.ts`、`src/main/services/mysql/object-search.ts`（新增）。
- `src/main/services/mariadb/MariaSession.ts`：复用 MySQL 构造器。
- `src/main/services/sqlite/SqliteSession.ts`、`src/main/services/sqlite/object-search.ts`（新增）。
- `src/main/services/ConnectionManager.ts`：编排、进度、取消、`getDdl(database)`。
- `src/main/ipc/schemas.ts`、`src/main/ipc/router.ts`、`src/preload/index.ts`。

### B.3 渲染层

- `src/renderer/src/components/ObjectSearchTab.tsx`（新增）。
- `src/renderer/src/components/Workspace.tsx`：搜索页签分支。
- `src/renderer/src/components/Toolbar.tsx`：搜索按钮。
- `src/renderer/src/components/SettingsDialog.tsx`：对象搜索快捷键。
- `src/renderer/src/components/ObjectTree.tsx`：系统库表改为共享、搜索框 Enter 衔接。
- `src/renderer/src/App.tsx`：`openObjectSearch`、`ensureBrowseSession`、回调、全局快捷键。
- `src/renderer/src/types.ts`：`QueryTab.kind` / `objectSearch`。
- `src/renderer/src/styles.css`：搜索页签布局、结果行、预览、高亮、窄窗口。

### B.4 文档 / 测试

- `prd/FEATURE_MATRIX.md`：实现后新增 MOD-09 行与统计。
- `prd/PROJECT_MASTER.md`：§3.2 模块总览、§5 UI 清单、§6 变更记录。
- `AGENTS.md`：实现后补 `test:object-search` 命令与对象搜索不变量。
- `scripts/e2e-sqlite.mjs`：搜索页签最小闭环。

---

## 附录 C：待评审确认

1. 是否将 MOD-09 正式加入 `PRD.md` §0.2 的 v1.0 P0 基线（本文按 P0 设计）。
2. 是否接受 `format` 默认从 `Ctrl+Shift+F` 迁移到 `Shift+Alt+F`（PRD 口径）；若不接受，需为对象搜索另选默认快捷键。
3. 表类型是否默认勾选（本文默认不勾选，理由是对象树已覆盖表名搜索）。
4. 搜索结果是否需要展示对象修改时间（本文 v1 不做，因 SQLite 无可靠来源）。
5. 跨库搜索上限 100 是否足够（本文按 100 设计）。
