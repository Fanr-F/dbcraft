# DBCraft — SQL 执行计划查看设计（MSSQL / MySQL 系）

| 项目 | 内容 |
|---|---|
| 文档状态 | P0 估计计划已实现（W-20261208-26）；P1 实际计划已实现（W-20261209-01，仅只读 SELECT）；P2 已实现缺失索引建议、原始计划复制/保存、计划对比、节点搜索/代价过滤、历史关联、大计划折叠、SVG 导出（W-20261209-02/03/04）；MSSQL 并行计划识别与徽标（W-20261209-06）。SQLite / MSSQL / MySQL 自动化与真实实例联调通过；MariaDB 与图形交互人工验收待补 |
| 关联需求 | 「查看 SQL 的执行计划，MSSQL、MySQL 都要支持」 |
| 目标读者 | 产品、研发、测试 |
| 创建日期 | 2026-12-08 |
| 前置阅读 | `prd/OBJECT_SEARCH_DESIGN.md`、`prd/GO_TO_DEFINITION_DESIGN.md`、`src/shared/ipc-contract.ts`、`src/main/services/DatabaseSession.ts`、`src/main/services/ConnectionManager.ts`、`src/main/services/mssql/MssqlSession.ts`、`src/main/services/mysql/MysqlSession.ts` |

> 本文是独立设计稿，不直接改写 `prd/PRD.md`。实现后需在 `PROJECT_MASTER.md` §6 追加变更记录，并按实际验收情况更新 §5 与 `FEATURE_MATRIX.md` M06-14。

---

## 0. 一句话方案

> 在**当前 SQL 标签自己的会话**上增加「查看执行计划」：入口在**查询编辑器**（工具栏 / 右键 / 快捷键），默认只生成**估计执行计划，不执行用户 SQL**。MSSQL 用 `SET SHOWPLAN_XML ON` 取 Showplan XML；MySQL / Percona / MariaDB 用 `EXPLAIN [FORMAT=JSON]`；主进程负责方言 SQL，渲染层把原始计划归一化为统一节点树，显示在**现在放查询结果的那个结果区**，提供「结果 / 执行计划」切换，不新建标签、不新建物理连接。执行计划视图采用「图形 / 树 / 原始」三种展示，图形视图用 DOM + SVG 自研布局（已确认方案 A），不引入图形库。多条语句按方言拆分后逐条分析，计划块按语句顺序纵向堆叠。

---

## 1. 背景与目标

### 1.1 用户问题

写出一条 SQL 后，用户经常需要回答：

- 这条 SQL 会走全表扫描还是索引？
- 优化器估算多少行、代价多大、有没有隐式转换/统计信息缺失？
- 多表 JOIN 的执行顺序是什么，哪一步最贵？
- 改索引或改写 SQL 后，计划有没有变好？

当前 DBCraft 只能执行 SQL 并看结果，无法回答这些问题；用户需要切到 SSMS / MySQL Workbench 或手动敲 `EXPLAIN`。

### 1.2 现状与缺口

| 位置 | 现状 |
|---|---|
| `prd/FEATURE_MATRIX.md` M06-14 | 执行计划展示标记为 ⏸（PRD §9 v1.x） |
| `prd/PRD.md` | 执行计划属于 P2 / v1.x |
| SQL 编辑器 | 只有「执行 / 取消」；没有执行计划入口 |
| 主进程 | `DatabaseSession` 没有 `explain` 能力，`query:execute` 只返回结果集 |
| 读者模式 | 只读连接允许 `EXPLAIN`（`shared/dialect/readonly.ts`），但没有 UI 入口 |

本次需求把执行计划提前到当前迭代，先覆盖 MSSQL 与 MySQL 系。

### 1.3 范围

**本次（P0）**

- MSSQL：估计执行计划（Showplan XML），不执行用户 SQL。
- MySQL / Percona / MariaDB：估计执行计划（默认 `EXPLAIN FORMAT=JSON`，不可用时退回传统表格 `EXPLAIN`）。
- SQLite：`EXPLAIN QUERY PLAN`，表格计划（P0 包含，便于 `e2e:sqlite` 覆盖入口与结果区切换）。
- 编辑器选区 / 全文按方言拆分，**每条语句都分析**；结果按语句顺序纵向堆叠，和查询结果一致。
- 结果区内「结果 / 执行计划」切换；执行计划视图提供**图形 / 树 / 原始**三种展示，图形视图采用 DOM + SVG 自研布局（方案 A），不引入图形库；MySQL / SQLite 的表格计划复用结果网格。
- 超时、取消、权限错误、会话失效的明确提示。
- 快捷键与设置项（可改键）。

**P1 实际计划（2026-12-09 已实现）**

- MSSQL `SET STATISTICS XML ON`、MySQL `EXPLAIN ANALYZE`、MariaDB `ANALYZE FORMAT=JSON`。
- **只允许只读 `SELECT`**：拒绝 `WITH`、`SELECT ... INTO`、`FOR UPDATE` / `FOR SHARE` / `LOCK IN SHARE MODE`；执行前二次确认。
- 实际计划会真正执行 SQL；查询结果集丢弃，只保留计划，避免大结果集进内存。
- MySQL `EXPLAIN ANALYZE` 的缩进树文本归一化为统一节点树；MariaDB `ANALYZE FORMAT=JSON` 读取 `r_rows` / `r_total_time_ms` / `r_loops`。

**后续（P2）**

- 警告/缺失索引建议、两次计划对比、`.sqlplan` / SVG / PNG 导出。

### 1.4 设计原则

| 原则 | 说明 |
|---|---|
| **默认不执行** | 估计计划只编译、不执行；`UPDATE/DELETE` 不会真的改数据。实际计划是显式的高级选项。 |
| **沿用标签会话** | `QueryTab.id` 就是 `sessionId`；临时表、事务、`SET` 选项、当前库都在这个会话里。执行计划不能为了「新标签」另开物理连接。 |
| **方言 SQL 留在主进程** | 渲染层不拼 `SET SHOWPLAN_XML` / `EXPLAIN FORMAT=JSON`，只传 SQL 与模式。 |
| **不写历史、不记 SQL 日志** | 执行计划是元数据操作，不进入查询历史；日志只记录方言、模式、耗时、结果大小。 |
| **不制造假结果** | 权限不足、语句不支持、会话失效都明确报错，不显示空树或推测计划。 |
| **原始数据可追溯** | 统一树来自归一化；同时保留原始 XML/JSON，解析失败时仍可查看原文。 |

---

## 2. 方案总览

### 2.1 为什么留在当前标签，而不是新开「执行计划」标签

架构不变量是「一个标签 = 一个 session = 一个物理连接」。执行计划与普通查询的上下文强相关：

- MSSQL 的 `#temp` 表、表变量、`SET` 选项、当前事务、`USE` 后的当前库；
- MySQL 的临时表、会话变量、当前库、事务隔离级别；
- 执行计划本身是会话级元数据操作（MSSQL 的 SHOWPLAN 状态更是会话级）。

如果新开标签，按现有模型会新建物理连接，临时表不存在、当前库可能不同、事务状态不同，得到的计划可能和用户正在执行的 SQL 不一致。因此：

- 计划请求复用**当前标签的 `sessionId`**；
- 结果展示在**当前标签的结果区**，用视图切换而不是新标签；
- 不改变「一个标签一个物理连接」的模型，也不需要区分 `tabId` 与 `sessionId`。

### 2.2 数据流

```
SqlEditor（工具栏 / 右键 / 快捷键）
  └─ App.explainQuery(tab, sql, mode)
       ├─ splitSqlStatements(sql, dialect)           // 选区或全文，按方言分句
       ├─ ensureTabSession(tab)                      // 复用现有按需建连
       ├─ api.query.explain({ requestId, sessionId: tab.id, statements, mode, ... })
       │    └─ ConnectionManager.executeExplainScript
       │         ├─ 会话 alive / 只读校验
       │         ├─ 逐条：超时定时器 + runningQueries（复用 query:cancel）
       │         └─ session.explain(statement, { mode })
       │              ├─ MssqlSession：每条语句 SET SHOWPLAN_XML ON → SQL → OFF
       │              ├─ MysqlSession / MariaSession：EXPLAIN [FORMAT=JSON] SQL
       │              └─ SqliteSession：EXPLAIN QUERY PLAN SQL
       └─ explainRuns[tab.id] = ExplainScriptResult；resultViews[tab.id] = 'plan'
            └─ Workspace → ExplainPlanView（结果区，按语句纵向堆叠）
                 ├─ utils/explain-plan.ts（纯逻辑归一化）
                 ├─ ExplainPlanGraph（DOM + SVG，图形视图，方案 A）
                 └─ 树视图 / 原始计划 / 表格计划
```

### 2.3 方言矩阵

| 方言 | 估计计划（P0） | 实际计划（P1） | 备注 |
|---|---|---|---|
| MSSQL | `SET SHOWPLAN_XML ON`，返回 Showplan XML | `SET STATISTICS XML ON`，执行 SQL 并附带计划 | 需要 `SHOWPLAN` 权限；SET 必须是独立批处理 |
| MySQL | `EXPLAIN FORMAT=JSON <sql>`；失败退回 `EXPLAIN <sql>` | `EXPLAIN ANALYZE <sql>`（8.0.18+） | 估计不执行；实际会执行 SELECT |
| Percona | 同 MySQL | 同 MySQL | 与 MySQL 共用 `MysqlSession` |
| MariaDB | `EXPLAIN FORMAT=JSON <sql>`；失败退回 `EXPLAIN <sql>` | `ANALYZE FORMAT=JSON <sql>` | JSON 结构与 MySQL 有差异，归一化需容错 |
| SQLite（可选） | `EXPLAIN QUERY PLAN <sql>` | 无 | 不执行；可作为 E2E 载体 |

---

## 3. 交互设计

### 3.1 入口（只在查询编辑器）

执行计划的入口固定在**查询编辑器**，结果网格、对象树、侧栏都不提供入口，避免用户误以为分析的是别处的 SQL。

| 入口 | 行为 |
|---|---|
| 编辑器工具栏「执行」旁新增「执行计划」按钮 | 点击打开下拉菜单，对**选中 SQL 或编辑器全文**按方言拆分，逐条生成计划 |
| 「执行计划」按钮下拉 | 「估计执行计划（不执行）」默认；「实际执行计划（会执行 SELECT）」在 P1 提供，执行前二次确认 |
| 编辑器右键菜单 | 新增「查看执行计划」；右键落点决定语句（与 F5 / 转到定义同一套定位思路） |
| 快捷键 | 默认 `Ctrl+Shift+E`，写入 `AppSettings.shortcuts.explain`，使用上次选择的估计/实际模式 |

取 SQL 的规则（与执行略有不同：执行计划默认分析整段内容，不只看光标语句）：

1. 编辑器有选区 → 分析选区；选区可包含多条语句，按方言拆分后逐条分析；
2. 无选区 → 分析编辑器全文，按方言拆分后逐条分析；
3. 空内容 → 提示「SQL 不能为空」；
4. 只想分析一条时，选中该语句即可。

拆分复用现有 `utils/sql-script.ts` 的 `splitSqlStatements`（`;` / MSSQL `GO` / MySQL `DELIMITER`），主进程不重新分句。多条语句的结果**按语句顺序纵向堆叠**，与现在的多语句查询结果一致。

同一标签正在执行查询或执行计划时，入口禁用；执行计划进行中，「执行 / 取消」按钮显示「取消」，复用现有 `query:cancel`。

### 3.2 结果区（复用现有结果位置）

执行计划**显示在现在放查询结果的那个结果区**，不弹独立窗口、不新开标签。结果区新增按标签的视图状态：

```ts
resultViews[tabId] = 'results' | 'plan';
```

- 普通执行后仍显示「结果」，不自动切走；
- 执行计划成功后切到「执行计划」；
- 结果区标题栏显示「结果 / 执行计划」两个页签（表数据页保持「表数据」），用户可以随时切回结果；
- 关闭标签时清理该标签的 `explainRuns` / `resultViews` / `planViews`，与现有 `runs` 清理点一致；
- 结果与计划互不清空：执行计划不会丢掉上一次查询结果，重新执行查询也不会丢掉上一次计划。

执行计划页内部再分三个子视图（MySQL 表格计划除外），默认「图形」：

```
┌ 结果区（与查询结果同一个位置）──────────────────────────────────────────┐
│ [结果] [执行计划]                                                       │
├────────────────────────────────────────────────────────────────────────┤
│ [图形] [树] [原始]   估计计划 · MSSQL · 12 ms · 1 条语句                 │
├────────────────────────────────────────────────────────────────────────┤
│ 根（最终结果）                                          叶子（数据源）   │
│                                                                        │
│ ┌───────────┐  ┌───────────┐  ┌─────────────────┐  ┌────────────┐  ┌─────────┐
│ │  SELECT   │◀─│   Sort    │◀─│  Nested Loops   │◀─│ Key Lookup │◀─│ Index   │
│ │ cost 100% │  │ cost  35% │  │  Inner Join     │  │ cost  10%  │  │ Seek    │
│ │ rows   42 │  │ rows   42 │  │ cost 30% · 42   │  │ rows   42  │  │ 1 row   │
│ └───────────┘  └───────────┘  └────────▲────────┘  └────────────┘  └─────────┘
│                                        │
│                                        │         ┌──────────────────────┐
│                                        └─────────│ Clustered Index Scan │
│                                                  │ PK_orders · 5%       │
│                                                  │ 5,000 rows           │
│                                                  └──────────────────────┘
│                                                                        │
│ 右侧详情栏：对象 / 谓词 / Seek / 输出列 / 实际 CPU / 内存 / 警告        │
└────────────────────────────────────────────────────────────────────────┘
```

布局约定（已确认）：

- **根在最左，叶子在最右**，从左往右是从最终结果走向数据源；
- **箭头从子节点指向父节点（向左）**，与 SSMS 图形计划阅读方向一致；
- **同一父节点的多个子节点在右侧上下排列**，父节点垂直居中于首尾子节点之间；
- **连线粗细按行数缩放**（同计划内对数归一化并按绝对行数阻尼，映射到 1.25～4px；箭头固定尺寸，不随线宽放大），边上标注估算行数；
- 节点卡片显示操作名、对象/索引名、代价占比、估算行数；点击节点在**右侧详情栏**显示完整属性（W-20261209-09）。

多条语句时，执行计划页按语句顺序**纵向堆叠多个计划块**，和现在的多语句查询结果一致：

```
┌ 语句 1 · 成功 · 4 ms ─ SELECT ... ──────────────────────────────┐
│  （图形视图）                                                   │
└─────────────────────────────────────────────────────────────────┘
┌ 语句 2 · 成功 · 5 ms ─ UPDATE ... ──────────────────────────────┐
│  （图形视图）                                                   │
└─────────────────────────────────────────────────────────────────┘
┌ 语句 3 · 失败 · 2 ms ─ SELECT * FROM missing_table ─────────────┐
│  Invalid object name 'missing_table'.                           │
└─────────────────────────────────────────────────────────────────┘
```

- 每个计划块有独立的标题、状态、耗时和 SQL 摘要；
- 顶部「图形 / 树 / 原始」是全局切换，作用于所有计划块；
- 每个计划块可单独折叠/展开；
- 失败块只显示错误，不画空图；
- 节点详情面板共用，显示最近选中的节点。

#### 图形视图（默认）

- 每个节点是一张 DOM 卡片：操作名、对象名、代价占比、估算行数；按操作类型显示简单图标（扫描、查找、连接、排序、聚合、并行、DML）。
- 节点之间用 SVG 连线：箭头从子节点指向父节点；连线粗细按行数缩放（对数映射到 1.25～4px，箭头固定尺寸），边上标注行数。
- 平移：拖拽空白区域或拖动原生滚动条；缩放：滚轮以光标为中心；双击空白处适配视图。
  图形内部不再放浮动控件条（缩放按钮 / 适配 / 导出 / 提示），避免遮挡计划节点（W-20261209-07）。
- 点击节点选中，右侧详情面板显示完整属性；支持键盘 Tab 聚焦节点、Enter 打开详情。
- 高代价节点按 `costPercent` 着色；有警告的节点显示角标；并行节点显示三条竖线的并行图标，
  左侧加一条强调色亮条，与串行节点明显区分（不额外占用图形工具栏空间）。
- 计划块标题在并行计划时显示带图标「并行」/「并行 ×DOP」徽标；顶部摘要固定显示「并行计划 是/否」，
  实际计划有 `DegreeOfParallelism` 时追加「并行度 N」（W-20261209-06）。
- 可折叠子树；节点超过阈值时默认折叠深层节点，并提供「只显示代价 > X%」过滤。

#### 树视图

- 与图形视图共用同一份 `ExplainPlanNode` 树，适合快速阅读与无障碍场景；
- 每行显示：展开箭头、物理/逻辑操作、并行图标 +「并行」文本（MSSQL）、对象名、代价占比条、估算行数、警告徽标；
- 点击节点在详情区显示完整属性与谓词；
- 大计划或图形视图异常时，树视图始终可用。

#### 原始视图

- 显示主进程返回的原始 Showplan XML / MySQL JSON；
- 解析失败时自动切到「原始」并提示「计划已返回，但结构解析失败，可查看原始计划」；
- 超过 5 MB 时默认只显示前 1 MB，提供「显示全部」；
- 计划块标题只提供「导出 SVG」，避免在图形内增加遮挡节点；原始计划文本不再通过
  「显示」按钮在新标签页打开（W-20261209-11），需要时用原始视图的「复制 / 保存为文件」。

MySQL 传统表格 `EXPLAIN` 没有树结构时，不显示「图形 / 树」，直接复用 `ResultGrid` 显示列 / 行，并在标题栏标注「表格计划」。

### 3.3 失败与空状态

| 场景 | 交互 |
|---|---|
| 权限不足（MSSQL `SHOWPLAN permission denied`） | 结果区显示错误 + 建议「请联系 DBA 授予 SHOWPLAN 权限」 |
| 语句不支持（如 MySQL `EXPLAIN CREATE TABLE`） | 显示数据库原始错误，不重试 |
| 计划为空 | 显示「数据库未返回计划」，保留原始文本（若有） |
| 执行中被取消 | 显示「已取消」，保留上一次计划 |
| 会话失效 | 与查询一致，标记会话错误并提供「重连」入口 |

---

## 4. 契约与主进程

### 4.1 新增 IPC：`query:explain`

`src/shared/ipc-contract.ts` 增加：

```ts
export type ExplainMode = 'estimated' | 'actual';

export type ExplainFormat =
  | 'mssql-showplan-xml'
  | 'mysql-explain-json'
  | 'explain-table'
  | 'sqlite-query-plan';

export interface ExplainRequest {
  requestId: string;
  /** 与标签 id 相同；复用该标签的物理连接。 */
  sessionId: string;
  /**
   * 渲染层已按方言分句的语句列表。
   * 与 query:execute-script 一致：多条语句逐条分析，结果纵向堆叠。
   */
  statements: string[];
  mode: ExplainMode;
  /** 单条语句的超时；0 表示不自动取消；缺省使用设置里的查询超时。 */
  timeoutMs?: number;
  connectionId?: string;
  connectionName?: string;
  database?: string;
  dialect?: DatabaseType;
}

export interface ExplainTable {
  columns: QueryColumn[];
  rows: QueryCell[][];
}

/** 单条语句的一张计划；通常一条语句就是一份计划。 */
export interface ExplainResult {
  dialect: DatabaseType;
  mode: ExplainMode;
  format: ExplainFormat;
  /** MSSQL Showplan XML / MySQL JSON / SQLite 文本；表格计划为空。 */
  text?: string;
  /** 表格计划的列与行（MySQL 传统 EXPLAIN / SQLite）。 */
  table?: ExplainTable;
  /** 本条语句返回的计划数；通常为 1，多计划时大于 1。 */
  planCount: number;
  elapsedMs: number;
  /** 驱动消息 / 数据库警告。 */
  warnings?: QueryMessage[];
  /** 降级说明，例如 MySQL FORMAT=JSON 不可用、退回传统 EXPLAIN。 */
  note?: string;
}

/** 脚本中的单条语句结果；失败时只有 error。 */
export interface ExplainStatement {
  /** 从 0 开始的语句序号。 */
  index: number;
  sql: string;
  ok: boolean;
  plan?: ExplainResult;
  error?: QueryError;
  elapsedMs: number;
  canceled?: boolean;
  timedOut?: boolean;
}

export interface ExplainScriptResult {
  statements: ExplainStatement[];
  /** 请求中的语句总数；取消/超时/连接失效时可能大于实际分析数。 */
  total: number;
  elapsedMs: number;
  canceled: boolean;
  timedOut: boolean;
}

export type ExplainResponse =
  | { ok: true; result: ExplainScriptResult }
  | { ok: false; error: QueryError };
```

`DbcraftApi.query` 增加：

```ts
explain: (request: ExplainRequest) => Promise<ExplainResponse>;
```

通道常量：

```ts
queryExplain: 'query:explain',
```

同步位置（AGENTS 强制）：

1. `src/shared/ipc-contract.ts`：类型、`DbcraftApi`、`IPC_CHANNELS`；
2. `src/main/ipc/schemas.ts`：`explainRequestSchema`，`statements` 为非空字符串数组（单条 1～1,000,000 字符）、`mode` 枚举、`timeoutMs` 非负；与 `queryExecuteScriptSchema` 保持一致的字段约束；
3. `src/main/ipc/router.ts`：`handle(IPC_CHANNELS.queryExplain, ...)`，调用 `executeExplainScript`；
4. `src/preload/index.ts`：`query.explain` 桥接。

取消继续复用 `query:cancel` 与同一个 `requestId`；不新增取消通道。

### 4.2 `DatabaseSession` 扩展

```ts
export interface ExplainOptions {
  mode: ExplainMode;
}

export interface DatabaseSession {
  // ...现有成员
  /** 生成执行计划；不支持该模式的方言抛错。estimated 不应执行用户 SQL。 */
  explain?(sql: string, options: ExplainOptions): Promise<ExplainResult>;
}
```

`explain` 设计为可选方法：P0 由 MSSQL / MySQL / MariaDB / SQLite 实现；将来新增方言若未实现，`ConnectionManager` 返回明确的「当前方言暂不支持执行计划」错误，而不是在类型上强迫所有适配器实现。

### 4.3 `ConnectionManager.executeExplainScript`

与 `executeQueryScript` 共用基础设施，逐条分析、结果按语句顺序返回，但不写查询历史：

```ts
export async function executeExplainScript(
  request: ExplainRequest,
): Promise<ExplainResponse> {
  // 1. 取会话；不存在 / 已失效 → NOT_CONNECTED
  // 2. session.explain 不存在 → UNSUPPORTED（例如尚未实现的方言）
  // 3. mode === 'actual' 且 session.isReadOnly → READ_ONLY
  // 4. runningQueries.set(requestId, entry)
  // 5. 按顺序遍历 statements：
  //      a. 已取消 / 超时 / 会话失效 → 停止，后续语句不再分析
  //      b. 为该语句启动超时定时器（超时调用 session.cancel）
  //      c. await session.explain(statement, { mode })
  //      d. 记录 plan 或 error；普通语句错误继续下一条
  // 6. 返回 ExplainScriptResult
  // 7. 日志：dialect、mode、语句数、成功/失败数、elapsedMs；不记录 SQL
  // 8. 不调用 recordHistoryAsync
}
```

要点：

- **单条失败继续**：用户要求「都要分析」，普通编译/权限/不支持错误只记在该语句块，继续分析下一条；
- **停止条件**：用户取消、单条超时、连接关闭、会话失效、`session.explain` 不存在、MSSQL SHOWPLAN 权限不足（会话级失败，继续跑只会得到 N 条相同错误）；
- **超时按单条语句计**（与 `executeQueryScript` 一致），总耗时另行记录；
- `estimated` 模式在只读连接上允许，即使语句是 `UPDATE/DELETE`（不执行）；
- `actual` 模式在只读连接上拒绝，且在执行前走生产环境危险语句确认（P1）；
- MSSQL 的每条语句都走一次原子 `ON → SQL → OFF`；MySQL / SQLite 直接逐条 `EXPLAIN`；
- **多语句不会执行前面的 DDL/DML**：例如脚本先 `CREATE TABLE` 再 `SELECT`，后者在估计计划阶段可能因对象不存在而失败；错误原样展示，不伪造计划；
- 错误映射复用 `shared/errors.ts`；为 MSSQL 的 SHOWPLAN 权限错误增加一条友好建议（按错误文本/错误号识别，不改写原始错误）；
- 语句数量不设硬上限（与 `query:execute-script` 一致），用户可随时取消。

### 4.4 MSSQL 实现（`MssqlSession.explain`）

#### 4.4.1 关键约束

SQL Server 文档明确：`SET SHOWPLAN_XML` **必须是批处理中唯一的语句**。因此不能在同一个 `execSql` 里拼 `SET ...; SELECT ...; SET ... OFF`，必须分三次批处理。同时：

- `tedious` 的单个 `Connection` 同一时刻只能有一个 `Request`，现有 `MssqlSession.run` 用 Promise 队列串行化；
- 但 `run()` 每次只把一个批处理放进队列。如果依次调用三次 `run()`，中间可能插入补全元数据等其它请求；而 SHOWPLAN 是**会话级**状态，其它查询会拿到计划而不是结果。

**必须把 ON → SQL → OFF 作为一个原子队列单元**，而不是三次独立 `run()`：

```ts
async explain(sql: string, options: ExplainOptions): Promise<ExplainResult> {
  if (options.mode === 'actual') {
    throw new Error('MSSQL 实际执行计划暂未支持。');
  }

  const actual = options.mode === 'actual';
  return this.enqueue(async () => {
    const startedAt = Date.now();
    await this.disablePlanCaptureRaw();
    const on = actual ? 'SET STATISTICS XML ON' : 'SET SHOWPLAN_XML ON';
    await this.execRaw(on);
    this.planCapture = actual ? 'statistics' : 'showplan';
    try {
      // 实际计划会返回查询结果；rowFilter 只保留 Showplan XML 行。
      const result = await this.execRaw(
        sql,
        actual ? looksLikeShowPlanRow : undefined,
      );
      const texts = collectShowPlanXml(result);
      return {
        format: 'mssql-showplan-xml',
        mode: actual ? 'actual' : 'estimated',
        text: texts.join('\n'),
        planCount: texts.length,
        ...
      };
    } finally {
      // 即使查询编译失败、被取消或超时，也要恢复会话状态
      await this.disablePlanCaptureRaw();
    }
  });
}
```

`execRaw` 与 `run` 共用 `execOn`，但**不再次入队**（否则在队列内部调用 `run()` 会死锁）；它使用 `execSqlBatch` 发送原始批处理，否则 `SET` 只会在 `sp_executesql` 作用域内生效：

```ts
private execRaw(sql: string, rowFilter?: (cells: RawCell[]) => boolean) {
  return execOn(
    this.connection,
    sql,
    [],
    (request) => { this.currentRequest = request; },
    true,       // execSqlBatch
    rowFilter,  // 实际计划只保留 XML 行
  );
}
```

#### 4.4.2 会话状态自愈

如果 `SET SHOWPLAN_XML OFF` / `SET STATISTICS XML OFF` 因连接中断失败，但连接对象仍被判断为存活，后续普通查询会一直返回计划。增加内部标记 `planCapture: 'none' | 'showplan' | 'statistics'`：

- `SET ON` 成功后标记对应模式，`OFF` 成功后置回 `none`；
- 任何进入 `run()` 的查询（含补全元数据）在开始前若标记不是 `none`，先用 SQL Batch 执行对应的 OFF；
- `close()` 不需要额外处理（物理连接关闭，状态消失）。

这是防御性措施，不替代 `finally`。

#### 4.4.3 结果提取

- `SHOWPLAN_XML` 的返回值是一个或多个结果集，每行通常只有一列，列名类似 `Microsoft SQL Server 2005 XML Showplan`；
- 不依赖列名，按值判断：`string` 且去掉首尾空白后以 `<ShowPlanXML` 开头；
- 脚本循环对每条语句单独调用 `session.explain`，因此 `planCount` 通常为 1；若数据库对单条语句返回多份计划，如实记录并在同一个计划块内分组；
- 计划文本超过一定大小（建议 5 MB）时仍返回，但渲染层默认折叠原始视图并提示，避免一次性渲染巨大文本。

#### 4.4.4 权限与错误

`SET SHOWPLAN_XML ON` 需要 `SHOWPLAN` 权限。权限不足时 SQL Server 返回明确错误（类似 `SHOWPLAN permission denied in database '...'`）。主进程保留原始错误，`shared/errors.ts` 增加一条建议文案即可，不伪造计划。该错误属于**会话级失败**：`MssqlSession.explain` 用带标记的错误抛出，脚本循环据此停止后续语句，避免 N 条重复错误。

#### 4.4.5 实际计划（P1，已实现）

```sql
SET STATISTICS XML ON;
<select sql>;
SET STATISTICS XML OFF;
```

与估计计划不同，这会**真正执行** SQL。实现约束：

- `ConnectionManager` 在开始前校验：**只允许只读 `SELECT`**，拒绝 `WITH`、`SELECT ... INTO`、`FOR UPDATE` / `FOR SHARE` / `LOCK IN SHARE MODE`；任何一条不符合就整体拒绝，不执行任何语句；
- 实际计划仍走 `execSqlBatch`，`ON → SQL → OFF` 原子队列；`execOn` 的 `rowFilter` 只保留 Showplan XML 行，查询结果集不进入内存；
- 实际计划 XML 的 `RunTimeInformation` 由 `utils/explain-plan.ts` 读取为 `actualRows` / `actualTimeMs`；
- 执行前二次确认；只读连接拒绝（即使 SQL 是 SELECT）；
- 入口和结果页都标注「实际计划 · 已执行 SQL」。

---

### 4.5 MySQL / Percona / MariaDB 实现

#### 4.5.1 估计计划

```ts
async explain(sql: string, options: ExplainOptions): Promise<ExplainResult> {
  if (options.mode === 'actual') {
    throw new Error('实际执行计划暂未支持。');
  }

  const statement = stripTrailingSemicolon(sql);
  try {
    // 默认 JSON：结构完整，便于渲染树
    const result = await this.query(`EXPLAIN FORMAT=JSON ${statement}`);
    return {
      format: 'mysql-explain-json',
      text: String(result.rows[0]?.[0] ?? ''),
      planCount: 1,
      ...
    };
  } catch (error) {
    // 旧版本 / 特定语句不支持 JSON：退回传统 EXPLAIN
    const result = await this.query(`EXPLAIN ${statement}`);
    return {
      format: 'explain-table',
      table: { columns: result.columns, rows: result.rows },
      note: '当前服务器不支持 EXPLAIN FORMAT=JSON，已退回表格计划。',
      ...
    };
  }
}
```

要点：

- **单条语句**：脚本循环把每条语句单独传给 `session.explain`；主进程再校验一次（去掉末尾分号后，不能包含顶层 `;`）。包含多条时返回 `UNSUPPORTED`，不静默取第一条。
- `EXPLAIN` 不执行用户 SQL，因此不需要危险确认；但语句不支持（如 DDL）时数据库会报语法错误，原样返回。
- 只读连接允许 `estimated`。
- JSON 结果在 `mysql2` 中通常是字符串，兼容 `Buffer`（`Buffer.isBuffer` → `toString('utf8')`）。
- JSON 说明（`EXPLAIN FORMAT=JSON` 的输出）可能包含 `"message": "..."` 等非计划字段；归一化失败时保留原始 JSON 并提示。
- **只在明确不支持 JSON 时降级**：例如错误指向 `FORMAT=JSON` 语法/版本不支持；普通语法错误、对象不存在、权限错误直接返回，不能再用一次 `EXPLAIN` 覆盖原始错误。
- MariaDB 的 JSON 结构与 MySQL 8 不完全一致（例如 `query_block`、`table`、`cost_info` 字段存在差异），归一化器按「已知字段 + 通用遍历」处理，不能假定与 MySQL 完全一致。
- Percona 走 MySQL 同一代码路径。

#### 4.5.2 实际计划（P1，已实现）

| 方言 | 语句 | 说明 |
|---|---|---|
| MySQL 8.0.18+ | `EXPLAIN ANALYZE <sql>` | 会执行；返回缩进树文本，`normalizeMysqlAnalyzeText` 解析 |
| MariaDB 10.x | `ANALYZE FORMAT=JSON <sql>` | 会执行；返回 JSON，读取 `r_rows` / `r_total_time_ms` / `r_loops` |
| Percona | 同 MySQL | 版本决定能力 |

同样只允许只读 `SELECT`，执行前二次确认，只读连接拒绝；实际计划结果标注「已执行 SQL」。

### 4.6 SQLite 实现

```ts
async explain(sql: string, options: ExplainOptions): Promise<ExplainResult> {
  if (options.mode === 'actual') {
    throw new Error('SQLite 没有实际执行计划。');
  }
  const startedAt = Date.now();
  const result = await this.query(`EXPLAIN QUERY PLAN ${stripTrailingSemicolon(sql)}`);
  return {
    dialect: 'sqlite',
    mode: 'estimated',
    format: 'sqlite-query-plan',
    table: { columns: result.columns, rows: result.rows },
    planCount: 1,
    elapsedMs: Date.now() - startedAt,
  };
}
```

要点：

- `EXPLAIN QUERY PLAN` 不执行 SQL，只返回计划行；SQLite P0 只做表格计划，不强行拼树。
- 走现有 `SqliteSession.query` / worker，与普通查询共用超时与取消；取消会终止 Worker，会话需要重连（与既有行为一致）。
- 只读连接允许 `estimated`。
- 多语句由脚本循环逐条处理；SQLite 的 `;` 分句由渲染层完成。

---

## 5. 渲染层设计

### 5.1 状态归属

执行计划结果与视图模式按标签保存，放在 `App`（与 `runs` 同级），不要放进 `Workspace` 组件局部状态，否则切换标签会丢失：

```ts
interface ExplainRunState {
  status: 'idle' | 'running' | 'done' | 'error';
  /** 整段脚本的结果；多条语句按顺序堆叠。 */
  result: ExplainScriptResult | null;
  error: QueryError | null;
  requestedAt: number | null;
}

const [explainRuns, setExplainRuns] = useState<Record<string, ExplainRunState>>({});
const [resultViews, setResultViews] = useState<Record<string, 'results' | 'plan'>>({});
/** 执行计划页内部的子视图；默认图形，表格计划自动使用 'table'。 */
const [planViews, setPlanViews] =
  useState<Record<string, 'graph' | 'tree' | 'raw' | 'table'>>({});
```

- 执行普通查询**不清空**执行计划；执行计划也不清空上一次结果；
- 关闭标签时同时清理 `runs`、`explainRuns`、`resultViews`、`planViews`、`runningTabs`、`runningRequests`；
- 取消沿用 `runningRequests.current[tab.id]` 与「执行 / 取消」按钮；
- 会话重建/重连后，上一次计划仍可显示，但标题栏标注「来自上一次会话」；
- 解析失败时 `planViews[tab.id]` 自动切到 `'raw'`；MySQL 表格计划没有图形/树，直接显示表格。

### 5.2 组件与文件

| 文件 | 变更 |
|---|---|
| `src/renderer/src/App.tsx` | 新增 `explainQuery`、`explainRuns`、`resultViews`；传给 `Workspace` |
| `src/renderer/src/components/Workspace.tsx` | 结果区标题栏增加「结果 / 执行计划」切换；渲染 `ExplainPlanView`；新增 `onExplain` 属性 |
| `src/renderer/src/features/editor/SqlEditor.tsx` | 工具栏入口、右键菜单「查看执行计划」；`shortcuts.explain` 键位映射；`onExplain` 属性 |
| `src/renderer/src/components/ExplainPlanView.tsx`（新增） | 执行计划页容器：按语句堆叠计划块、图形 / 树 / 原始子视图切换、节点详情、表格计划、错误/空状态 |
| `src/renderer/src/components/ExplainPlanGraph.tsx`（新增） | 图形视图：DOM 节点卡片 + SVG 连线、平移/缩放/适配/折叠、选中联动 |
| `src/renderer/src/utils/explain-plan.ts`（新增） | 纯逻辑：MSSQL XML / MySQL JSON → 统一节点树；表格计划摘要 |
| `src/renderer/src/utils/plan-layout.ts`（新增） | 纯逻辑：节点树 → 图形视图坐标与边列表（可 Node 单测） |
| `src/renderer/src/styles.css` / `explain.css`（新增） | 计划图、节点卡片、连线、缩放控件、计划树、代价条、节点详情、原始计划、视图切换样式（深/浅色）；`explain.css` 在 `main.tsx` 引入 |
| `src/shared/settings.ts` | `shortcuts.explain` 默认 `Ctrl+Shift+E`，迁移旧设置 |
| `src/renderer/src/features/settings/*` | 设置面板快捷键项增加「执行计划」（按现有快捷键配置方式） |

### 5.3 统一计划模型

```ts
export interface ExplainPlanNode {
  id: string;
  /** 物理操作，如 Nested Loops / Index Seek / Table Scan。 */
  operation: string;
  /** 逻辑操作，如 Inner Join / Aggregate。 */
  logicalOperation?: string;
  /** 对象描述，如 dbo.users 或 dbo.users.IX_users_email。 */
  object?: string;
  /** 估算行数。 */
  estimatedRows?: number;
  /** 估算总代价（子树）。 */
  estimatedCost?: number;
  /** MSSQL：运算符自身代价（子树代价 − 子节点子树代价，含重复执行摊销）。 */
  operatorCost?: number;
  /** 代价占比 0～100；MSSQL 按运算符自身代价 / 语句总代价，其他方言按子树代价归一化。 */
  costPercent?: number;
  /** 实际计划的运行数据；估计计划为空。 */
  actualRows?: number;
  actualTimeMs?: number;
  /** MSSQL：该操作在并行分支中执行（Showplan `Parallel="1"`）。 */
  parallel?: boolean;
  /** 警告：隐式转换、无统计信息、溢出、并行等。 */
  warnings: string[];
  /** 详情面板使用的原始键值（谓词、输出列、内存授予等）。 */
  details: Array<{ label: string; value: string }>;
  children: ExplainPlanNode[];
}

export interface ExplainPlanTree {
  root: ExplainPlanNode;
  /** 展示用摘要，例如总代价、估算行数、警告数。 */
  summary: Array<{ label: string; value: string }>;
  /** MSSQL：计划中是否存在并行操作。 */
  parallel?: boolean;
  /** MSSQL 实际计划的并行度（QueryPlan `DegreeOfParallelism`）；估计计划通常没有。 */
  degreeOfParallelism?: number;
  /** 无法归一化时的提示。 */
  parseError?: string;
}
```

归一化函数签名：

```ts
export function normalizeExplainPlan(result: ExplainResult): ExplainPlanTree;
export function normalizeMssqlShowplan(xml: string): ExplainPlanTree;
export function normalizeMysqlExplainJson(json: string): ExplainPlanTree;
```

### 5.4 MSSQL Showplan XML 解析

实现建议：

- 使用 `fast-xml-parser`（`ignoreAttributes: false`，保留属性），它同时能在浏览器与 Node 运行，便于纯逻辑测试；
- 加到 `devDependencies`（Vite 会打包进 `out/renderer`），**不要**移到 `dependencies`，避免 electron-builder 复制整包；
- 不把 XML 直接塞进 `innerHTML`；所有文本通过 React 文本节点渲染，避免 XSS/脚本执行。

遍历算法：

1. 找到所有 `StmtSimple`（多语句时逐个生成根）；
2. 在 `QueryPlan` 下找顶层 `RelOp`；
3. `RelOp` 的直接子节点是它内部操作元素（`NestedLoops`、`IndexScan`、`Hash` 等）里的 `RelOp`；递归时**遇到第一个 `RelOp` 就停止**，避免把孙节点当成子节点；
4. 取属性：`PhysicalOp`、`LogicalOp`、`EstimateRows`、`EstimatedTotalSubtreeCost`、`AvgRowSize`、`Parallel`；
5. 对象：在子树中找 `Object` 的 `Database`/`Schema`/`Table`/`Index`/`Alias`；
6. 警告：`Warnings` 下的元素名（如 `NoJoinPredicate`、`ColumnsWithNoStatistics`、`SpillToTempDb`、`PlanAffectingConvert`）转成可读文本；`MissingIndexes` / `MissingIndexGroup` / `ColumnGroup` 解析为「缺失索引建议」（表、Impact、EQUALITY/INEQUALITY/INCLUDE 列，并生成 `CREATE NONCLUSTERED INDEX` 建议 SQL）；
7. 代价占比：MSSQL 与 SSMS 的「成本 %」一致，运算符自身代价 = 本节点 `EstimatedTotalSubtreeCost` − 所有直接子节点的 `EstimatedTotalSubtreeCost`，再除以根节点 `EstimatedTotalSubtreeCost`（语句总代价）；根节点不再固定 100%。不能直接用 `EstimateIO + EstimateCPU`：它们是单次执行代价，嵌套循环内侧节点按 rebinds 重复执行时会全部显示 0%。MySQL / SQLite 没有同等语义，仍按 `node.estimatedCost / root.estimatedCost * 100` 归一化；
8. 解析失败（非法 XML、结构变化）时返回 `parseError`，UI 自动切到原始计划。

实际计划（P1）额外读 `RunTimeInformation/RunTimeCountersPerThread` 的 `ActualRows`、`ActualElapsedms`，多线程时求和。

节点详情与查询摘要补充（W-20261209-09）：

- RelOp 属性：`EstimatedRowsRead`、`TableCardinality`、`EstimatedExecutionMode`、`EstimateIO`、`EstimateCPU`、`AvgRowSize`、rebind/rewind；
- Object：`IndexKind`、`Storage`、别名；
- 运算符细节：`Ordered` / `ScanDirection` / `ForcedIndex` / `Lookup`，`Predicate` / `Residual` / `ProbeResidual` / `PassThru` / `StartupExpression` / `TopExpression` / `SetPredicate`，`SeekPredicates`（ScanType / Seek 列 / Seek 值），Hash 建立/探测键，OrderBy、GroupBy、OutputList、OuterReferences、DefinedValues；
- 实际运行：按线程汇总 `ActualRows`、`ActualRowsRead`、`ActualExecutions`、`ActualCPUms`、`ActualLogicalReads`、`ActualPhysicalReads`、`ActualReadAheads`、LOB 读、`Batches`、线程数，以及 `ThreadStat` 的 `UsedThreads` / `Branches`；
- 查询摘要：`QueryTimeStats`（执行耗时/执行 CPU）、`MemoryGrantInfo`（内存授予/内存峰值，KB/MB/GB）、`WaitStats`（等待类型/耗时/次数，最多 3 项）；
- UI：节点详情固定在计划块右侧（340px，窄窗口 280px），长谓词/输出列自动换行，不再底部横条。

并行计划识别（W-20261209-06）：

- `RelOp/@Parallel` 为 `1`/`true`，或 `PhysicalOp="Parallelism"`（Gather/Repartition/Distribute Streams）时，节点标记 `parallel=true`；
- `QueryPlan/@DegreeOfParallelism` 是实际计划的并行度（DOP）；估计计划通常没有该属性，因此只显示「并行」不显示 DOP；
- 摘要固定输出「并行计划 是/否」，并行时追加「并行度 N」（有 DOP 时）和「并行节点 N」；非并行且存在 `QueryPlan/@NonParallelPlanReason` 时显示「未并行原因」；
- 图形节点显示三条竖线的并行图标 + 左侧亮条，树节点显示图标 +「并行」文本，计划块标题显示「并行」或「并行 ×DOP」，节点详情显示「并行执行 是」。

### 5.5 MySQL JSON 解析

- 顶层通常是 `{ "query_block": { ... } }`；
- 递归处理结构键：`query_block`、`nested_loop`（数组）、`table`、`ordering_operation`、`grouping_operation`、`duplicates_removal`、`union_result`、`subqueries`、`materialized_from_subquery`、`optimized_away_subqueries`、`update_value_subqueries` 等；
- 带 `table_name` 的对象生成表节点：`access_type` 作为操作（如 `ALL` → 全表扫描），`key` 作为使用索引，`rows_examined_per_scan` 作为估算行数，`cost_info` 作为代价；
- 无法识别的键保留在 `details`，不丢弃信息；
- JSON 非法或结构未知时返回 `parseError`，保留原文；
- MariaDB 的 `ANALYZE FORMAT=JSON` 额外读取 `r_rows` / `r_total_time_ms` / `r_loops` 作为 `actualRows` / `actualTimeMs`。

MySQL 8.0.18+ 的 `EXPLAIN ANALYZE` 返回缩进树文本，由 `normalizeMysqlAnalyzeText` 解析：

```
-> Limit: 1 row(s)  (cost=0.65 rows=1) (actual time=1.31..1.31 rows=1 loops=1)
    -> Table scan on users  (cost=0.25 rows=1) (actual time=0.10..0.20 rows=1 loops=1)
```

- 按每级 4 个空格识别深度；
- `(cost=... rows=...)` → `estimatedCost` / `estimatedRows`；
- `(actual time=a..b rows=n loops=k)` → `actualTimeMs=b` / `actualRows=n`，`loops` 进详情；
- `on <table>` 提取对象名；
- 多个根节点时用 `Batch` 合成根。

### 5.6 表格计划

MySQL 传统 `EXPLAIN` / SQLite `EXPLAIN QUERY PLAN` 直接复用 `ResultGrid`：

- 列头、复制、导出、单元格查看器全部复用现有能力；
- 标题栏标注「表格计划」，并在上方显示一行摘要（扫描类型、使用索引等能从列里读出的字段）；
- 不做伪树形转换，避免把表格信息「美化」成不准确的树。

### 5.7 原始计划

- `<pre className="explain-raw">`，等宽字体、可横向/纵向滚动；
- 提供「复制」与「保存为文件…」：复用 `saveExportText`，按格式使用 `.sqlplan`（MSSQL）/ `.json`（MySQL JSON）/ `.txt`；
- 超过 5 MB 时默认只显示前 1 MB，并提供「显示全部」按钮，避免卡顿。

### 5.8 图形化计划（方案 A：DOM + SVG 自研布局）

**依赖**：不引入 React Flow / dagre / elkjs；只在 `devDependencies` 增加 `fast-xml-parser`（解析 Showplan XML，Vite 打包进 `out/renderer`）。

**组件分层**

```
ExplainPlanView
  ├─ 子视图切换：图形 / 树 / 原始 / 表格
  ├─ ExplainPlanGraph
  │    ├─ 缩放容器（transform）+ 原生滚动视口（左右/上下滚动条）
  │    ├─ 节点卡片层（DOM，绝对定位）
  │    ├─ 连线层（SVG，与节点层同尺寸）
  │    └─ 选中节点 → 详情面板（与树视图共用）
  └─ utils/plan-layout.ts（纯逻辑，Node 可测）
```

**布局算法（`utils/plan-layout.ts`）**

1. **展平**：DFS 遍历 `ExplainPlanNode`，记录 `depth`；用 `visited` 集合去重（异常计划可能出现共享子树），遇到已访问节点只加边、不再展开，防止环导致死循环。
2. **尺寸**：节点固定宽度（建议 220px）和最小高度（建议 64px，内容多时增高）；水平间距 56px，垂直间距 16px。
3. **子树高度**：叶子节点高度即自身高度；非叶子为所有可见子节点高度之和加间距；折叠节点按叶子处理。
4. **坐标**：从左到右布局（根在左、数据源在右，和 SSMS 阅读方向一致）；`x = depth * (nodeWidth + gapX)`；子节点自上而下排列；父节点 `y` 取第一个和最后一个子节点中心的平均值，保持视觉居中。
5. **多根**：同一条语句返回多份计划时根节点纵向堆叠；多语句是多个独立计划块，每块各自一张图，不共用画布。
6. **边**：输出 `{ from, to, rows, width }`；SVG 用三次贝塞尔或正交折线，箭头在父节点一侧；线宽按子节点行数缩放（对数映射到 1.25～4px：同计划内相对比例 × 绝对行数阻尼，实际计划优先用 `actualRows`），箭头 marker 用 `userSpaceOnUse` 固定尺寸，不随线宽放大。
7. **输出**：`{ nodes: LayoutNode[], edges: LayoutEdge[], width, height }`，`width/height` 用于适配视图。

**交互**

- 平移：在空白处按下并拖动，或直接拖动原生滚动条，更新滚动视口的 `scrollLeft/scrollTop`；
- 缩放：滚轮以光标为中心缩放（0.25～2）；缩放后按光标锚点恢复滚动位置；
- 适配：双击空白处调用 `scale = min(containerWidth / planWidth, containerHeight / planHeight, 1)`，留 24px 内边距；
- 图形内部不放浮动控件条；导出 SVG 放在计划块标题，导出完整布局，不受当前缩放/折叠影响（W-20261209-07）；
- 计划放大到超出视口时保留原生左右/上下滚动条，不再把超宽内容裁掉（W-20261209-05）；
- 折叠：节点卡片上的折叠按钮切换子树可见性，重新计算布局；
- 选中：点击/键盘 Enter 选中节点，详情面板与树视图共用；
- DOM 卡片使用 `button` 或 `role="button"` + `tabIndex`，图形视图是增强，树视图保留为无障碍基线。

**性能与边界**

- 布局 O(n)，用 `useMemo` 缓存；只在树、折叠集合变化时重算；
- 1000 节点以内 DOM + SVG 正常；超过 1000 默认折叠深度 ≥3 的节点并提示，提供「展开全部」；
- 节点搜索与代价过滤只加 class，不重建布局；选中节点用边邻接表高亮其子树；
- 导出 SVG 由 `utils/plan-svg.ts` 根据布局直接生成独立 SVG（矩形/文本/path），不序列化 DOM，也不依赖应用样式；
- 节点文本单行省略，完整值放 `title` 与详情面板；
- 不把整棵树的原始 XML/JSON 塞进 DOM，原始视图单独按需渲染。

**主题与图标**

- 节点背景、边框、连线、代价色阶全部使用现有 CSS 变量，深/浅色主题各验证一次；
- 代价色阶建议绿（低）→ 琥珀（中）→ 红（高），并保证文字对比度；
- 操作图标在现有 `Icon.tsx` 增加约 8 个通用图标（scan / seek / join / sort / aggregate / parallel / spool / dml），不使用 SSMS 的专有图标资源。

**测试**

- `plan-layout` 纯逻辑用例：单节点、链式、宽树、左右不均衡、折叠、DAG 共享节点、环保护、多根、坐标边界；
- 组件层面：节点数量、边数量、点击选中、折叠后布局变化；
- E2E：真实 Electron 中断言 SVG 边与节点卡片存在，点击节点后详情出现。

---

## 6. 失败与边界

| 场景 | 行为 |
|---|---|
| MSSQL 无 `SHOWPLAN` 权限 | 原始错误 + 建议联系 DBA 授予权限；不重试 |
| MSSQL SQL 编译错误（对象不存在/语法错） | 返回数据库错误；`finally` 仍执行 `SET SHOWPLAN_XML OFF`，会话继续可用 |
| MSSQL `SET SHOWPLAN_XML OFF` 失败 | 记录 `showPlanXmlOn` 标记；下一次查询前自动补一次 OFF；连接失效则按 `connectionClosed` 处理 |
| 多语句脚本 | 渲染层按方言拆分，主进程逐条分析；每条一个计划块纵向堆叠；单条失败继续下一条 |
| 前一条 DDL/DML 的依赖 | 估计计划不执行前面的语句，后续语句可能因对象不存在而失败；错误原样显示在该语句块，不伪造计划 |
| 脚本为空 / 全是注释 | 不发起请求，提示「没有可分析的语句」 |
| MSSQL `USE` / `SET` / `DECLARE` 等非计划语句 | 不返回计划；提示「该语句不产生执行计划」 |
| MySQL `FORMAT=JSON` 不支持 | 自动退回传统 `EXPLAIN`，`note` 说明；两者都失败才报错 |
| MySQL DDL / 不支持的语句 | 返回数据库语法错误，不伪装成计划 |
| 临时表/会话变量 | 必须在同一标签会话执行；不新建连接 |
| 只读连接 | `estimated` 允许；`actual` 拒绝并提示 |
| 超时 | 取消当前请求；MSSQL 随后仍执行 OFF；返回超时错误 |
| 取消 | 与查询一致；会话失效时提供重连入口 |
| 计划解析失败 | 保留原始 XML/JSON，提示「结构解析失败，可查看原始计划」；不显示半棵树、不画半张图 |
| 图形布局异常/节点过多 | 自动切到树视图并提示；不阻塞原始计划查看 |
| 超大计划 | 原始视图分页/折叠；树/图形只渲染展示字段，不渲染全部属性文本 |
| 跨服务器 / 链接服务器 | P0 不特殊处理；由数据库返回错误 |

---

## 7. 分阶段

### P0 — MVP（本次）

- `DatabaseSession.explain` + MSSQL / MySQL / MariaDB / SQLite 估计计划；
- `query:explain` IPC、逐条分析、超时/取消、只读校验；
- 查询编辑器入口：工具栏按钮、编辑器右键、`Ctrl+Shift+E`；
- 结果区「结果 / 执行计划」切换；
- 执行计划页：**图形视图（方案 A：DOM + SVG 自研布局）** + 树视图 + 原始计划；MySQL / SQLite 表格回退；
- **多语句按顺序逐条分析，计划块纵向堆叠**；单条失败继续下一条；
- 节点详情、代价占比、警告徽标、折叠、平移/缩放/适配视图；
- 布局与归一化纯逻辑测试 + 真实实例联调。

**验收标准**：在 MSSQL/MySQL/SQLite 上，对单条 `SELECT` 能显示图形计划与树计划；对多语句脚本能按顺序显示多个计划块，某条失败不影响后续；图形节点/边与归一化树一致；MSSQL 的 `UPDATE/DELETE` 估计计划不修改数据；关闭/切换标签不丢失计划；取消与超时后会话仍可继续查询；1000 节点以内的计划可正常平移/缩放。

> 如果排期紧张，图形视图可以整体后移到 P1；`ExplainResult`、归一化树与 IPC 不随之变化，后移只影响渲染层。

### P1 — 实际计划（已实现，2026-12-09）

- MSSQL `SET STATISTICS XML ON`、MySQL `EXPLAIN ANALYZE`、MariaDB `ANALYZE FORMAT=JSON`；
- **只允许只读 SELECT**：拒绝 `WITH`、`INTO`、`FOR UPDATE` / `FOR SHARE` / `LOCK IN SHARE MODE`；执行前二次确认，只读连接拒绝；
- 实际计划会执行 SQL，查询结果集丢弃，只保留计划；MSSQL 用 `rowFilter` 避免大结果集进内存；
- 实际行数、实际耗时已在图形/树/详情中展示；MySQL 缩进树文本、MariaDB JSON 实际字段已归一化。
- **剩余到 P2**：缺失索引建议、计划导出（`.sqlplan` / SVG / PNG / 文本）。

### P2 — 对比与扩展（基本完成）

- **已实现**：MSSQL `MissingIndexes` 缺失索引建议（表/Impact/列 + 建议 SQL，可复制）；原始计划复制与保存（`.sqlplan` / `.json` / `.txt`）。
- **已实现**：两次计划对比（「对比上次」指标表 + 新增/移除节点；SQL 变化提示）。
- **已实现**：与查询历史关联（查询历史「查看执行计划」回到原连接/原库生成估计计划）。
- **已实现**：计划节点搜索（操作/对象/详情）、按代价阈值过滤、选中节点子树高亮。
- **已实现**：>1000 节点自动折叠深层节点 + 「展开全部」；图形视图导出 SVG。
- 仍待：PNG 导出；真正的共享子树（DAG）多父边高亮（当前布局对共享节点只布局一次）。

---

## 8. 测试与验收

### 8.1 纯逻辑测试

新增 `scripts/test-explain-plan.mjs`（`npm run test:explain-plan`）：

- MSSQL Showplan XML：
  - 单 `RelOp`、嵌套 `RelOp`、多语句 `StmtSimple`；
  - 对象名（数据库/schema/表/索引）、估算行数/代价、代价占比；
  - 警告（隐式转换、无统计信息、溢出）；
  - 非法 XML → `parseError`，不抛异常；
  - 属性缺失/大小写差异。
- MySQL JSON：
  - 单表 `query_block`、`nested_loop`、`ordering_operation`、`grouping_operation`；
  - `table_name` / `access_type` / `key` / `rows_examined_per_scan` / `cost_info`；
  - 未知结构保留在 `details`；
  - 非法 JSON → `parseError`。
- MySQL `EXPLAIN ANALYZE` 缩进树文本：深度、`cost/rows`、`actual time/rows/loops`、`on <table>` 对象名、空文本 → `parseError`。
- MariaDB 实际 JSON：`r_rows` / `r_total_time_ms` / `r_loops` → `actualRows` / `actualTimeMs` / 详情。
- 实际计划语句校验：`SELECT` 允许；`WITH`、`SELECT ... INTO`、`FOR UPDATE` / `FOR SHARE` / `LOCK IN SHARE MODE` 拒绝；字符串里的 `into` 不误判。
- MSSQL `MissingIndexes`：Impact、EQUALITY/INEQUALITY/INCLUDE 列、生成的 `CREATE NONCLUSTERED INDEX` 建议；相同建议去重。
- 搜索/大计划：`explainNodeMatchesQuery` 命中操作/对象/详情；`deepPlanNodeIds` 只收集深度达标且有子节点的 id。
- SVG 导出：包含节点文本、边、标题，XML 特殊字符被转义。
- 表格计划：列/行原样保留，不伪造树。
- 多语句结果：语句顺序与输入一致、单条失败不影响后续、`total` 与实际分析数在取消/超时时的关系。
- 图形布局（`utils/plan-layout.ts`）：
  - 单节点、链式、宽树、左右不均衡；
  - 折叠后子树隐藏、重新计算高度；
  - DAG 共享节点只布局一次、仍保留多条边；
  - 环保护（异常数据不死循环）；
  - 多根纵向堆叠、坐标/边界不为负；
  - 边宽随行数缩放（1.25～4px 对数映射）；MSSQL 代价占比按运算符自身代价计算（与 SSMS 一致），其他方言根节点占比 100%。
- token/大小限制：超大原始文本的截断逻辑。

样本计划放 `scripts/fixtures/explain/`（真实实例导出后脱敏：去掉库名/表名/用户名中的敏感信息）。

### 8.2 主进程联调

- `npm run check:mssql` 扩展或新增 `scripts/check-mssql-explain.mjs`：
  - 对 `SELECT`、`UPDATE ... WHERE`、不存在的表、无权限对象分别执行；
  - 断言返回 `mssql-showplan-xml`、`text` 以 `<ShowPlanXML` 开头；
  - 断言执行 `UPDATE` 估计计划前后行数不变；
  - 断言实际计划 `SET STATISTICS XML` 返回 `RunTimeInformation`，归一化后有 `actualRows`；
  - 断言编译错误后立即执行 `SELECT 1` 仍正常（计划捕获已恢复）。
- `npm run check:mysql` / `check:mariadb` 扩展：
  - `EXPLAIN FORMAT=JSON SELECT ...` 返回 JSON；
  - 不支持的语句返回错误；
  - 强制关闭 JSON（或模拟旧版本）时退回表格计划；
  - 实际计划：MySQL `EXPLAIN ANALYZE` 返回树文本并归一化；MariaDB `ANALYZE FORMAT=JSON` 读取实际字段；
  - 多语句数组逐条返回，单条错误不阻塞后续。
- SQLite 在 `e2e:sqlite` 中覆盖（见 8.3），不新增独立联调脚本。

### 8.3 构建与 E2E

- `npm run typecheck`
- `npm run test:explain-plan`
- `npm run test:settings`（新增快捷键默认值与迁移）
- `npm run build`
- `npm run e2e:sqlite`：在真实 Electron 里对 `SELECT` 点击「执行计划」，断言结果区出现「执行计划」页签；断言表格计划出现（SQLite 的 `EXPLAIN QUERY PLAN`），切回「结果」正常。SQLite 不产出图形/树，图形 UI 由 MSSQL/MySQL 联调覆盖；另用多语句脚本断言计划块按顺序堆叠、单条失败不阻塞后续。
- `npm run e2e:mssql`：真实 MSSQL 图形/树/原始/节点详情、多语句堆叠、**实际计划**（确认弹窗 → 「实际计划 · 已执行 SQL」）、**对比上次/节点搜索/代价过滤**。
- `npm run e2e:mysql`：真实 MySQL 图形/原始/节点详情（估计计划）。
- `npm run e2e:sqlite`：历史记录「查看执行计划」回到原连接生成 SQLite 表格计划。
- 真实实例人工验收：MSSQL / MySQL 8 / MariaDB 各一条查询，检查图形视图、树、原始计划、平移/缩放/适配、折叠、取消、超时、切换标签、关闭标签；再跑一个多语句脚本检查堆叠顺序与失败块。

### 8.4 人工验收清单

- [ ] MSSQL 估计计划：图形节点/边、树、节点详情、原始 XML。
- [ ] 节点详情：点击节点后显示在计划块右侧，MSSQL 至少能看到对象/索引类型、谓词/Seek、输出列/定义值、实际 CPU/读取/执行次数/线程，计划摘要看到执行耗时、内存授予和等待。
- [ ] 实际计划：MSSQL/MySQL 确认后执行 SELECT，标注「实际计划 · 已执行 SQL」，显示实际行数/耗时；UPDATE/WITH/INTO/FOR UPDATE 被拒绝且不执行。
- [ ] MSSQL 缺失索引建议：显示表/Impact/列与建议 SQL，可复制；在测试环境评估后再执行。
- [ ] 原始计划「复制 / 保存为文件…」：MSSQL `.sqlplan`、MySQL JSON `.json`，保存内容完整。
- [ ] 「对比上次」：第二次计划后出现按钮，指标表显示节点数/代价/行数/警告/缺失索引变化，SQL 改变时有提示。
- [ ] 节点搜索与代价过滤：匹配节点高亮、非匹配/低代价节点压暗；选中节点的子树保持可见。
- [ ] 计划块标题「导出 SVG」：导出当前语句完整计划（不依赖图形缩放/折叠状态）。
- [ ] 大计划（>1000 节点）自动折叠深层节点，「展开全部」可恢复；图形导出 SVG 可被浏览器打开。
- [ ] 图形视图：拖拽/滚动条平移、滚轮缩放、双击空白适配视图、折叠子树、点击节点联动详情；放大后出现左右/上下滚动条，能滚动看到最右侧节点；图形内没有浮动控件条遮挡节点。
- [ ] MSSQL 并行计划：摘要显示「并行计划 是/否」，并行节点显示「并行」徽标，计划块显示「并行」/「并行 ×DOP」；实际计划显示并行度，估计计划通常只显示「并行」。
- [ ] 节点卡片与 SVG 连线数量与归一化树一致；边宽随行数变化。
- [ ] MSSQL `UPDATE/DELETE` 估计计划：数据未变化。
- [ ] MSSQL 无权限账号：错误提示可理解。
- [ ] MySQL 8：JSON 计划图形/树；传统表格回退（模拟旧版本）。
- [ ] MariaDB：JSON 结构容错；与 MySQL 不同的字段不丢失。
- [ ] SQLite：`EXPLAIN QUERY PLAN` 表格计划，不显示图形/树。
- [ ] 选区 / 全文单条 / 全文多条三种取 SQL 方式。
- [ ] 多语句：计划块按语句顺序堆叠；中间某条失败时后续仍继续，失败块只显示错误。
- [ ] 执行计划与普通结果来回切换，不互相清空。
- [ ] 取消、超时后会话仍可用；取消多语句时停在当前语句。
- [ ] 深色 / 浅色主题、长计划文本滚动、窗口缩放后图形适配。
- [ ] 1000 节点左右的大计划：折叠/过滤可用，无长时间卡顿。

---

## 9. 风险与取舍

| 风险 | 说明 | 缓解 |
|---|---|---|
| 估计计划与实际不符 | 估计计划基于统计信息，不含实际行数/耗时 | 默认标注「估计计划」；P1 实际计划已提供（仅只读 SELECT） |
| MSSQL 会话状态污染 | SHOWPLAN/STATISTICS 是会话级；OFF 失败会让后续查询返回计划 | 原子队列 + `finally` + `planCapture` 自愈 |
| 实际计划误执行 | `SET STATISTICS XML` / `EXPLAIN ANALYZE` 会真正执行 SQL | 只允许只读 SELECT，拒绝 WITH/INTO/FOR UPDATE；执行前二次确认；ConnectionsManager 在开始前整体校验，任何一条不符合都不执行 |
| 实际计划结果集过大 | 实际计划会返回完整查询结果 | MSSQL `execOn` 的 `rowFilter` 只保留 Showplan XML 行；MySQL EXPLAIN ANALYZE 本身只返回树文本 |
| 缺失索引建议不完整 | Showplan 的 MissingIndexes 不含完整谓词/参数化信息，生成的索引名也是推测 | UI 明确标注「请在测试环境评估」；只生成建议 SQL，不自动执行 |
| 与补全元数据请求交错 | 队列按单次请求入队，ON/OFF 之间可能插入其它查询 | 整个 ON→SQL→OFF 作为一个 `enqueue` 单元 |
| 计划 XML 很大 | 复杂计划可能数 MB，渲染卡顿 | 原始视图截断/折叠；树/图形只保留展示字段 |
| 新增 XML 依赖 | `fast-xml-parser` 增加包体 | 纯 JS、体积小；留在 `devDependencies`，Vite 打包 |
| 图形布局超出视口 | 宽/深计划可能一屏放不下 | 滚轮缩放 + 适配视图 + 折叠子树；缩放后使用原生左右/上下滚动条和拖拽平移，超宽内容不会被裁掉 |
| 图形节点过多 | 数千节点 DOM + SVG 会变慢 | 超 1000 节点默认折叠深层、提示切树视图；布局 O(n) 并 memo |
| DAG / 异常计划 | 共享子树或环会让布局重复/死循环 | `visited` 去重 + 环保护；只保留边，不重复展开 |
| 图形可访问性 | 纯图形难以键盘/读屏使用 | 树视图作为等价基线；节点可 Tab/Enter，详情面板共用 |
| MySQL 版本差异 | JSON 格式、`EXPLAIN ANALYZE` 支持版本不同 | 运行时降级到表格；实际计划做版本/错误检测 |
| 权限差异 | MSSQL SHOWPLAN、MySQL 对象权限 | 原样报错 + 建议；不降级为假计划 |
| 只读连接误执行 | 实际计划会执行 SQL | P0 只做估计；P1 只读拒绝 + 危险确认 |
| 查询历史噪声 | 计划请求不是用户查询 | 不写历史；日志不记 SQL |
| 多语句脚本耗时 | 逐条分析可能比执行更慢，脚本很长时等待久 | 单条超时 + 取消；计划块按顺序返回，可先看前面的结果 |
| 多语句依赖 | 估计计划不执行前面的 DDL/DML，后续语句可能因对象不存在失败 | 错误显示在对应语句块；文档明确提示需先手动执行建表等前置语句 |
| 计划块过多 | 几十条语句会堆叠很高 | 每个计划块可折叠；顶部显示成功/失败统计；必要时只保留失败块展开 |

---

## 10. 已确认与待确认

**已确认（2026-12-08）**

1. **入口在查询编辑器**：工具栏「执行」旁按钮 + 编辑器右键 + 快捷键，不在对象树/结果网格另设入口。
2. **展示在现有结果区**：不新开标签、不弹独立窗口，用「结果 / 执行计划」切换。
3. **图形化采用方案 A**：DOM 节点 + SVG 连线 + 自研 tidy tree 布局，不引入 React Flow / dagre / elkjs；P0 默认图形视图，树视图作为等价基线。
4. **估计计划默认，实际计划 P1 已实现**：实际计划只允许只读 SELECT，执行前二次确认，只读连接拒绝；不再执行 DML。
5. **SQLite 纳入 P0**：`EXPLAIN QUERY PLAN` 只产出表格计划，用于覆盖入口与结果区切换，并作为 `e2e:sqlite` 的测试载体。
6. **多语句全部分析**：编辑器选区或全文按方言拆分后逐条生成计划，结果按语句顺序纵向堆叠，和查询结果一致；单条失败继续下一条。

**待确认 / 实现时决定**

1. **快捷键**：默认 `Ctrl+Shift+E`（可在设置改键），是否合适？
2. **是否记录查询历史**：推荐不记录（执行计划是元数据操作）；如果希望回溯，后续可作为 P2 的独立「计划历史」。
3. **MySQL 默认格式**：推荐默认 `FORMAT=JSON`（树完整），失败自动退回表格；是否需要在设置里让用户选择默认表格？
4. **图形视图排期**：本文按 P0 交付设计；若排期紧张，可按 §7 整体后移到 P1，契约与解析层不变。
5. **计划块高度**：多语句堆叠时每个图形块固定高度（如 320px）还是按内容自适应，实现时按真实计划样本再调。
