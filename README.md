# AGY-Stepcode-CLI-Bridge

> Google Antigravity IDE ↔ StepCode CLI (`step --mode rpc`) 零依赖可视化桥接插件：顶栏悬浮胶囊、原生右侧控制台、按对话硬拦截开关、Gemini 智能选模与调档、科研计划实时额度监控与无上限异步续等。
> *Zero-dependency visual bridge connecting Google Antigravity IDE to local StepCode CLI with Gemini smart model/effort selection.*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/myklovenyzforever/agy-stepcode-cli-bridge)](https://github.com/myklovenyzforever/agy-stepcode-cli-bridge/releases/latest)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6.svg)](#支持系统与依赖要求)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen.svg)](package.json)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/myklovenyzforever/agy-stepcode-cli-bridge/pulls)

> [!IMPORTANT]
> **接入方式与订阅适配说明（必读）**
> - **科研计划专属适配**：本项目当前基于**阶跃星辰科研计划（StepFun Research Plan）专属 API 端点与专属额度查询方式（`/desk/v2/open/cost`）**开发与测试接入。
> - **通用 API Key 兼容情况**：插件底层通过本机 StepCode CLI 发起兼容 OpenAI Chat Completions 协议的请求，若使用阶跃星辰开放平台标准按量 API（如 `https://api.stepfun.com/v1`）或其他兼容 `Base URL + Bearer API Key` 的自定义端点，可直接正常执行模型对话与编码任务；但若该端点不提供同款 `/desk/v2/open/cost` 计费接口，胶囊与面板仅不展示剩余额度百分比，不影响任务运行。
> - **订阅制修改与 PR 贡献**：若您希望将本插件用于**阶跃星辰订阅套餐**（例如登录态鉴权、包月/周期订阅用量接口或其他自定义计费返回格式），可自行修改源码适配（详见文末[二次开发与提交 PR 指引](#二次开发与提交-pr-指引)），非常欢迎提交 Pull Request（PR）共同完善！

---

## 核心亮点

- **顶栏悬浮胶囊 + 原生右侧辅助栏（零宿主侵入）**
  - 通过本机 CDP 自动在 Antigravity 顶部菜单栏右侧共享槽位（`#agy-bridge-topbar-slot`）或输入栏挂载紧凑胶囊（**不修改宿主 `app.asar`**，可与 `AGY-Codex-Bridge` 并排停靠且不遮挡用量监控）；
  - 胶囊左侧一键切换当前对话的 StepCode 授权开关（`● 开 / ○ 关`，新对话默认关闭），任务运行时实时跳秒显示耗时，**切换对话窗口会立即同步切换为对应对话的实时运行时间**；点击 `StepCode` 直接打开右侧面板，点击刷新按钮可即时重查最新额度，点击最右侧 `×` 可一键隐藏悬浮胶囊；
  - 右侧面板顶栏精简为 **`实时监控`**、**`调用记录`**、**`模型设置`**、**`刷新`** 四个按钮，左上角阶跃星辰无背景圆形徽标右侧内置 **⚡ 小闪电连接检测按钮**（0 Token 检测本地 CLI 与上游 API 连通性、延迟并同步刷新额度），外观主题集中在 `模型设置` 内统一管理；
  - 胶囊显隐按对话窗口独立记忆：在 A 对话隐藏仅对 A 生效，切换到 B 对话时按 B 的状态零延迟自动显示或隐藏；面板顶部常驻 **隐藏胶囊 / 显示胶囊** 按钮，可随时恢复当前对话，并保留原来的 `dual` 或 `composer` 停靠位置。

- **长任务双向阅读导航**
  - 任务详情底部新增 **复制回复 / ↑ 到顶部** 操作栏，与顶部 **↓ 到底部** 对称；
  - 面板右下角提供 **↑ 一键到顶 / ↓ 一键到底** 悬浮栈，回顶后退出流式自动吸底，避免轮询把正在阅读旧内容的用户拉回最新进度。

- **实时与平均生成速度（tok/s）**
  - 顶栏胶囊、实时监控与调用记录展示基于 4 秒滑动窗口的实时生成速度，覆盖正文、思考与工具参数流式增量；空闲超过 3 秒自动归零，完成后按模型活跃生成时长展示均速与峰值。

- **按对话独立隔离 + 硬门禁安全控制**
  - 每个 Antigravity 对话拥有独立的开关状态、所选模型、思考档位、读写沙盒策略与调用历史；
  - 开关关闭时后端直接返回 `403 / STEPCODE_DISABLED` 硬拦截 `stepcode_run`，杜绝后台误调用消耗额度；关闭状态下仍可正常查看模型列表、测试连接和刷新剩余额度。

- **Gemini 智能选模 / 调档 + 档位封顶**
  - 模型与思考档位均可交给 Gemini 按任务匹配；轻量问答可选 Flash，主力编码、前端、规划、写作与常规计算优先 `stepfun/step-5`；
  - Step 5 智能调档以实测甜点档 `high` 兜底，将误传的 `off` 纠正为真正极速档 `low`，并按 `high` / `xhigh` / `max` 上限自动钳制；不支持的档位会降级到目标模型的最高兼容档；
  - 面板一键开启智能选型，实时显示当前生效模型、档位与来源；任务卡片、详情、历史与顶栏胶囊展示「智选 / 指定」状态，封顶时可悬停查看原请求档位。

- **Step 5 深度推理 + 无上限异步接力 + 大文件安全分片**
  - 默认选用 `stepfun/step-5` 与 `max` 思考档位，动态读取模型支持的思考档位并支持同步写入 `~/.stepcode/config.toml`；
  - 单次 MCP 前台等待最多 120 秒，超长推理任务自动返回 `status: "running"` 与 `jobId` 后台无上限续等，支持运行中追加纠偏指令（`steer`）或一键中止（`cancel`）；
  - 内置 `stepcode_read_slice` 按行分片读取 UTF-8 / UTF-16LE 大文件，避免超长文本塞爆上下文或触发命令行截断。

---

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
| **阶跃星辰 API 凭据** | **必需** | 在右侧面板 `模型设置` 或 `~/.stepcode/models.json` + `~/.stepcode/auth.json`（或环境变量 `STEP_API_KEY`）配置 Base URL 与 API Key；当前额度面板默认适配**阶跃星辰科研计划**专属接口 |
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

安装器会将发行文件复制到 `~/.gemini/config/plugins/agy-stepcode-bridge` 并自动执行 `doctor` 健康检查（检查 Node 版本、33 个必需发行文件、JSON 格式、JS 语法及本机 StepCode CLI 可执行文件）。若已在目标插件目录中，直接运行 `node scripts/install.mjs doctor` 即可。重新加载 Antigravity 插件后，可从右侧辅助栏插件菜单打开 **StepCode Bridge**。[打开 StepCode Bridge](sidecar://agy-stepcode-bridge/panel/)

卸载命令为 `node scripts/install.mjs uninstall`（仅移除插件目录中的发行文件，保留 `~/.stepcode` 模型配置与会话记录）。

### 方式三：下载 Release 压缩包直接解压（免 Git）

前往 [Releases 页面](https://github.com/myklovenyzforever/agy-stepcode-cli-bridge/releases/latest) 下载最新的 **`agy-stepcode-bridge-v1.6.1.zip`**，直接解压到 `~/.gemini/config/plugins/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\`，压缩包内已自带 `agy-stepcode-bridge` 根目录），重新加载 Antigravity 插件即可生效。

### 可选环境变量

| 环境变量 | 用途 |
| :--- | :--- |
| `STEPCODE_BIN` | 指定 StepCode CLI 可执行文件路径（`.js`、`.cjs`、`.mjs` 入口会自动由当前 Node 启动） |
| `STEPCODE_HOME` | 指定 StepCode 配置根目录，默认 `~/.stepcode` |
| `STEP_API_KEY` | 当前 provider 未写入本地密钥时，作为 API 与费用接口的兜底 Bearer 凭据 |
| `ANTIGRAVITY_GEMINI_DIR` | 调整 Antigravity 配置根目录，默认 `~/.gemini` |
| `AGY_STEPCODE_DATA_DIR` | 覆盖插件运行数据目录，默认位于 `<Gemini根目录>/antigravity/sidecar_data/agy-stepcode-bridge` |
| `AGY_STEPCODE_DISABLE_CDP` | 设为 `1` 可关闭主窗口胶囊注入，仅保留右侧面板与 MCP 服务 |

---

## 顶栏胶囊与右侧面板使用说明

- **顶栏悬浮胶囊**：窗口右上角胶囊的 **● 开 / ○ 关** 控制当前 Antigravity 对话是否允许调用 StepCode。任务执行中会在胶囊内实时跳秒显示当前对话的运行耗时，切换不同对话时耗时与状态立即同步切换；点击 `↻` 可强制跳过缓存刷新最新额度，点击 `×` 可隐藏当前对话的胶囊，并在右侧面板顶部随时恢复；隐藏状态按对话独立记忆，切换其他对话不受影响。
- **右侧面板四大分区与快捷操作**：
  - **⚡ 测试连接**（Logo 右侧小闪电）：一键检查本机 StepCode CLI 与当前对话配置的 API 端点连通性（优先验证模型列表接口或费用接口，消耗 0 Token），实时反馈模型、档位与接口毫秒级延迟，并同步刷新额度。
  - **实时监控**：查看正在运行或最近任务的中文执行进度、工具输出、实时额度卡片（含 **↻ 刷新额度** 按钮），支持中途发送追加指令（`steer`）或中止任务；详情顶部可到底部，底部可复制回复或回到顶部，右下角悬浮栈提供全局双向跳转。
  - **调用记录**：按对话归档查看历史调用，可展开查看提示词、完整回复与 Git 变更差异（`diffStat`）。
  - **模型设置**：切换界面主题（高对比自动 / 纯白浅色 / 深色）、胶囊停靠位置（顶栏 / 输入栏 / 仅右侧栏）、新对话默认开关，以及当前对话的模型、思考档位、读写沙盒权限与 API 端点配置；勾选 **UI 选择优先覆盖** 后工具调用始终沿用面板选定项，点击 **同步到 config.toml** 可写回 CLI 全局默认值。
  - **刷新**：重新拉取模型目录与最新费用额度。

得益于 StepCode 官方本地会话机制，Antigravity 中发起的调用在 StepCode Desktop 中也可直接同步查看与续接。

---

## Step 5 默认配置与读写权限

可通过右侧面板或直接编辑 `~/.stepcode/config.toml` 顶层字段设置默认模型与思考档位：

```toml
defaultProvider = "stepfun"
defaultModel = "step-5"
defaultThinkingLevel = "max"
```

- `step-5` 与 `stepfun/step-5` 均可用于调度。模型目录优先秒读本地配置，同时在后台通过 RPC 补充完整模型元数据（若 `~/.stepcode/config.toml` 配置了外部 MCP 服务导致冷启动较慢，首次 `get_state` 最多等待 45 秒）。
- **Gemini 智能选择与档位封顶**：在右侧面板选择「由 Gemini 智能选择」，或点击「一键智能选型」。智能选模未指定具体模型时以 `config.toml` 默认模型为兜底；智能调档默认采用 Step 5 甜点档 `high`，并受「智能调档上限」`high` / `xhigh` / `max` 约束。调用方显式传入过高档位会自动钳制，Flash 等模型不支持当前档位时自动降级到最高兼容档。
- **同步安全**：点击「同步到 config.toml」只写入固定模型或固定档位，智能项保留 CLI 原值；模型与档位均为智能模式时不会改写文件。
- **权限分级控制**：
  - `ask`、`review` 及 `read-only` 沙盒模式通过 CLI 工具白名单启动，仅开启 `read,grep,find,ls` 且自动拒绝非交互式写操作审批；
  - `code` 任务下的 `workspace-write` 与 `danger-full-access` 均按 StepCode 的 `full-access` 预设启动并自动批准执行，由 `cwd` 指定任务工作目录；
  - 并发任务各自拥有独立的 RPC Worker，相同工作目录与权限等级的空闲 Worker 最多复用保留 3 个（空闲 20 分钟自动回收）。

---

## API 接入与科研计划费用端点说明

展开右侧面板 **模型设置 → API 与端点配置**，可填写 `provider`、API `Base URL`、模型 ID、API Key 与可选的自定义费用端点：

1. **模型调用配置存储**：保存后会原子更新 `~/.stepcode/models.json` 与选定的 CLI 默认项；填写新密钥时会同步写入 `~/.stepcode/auth.json` 对应 provider 条目（密钥框留空则保留原密钥，前端全程脱敏掩码显示）。
2. **科研计划专属额度查询逻辑**：
   - 凭据读取优先级：`models.json` 的 `apiKey`（支持字面值与 `$ENV_VAR` 引用）→ `auth.json` 的 `key` → 环境变量 `STEP_API_KEY`；
   - 请求地址：优先访问显式配置的 `costApiUrl`，留空时默认请求当前 `Base URL` 同源下的 **`/desk/v2/open/cost`**（`Authorization: Bearer <API_KEY>`，8 秒超时，常规缓存 30 秒，手动点击刷新按钮直接穿透缓存）；
   - 响应结构：解析科研计划计费接口返回的 `code: 200` 及 `data.usage_summary`（或 `data.budget_pool_usages[0]`）中的 `total`、`used`、`cost_currency`、`total_calls`、`total_tokens` 等字段，在面板中展示如 **余 90% · ¥904.08**（无限额账户显示 **Unlimited / 无限**）。

### 二次开发与提交 PR 指引

如果您使用的是**阶跃星辰订阅制套餐**或其他非科研计划专属接口，需要自行改造适配时，主要涉及以下几个模块：

- [`lib/stepcode-quota.mjs`](lib/stepcode-quota.mjs)：修改默认额度请求路径（当前为 `/desk/v2/open/cost`）、鉴权请求头以及 `formatQuota()` 对订阅套餐周期/次数/余量字段的解析逻辑；
- [`lib/stepcode-config.mjs`](lib/stepcode-config.mjs)：如需支持订阅账号的特殊认证配置结构或新增自定义配置项，可在此扩展 `~/.stepcode/models.json` / `auth.json` 读写逻辑；
- [`lib/hub-service.mjs`](lib/hub-service.mjs)：如需调整 **⚡ 测试连接**（`testConnection`）的探测端点，可在此补充对应订阅接口的连通性校验；
- 修改完成后请运行自检与单元测试（确保不包含任何个人 API Key、私有域名或本机路径），随后欢迎向本仓库提交 **Pull Request（PR）**：

```sh
node scripts/install.mjs doctor
node --test tests/bridge.test.mjs
```

---

## MCP 工具列表（`agy-stepcode-bridge_stepcode`）

| 工具 | 用法说明 |
| :--- | :--- |
| `stepcode_models` | 查看可用模型、支持的思考档位、当前对话开关状态（`stepcodeAccess`）、`effectiveDefaults.agentAutoModel` / `agentAutoReasoningEffort` / `maxAutoReasoningEffort` 及实时额度；传 `forceRefresh: true` 可跳过缓存刷新费用与模型 |
| `stepcode_run` | 提交 `prompt`、`cwd`、`conversationId` 与可选 `files` 行号片段执行编码（`code`）、问答（`ask`）或审查（`review`），支持 `threadId` / `sessionKey` 会话续接 |
| `stepcode_wait` | 传入 `jobId` 接力等待运行中任务、中途注入纠偏指令（`steer`）或中止任务（`cancel`）；前台单次最多等待 120 秒 |
| `stepcode_read_slice` | 按行读取 UTF-8 或 UTF-16LE 大文件片段，配合 `endLine`、`hasMore` 分页读取 |
| `stepcode_sessions` | 列出、读取、压缩（`compact`）、分支复制或关闭当前对话的 StepCode 原生会话 |
| `stepcode_ui` | 获取右侧面板直达链接（`sidecar://agy-stepcode-bridge/panel/`）、当前对话开关与守护进程运行状态 |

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
│   ├── main.mjs                     # 右侧栏本地代理服务
│   ├── overlay-client.js            # 顶栏悬浮胶囊前端（开关 + 跨对话实时计时 + 刷新额度）
│   └── web/                         # 右侧栏控制台前端（index.html / app.js / styles.css）
├── rules/AGENTS.md                  # 自动注入的 StepCode 对话调度规则
├── skills/stepcode-bridge/SKILL.md  # StepCode 桥接技能说明
├── scripts/install.mjs              # 跨平台安装 / doctor 自检 / 卸载脚本
└── tests/                           # 端到端与单元自动化测试（bridge.test.mjs / mock-step.mjs）
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
