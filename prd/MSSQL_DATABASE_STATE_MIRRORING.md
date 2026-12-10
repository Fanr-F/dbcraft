# DBCraft — MSSQL 数据库状态与数据库镜像展示设计

| 项目 | 内容 |
|---|---|
| 文档状态 | P0 已实现（W-20261209-17）；普通在线库不显示括号（W-20261209-18）；`test:mssql` / `check:mssql-multidb` / `e2e:sqlite` 通过；真实数据库镜像环境待人工验收 |
| 关联需求 | 看到正在恢复的数据库；数据库配置了数据库镜像时显示镜像状态；镜像 secondary 也要显示 |
| 目标读者 | 产品、研发、测试 |
| 创建日期 | 2026-12-09 |
| 前置阅读 | `prd/OBJECT_SEARCH_DESIGN.md`、`prd/EXECUTION_PLAN_DESIGN.md`、`src/shared/ipc-contract.ts`、`src/main/services/DatabaseSession.ts`、`src/main/services/mssql/MssqlSession.ts`、`src/renderer/src/components/ObjectTree.tsx` |

> 本文是独立设计稿，不直接改写 `prd/PRD.md`。实现后需要在 `prd/PROJECT_MASTER.md` §6 追加变更记录，并按真实实例验收情况更新 §5 与 `prd/FEATURE_MATRIX.md`。

---

## 0. 一句话方案

> 扩展 `schema:databases` 返回的 `DatabaseInfo`：MSSQL 的 `databases()` 改为读取 `sys.databases` + `sys.database_mirroring`，把 `RESTORING` 等非在线数据库和镜像 secondary 一并列出；对象树在数据库名后用括号显示状态，例如 `db_name (主体，已同步)`；不可访问的库只展示、不展开、不执行；查询下拉、对象搜索、数据库导出、补全等所有会 `USE` 或跨库读取的入口过滤掉不可访问库。

---

## 1. 背景与目标

### 1.1 用户问题

当前 MSSQL 对象树的数据库列表只显示「能访问且 ONLINE」的库：

```sql
SELECT name FROM sys.databases
WHERE HAS_DBACCESS(name) = 1 AND state = 0
ORDER BY name
```

这导致三类信息看不到：

1. **正在恢复的数据库**：`state = 1 RESTORING`、`2 RECOVERING`、`3 RECOVERY_PENDING` 等状态的库被 `state = 0` 过滤掉。
2. **数据库镜像的 mirror（secondary）**：镜像服务器上的镜像库长期处于 `RESTORING`，且 `HAS_DBACCESS` 返回 `0`，因此完全不会出现在列表里。
3. **镜像同步状态**：即使 principal 上的库可见，当前 UI 也没有角色、同步状态、伙伴服务器等任何镜像信息。

用户连接的可能是 principal，也可能是 mirror。两边都应该能看到「这个库正在恢复 / 它是镜像的哪一侧 / 同步是否正常」。

### 1.2 现状与缺口

| 位置 | 现状 |
|---|---|
| `MssqlSession.databases()` | 过滤 `HAS_DBACCESS(name) = 1 AND state = 0`；只返回 `name` + `current` |
| `DatabaseInfo` | 只有 `name` / `current`，没有状态、可访问性、镜像信息 |
| `ObjectTree` | 默认每个数据库都可展开、可加载对象、可右键新建/导出/搜索 |
| 查询工具栏数据库下拉 | 直接使用 `databasesByTab`，没有可访问性过滤 |
| 对象搜索 | 「所有可见库」会遍历 `session.databases()`，没有可访问性过滤 |
| 数据库导出 | 连接级入口直接使用 `schema:databases` 的结果选择目标库 |
| SQL 补全 | `databases` 候选直接使用 `databasesByTab` |

如果只把不可访问的库塞进 `databases()` 而不加保护，展开、搜索、导出、补全都会对 `RESTORING` 库发起跨库查询并报错。因此本设计必须同时处理「显示」和「不可操作」两条路径。

### 1.3 术语

| 术语 | 本文含义 |
|---|---|
| principal | 数据库镜像中当前可读写的一侧 |
| mirror / secondary | 数据库镜像中处于恢复状态、等待故障转移的一侧；本设计按「镜像库」实现 |
| witness | 数据库镜像的见证服务器，只为自动故障转移提供仲裁 |
| RESTORING | `sys.databases.state = 1`；可能是镜像 secondary、日志传送 secondary、或正在执行 `RESTORE ... WITH NORECOVERY` 的库 |
| 不可访问 | 本会话不能 `USE`，也不能对它执行跨库 `schema` / `Ddl` / 查询；不等于「用户完全没有权限」 |

> 本设计主要覆盖 **SQL Server 数据库镜像（Database Mirroring）**。Always On 可用性组的 secondary 在 `sys.databases` 里通常是 `ONLINE`，数据源和角色语义不同，见 §2.5。

### 1.4 范围

**本次（P0）**

- MSSQL `databases()` 返回所有需要展示的数据库，包括非 ONLINE 状态。
- 返回数据库状态、可访问性、只读/备用状态、镜像角色、镜像状态、安全级别、伙伴/见证服务器等字段。
- 对象树在数据库名后用括号显示数据库状态、镜像角色和镜像同步状态，例如 `db_name (主体，已同步)`。
- 不可访问的数据库在对象树中可见，但不可展开、不可加载对象、不可 `USE`、不可新建/导出/搜索。
- 查询工具栏数据库下拉、表设计目标库、对象搜索范围、数据库导出目标库、SQL 补全数据库候选全部过滤不可访问库。
- 镜像信息读取失败时降级为「只有状态、没有镜像信息」，不能因为权限或版本差异导致整个数据库列表加载失败。

**P1（建议后续）**

- 数据库状态详情弹窗：完整展示镜像伙伴、见证服务器、连接超时、redo 队列、LSN 等字段。
- 恢复进度：从 `sys.dm_exec_requests` 读取 `RESTORE DATABASE` 的 `percent_complete`（需要 `VIEW SERVER STATE`），仅作为附加信息，不伪造进度。
- 镜像状态自动刷新：连接展开且存在镜像库时，低频轮询 `schema:databases`。
- 连接失败提示：连接配置指向正在恢复/镜像中的库时，提示改用 `master` 等可访问库连接。

**非目标**

- 不实现镜像配置、启动/停止镜像、故障转移、强制服务等管理操作。
- 不实现 Always On 可用性组的 replica 监控（见 §2.5）。
- 不把「不可访问」描述成安全边界；它只是本会话当前能否访问。

### 1.5 设计原则

| 原则 | 说明 |
|---|---|
| **显示与可操作性分离** | 能看到状态，不代表能展开/查询；用 `accessible` 显式表达。 |
| **不伪造状态** | SQL Server 返回什么就展示什么；权限不足时显示「未知/不可用」，不猜测同步状态。 |
| **不破坏现有方言** | `state` / `mirroring` / `accessible` 都是可选字段；MySQL / MariaDB / SQLite 不填即保持原行为。 |
| **状态在 SQL Server 侧计算** | 渲染层不拼 `sys.databases` 查询，不根据 `state_desc` 文本猜状态；`state` 数值映射放到共享纯逻辑。 |
| **不可访问库不参与元数据加载** | 对象树懒加载、搜索、补全、导出都必须跳过，避免把「显示」变成一串错误提示。 |
| **单个查询失败可降级** | 镜像信息是增强信息；镜像视图不可读时，数据库状态列表仍要正常返回。 |

---

## 2. 数据源与语义

### 2.1 `sys.databases`

使用列：

| 列 | 用途 |
|---|---|
| `database_id` | 与 `sys.database_mirroring` 合并；不跨 IPC 暴露 |
| `name` | 数据库名 |
| `state` | 数值状态，逻辑判断以此为准 |
| `state_desc` | 展示兜底（可能受服务器语言影响，不能用于逻辑判断） |
| `is_read_only` | 只读库提示（可选） |
| `is_in_standby` | 日志传送 standby / 只读备用库提示（可选） |
| `user_access_desc` | 诊断信息，可放入详情弹窗（可选） |

`state` 取值：

| 值 | `state_desc` | 建议中文标签 | 严重级别 | 是否可访问 |
|---:|---|---|---|---|
| 0 | ONLINE | 在线 | normal | 是（还需 `HAS_DBACCESS = 1`） |
| 1 | RESTORING | 恢复中 | warning | 否 |
| 2 | RECOVERING | 正在恢复 | warning | 否 |
| 3 | RECOVERY_PENDING | 恢复挂起 | warning | 否 |
| 4 | SUSPECT | 可疑 | error | 否 |
| 5 | EMERGENCY | 紧急 | error | 否 |
| 6 | OFFLINE | 离线 | error | 否 |
| 7 | COPYING | 正在复制 | warning | 否 |
| 10 | OFFLINE_SECONDARY | 辅助副本离线 | warning | 否 |

> `state_desc` 的具体文本可能随服务器语言变化；映射和判断只使用 `state` 数值。

### 2.2 `sys.database_mirroring`

使用列：

| 列 | 用途 |
|---|---|
| `database_id` | 与 `sys.databases` 合并 |
| `mirroring_role` | `1 = PRINCIPAL`，`2 = MIRROR`，`NULL = 未配置/不可见` |
| `mirroring_role_desc` | 展示兜底 |
| `mirroring_state` | 同步状态数值；`NULL = 未配置/不可见` |
| `mirroring_state_desc` | 展示兜底 |
| `mirroring_safety_level` | `1 = OFF`（高性能/异步），`2 = FULL`（高安全/同步） |
| `mirroring_safety_level_desc` | 展示兜底 |
| `mirroring_partner_name` | 镜像伙伴服务器实例名 |
| `mirroring_witness_name` | 见证服务器名 |
| `mirroring_witness_state` / `_desc` | `0 = UNKNOWN`，`1 = CONNECTED`，`2 = DISCONNECTED` |
| `mirroring_connection_timeout` | 连接超时秒数 |
| `mirroring_redo_queue` / `_type` | redo 队列长度/KB 与类型 |
| `mirroring_failover_lsn` | 故障转移 LSN |
| `mirroring_end_of_log_lsn` | 日志末尾 LSN |
| `mirroring_replication_lsn` | 复制 LSN |

`mirroring_state` 取值：

| 值 | `mirroring_state_desc` | 建议中文标签 | 严重级别 |
|---:|---|---|---|
| 0 | SUSPENDED | 已挂起 | error |
| 1 | DISCONNECTED | 已断开 | error |
| 2 | SYNCHRONIZING | 正在同步 | warning |
| 3 | PENDING_FAILOVER | 等待故障转移 | warning |
| 4 | SYNCHRONIZED | 已同步 | normal |
| 5 | UNKNOWN | 未知 | muted |
| `NULL` | — | 未镜像 | — |

`mirroring_role` 取值：

| 值 | `mirroring_role_desc` | 建议中文标签 |
|---:|---|---|
| 1 | PRINCIPAL | 主体 |
| 2 | MIRROR | 镜像 |
| `NULL` | — | 未镜像 |

`mirroring_safety_level`：

| 值 | 含义 | 建议中文标签 |
|---:|---|---|
| 1 | 高性能（异步） | 高性能（异步） |
| 2 | 高安全（同步） | 高安全（同步） |
| 0 / `NULL` | 未知/未配置 | 未知 |

### 2.3 principal / mirror / witness 的关系

```text
                 ┌──────────────────────┐
                 │  Principal (主体)     │
                 │  DB state = ONLINE    │
                 │  mirroring_role = 1   │
                 └──────────┬───────────┘
                            │ 镜像会话
                 ┌──────────▼───────────┐
                 │  Mirror (镜像/辅助)   │
                 │  DB state = RESTORING │
                 │  mirroring_role = 2   │
                 │  HAS_DBACCESS = 0     │
                 └──────────┬───────────┘
                            │ 仲裁
                 ┌──────────▼───────────┐
                 │  Witness (见证)       │
                 │  只参与自动故障转移   │
                 └──────────────────────┘
```

关键事实：

- 从 **principal** 看，数据库 ONLINE，`mirroring_role = PRINCIPAL`；`sys.database_mirroring` 给出伙伴、同步状态、见证服务器。
- 从 **mirror** 看，数据库 `state = RESTORING`、`HAS_DBACCESS = 0`，`mirroring_role = MIRROR`；它必须出现在列表里，但不能被展开或查询。
- 发生故障转移后，两侧角色互换；对象树刷新后应按新角色展示。
- 镜像库的 `RESTORING` 是**正常状态**，不是错误；UI 不应把它标成故障。
- 日志传送 secondary 也可能处于 `RESTORING`，但没有镜像信息；此时只显示数据库状态。

### 2.4 权限与可见性

| 查询 | 权限/行为 |
|---|---|
| `sys.databases` | 默认 `public` 有 `VIEW ANY DATABASE`，可以看见实例内数据库名；DBA 可以收回该权限 |
| `HAS_DBACCESS(name)` | 只表示当前登录能否访问；`RESTORING` 库返回 `0` 是正常现象，不是权限错误 |
| `sys.database_mirroring` | 通常 `public` 可读；不同版本/权限策略下可能不可见或列为 `NULL` |

设计要求：

- 数据库列表的**第一段查询不能依赖 `sys.database_mirroring`**。先查 `sys.databases`，保证列表一定能返回。
- 镜像信息用**第二段查询**读取；失败时记录 `warn`（不记录 SQL 文本/数据库名），返回只有状态的数据。
- 不新增权限要求，不尝试 `VIEW SERVER STATE` 提权。
- 如果 DBA 收回了 `VIEW ANY DATABASE`，`sys.databases` 本身就不会返回那些库；本设计不会绕过该限制。

### 2.5 关于 Always On 可用性组（非本次范围）

用户本次描述的是「数据库镜像」，因此 P0 只实现 SQL Server Database Mirroring。需要注意：

- Always On 的 secondary 数据库通常仍是 `ONLINE`，不是 `RESTORING`。
- 其角色/同步状态来自 `sys.dm_hadr_database_replica_states`、`sys.availability_replicas`、`sys.dm_hadr_availability_replica_states`，需要 `VIEW SERVER STATE`。
- 如果实际环境是 Always On，而不是数据库镜像，应另开设计或在 P2 扩展 `mirroring` 为通用的 `ha` 信息；不要用 `sys.database_mirroring` 的 NULL 结果冒充 AG 状态。

---

## 3. 数据模型

### 3.1 `DatabaseInfo` 扩展

`src/shared/ipc-contract.ts`：

```ts
/** MSSQL 数据库状态；其他方言不返回，缺省按 online 处理。 */
export type DatabaseState =
  | 'online'
  | 'restoring'
  | 'recovering'
  | 'recovery_pending'
  | 'suspect'
  | 'emergency'
  | 'offline'
  | 'copying'
  | 'offline_secondary';

export type DatabaseMirroringRole = 'principal' | 'mirror';

export type DatabaseMirroringState =
  | 'suspended'
  | 'disconnected'
  | 'synchronizing'
  | 'pending_failover'
  | 'synchronized'
  | 'unknown';

export type DatabaseMirroringSafetyLevel = 'off' | 'full' | 'unknown';

export interface DatabaseMirroringInfo {
  role: DatabaseMirroringRole;
  state: DatabaseMirroringState;
  safetyLevel: DatabaseMirroringSafetyLevel;
  /** 镜像伙伴服务器实例名；未连接时可能为空。 */
  partnerName?: string;
  witnessName?: string;
  witnessState?: 'unknown' | 'connected' | 'disconnected';
  connectionTimeoutSeconds?: number;
  /** redo 队列长度，单位 KB。 */
  redoQueueKb?: number;
  redoQueueType?: string;
  failoverLsn?: string;
  endOfLogLsn?: string;
  replicationLsn?: string;
}

export interface DatabaseInfo {
  name: string;
  /** 当前会话 USE 的数据库。 */
  current: boolean;

  /** MSSQL 返回；其他方言缺省视为 online。 */
  state?: DatabaseState;
  /** 原始 state_desc，仅用于详情/诊断，不参与逻辑判断。 */
  stateDesc?: string;
  /**
   * 本会话能否 USE / 跨库读取。
   * MSSQL：state === 'online' && HAS_DBACCESS(name) = 1。
   * 其他方言不返回，按 true 处理。
   */
  accessible?: boolean;
  /** 只读库或日志传送 standby。 */
  readOnly?: boolean;
  /** 仅 MSSQL 且配置了数据库镜像时返回。 */
  mirroring?: DatabaseMirroringInfo;
}
```

设计说明：

- **可选字段**保证 MySQL / MariaDB / Percona / SQLite 不需要改动；所有消费方使用 `database.accessible !== false` 而不是直接读布尔值。
- `mirroring` 只在 `mirroring_role` 和 `mirroring_state` 都能识别时返回；未配置镜像或镜像视图不可见的库不产生该字段。
- 不把 `database_id` 暴露到渲染层；它只在主进程合并两段查询时使用。
- 不新增 IPC 通道；`schema:databases` 已有 `DatabaseInfo[]` 返回结构，扩展字段即可。

### 3.2 共享纯逻辑

新增 `src/shared/dialect/database-state.ts`，供主进程映射和渲染层展示共用：

```ts
export function isDatabaseAccessible(info: DatabaseInfo): boolean;
export function isDatabaseSelectable(info: DatabaseInfo): boolean;
/** 生成对象树数据库名后的括号文本；非 MSSQL/无状态时返回空串。 */
export function databaseStatusText(info: DatabaseInfo): string;
export function databaseStateLabel(state: DatabaseState | undefined): string;
export function databaseStateSeverity(state: DatabaseState | undefined): 'normal' | 'warning' | 'error' | 'muted';
export function mirroringRoleLabel(role: DatabaseMirroringRole | undefined): string;
export function mirroringStateLabel(state: DatabaseMirroringState | undefined): string;
export function mirroringStateSeverity(state: DatabaseMirroringState | undefined): 'normal' | 'warning' | 'error' | 'muted';
export function mirroringSafetyLevelLabel(level: DatabaseMirroringSafetyLevel | undefined): string;
```

约定：

- `isDatabaseAccessible`：`info.accessible !== false`。
- `isDatabaseSelectable`：`isDatabaseAccessible(info) && (info.state === undefined || info.state === 'online')`。
- `databaseStatusText`：按「镜像角色 → 数据库状态（仅非在线时）→ 镜像同步状态」生成括号内容；普通在线返回空串，非 MSSQL / 无状态也返回空串。
- 中文标签和严重级别集中在这里，组件不要各写一份。
- 这些函数是纯逻辑，Node 类型剥离可直接测试（显式 `.ts` 后缀 import）。

### 3.3 主进程行映射

新增 `src/main/services/mssql/database-info.ts`（纯逻辑，不依赖驱动）：

```ts
export interface MssqlDatabaseRow {
  databaseId: number;
  name: string;
  state: number;
  stateDesc: string;
  isReadOnly: boolean;
  isInStandby: boolean;
  hasAccess: boolean;
}

export interface MssqlMirroringRow {
  databaseId: number;
  role: number | null;
  state: number | null;
  safetyLevel: number | null;
  partnerName: string | null;
  witnessName: string | null;
  witnessState: number | null;
  connectionTimeout: number | null;
  redoQueue: number | null;
  redoQueueType: string | null;
  failoverLsn: string | null;
  endOfLogLsn: string | null;
  replicationLsn: string | null;
}

export function mapMssqlDatabases(
  rows: MssqlDatabaseRow[],
  mirroringRows: MssqlMirroringRow[],
  currentDatabase: string,
): DatabaseInfo[];
```

映射规则：

- `state`：`0 → online`，`1 → restoring`，`2 → recovering`，`3 → recovery_pending`，`4 → suspect`，`5 → emergency`，`6 → offline`，`7 → copying`，`10 → offline_secondary`；未知值按 `stateDesc` 兜底为 `offline` 或 `online`，不要抛错。
- `accessible`：`state === 0 && hasAccess`。
- `current`：`name === currentDatabase`；即使当前库不可访问也保留 `current = true`，让 UI 能显示「当前但不可访问」。
- `readOnly`：`isReadOnly || isInStandby`。
- `mirroring.role`：`1 → principal`，`2 → mirror`；其他非空值忽略。
- `mirroring.state`：`0 → suspended`，`1 → disconnected`，`2 → synchronizing`，`3 → pending_failover`，`4 → synchronized`，`5 → unknown`。
- `safetyLevel`：`1 → off`，`2 → full`，其他 → `unknown`。
- `witnessState`：`0 → unknown`，`1 → connected`，`2 → disconnected`。
- 只有 `role` 或 `state` 非空时才返回 `mirroring`；否则不返回。

---

## 4. 主进程实现

### 4.1 `MssqlSession.databases()`

改为两段查询。

**第一段：数据库状态**

```sql
SELECT
  d.database_id,
  d.name,
  d.state,
  d.state_desc,
  d.is_read_only,
  d.is_in_standby,
  CASE WHEN HAS_DBACCESS(d.name) = 1 THEN 1 ELSE 0 END AS has_access
FROM sys.databases d
WHERE d.name = DB_NAME()
   OR HAS_DBACCESS(d.name) = 1
   OR d.state <> 0
ORDER BY d.name;
```

说明：

- `HAS_DBACCESS = 1` 保留原有「可访问库」范围。
- `d.state <> 0` 额外纳入所有非 ONLINE 库，包括镜像 secondary、正在恢复、离线、可疑、日志传送 secondary。
- `d.name = DB_NAME()` 保证当前库即使状态异常也出现在列表里，便于解释「为什么当前库不可用」。
- 不在第一段查询里 `JOIN sys.database_mirroring`，避免镜像视图权限问题拖垮整个列表。

**第二段：镜像信息（可失败）**

```sql
SELECT
  database_id,
  mirroring_role,
  mirroring_state,
  mirroring_safety_level,
  mirroring_partner_name,
  mirroring_witness_name,
  mirroring_witness_state,
  mirroring_connection_timeout,
  mirroring_redo_queue,
  mirroring_redo_queue_type,
  mirroring_failover_lsn,
  mirroring_end_of_log_lsn,
  mirroring_replication_lsn
FROM sys.database_mirroring;
```

处理方式：

- 第二段查询独立 `try/catch`；失败时静默降级（`MssqlSession` 不引入 Electron logger，保证 `check:mssql-*` 纯 Node 联调可加载），继续用第一段返回。
- 第二段成功时按 `database_id` 合并到第一段结果。
- `mirroring_state` / `mirroring_role` 为 `NULL` 的库不生成 `mirroring`。

### 4.2 当前库与可访问性

```ts
const current = asString(currentResult.rows[0]?.[0]?.value);
return mapMssqlDatabases(rows, mirrorRows, current);
```

- `DB_NAME()` 仍从会话读取。
- 不额外对每个库执行 `USE` 或 `DB_ID()` 探测；一次 `sys.databases` 足够。
- 如果连接配置指向 `RESTORING` 库，`MssqlSession.create` 会在建连阶段失败；这是另一条路径，见 §8 的 P1「连接指向恢复库时的错误提示」。

### 4.3 `ConnectionManager`

| 函数 | 改动 |
|---|---|
| `listDatabases` | 不变，返回扩展后的 `DatabaseInfo[]` |
| `runObjectSearch` | 遍历 `session.databases()` 时过滤 `accessible !== false`；单库请求的目标库不可访问时返回明确错误 |
| `openDatabaseExport` | 连接级选择列表过滤 `accessible !== false`；过滤后为空时报「没有可导出的数据库」 |
| `useDatabase` | 不额外预检；渲染层不会对不可访问库调用。若被直接调用，保留 SQL Server 原生错误 |
| `schema` / `tableExtras` / `getDdl` | 不变；调用方保证不传不可访问库 |

对象搜索的「所有可见库」必须过滤，否则会对 `RESTORING` 库逐个发查询，既慢又会产生错误。建议在 `ConnectionManager` 内统一使用：

```ts
const searchable = databases.filter((database) => database.accessible !== false);
```

### 4.4 日志与安全

- 日志只记录错误码/阶段，不记录 SQL 文本、数据库名、伙伴服务器名。
- 不新增密码/连接串落盘路径。
- 展示不可访问库名依赖 `sys.databases` 的既有可见性；没有提升权限。

---

## 5. 渲染层与 UI

### 5.1 对象树数据库行

状态直接写在数据库名后面的括号里，不单独做徽标：

```text
PRINCIPAL01
├─ ▾ SalesDB (主体，已同步)                    [当前]
│  ├─ 表
│  ├─ 视图
│  └─ 存储过程
├─ ▸ SalesArchive (主体，已断开)
└─ ▸ RestoreDB (恢复中)                        ← 置灰，不可展开

MIRROR01
├─ ▸ SalesDB (镜像，恢复中，已同步)             ← 置灰，不可展开
└─ ▸ SalesArchive (镜像，恢复中，已断开)         ← 置灰，不可展开

普通 MSSQL 连接
├─ master                                     [系统]
├─ tempdb                                     [系统]
└─ MyDb                                       [当前]
```

括号内容规则：

| 条件 | 括号内容 | 示例 |
|---|---|---|
| 未镜像、在线 | 不显示括号 | `MyDb` |
| 未镜像、非在线 | 数据库状态 | `RestoreDB (恢复中)`、`OfflineDB (离线)` |
| 镜像、在线 | 角色 + 镜像状态 | `SalesDB (主体，已同步)` |
| 镜像、非在线 | 角色 + 数据库状态 + 镜像状态 | `SalesDB (镜像，恢复中，已同步)` |
| 镜像角色存在但镜像状态未知 | 角色 + `未知` | `SalesDB (主体，未知)` |
| 其他方言 | 不显示括号 | `main`、`mydb` 保持原样 |

- 顺序固定为「镜像角色 → 数据库状态（仅非在线时）→ 镜像同步状态」。
- 括号内使用中文逗号 `，`，括号用 ASCII `(` `)`，与 `db_name (主体，已同步)` 一致。
- 括号文本与数据库名在同一行，使用弱化颜色；镜像角色可单独着色，但不再拆成独立徽标。
- `[当前]` / `[系统]` 仍在括号之后，保持现有位置。
- 名称过长时优先保证名称可见，状态文本可 `text-overflow: ellipsis`，完整状态放在 `title` 和详情弹窗里。
- `accessible === false` 的库整行置灰 + `aria-disabled`，不显示展开箭头；括号里仍显示状态，例如 `(镜像，恢复中，已同步)`。
- `title` 显示完整信息，避免括号过长：

```text
SalesDB
状态：恢复中（RESTORING）
镜像：镜像（MIRROR）
同步：已同步（SYNCHRONIZED）
安全级别：高安全（同步）
伙伴：PRINCIPAL01
该数据库当前不可访问；故障转移或恢复完成后才能展开。
```

### 5.2 不可访问库的交互

对象树必须区分「能看见」和「能操作」：

| 交互 | 可访问库 | 不可访问库 |
|---|---|---|
| 默认展开 | 当前库默认展开 | 始终收起 |
| 展开箭头 | 可展开并懒加载对象 | 隐藏/禁用，不触发 `onLoadDatabase` |
| 单击库名 | `onSelectDatabase` 切换当前库 | 仅选中/提示，不调用 `onSelectDatabase` |
| 双击/回车 | 现有行为 | 不执行任何会发出 SQL 的动作 |
| 搜索框匹配 | 正常匹配并加载对象 | 只匹配库名，不加载对象 |
| 右键菜单 | 现有菜单 | 仅「复制数据库名」「数据库状态…」可用；其余禁用 |
| 查询/导出/新建 | 正常 | 入口禁用或从列表中过滤 |

具体改动点：

- `ObjectTree.defaultDatabaseOpen`：`accessible === false` 时返回 `false`。
- `ObjectTree` 的两个自动加载 `useEffect`：跳过 `database.accessible === false`。
- 展开箭头：不可访问时 `disabled` 或渲染占位，避免 `toggle + expandDatabaseObjects`。
- `onClick`：不可访问时 `event.preventDefault()`，可显示一行 `tree-inaccessible-hint` 或仅依赖 `title`。
- `ObjectTreeContextTarget.database` 增加 `accessible?: boolean`，`Sidebar.renderNodeMenu` 用它禁用菜单项。
- 新增 CSS：
  - `.tree-item.is-inaccessible { opacity: .62; }`
  - `.tree-db-status`：括号状态文本，弱化颜色；`.is-warning` / `.is-error` / `.is-mirror` 只改颜色。
  - 状态字号要小，避免撑宽侧栏；侧栏本身可拖动，但状态文本不能换行。

### 5.3 数据库状态详情（P1）

建议新增 `DatabaseStatusDialog`：

- 入口：数据库右键「数据库状态…」；仅 MSSQL 且 `state !== 'online'` 或 `mirroring` 存在时显示。
- 内容：
  - 基本信息：名称、状态、是否可访问、只读/备用。
  - 镜像信息：角色、同步状态、安全级别、伙伴服务器、见证服务器/状态、连接超时、redo 队列、LSN。
  - 操作：刷新（重新调用 `schema:databases`）、复制状态文本、关闭。
- 不可访问库也允许打开详情；这是只读信息，不发 `USE`。
- 如果 `mirroring` 缺失：显示「未配置数据库镜像，或当前账号无权读取镜像信息」，不猜测。

### 5.4 其他列表过滤

所有「选择了就会 `USE` / 跨库读取」的列表都要过滤 `isDatabaseSelectable`：

| 位置 | 文件 | 处理 |
|---|---|---|
| 查询工具栏数据库下拉 | `Workspace.tsx` | `databases.filter(isDatabaseSelectable)`；当前库不可访问时显示但禁用 |
| 表设计目标库 | `TableDesignTab.tsx` | 使用过滤后的列表 |
| 对象搜索范围 | `ObjectSearchTab.tsx` | 数据库下拉过滤；「所有可见库」提示改为「可访问库」 |
| 数据库导出 | `DatabaseExportDialog.tsx` | 连接级选择列表过滤；不可访问库不显示 |
| SQL 补全数据库候选 | `App.tsx` `completion` | `(databasesByTab[tab.id] ?? []).filter(isDatabaseSelectable).map(...)` |
| 对象树搜索 | `ObjectTree.tsx` | 不加载不可访问库对象，但库名仍可匹配 |
| 连接级导出入口 | `App.tsx` `openDatabaseExport` | 过滤后无库时报错，不进入选择态 |

> 过滤规则集中在共享 `isDatabaseSelectable`，不要在组件里重复写 `state === 'online'` 判断。

### 5.5 刷新与状态变化

- 现有「刷新对象树」「重新展开连接」会调用 `loadDatabases`，自然刷新状态和镜像信息。
- 镜像状态变化（断开、挂起、恢复、故障转移）不会主动推送；P0 接受手动刷新。
- P1 可选：连接展开且列表中存在 `mirroring` 时，每 10 秒调用一次 `schema:databases`；窗口隐藏时暂停，失败按现有错误退避处理。不要在 P0 引入定时器，避免无谓的元数据请求和日志噪音。
- 故障转移后，principal/mirror 角色互换；刷新后同一数据库名可能从「主体/已同步」变为「镜像/恢复中」，这是预期行为。

---

## 6. 兼容性与边界

### 6.1 其他方言

- MySQL / Percona / MariaDB / SQLite 的 `databases()` 不返回新增字段。
- 所有消费方用 `accessible !== false` / `state === undefined` 判断，因此行为完全不变。
- `DatabaseInfo` 的可选字段不会破坏现有 IPC 序列化。

### 6.2 IPC

- 不新增通道，不修改 `src/main/ipc/schemas.ts` 的请求 schema。
- `src/preload/index.ts` 不需要改。
- 只改 `src/shared/ipc-contract.ts` 的类型定义。

### 6.3 结果与错误

- `schema:databases` 成功时返回扩展字段；镜像信息读取失败不改变 `ok: true`。
- 不可访问库的 `schema` / DDL / 查询错误仍由 SQL Server 原生错误返回；UI 通过过滤避免主动触发。
- 不把「不可访问」当成安全边界；它只是当前会话不能访问。

### 6.4 兼容 SQL Server 版本

- `sys.database_mirroring` 自 SQL Server 2005 起存在；数据库镜像在后续版本标记为弃用但仍可用。
- 如果目标实例没有该视图或权限不足，第二段查询失败并降级；第一段查询只用 `sys.databases`，兼容性更好。
- `mirroring_*` 列在旧版本中可能不存在；查询失败时整体降级，不做部分列探测。

---

## 7. 测试与验收

### 7.1 纯逻辑测试

扩展 `scripts/test-mssql.mjs` 或新增 `scripts/test-database-state.mjs`：

- `state` 数值映射：0/1/2/3/4/5/6/7/10 → 对应枚举。
- 未知 `state` 值不抛错。
- `accessible = state === 0 && hasAccess`。
- `current` 保留当前库即使不可访问。
- `mirroring_role` / `mirroring_state` / `safety_level` / `witness_state` 映射。
- `mirroring_*` 为 `NULL` 时不生成 `mirroring`。
- `isDatabaseSelectable` 对 `accessible === false`、`state !== 'online'` 返回 `false`；对缺省字段返回 `true`。
- `databaseStatusText` 组合顺序：普通在线不显示、镜像在线 `(主体，已同步)`、镜像恢复中 `(镜像，恢复中，已同步)`、非镜像恢复中 `(恢复中)`；其他方言返回空串。
- SQL 文本不包含渲染层拼装、不包含用户输入。

### 7.2 真实实例联调

扩展 `scripts/check-mssql-multidb.mjs`：

- 断言 `databases()` 仍包含 `tempdb`，`current` 标记正确。
- 断言返回值包含 `state`、`accessible`；普通在线库 `accessible === true`。
- 如果实例启用数据库镜像：断言 principal 库有 `mirroring.role === 'principal'`，mirror 库有 `mirroring.role === 'mirror'`。
- 如果没有镜像环境：至少验证 `mirroring` 缺失时列表正常、不抛错。

数据库镜像的真实验收需要 principal / mirror / witness 三个实例，建议单独建脚本（如 `scripts/check-mssql-mirror.mjs`，只在显式设置环境变量时运行）：

1. 在 principal 上确认数据库角色为 `principal`、状态 `synchronized`。
2. 在 mirror 上确认同一数据库名出现，`state = restoring`、`accessible = false`、`mirroring.role = mirror`。
3. 暂停/恢复镜像，确认状态变为 `suspended` / `synchronizing` / `synchronized`。
4. 故障转移后刷新，确认角色互换。
5. 用只有 `CONNECT` 权限的账号验证镜像信息读取失败时数据库列表仍能加载。

### 7.3 UI / E2E

- `e2e:mssql` 依赖真实 SQL Server；CI/本地没有镜像环境时，不强行在 E2E 中创建镜像。
- 可用纯逻辑测试覆盖括号状态文本映射，UI 用真实镜像环境人工验收：
  - principal 的库行显示「主体 + 已同步/正在同步/已断开」。
  - mirror 的库行显示「镜像 + 恢复中 + 已同步」且不可展开。
  - 非镜像的 recovering 库显示「恢复中」且不可操作。
  - 普通 online 库 UI 不变。
- `npm run e2e:sqlite` 作为回归，确认 `DatabaseInfo` 扩展没有影响 SQLite。

### 7.4 建议执行顺序

```powershell
npm run typecheck
npm run test:mssql
npm run check:mssql-multidb
npm run e2e:sqlite
# 有镜像环境时再运行
npm run check:mssql-mirror
```

---

## 8. 实施拆分

| 阶段 | 内容 | 涉及文件 |
|---|---|---|
| P0-1 | 扩展 `DatabaseInfo` 与共享标签/过滤函数 | `src/shared/ipc-contract.ts`、`src/shared/dialect/database-state.ts`（新增） |
| P0-2 | MSSQL 两段查询与行映射 | `src/main/services/mssql/MssqlSession.ts`、`src/main/services/mssql/database-info.ts`（新增） |
| P0-3 | 对象树括号状态文本、不可访问交互 | `src/renderer/src/components/ObjectTree.tsx`、`src/renderer/src/components/Sidebar.tsx`、`src/renderer/src/styles.css` |
| P0-4 | 各列表过滤不可访问库 | `Workspace.tsx`、`TableDesignTab.tsx`、`ObjectSearchTab.tsx`、`DatabaseExportDialog.tsx`、`App.tsx` |
| P0-5 | 搜索/导出/补全的主进程保护 | `src/main/services/ConnectionManager.ts`、`src/renderer/src/App.tsx` |
| P0-6 | 纯逻辑测试与联调脚本 | `scripts/test-mssql.mjs`（或新增）、`scripts/check-mssql-multidb.mjs` |
| P1-1 | 数据库状态详情弹窗 | `src/renderer/src/components/DatabaseStatusDialog.tsx`（新增）、`Sidebar.tsx` |
| P1-2 | 恢复进度 | `MssqlSession.databases()` 或新增只读查询；`sys.dm_exec_requests` |
| P1-3 | 镜像状态低频刷新 | `App.tsx` / `Sidebar.tsx` |
| P1-4 | 连接指向恢复库时的错误提示 | `src/shared/errors.ts` 或 MSSQL 建连错误处理 |
| P2 | Always On 可用性组信息 | 另开设计，不复用 `sys.database_mirroring` |

---

## 9. 待确认问题

1. **「secondary」的准确含义**：本设计按数据库镜像的 mirror 服务器/镜像库实现。如果实际是 Always On 可用性组的 secondary，需要改用 HADR DMV，数据库状态通常不是 `RESTORING`。
2. **是否显示所有非 ONLINE 库**：当前建议显示 `RESTORING` / `RECOVERING` / `RECOVERY_PENDING` / `SUSPECT` / `EMERGENCY` / `OFFLINE` / `COPYING` / `OFFLINE_SECONDARY`。如果只想看「正在恢复」，可以收窄到 1/2/3。
3. **是否需要恢复进度百分比**：`sys.dm_exec_requests.percent_complete` 只对正在执行的 `RESTORE` 有效；镜像 secondary 长期 `RESTORING`，没有百分比。建议 P1 作为附加信息，不伪造。
4. **是否需要自动刷新镜像状态**：P0 手动刷新；P1 可做 10 秒低频轮询。
5. **不可访问库是否出现在其他列表**：本设计建议过滤；只保留对象树可见，避免用户误选后报错。
6. **是否显示伙伴服务器名**：`mirroring_partner_name` 可能为空或不可见；有则显示，无则显示「未知」。

---

## 10. 验收标准

- [ ] principal 上的镜像库显示为 `SalesDB (主体，已同步)`；同步状态变化时括号同步变为 `(主体，正在同步)` / `(主体，已断开)` / `(主体，已挂起)` / `(主体，等待故障转移)`。
- [ ] mirror 服务器上的镜像库出现在对象树中，显示为 `SalesDB (镜像，恢复中，已同步)`，行不可展开、不可查询。
- [ ] 非镜像的 `RESTORING` / `RECOVERING` / `RECOVERY_PENDING` 库出现在对象树中，显示为 `(恢复中)` / `(正在恢复)` / `(恢复挂起)`，行不可展开。
- [ ] `OFFLINE` / `SUSPECT` 等非在线库可见，括号显示 `(离线)` / `(可疑)`。
- [ ] 普通 ONLINE、非镜像库不显示括号，其余交互与现有行为一致。
- [ ] 查询工具栏数据库下拉、表设计目标库、对象搜索范围、数据库导出目标库、SQL 补全数据库候选不包含不可访问库。
- [ ] 对象树搜索到不可访问库时只匹配库名，不加载对象、不报错。
- [ ] 镜像信息读取失败（权限/版本）时，数据库列表仍正常返回，对象树不崩溃。
- [ ] MySQL / MariaDB / SQLite 连接行为不变。
- [ ] `npm run typecheck`、`npm run test:mssql`、`npm run check:mssql-multidb`、`npm run e2e:sqlite` 通过；真实镜像环境按 §7.2 人工验收。

---

## 11. 附录：界面示意

```text
数据库对象树
├─ PRINCIPAL01 (MSSQL)
│  ├─ ▾ SalesDB (主体，已同步)                 [当前]
│  │  ├─ 表
│  │  ├─ 视图
│  │  └─ 存储过程
│  ├─ ▸ SalesArchive (主体，已断开)
│  │     title: 状态：在线；镜像：主体；同步：已断开；伙伴：MIRROR01
│  └─ ▸ RestoreInProgress (恢复中)              ← 置灰
│        title: 状态：恢复中（RESTORING）；不可访问
└─ MIRROR01 (MSSQL)
   ├─ ▸ SalesDB (镜像，恢复中，已同步)          ← 置灰
   │     title: 状态：恢复中（RESTORING）；镜像：镜像；同步：已同步；
   │            伙伴：PRINCIPAL01；故障转移前不可访问
   └─ ▸ SalesArchive (镜像，恢复中，已断开)      ← 置灰
```

右键菜单（不可访问库）：

```text
复制数据库名
数据库状态…        (P1，只读)
────────────────
设为当前库          (禁用)
新建查询            (禁用)
在数据库中搜索…      (禁用)
新建表…             (禁用)
新建视图…           (禁用)
导出数据库…          (禁用)
刷新此库对象         (禁用)
```

---

## 12. 参考资料

- Microsoft Learn — [`sys.database_mirroring` (Transact-SQL)](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-database-mirroring-transact-sql)
- Microsoft Learn — [`sys.databases` (Transact-SQL)](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-databases-transact-sql)
- Microsoft Learn — [`HAS_DBACCESS` (Transact-SQL)](https://learn.microsoft.com/en-us/sql/t-sql/functions/has-dbaccess-transact-sql)
