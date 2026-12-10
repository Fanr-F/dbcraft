# DBCraft

轻量级 Windows 桌面数据库客户端。在一个窗口里管理 SQLite、MySQL、Percona、MariaDB 和 MSSQL：
连接数据库、浏览对象、编写并执行 SQL、直接编辑表数据。

![DBCraft 主界面](docs/screenshots/main.png)

## 主要功能

### 连接管理

- 支持 SQLite、MySQL、Percona、MariaDB、MSSQL；MSSQL 支持 `host\instance` 命名实例
- 连接测试、保存、分组、搜索，连接配置可导入/导出（不含密码）
- 每个查询标签使用独立物理连接，标签之间的查询与取消互不阻塞
- 密码由系统 `safeStorage` 加密后保存在本机

### SQL 编辑器

- CodeMirror 6：语法高亮、括号匹配、自动缩进、SQL 格式化
- 智能补全：关键字、函数（自动补全括号）、表/视图/列、别名与 CTE、跨库对象、
  MSSQL `sys.` 系统对象与 DBCC 子命令
- SQL 片段：内置常用片段与自定义片段，短码加 Tab 展开，多字段 Tab 跳转
- 多语句执行：按 `;`、MSSQL `GO`、MySQL `DELIMITER` 分句，逐条执行、遇错停止，多个结果按语句顺序纵向堆叠成网格
- 转到定义：光标放在对象名上按 F12（可在设置改键），或在编辑器内右键「转到定义」，直接打开表、视图、存储过程、函数的 DDL；支持 `[dbo].[x]`、`db.schema.name`、MSSQL `db..name`（省略 schema 按 `dbo`）等写法
- 执行计划：查询编辑器工具栏下拉 / 右键 / `Ctrl+Shift+E` 查看；MSSQL Showplan XML、MySQL 系 `EXPLAIN FORMAT=JSON`、SQLite `EXPLAIN QUERY PLAN`；实际计划支持 MSSQL `SET STATISTICS XML`、MySQL `EXPLAIN ANALYZE`、MariaDB `ANALYZE FORMAT=JSON`（仅只读 SELECT，执行前确认）；结果显示在结果区的「执行计划」页签，多语句按顺序堆叠
- 执行计划视图：图形（根左叶右）、树、原始、表格四种；图形支持滚轮缩放、拖拽/滚动条平移、双击空白适配视图，可导出 SVG；节点卡片与树显示成本百分比，MSSQL 并行计划显示并行徽标与并行度（DOP）
- 执行计划分析：节点搜索与代价阈值过滤、与上次计划对比、MSSQL 缺失索引建议；点击节点在右侧查看完整属性（MSSQL 谓词 / Seek / 输出列 / 实际 CPU 与读取 / 内存 / 等待）；原始计划可复制或保存为文件
- 查询历史自动保存，支持搜索、预览并重新插入
- 快捷键：F5 执行/取消、Ctrl+Enter 执行当前语句、Ctrl+Space 手动补全、F12 转到定义、Ctrl+Shift+E 执行计划、Shift+Alt+F 格式化、Ctrl+Shift+F 对象搜索

### 对象树

- 展示库、表、视图、存储过程；表节点可展开约束、触发器、索引
- 对象树与查询区之间可拖动分隔条调整宽度，双击恢复默认
- 单击视图/存储过程直接打开定义；单击约束/触发器/索引等同右键「查看 SQL」；表保持单击填入查询、双击查看数据
- 多数据库：MSSQL / MySQL 系可切换当前库并跨库浏览；系统库默认收起并标记
- MSSQL 数据库行在库名后显示镜像/异常状态，如 `SalesDB (主体，已同步)`；普通在线库不显示状态；恢复中、镜像 secondary 可见但不可展开或查询
- 右键菜单：新建查询、新建表/视图、刷新、复制名称、查看/复制 DDL、生成调用 SQL、删除对象等
- 数据库导出：非 SQLite 在数据库右键或连接右键（先选择数据库）、SQLite 在连接右键「导出数据库…」；结构脚本可勾选表/视图/存储过程（默认全选，可选触发器），数据支持全部表、勾选部分表或一条 SQL，也可结构与数据合并成一个 `.sql`；数据支持 SQL INSERT、CSV、JSON、Excel
- MSSQL SQL Server Agent：作业列表、作业详情页签、启动/停止/启用/禁用、`sp_update_job*` 脚本生成
- 对象搜索（`Ctrl+Shift+F`）：按名称或定义搜索存储过程、函数、视图、触发器、表，支持跨库、定义预览与打开编辑器
- 按连接记住展开状态，支持对象搜索与键盘操作

### 结果网格与表数据

- 虚拟滚动网格，展示完整结果行；显示行数、耗时、影响行数与错误信息
- 列宽可拖拽、隐藏列、固定前 N 列；双击列头右边界按内容自适应列宽（Excel 习惯）
- 表数据页：50/200/500 行分页、列头排序、条件过滤、单元格编辑、新增/删除行
- 支持从 Excel / TSV 粘贴，按列类型校验
- 导出 CSV / JSON / SQL / XLSX，可导出整表或选中区域
- 只读结果中的超长文本（例如手动 `EXPLAIN FORMAT=JSON` 的 JSON）可双击单元格查看完整内容
- DATETIME、DECIMAL、JSON、BIGINT 等按数据库返回形态展示，不做隐式精度转换

### 数据编辑与安全

- 表结构查看与创建：建表、加列、删列、重命名、索引；先生成 SQL 预览，确认后执行
- 表数据修改使用参数化 DML 和乐观锁；主键与生成列只读，冲突时整体回滚
- 生产连接执行 DROP / TRUNCATE / 无 WHERE 的 UPDATE、DELETE 前需要确认
- MSSQL 事务面板（BEGIN / COMMIT / ROLLBACK），查询支持超时与取消
- 深色 / 浅色 / 跟随系统主题

## 支持的数据库

| 数据库 | 连接方式 |
| --- | --- |
| SQLite | 直接打开 `.db` / `.sqlite` / `.sqlite3` 文件，查询在独立 Worker 中执行 |
| MySQL | 通过 `mysql2` 连接，支持多库对象树与跨库查询 |
| Percona | 与 MySQL 共用实现 |
| MariaDB | 通过 `mariadb` 驱动连接，支持 `ed25519` 账号 |
| MSSQL | 通过 `tedious` 单连接连接，支持命名实例、系统对象与 SQL Server Agent |

## 目录结构

```text
src/
├─ main/                    # Electron 主进程
│  ├─ ipc/                  # IPC 路由与输入校验
│  ├─ services/             # 连接管理，SQLite / MySQL / MariaDB / MSSQL 会话
│  ├─ storage/              # 连接配置、查询历史、设置（本地 SQLite 元数据库）
│  ├─ export/               # CSV / JSON / SQL / XLSX 导出
│  └─ workers/              # SQLite 查询 Worker
├─ preload/                 # contextBridge，暴露 window.dbcraft
├─ renderer/                # React 界面
│  ├─ components/           # 侧栏对象树、标签页、工具栏、设置与各类对话框
│  ├─ features/
│  │  ├─ connections/       # 连接表单
│  │  ├─ editor/            # CodeMirror SQL 编辑器
│  │  └─ grid/              # RevoGrid 结果网格与表数据页
│  └─ utils/                # SQL 分析、补全包装、格式化、片段模板
└─ shared/                  # IPC 契约、方言 SQL 生成、安全校验、片段默认集

packages/
└─ sql-completion/          # 方言感知的 SQL 补全内核

docs/
└─ screenshots/             # README 截图

resources/                  # 应用图标与构建资源
```

## 运行

支持 Windows 10 / 11 x64，提供两种形式：

- **安装版** `DBCraft-<version>-x64.exe`：安装后从开始菜单或桌面启动
- **单文件便携版** `DBCraft-<version>-x64-portable.exe`：双击即用，不写注册表；
  每次启动需要先自解压到临时目录，启动速度比安装版慢

## 文档

- `prd/FEATURE_MATRIX.md`：功能清单与实现状态
- `prd/PROJECT_MASTER.md`：项目主文档（模型、现状、验收与变更记录）
- `prd/PRD.md`：需求基线
- `prd/OBJECT_SEARCH_DESIGN.md`：数据库对象搜索设计
- `prd/GO_TO_DEFINITION_DESIGN.md`：编辑器 F12「转到定义」设计
- `prd/DATABASE_EXPORT.md`：数据库结构 / 数据导出设计
- `prd/EXECUTION_PLAN_DESIGN.md`：SQL 执行计划查看设计（MSSQL / MySQL 系 / SQLite）
- `prd/MSSQL_DATABASE_STATE_MIRRORING.md`：MSSQL 数据库状态与数据库镜像展示设计
- `prd/TECH_DESIGN.md`：技术设计

## 许可证

MIT，版权人 fanzhouqi。
