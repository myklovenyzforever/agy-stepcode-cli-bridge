# AGY-Stepcode-CLI-Bridge

**v2.2.1** 将 Google Antigravity 的 MCP 与原生右侧面板接到本机 StepCode CLI（`step --mode rpc`）。两者共用一个鉴权 Hub，按对话保存授权、模型、线程和历史。Hub 和 MCP 使用 Node.js 内置模块，右侧面板由宿主的 Sidecar SDK 以单一经典脚本包加载。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/myklovenyzforever/agy-stepcode-cli-bridge)](https://github.com/myklovenyzforever/agy-stepcode-cli-bridge/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6.svg)](#支持系统与依赖要求)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen.svg)](package.json)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/myklovenyzforever/agy-stepcode-cli-bridge/pulls)

## 核心亮点

- **对话隔离**。运行、续等、线程和文件操作依次使用显式 `conversationId`、已登记的 `windowId`、唯一匹配的工作区 `cwd`。无法唯一定位时返回 `CONVERSATION_REQUIRED`。关闭当前对话后，调用返回 `403 / STEPCODE_DISABLED`。
- **草稿预授权**。在新建页打开开关，授权绑定当前窗口和草稿，可以取消，默认十分钟过期。首次登记全新对话时，Hub 先写入对话状态，再消费令牌。查看状态或模型目录只读取授权。已保存的对话继续沿用自己的开关。
- **账户与额度**。侧栏并排显示各服务商的余额、周期、查询时间、凭据状态和额度池。「用于本对话」立即切换当前对话的模型来源。「设为 CLI 全局默认」单独写回 CLI 配置。
- **任务阅读与续接**。工作台上方常驻模型与权限配置（默认展开），下方展示当前任务回复、带单色小图标与时间线导轨的关键步骤以及按文件分块补丁，右下角配备纯箭头到顶/到底按钮。历史默认按对话分组折叠，支持游标分页和线程预览；MCP 默认返回摘要，完整回复与差异按需获取。

插件支持阶跃星辰科研计划的费用接口及兼容的自定义接口。模型调用和费用查询分别配置。

## 支持系统与依赖要求

### 1. 支持的操作系统（全平台）

| 操作系统 | 架构支持 | 平台适配说明 |
| :--- | :--- | :--- |
| **Windows 10 / 11** | `x64` / `ARM64` | 完整支持：自动解析 `~/.stepcode/bin/step.exe` 或 `PATH` 中的可执行文件并静默无黑框启动 RPC，兼容盘符大小写与 UTF-8 / UTF-16LE 文件读取，自动探测 `%APPDATA%` / `%LOCALAPPDATA%` 下的 `Antigravity\DevToolsActivePort` 挂载顶栏胶囊 |
| **macOS** | `Apple Silicon` / `Intel` | 完整支持：自动解析 `~/.stepcode/bin/step` 或 `PATH` 中的 CLI，自动探测 `~/Library/Application Support/Antigravity/DevToolsActivePort` 挂载顶栏胶囊，完整支持原生右侧栏与 RPC 进程池回收 |
| **Linux** | `x64` / `ARM64` | 完整支持：自动解析 `~/.stepcode/bin/step` 或 `PATH` 中的 CLI，自动探测 `~/.config/Antigravity/DevToolsActivePort`（及 `~/.antigravity-ide/`）挂载顶栏胶囊，完整支持原生右侧栏与 MCP 通信 |

### 2. 运行依赖清单

| 依赖项 | 是否必需 | 版本与用途说明 |
| :--- | :---: | :--- |
| **Google Antigravity IDE** | **必需** | 插件宿主桌面端（提供 `sidecar_sdk` 承载右侧面板 `StepCode Bridge` 与 MCP 服务；开启本地 CDP 端口可额外挂载顶栏悬浮胶囊，未开启或设 `AGY_STEPCODE_DISABLE_CDP=1` 时右侧栏与全部 MCP 工具仍完全可用） |
| **Node.js** | **必需** | **`>= 20.0.0`**（推荐 v20 / v22 / v24 LTS；完全基于 Node.js 原生内置模块、`fetch` 与 WebSocket 实现） |
| **StepCode CLI (`step`)** | **必需** | 需已在本机安装并支持 `step --mode rpc --include-live-events`（默认按 `STEPCODE_BIN` → `~/.stepcode/bin/step[.exe]` → 系统 `PATH` 顺序自动查找） |
| **模型账户凭据** | 模型调用需要 | 在「账户与设置 → 配置服务商」绑定服务商、模型来源和密钥。官方 `stepfun` 来源兼容已有的全局环境凭据。 |
| **Git** | 可选 | 用于克隆本仓库，以及在任务修改代码后自动统计 `changedFiles` / `diffStat` 变更差异（非 Git 普通文件夹同样可正常执行任务） |
| **第三方 `npm` 依赖** | **0 个（免安装）** | **无需运行 `npm install`**，零第三方运行时依赖、零原生编译模块，克隆或复制即可直接运行 |

---

## 快速安装

> **注意**：Antigravity 插件安装目录名固定为 `agy-stepcode-bridge`（与 `plugin.json` 中的 `name` 一致）。

### 方式一：复制一句话发给 Antigravity 自动安装（推荐）

```text
请帮我安装 AGY-Stepcode-CLI-Bridge 插件：将 https://github.com/myklovenyzforever/agy-stepcode-cli-bridge.git 克隆到临时目录，运行 node <临时目录>/scripts/install.mjs install 安装到 ~/.gemini/config/plugins/agy-stepcode-bridge 并执行 doctor 自检，最后清理临时目录。
```

### 方式二：命令行克隆并安装

```sh
git clone https://github.com/myklovenyzforever/agy-stepcode-cli-bridge.git
cd agy-stepcode-cli-bridge
node scripts/install.mjs install
```

安装器会将发行文件复制到 `~/.gemini/config/plugins/agy-stepcode-bridge` 并自动执行 `doctor` 健康检查（检查 Node 版本、发行清单、JSON 格式、JS 语法及 StepCode CLI 入口）。若已在目标插件目录中，直接运行 `node scripts/install.mjs doctor` 即可。重新加载 Antigravity 插件后，可从右侧辅助栏插件菜单打开 **StepCode Bridge**。[打开 StepCode Bridge](sidecar://agy-stepcode-bridge/panel/)

卸载命令为 `node scripts/install.mjs uninstall`（仅移除插件目录中的发行文件，保留 `~/.stepcode` 模型配置与会话记录）。

### 方式三：下载 Release 压缩包直接解压（免 Git）

在发行页选择对应版本的压缩包。插件包内若包含 `agy-stepcode-bridge/` 根目录，可直接解压到 `~/.gemini/config/plugins/`。使用源码压缩包时，在解压目录运行 `node scripts/install.mjs install`。随后重新加载 Antigravity 插件。[发行页](https://github.com/myklovenyzforever/agy-stepcode-cli-bridge/releases)

### 可选环境变量

| 环境变量 | 用途 |
| :--- | :--- |
| `STEPCODE_BIN` | 指定 StepCode CLI 可执行文件路径（`.js`、`.cjs`、`.mjs` 入口会自动由当前 Node 启动） |
| `STEPCODE_HOME` | 指定 StepCode 配置根目录，默认 `~/.stepcode` |
| `STEP_API_KEY` | 仅官方 `stepfun` 的官方来源可隐式继承。自定义来源须显式绑定密钥或命名的环境变量引用 |
| `ANTIGRAVITY_GEMINI_DIR` | 调整 Antigravity 配置根目录，默认 `~/.gemini` |
| `AGY_STEPCODE_DATA_DIR` | 覆盖插件运行数据目录，默认位于 `<Gemini根目录>/antigravity/sidecar_data/agy-stepcode-bridge` |
| `AGY_STEPCODE_MAX_WORKERS` | RPC worker 并发上限，默认 6。超出上限的任务按提交顺序排队，可在排队时取消 |
| `AGY_STEPCODE_DRAIN_GRACE_MS` | 最后一个客户端离开后，有任务运行时允许重连的宽限窗口，默认 45000 毫秒 |
| `ANTIGRAVITY_DEVTOOLS_ACTIVE_PORT_FILE` | 指定当前宿主的 DevToolsActivePort 文件，供胶囊核验调试实例 |
| `AGY_STEPCODE_DISABLE_CDP` | 设为 `1` 可关闭主窗口胶囊注入，仅保留右侧面板与 MCP 服务 |

---

## 顶栏胶囊与右侧面板使用说明

**胶囊**高 24px，采用固定自然宽度（不做自适应缩窄，也不设下拉菜单），可与 Codex 胶囊稳定并排。固定展示「开关（开/关）」「Logo」「模型」「思考档位」「常驻额度百分比（整块按键点击直接刷新额度，刷新时图标旋转）」；当前对话有任务运行时额外显示「执行时长」与实时「输出速度（t/s）」，空闲时自动隐藏时长与速度。点击中段可直接打开右侧面板。

隐藏范围有当前对话、当前草稿和所有窗口三种。在右侧面板顶栏点击「隐藏胶囊」只作用于当前对话或当前新建页草稿；选择「撤销」会重放 Hub 返回的原始操作，恢复先前的可见状态和停靠方式。「账户与设置」提供显式的所有窗口总开关。

右侧面板采用 36px 紧凑顶栏，在 360、400 和 460px 窄栏宽度下均可流畅使用。Logo 右侧并排直达「测试连接」「隐藏/显示胶囊」「本地诊断」三个独立按键。三个标签页支持左右方向键以及 Home、End 切换。

| 视图 | 常用操作 |
| --- | --- |
| 工作台 | 上方默认展开本对话模型、思考档位（支持「按需分配」及上限）与权限配置；下方查看当前任务回复、带类型图标与时间线导轨的关键步骤及按 hunk 分块的文件差异（支持换行切换与复制补丁）。右下角提供纯箭头回顶（↑）/ 到底（↓）按钮，纠偏草稿按任务保存并沿用原请求 ID。 |
| 历史 | 默认按对话分组展示（当前对话置顶展开），支持切换「全部对话 / 仅当前对话」，并按状态、日期、模型、预览、路径或 Job/Thread ID 筛选。「加载更早」按游标读取下一页，点开详情可预览最近五条消息、在原线程继续或派生分支。 |
| 账户与设置 | 并排比较账户和额度池，切换当前服务商，迁移旧权限，设置外观和新对话默认值。「本地诊断」展示持久化、配置事务和 CDP 状态。 |

轮询跟随当前视图。任务详情用 `sinceRevision` 跳过相同版本，运行时长由本地时钟更新。选择回复文字或使用中文输入法编辑时，刷新保留阅读和输入位置。

## Step 5 默认配置与读写权限

可通过右侧面板或直接编辑 `~/.stepcode/config.toml` 顶层字段设置默认模型与思考档位：

```toml
defaultProvider = "stepfun"
defaultModel = "step-5"
defaultThinkingLevel = "max"
```

- `step-5` 与 `stepfun/step-5` 均可用于调度。模型目录优先秒读本地配置，同时在后台通过 RPC 补充完整模型元数据（若 `~/.stepcode/config.toml` 配置了外部 MCP 服务导致冷启动较慢，首次 `get_state` 最多等待 45 秒）。
- 选择「按需分配」可分别启用模型或思考档位的自动选择，也可点击「模型与档位按需分配」同时启用。未指定模型时沿用 `config.toml` 的默认模型。Step 5 的自动思考档位默认取 `high`，受「自动调档上限」`high` / `xhigh` / `max` 约束。Flash 等模型会采用上限内最高的兼容档位。
- 「同步模型与档位到 CLI」将固定选项写入 `config.toml`。智能选项保留 CLI 原值。

### 执行权限与旧配置迁移

| 权限 | StepCode worker 实际行为 |
| --- | --- |
| `read-only`（默认） | 只启用 `read,grep,find,ls`，拒绝非交互式写操作审批。`ask` 和 `review` 始终使用这一档。 |
| `full-access` | 允许执行命令并自动批准写操作，写入范围可以超出 `cwd`。在当前对话或新对话默认设置里明确选择。 |

读取旧 `workspace-write` 配置时会标记「权限待确认」。执行 `code` 任务会返回 `SANDBOX_CONFIRMATION_REQUIRED`。在侧栏选择任一新档位可完成迁移，单次显式传入 `confirmFullAccess: true` 仅对此次旧配置任务放行。模型锁定项 `uiLockOverride` 与 `forceModel` 仅影响选模和思考档位。

worker 按工作目录、权限和账户复用，复用前核对会话身份。池中最多保留三个空闲 worker，空闲二十分钟后回收。已提交的任务发生协议失联时，可从 `unknown_outcome` 的 `recovery` 查看线程，核对工作区后决定是否重试。

## API 接入与科研计划费用端点说明

在「账户与设置 → 配置服务商」填写 provider、模型 ID、Base URL 和密钥。改动模型来源（协议、主机或端口）时，原绑定未覆盖新来源会返回 `CREDENTIAL_REBIND_REQUIRED`。可为新来源重新提供密钥，或明确更新允许的来源。

- 模型凭据优先读取当前服务商在 `models.json` 中的绑定，其次是该服务商在 `auth.json` 中的条目。密钥框留空可保留已有绑定。写入使用带版本记录的多文件事务，失败时核对版本后回滚。启动时发现未完成事务会在诊断中提示。
- `stepfun` 可在其模型来源下自动查询 `/desk/v2/open/cost`。自定义服务商按账户配置 `costApiUrl`，可单独绑定 `costApiKey`。跨来源发送费用凭据需要对目标来源显式同意。返回值解析 `usage_summary` 和全部 `budget_pool_usages`，常规查询缓存 30 秒。
- `quotaStatus` 的 `ok` 可伴随真实零余额。`no_cost_endpoint`、`unbound_key`、`cross_origin_blocked`、`error` 分别表示缺少端点、未绑定密钥、跨源受阻和查询失败。这些状态的 `balance` 为 `null`。

### 二次开发与回归测试

费用响应解析位于 `lib/stepcode-quota.mjs`，凭据与事务位于 `lib/stepcode-config.mjs`。修改后可从仓库根目录运行以下命令。

```sh
node scripts/install.mjs doctor
node --test tests/bridge.test.mjs
```

`npm test` 使用同一个聚合入口。排查单个领域时，运行 `node --test tests/<文件名>`。

| 文件名 | 覆盖范围 |
| --- | --- |
| `security-scope.test.mjs` | 权限迁移、草稿认领、作用域、账户绑定、额度及显隐回执 |
| `protocol-runner.test.mjs` | 真实 stdio MCP 与鉴权 daemon、Steer、Git 前后差异、失联恢复和文件切片 |
| `store-persistence.test.mjs` | 模型与调档、用量和费用基线、分组分页、归档预算、worker 排队与事务恢复 |
| `cdp-capsule.test.mjs` | 回环 WebSocket 分片、调试实例发现、VM 页面与 Shadow DOM、热重载及卸载 |
| `ui-behavior.test.mjs` | Sidecar 路由与安装清单、无头浏览器的布局、对比度、键盘和交互 |

测试使用项目内的临时工作区、模拟 StepCode RPC 与回环费用端点。运行完整回归需要 Git。系统浏览器以 `--headless=new` 和独立配置目录打开回环页面，通过 `POST /report` 返回结果，退出时清理进程与配置目录。缺少系统 Chrome、Edge 或 Chromium 时，仅跳过浏览器启动项。

## MCP 工具列表（`agy-stepcode-bridge_stepcode`）

| 工具 | 用法说明 |
| :--- | :--- |
| `stepcode_models` | 默认返回对话授权、有效模型与权限等轻量信息。传 `compact: false` 获取模型目录、各账户额度及诊断，`forceRefresh: true` 可刷新目录与额度。 |
| `stepcode_run` | 按对话提交 `prompt`，可指定 `cwd`、附件、`ask` / `review` / `code`、`threadId` 或 `sessionKey`。`waitSec: 0` 立即返回任务 ID。 |
| `stepcode_wait` | 等待任务，或用 `steer` 与稳定的 `requestId` 追加指令。回执区分排队、已送达、重复、已结束。也可传 `cancel: true`。单次前台等待最多 120 秒。 |
| `stepcode_read_slice` | 按工作区解析路径，读取带行号的 UTF-8 / UTF-16LE 文本。`maxBytes` 计入行号与换行，`hasMore` 指示还有内容。 |
| `stepcode_sessions` | 列出会话、预览最近消息、读取、压缩、创建分支或关闭当前对话的线程。 |
| `stepcode_ui` | 获取原生侧栏链接、当前对话开关、运行任务与 Hub 状态。 |

任务结束时默认返回 `replyPreview`、`outputLength`、变更文件和差异统计。用同一 `conversationId` 和 `jobId` 调用 `stepcode_wait`，按需传 `includeFullOutput: true` 读取已归档正文，或传 `includeDiff: true` 读取逐文件补丁。大字段仅出现在 MCP 的 `structuredContent`，文本回执保持简短。归档预算和采集上限可能截断内容。Git 差异比较任务前后的工作树与暂存区，包含这段时间发生的外部修改，`diffAttribution` 会标明观察完整性。

---

## 与 AGY-Codex-Bridge 共存协作

本插件可与 `AGY-Codex-Bridge` 同时安装运行：
- 两个插件分别注册独立的 `stepcode` 与 `codex` MCP 服务、独立守护进程与独立数据目录，互不干扰；
- 两个顶栏胶囊共享窗口右上角菜单栏槽位（从左到右依次为 **StepCode**、**Codex**），不挤压聊天栏标题区的 `usage-monitor`；
- 仅开启其中一个开关时自动走对应 CLI；两个开关同时开启时，按对话中点名的模型路由，或并行调用做多模型交叉审查。

---

## 目录结构

```text
agy-stepcode-cli-bridge/
├── plugin.json                      # Antigravity 插件清单
├── mcp_config.json                  # MCP 服务注册配置
├── bridge-daemon.mjs                # 单例 Control Hub 守护进程（原子锁 + 生命周期管理）
├── assets/logo.svg                  # 无背景阶跃星辰圆形五方格矢量图标
├── lib/
│   ├── stepcode-client.mjs          # StepCode JSONL RPC 持久客户端与进程池
│   ├── stepcode-config.mjs          # ~/.stepcode 配置原子读写与隐私脱敏过滤器
│   ├── stepcode-quota.mjs           # 科研计划 /desk/v2/open/cost 额度查询与缓存
│   ├── job-runner.mjs               # 异步任务执行、steer 追加指令、中止与 Git 补丁采集
│   ├── hub-service.mjs              # 对话开关门禁、模型目录、⚡ 连接测试与状态聚合
│   ├── http-bridge.mjs              # 本地鉴权 HTTP API 服务
│   ├── store.mjs                    # 按对话独立状态、历史索引与会话映射持久化
│   ├── cdp-injector.mjs             # 跨平台 DevToolsActivePort 探测与顶栏胶囊注入
│   ├── cdp-socket.mjs               # 零依赖本地回环 WebSocket 客户端
│   ├── file-tools.mjs               # UTF-8 / UTF-16LE 大文件行区间切片器
│   └── paths.mjs                    # 跨平台路径解析与原子写入工具
├── mcp/
│   ├── server.mjs                   # Stdio MCP 服务端
│   └── hub-client.mjs               # Control Hub 自动拉起与通信客户端
├── sidecars/panel/
│   ├── sidecar.json                 # 原生右侧辅助栏声明
│   ├── main.mjs                     # Sidecar SDK 入口
│   ├── routes.mjs                   # 面板静态资源和鉴权 Hub 转发路由
│   ├── overlay-client.js            # 固定自然宽度顶栏悬浮胶囊
│   └── web/                         # 面板入口、样式和 modules/ 内的五个视图与同步模块
├── rules/AGENTS.md                  # 自动注入的 StepCode 对话调度规则
├── skills/stepcode-bridge/SKILL.md  # StepCode 桥接技能说明
├── scripts/install.mjs              # 跨平台安装 / doctor 自检 / 卸载脚本
└── tests/                           # 聚合入口、五套回归、模拟 CLI 和 helpers/ 测试夹具
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
