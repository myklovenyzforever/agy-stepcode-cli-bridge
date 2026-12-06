# AGY-Stepcode-CLI-Bridge

在 Antigravity 顶栏打开 **StepCode** 开关，就能在当前对话中调用本机 StepCode CLI。插件默认选用 `stepfun/step-5` 和 `max` 思考档位。右侧面板集中显示当前任务、完整回复、Git 差异和费用额度。

## 安装

需要 Node.js 20 或更高版本，以及支持 `step --mode rpc --include-live-events` 的 StepCode CLI。插件使用 Node 内置模块，右侧栏由 Antigravity 提供 `sidecar_sdk`。

```sh
git clone https://github.com/myklovenyzforever/agy-stepcode-cli-bridge.git
cd agy-stepcode-cli-bridge
node scripts/install.mjs install
```

安装器将发行文件复制到 `~/.gemini/config/plugins/agy-stepcode-bridge` 并执行健康检查。如果已在该目录，直接运行 `node scripts/install.mjs doctor`。重新加载 Antigravity 插件后，可以从右侧辅助栏的插件菜单打开 **StepCode Bridge**。[项目仓库](https://github.com/myklovenyzforever/agy-stepcode-cli-bridge)

| 环境变量 | 用途 |
| --- | --- |
| `STEPCODE_BIN` | 指定 CLI 可执行文件。`.js`、`.cjs`、`.mjs` 入口由当前 Node 启动 |
| `STEPCODE_HOME` | 指定 StepCode 目录，默认 `~/.stepcode` |
| `STEP_API_KEY` | 当前 provider 未配置密钥时提供费用接口的 Bearer 凭据 |
| `ANTIGRAVITY_GEMINI_DIR` | 调整 Antigravity 配置根目录，默认 `~/.gemini` |
| `AGY_STEPCODE_DATA_DIR` | 覆盖 Bridge 数据目录，默认位于 Gemini 根目录下的 `antigravity/sidecar_data/agy-stepcode-bridge` |
| `AGY_STEPCODE_DISABLE_CDP` | 设为 `1` 可关闭胶囊注入，保留右侧面板和 MCP |

CLI 按 `STEPCODE_BIN`、StepCode 目录的 `bin/step`（Windows 为 `bin/step.exe`）、`PATH` 的顺序解析。`doctor` 检查可执行文件、发行文件和 JS 语法。`node --test tests/bridge.test.mjs` 在临时目录运行模拟 RPC 和费用接口。卸载命令为 `node scripts/install.mjs uninstall`，它移除安装目录中的发行文件，保留模型配置与会话记录。

## 顶栏和右侧面板

- 窗口右上角胶囊的 **● 开 / ○ 关** 控制当前 Antigravity 对话，初始默认关闭。任务运行时，模型名旁显示实时耗时，切换对话会立即显示对应任务的耗时。点击 **StepCode** 打开右侧面板，点击胶囊末端的刷新图标可查询最新额度。
- 右侧面板的 **实时监控** 显示任务进度和工具输出，支持追加指令与中止。**调用记录** 可展开提示词、完整回复和 Git 差异。顶栏的 **刷新** 会重新查询模型和费用额度。
- 在 **模型设置** 更改主题、新对话默认开关，以及当前对话的模型、思考档位和权限。启用 **UI 选择优先覆盖** 后，工具调用沿用面板选择。点击 **同步到 config.toml** 可写入 CLI 默认值。
- 点击面板 Logo 右侧的 **⚡ 测试连接**，检查本地 StepCode CLI 和当前对话的 API 端点，并刷新费用额度。按钮会显示测试状态，提示消息会报告模型、思考档位与接口延迟。测试通过模型列表或费用接口验证连接，消耗 0 Token。
- 设置支持顶栏、输入栏和仅右侧栏三种停靠方式。费用和模型状态可以在开关关闭时查看。[打开 StepCode Bridge](sidecar://agy-stepcode-bridge/panel/)

## Step 5 与权限

通过面板或 `~/.stepcode/config.toml` 设置默认模型。以下字段位于 TOML 顶层。

```toml
defaultProvider = "stepfun"
defaultModel = "step-5"
defaultThinkingLevel = "max"
```

`step-5` 与 `stepfun/step-5` 均可用于调度。模型目录先读取本地配置，同时在后台通过 RPC 补充模型。冷启动外部 MCP 服务时，首次 `get_state` 最多等待 45 秒。模型菜单依据各模型声明的思考档位生成，任务结果记录实际采用的档位。

`ask`、`review` 和 `read-only` 任务通过 CLI 工具白名单运行，只启用 `read,grep,find,ls` 并拒绝非交互审批。`code` 的 `workspace-write` 和 `danger-full-access` 都按 StepCode 的 `full-access` 预设启动并自动批准。两种可写选项均具有该账户的文件访问权限，`cwd` 指定工作起点。并发任务拥有独立的 RPC worker。相同工作目录和权限的空闲进程可以复用，最多保留三个，空闲二十分钟后回收。

## 自定义 API 和费用端点

展开 **模型设置 → API 与端点配置**，填写 provider、API 地址和模型 ID。密钥框留空会沿用现有密钥，面板只显示掩码。保存会更新 `~/.stepcode/models.json` 和选定的 CLI 默认值，输入新密钥时还会更新 `~/.stepcode/auth.json` 的 provider 条目。新任务使用更新后的配置，正在执行的任务可以继续使用原有进程。

费用请求按模型配置的 `apiKey`、认证配置的 `key`、`STEP_API_KEY` 顺序取值。支持字面密钥与环境变量引用。面板通过 Bearer 请求访问显式填写的费用端点，留空时使用 API 地址同源的 `/desk/v2/open/cost`。跨域费用端点也会收到该 provider 的凭据，请填写自己使用的计费服务地址。

计费服务可返回 `code: 200`，在 `data.usage_summary` 或 `data.budget_pool_usages[0]` 中提供 `total`、`used` 和 `cost_currency`。面板显示余额、剩余百分比，以及接口提供的调用量和 Token 用量。无限额账户显示 **Unlimited**，顶栏显示 **无限**。有限额度在监控面板中显示为 **余 90% · ¥904.08** 等。费用请求超时为 8 秒，常规查询缓存 30 秒。点击顶栏胶囊的刷新图标，或在右侧 **实时监控** 点击 **↻ 刷新额度**，即可跳过缓存重新查询。没有费用接口的服务仍可执行任务。

## MCP 工具

| 工具 | 用法 |
| --- | --- |
| `stepcode_models` | 查看模型、支持档位、当前对话授权和额度。`forceRefresh: true` 刷新费用并触发模型更新 |
| `stepcode_run` | 提交 `prompt`、`cwd`、`conversationId` 和可选 `files`，可传 `threadId` 或 `sessionKey` 续接 |
| `stepcode_wait` | 用 `jobId` 等待、轮询、`steer` 或 `cancel`。`waitSec: 0` 立即返回，前台最多 120 秒 |
| `stepcode_read_slice` | 按行读取 UTF-8 或 UTF-16LE 文本，使用结果中的 `endLine`、`hasMore` 延续读取 |
| `stepcode_sessions` | 列出、读取、压缩、复制或关闭当前对话的 StepCode 会话 |
| `stepcode_ui` | 获取面板链接、当前开关和运行状态 |

超过前台等待时间的任务返回 `status: "running"` 和 `jobId`，可反复等待。任务默认不限总时长。会话 ID 和原生会话文件的映射保存在独立数据目录的 `threads.json`，重启后仍可续接。

## 与 AGY-Codex-Bridge 共存

两个插件分别注册 `stepcode` 和 `codex` MCP 服务，各自维护对话开关、Hub 和历史记录。两个胶囊共用窗口右上角的菜单栏位置，从左到右为 StepCode、Codex。usage-monitor 保留在聊天面板标题栏。如果宿主缺少窗口菜单栏，胶囊会回退到聊天标题栏或窗口右上角的固定位置。单独开启一个插件时使用对应桥接。两者均开启时，点名模型就使用该模型。需要交叉审查时可分别运行，再综合结果。
