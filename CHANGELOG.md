# Changelog

All notable changes to **AGY-Stepcode-CLI-Bridge** are documented in this file.

## [1.2.1] - 2026-12-06 — 缓存命中率百分比展示优化

- **缓存 Token 改为直观命中率百分比**：任务详情检视器 `Tokens:` 统计行自动归一化 StepCode 分离口径与 OpenAI 包含口径，将缓存展示改为命中百分比（如 `输入 25217108 (缓存 97.1%) / 输出 80042 · 总计 25297150`，鼠标悬停可查看未命中与缓存命中精确明细，同时兼容旧历史记录动态渲染），并在「费用与额度」卡片同步附带缓存读取占比。

## [1.2.0] - 2026-12-06 — 实时生成速度 (`tok/s`) 与均速 / 峰值监控

### ✨ 新增与改进 (Added & Changed)

- **全链路实时 `tok/s` 测速与均速 / 峰值统计**
  - 正文（`text_delta`）、深度思考（`thinking_delta`）与工具调用参数（`toolcall_delta`）流式增量统一纳入混合中英文 / 代码 Token 估算，采用 4 秒滑动窗口计算实时速度并带首个分片 500ms 防尖峰保护；
  - 空闲超过 3 秒（如等待本地命令执行）实时速度自动归零，任务结束按模型活跃生成时长结合真实 `outputTokens` 计算准确均速并持久化峰值速度；
  - 顶栏悬浮胶囊（`StepCode · step-5 · 00:18 · 58 tok/s`，局部刷新文字不重建按钮 DOM）、右侧面板副标题、活跃任务卡片、详情检视器与调用记录列表全面同步展示实时速度、平均速度与峰值速度（等宽数字防抖动）。

## [1.1.0] - 2026-12-06 — 首个正式开源版 (Initial Public Release)

### ✨ 核心亮点与交互升级 (Highlights & UI)

- **窗口右上角共享胶囊停靠槽 + 跨对话实时跳秒计时**
  - 通过本机 CDP（支持 Windows / macOS / Linux `DevToolsActivePort`）无侵入挂载至 Antigravity 顶部菜单栏右侧共享槽位（`#agy-bridge-topbar-slot`），与 `AGY-Codex-Bridge` 并排停靠且不挤压聊天区 `usage-monitor`；
  - 胶囊左侧集成当前对话开关（`● 开 / ○ 关`，新对话默认关闭），任务运行中以 `200ms` 局部跳秒显示耗时，**切换对话窗口立即同步显示对应对话的实时耗时**；
  - 插件清单、顶栏胶囊、右侧面板标头与网页 Favicon 统一采用**无背景镂空阶跃星辰圆形五方格矢量图标**。
- **精简右侧面板导航 + ⚡ 小闪电零 Token 连接测试 + 主动刷新额度**
  - 右侧面板顶栏精简为单行 `实时监控`、`调用记录`、`模型设置`、`刷新` 四个按钮，外观配色主题统一收归 `模型设置` 页内即时切换；
  - Logo 右侧内置 **⚡ 小闪电连接检测按钮**（`POST /api/test-connection`），消耗 0 Token 检测本机 StepCode CLI 与当前对话 API 端点的连通性与毫秒级延迟，并同步刷新额度；
  - 顶栏胶囊末端（`#cap-refresh`）与右侧 `实时监控` 面板额度卡片（`#wb-refresh-quota`）双处提供主动刷新按键，一键穿透 30 秒缓存实时重查余额。
- **阶跃星辰科研计划专属接入与 Step 5 深度推理桥接**
  - 默认选用 `stepfun/step-5` 与 `max` 思考档位，驱动本机 `step --mode rpc --include-live-events` 持久工作池（按工作目录与读写权限隔离复用，最多保留 3 个空闲进程、20 分钟自动回收）；
  - 对接**阶跃星辰科研计划**专属额度接口（默认同源 `/desk/v2/open/cost`），实时展示剩余百分比、余额、调用次数与 Token 用量，全程对 API Key 与敏感字段脱敏掩码；
  - 单次 MCP 前台等待上限 120 秒，超长任务无上限后台续等（`stepcode_wait`），支持运行中追加指令（`steer`）、一键中止（`cancel`）、原生会话续接、UTF-8 / UTF-16LE 大文件按行切片（`stepcode_read_slice`）及 Git 变更补丁统计。
- **文档完善与二次开发指引**
  - 明确说明科研计划专属 API / 额度查询接入范围、通用 OpenAI 兼容 API 表现差异，以及适配阶跃订阅制套餐并提交 PR 的模块指引；
  - 补齐 Windows / macOS / Linux 全平台适配矩阵与零第三方 `npm` 依赖清单。

## [1.0.0] - 2026-12-06 — 基础架构实现

- 完成 StepCode JSONL RPC 客户端进程池、单例 Control Hub 守护进程、MCP 服务端与原生右侧辅助栏基础架构。
- 实现按对话独立隔离的 `403 / STEPCODE_DISABLED` 硬门禁开关、跨平台安装体检脚本（`scripts/install.mjs`）与端到端模拟协议测试套件（`tests/bridge.test.mjs`）。
