---
name: stepcode-bridge
description: 在 Antigravity 中按当前对话授权使用本机 StepCode CLI 执行编码、只读审查、大文件分析与会话续接，或查询 Step 5 的模型、思考档位和费用额度。
---

# StepCode Bridge

先调用 `stepcode_models` 并传入当前 `conversationId`。检查 `stepcodeAccess.enabled`，同时读取 `effectiveDefaults` 和 `quota`。需要立即刷新费用时使用 `forceRefresh: true`。若开关关闭，可用 `stepcode_ui` 返回当前状态和面板链接，等待用户在胶囊或面板开启。

使用 `stepcode_run` 提交明确的任务和工作目录。`mode` 可选 `code`、`review`、`ask`。后两者只读。默认省略模型、档位和权限参数，保留面板选择。用户显式覆盖时才使用 `forceModel`。例子使用工作区相对附件路径。

```json
{
  "mode": "review",
  "prompt": "检查读取逻辑的边界条件，并给出对应行号。",
  "files": [{ "path": "src/reader.js", "startLine": 80, "endLine": 160, "focus": "行号边界" }],
  "waitSec": 15
}
```

`stepcode_read_slice` 独立读取指定路径和行号。遇到 `hasMore`，从 `endLine + 1` 继续。外部工作区路径取自宿主实际提供的 `cwd`。

拿到 `status: "running"` 时保留 `jobId`，重复 `stepcode_wait` 直到 `completed`、`failed`、`interrupted` 或 `cancelled`。即时轮询可用 `waitSec: 0`，追加要求传 `steer`，中止传 `cancel: true`。复用同一 `jobId` 能避免重复提交。

用 `stepcode_sessions` 的 `list` 查看当前对话线程。`read` 读取消息，`compact` 压缩上下文，`fork` 复制当前分支并返回新 `threadId`，`close` 移除 Bridge 映射。操作指定已有 `threadId` 或同一对话中的 `sessionKey`。下一轮 `stepcode_run` 可使用该标识续接。

汇总结果时给出实际模型、思考档位和 `threadId`。`stepcode_ui` 提供该对话的面板入口与任务状态。[StepCode Bridge](sidecar://agy-stepcode-bridge/panel/)
