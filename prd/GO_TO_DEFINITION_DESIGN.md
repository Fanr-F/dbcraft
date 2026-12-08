# DBCraft — SQL 编辑器「转到定义」（F12）设计

| 项目 | 内容 |
|---|---|
| 文档状态 | 已实现主路径（W-20261208-03）；SQLite E2E 与纯逻辑测试覆盖，MySQL/MariaDB/MSSQL 真实实例 UI 人工验收待补 |
| 关联需求 | 「在右侧编辑区，光标放在存储过程、视图、函数等对象名上按 F12，查看定义」 |
| 目标读者 | 产品、研发、测试 |
| 创建日期 | 2026-12-08 |
| 前置阅读 | `prd/OBJECT_SEARCH_DESIGN.md`（对象搜索）、`prd/PROJECT_MASTER.md` §2（会话模型）、`src/shared/ipc-contract.ts`、`src/main/services/DatabaseSession.ts` |

> 本文是独立设计稿，不直接改写 `prd/PRD.md`。实现记录见 `PROJECT_MASTER.md` §6 `W-20261208-03`，功能状态见 `FEATURE_MATRIX.md` M02-22。

---

## 0. 一句话方案

> 实现状态（2026-12-08）：编辑器内 F12（可在设置中改键）把光标处的对象名解析为表/视图/存储过程/函数（触发器作为兜底），用现有 `ddl:get` 读取 DDL，并在新查询标签打开「定义 · 对象名」。识别逻辑在渲染层纯词法模块，元数据复用补全缓存，未新增 IPC。

在 SQL 编辑器里把光标放在对象名上按 **F12**，按当前连接方言解析限定名（`name` / `schema.name` / `database.schema.name` / `db.name`），在当前库或指定库中精确匹配对象，读取其 DDL 并打开到新标签。不执行 SQL、不写查询历史、不改对象树当前库。

---

## 1. 背景与目标

### 1.1 用户问题

排查逻辑时，读一条 SQL 经常需要立刻回答：

- 这个存储过程/视图/函数在哪里？定义是什么？
- `dbo.usp_xxx`、`sales.v_orders`、`mydb.fn_total` 分别指向哪个库、哪个 schema？
- 不想先打开对象搜索或左侧树手动定位，只想在编辑器里直接跳过去。

### 1.2 现有入口与缺口

| 入口 | 能力 | 缺口 |
|---|---|---|
| 左侧对象树右键 | 存储过程「编辑定义…」、视图/表「复制 DDL」 | 需要先在树里找到对象；不能从 SQL 文本跳转 |
| 对象搜索页签（`Ctrl+Shift+F`） | 名称/定义搜索、预览、在编辑器打开 | 需要离开当前标签、输入关键字 |
| 编辑器 F12（本次） | 光标处对象名直接打开定义 | 只识别名称，不解析列/别名/CTE；不跨服务器 |

### 1.3 设计原则

| 原则 | 说明 |
|---|---|
| **词法与元数据分离** | 编辑器只做词法提取（`utils/sql-definition.ts`，纯逻辑可测）；对象是否存在、DDL 怎么读由 App/主进程决定。 |
| **复用现有契约** | 使用 `schema:get`、`search:objects`、`ddl:get`，不新增 IPC，不把方言 SQL 写回渲染层。 |
| **不制造假结果** | 精确匹配对象名；找不到、无权限、无定义（扩展存储过程/CLR）都给出明确提示，不打开空内容。 |
| **只读与不改状态** | 不执行用户 SQL、不写历史、不 `USE`、不改对象树；读取只用当前标签自己的会话。 |
| **可发现、可改键** | 默认 F12，设置「快捷键 → 转到定义」可改；编辑器提示栏显示当前按键。 |

---

## 2. 交互

1. 光标放在对象名上，或紧跟在名称末尾；名称可带引号：
   - `dbo.usp_GetOrder`
   - `[dbo].[My Proc]`
   - `` `mydb`.`my_view` ``
   - `"My View"`
   - `db.schema.obj`（MSSQL）
2. 按 `F12`（可配置）；或在编辑器内**右击对象名**，选择「转到定义」。右键落点决定目标，不移动已有选区；落点不在对象名上时菜单项禁用。
3. 读取成功：新增查询标签，标题 `定义 · <对象名>`，内容为 `ddl:get` 返回的 DDL；**不自动执行**。
4. 失败：使用现有通知（`showNotice`）提示原因，不切换标签。

光标在以下位置时不响应（提示「光标不在可识别的对象名上」）：

- 字符串字面量内（`'dbo.users'`）；
- 行注释/块注释内；
- T-SQL 变量 `@p1`、临时表 `#temp`。

当前标签有查询在执行时，提示稍后再试，避免共用会话上的元数据查询排队或触发取消。

---

## 3. 解析规则

### 3.1 标识符提取（`src/renderer/src/utils/sql-definition.ts`）

- 支持裸标识符、`[...]`、`"..."`、`` `...` ``，以及转义：`]]`、`""`、`` `` ``。
- 支持点号两侧空白（`dbo . users`），最多 4 段；超过 4 段、变量、临时表返回 `null`。
- 扫描光标前的字符串/注释状态；光标处于字符串或注释内直接返回 `null`。
- 光标恰好位于名称起点或末尾都算命中（刚输完名字即可按 F12）。

### 3.2 上下文提示（`DefinitionHint`）

用于同名对象（MySQL 的表与存储过程、MSSQL 跨 schema 同名对象）之间的取舍：

| 位置 | 提示 |
|---|---|
| `EXEC` / `EXECUTE` / `CALL` / `PROCEDURE` / `PROC` / `FUNCTION` 后 | `routine` |
| 后面紧跟 `(`（且不在 EXEC/CALL 后） | `function` |
| `FROM` / `JOIN` / `UPDATE` / `INTO` / `TABLE` / `VIEW` / `TRUNCATE` / `REFERENCES` 后 | `relation` |
| 其他 | 无提示 |

候选类型优先顺序：

- `routine`：存储过程 → 函数；
- `function`：函数 → 存储过程；
- `relation`：表 → 视图 → 表值函数；
- 无提示：表 → 视图 → 存储过程 → 函数 → 触发器。

MSSQL 无显式 schema 时优先 `dbo`。提示命不中时退化为全部候选，避免因 SQL 写法特殊而拒绝跳转。

### 3.3 方言拆分（`resolveDefinitionQuery`）

| 方言 | 1 段 | 2 段 | 3 段 | 更多 |
|---|---|---|---|---|
| MSSQL | `name`（当前库） | `schema.name`（当前库） | `database.schema.name`；`database..name` 的省略 schema 按默认 `dbo` | 拒绝（跨服务器不支持） |
| MySQL / Percona / MariaDB | `name`（当前库） | `database.name` | 拒绝 | 拒绝 |
| SQLite | `name`（`main`） | `database.name`（ATTACH 库） | 拒绝 | 拒绝 |

末尾是空段（`a.`、`db..`）视为名称未写完，不跳转；`db..object` 中间的空段保留并由 MSSQL 规则补成 `dbo`。

数据库名按会话 `databases()` 做大小写不敏感归一，避免用户输入大小写与服务器返回不一致。

MSSQL 的 `schema()` 对 `dbo` 返回短名（`sp_aaa`），读取 DDL 时统一用 `qualifiedDefinitionName` 补回 schema：`EXEC fanr.dbo.sp_aaa` 与 `EXEC fanr..sp_aaa` 都会以 `[fanr].[dbo].[sp_aaa]` 解析，避免 `OBJECT_ID('[fanr].[sp_aaa]')` 把库名当成 schema。表 DDL 仍不接受 `database` 参数（主进程现有约束：跨库表 DDL 未实现）；目标库与会话当前库一致时省略该参数，跨库时才传，由 `ddl:get` 返回明确提示。视图/存储过程/函数不受此限制。

---

## 4. 实现结构

```
SqlEditor（F12 键位 / 右键「转到定义」）
  └─ extractDefinitionTarget(text, pos)        // 纯词法；右键时用 posAtCoords 取落点
       └─ App.openDefinitionAtCursor(target)
            ├─ resolveDefinitionQuery(...)      // 方言拆分
            ├─ MetadataStore.loadObjects(...)   // 与补全共用缓存（user/system 分区）
            │    └─ schema:get
            ├─ search:objects（精确名称兜底）    // MySQL 函数/触发器、MSSQL 标量函数/系统对象
            └─ ddl:get
                 └─ openQueryForConnection(...) // 新标签 + 独立会话
```

### 4.1 为什么先查缓存、再用搜索兜底

- `schema:get` 返回的对象已由补全加载并缓存（`MetadataStore`），常见对象（表/视图/存储过程、MSSQL 表值函数）一次点击即可命中，无额外往返。
- MySQL 系的 `schema()` 不返回函数/触发器；MSSQL `schema()` 不含 `FN` 标量函数、`TR` 触发器，系统对象也只在显式 `sys.` 时加载。缺失时用 `search:objects`（`match=name`、当前库、精确名称过滤）兜底，复用对象搜索已有的方言实现。

### 4.2 会话与标签

- 使用 **当前 SQL 标签自己的会话**（必要时 `ensureTabSession` 按需建连），与「一个标签一个物理连接」一致。
- 定义在新标签打开，新标签按现有规则建立自己的会话；不修改来源标签的 SQL、结果或当前库。
- 不复用对象搜索页签的会话，也不为 F12 创建额外搜索页签。

### 4.3 开发模式 DevTools

开发期原先 F12 打开 DevTools，会截获渲染层按键。现在改为 **Ctrl+Shift+I** 打开/关闭 DevTools，F12 交给「转到定义」；生产包没有 DevTools 快捷键，不受影响。

---

## 5. 失败与边界

| 场景 | 行为 |
|---|---|
| 光标不在对象名上 | 提示「光标不在可识别的对象名上」 |
| 名称段数超出方言 | 提示不支持（如 MySQL 三段、MSSQL 四段/跨服务器） |
| 未找到精确同名对象 | 提示未找到；不做模糊跳转 |
| 当前标签有查询在执行 | 提示稍后再试 |
| 会话未连接 | 先按标签配置建连；失败时保留现有重连提示 |
| 无权限/定义加密 | `ddl:get` 的错误原样提示 |
| 扩展存储过程/CLR/表值函数无 SQL 定义 | 明确提示「没有 SQL 定义」，不打开空标签 |
| MSSQL 跨库表 DDL | 主进程明确拒绝（现有约束），提示在对象树切库查看 |

已知限制（不在本次范围）：

- 不解析列、别名、CTE、临时表：F12 只针对数据库对象名。
- 不做 Ctrl+Click、悬停预览、定义内反向跳转。
- 不做跨服务器（4 段名）解析。
- MSSQL 同 schema 内对象名唯一，但跨 schema 同名且未写 schema 时只按 `dbo` 优先选一个；需要精确跳转时请写 `schema.name`。
- F12 依赖编辑器焦点；焦点在结果网格/对象树时不触发。

---

## 6. 测试与验收

- 纯逻辑：`npm run test:sql-definition`
  - 裸标识符/引号标识符/转义/多段名/空白点号；
  - MSSQL `database..name` 默认 schema、末尾空段忽略、MySQL 拒绝空 schema；
  - 字符串、行注释、块注释、变量、临时表返回 `null`；
  - `EXEC`/`CALL`/`FROM`/`(` 等上下文提示；
  - MSSQL/MySQL/SQLite 段数拆分与越界拒绝；
  - 同名候选的类型优先与 MSSQL `dbo` 优先。
- 设置：`npm run test:settings` 覆盖 `definition` 默认 `F12`、自定义与缺失回退。
- 构建：`npm run typecheck`、`npm run build`。
- E2E：`npm run e2e:sqlite` 在真实 Electron 中打开 SQLite 查询标签，光标放在视图名上按 F12，断言打开「定义 · ...」标签且内容包含 `CREATE VIEW`；随后在同一编辑器内右击对象名，通过右键菜单「转到定义」再次打开定义，验证与 F12 共用同一路径。
- 真实实例验证：SQL Server 2016 SP2 上在 `tempdb` 创建临时过程，从当前库用 `database=tempdb` 读取 `dbo.dbcraft_def_check` 的 DDL 成功返回 `CREATE PROCEDURE`；短名（不带 schema）按预期报「对象不存在」，验证跨库必须带 schema。临时过程已删除。
- 真实实例人工验收待补：MySQL/MariaDB 函数与存储过程、MSSQL 非 `dbo`/多库 UI 操作、系统对象、无权限对象。

---

## 7. 后续候选

- Ctrl+Click / 右键「转到定义」与当前按键共用同一解析入口。
- 在 DDL 标签内对表名再次 F12（反向跳转）。
- 列/别名跳转到表定义（需要 AST + 列元数据）。
- 对象搜索页签与编辑器共享最近跳转记录。
