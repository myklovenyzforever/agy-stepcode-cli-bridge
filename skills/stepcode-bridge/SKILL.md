---
name: stepcode-bridge
description: 在 Antigravity 中按当前对话授权使用本机 StepCode CLI 执行编码、只读审查、大文件分析与会话续接，或查询 Step 5 的模型、思考档位和费用额度。
---

# StepCode Bridge

先调用 `stepcode_models` 并传入当前 `conversationId`。检查 `stepcodeAccess.enabled`，同时读取 `effectiveDefaults.agentAutoModel`、`effectiveDefaults.agentAutoReasoningEffort`、`effectiveDefaults.maxAutoReasoningEffort` 和 `quota`。需要立即刷新费用时使用 `forceRefresh: true`。若开关关闭，可用 `stepcode_ui` 返回当前状态和面板链接，等待用户在胶囊或面板开启。

使用 `stepcode_run` 提交明确的任务和工作目录。`mode` 可选 `code`、`review`、`ask`。后两者只读。默认省略模型、档位和权限参数，保留面板选择；智能项开启时，Gemini 按以下策略直接传入任务匹配的 `model` / `reasoningEffort`，无需 `forceModel`，但档位不得超过 `maxAutoReasoningEffort`。用户显式覆盖固定项时才使用 `forceModel`。例子使用工作区相对附件路径。

## Gemini 智能选型策略

- **智能选模**：轻量提取、简单快答、低成本分类或草稿任务可选 Flash 模型；主力编码、调试、前端、规划、写作和常规计算优先 `stepfun/step-5`。未传具体模型时由 Bridge 回退到真实 CLI 默认模型，保证鉴权、额度查询和连接测试可用。
- **智能调档**：Step 5 轻量问答/草图用 `low`；日常 80% 编码、规划、写作与常规计算首选实测甜点档 `high`；主动避开性价比低的 `medium`，且勿把 `off` 当极速档；精雕 UI 与深度排错用 `xhigh`；大型前端看板、严密理工核算与终审用 `max`。始终服从 `maxAutoReasoningEffort`。
- **安全兜底**：Bridge 会将 Step 5 智能模式下误传的 `off` 重映射为 `low`，自动钳制过高档位，并为 Flash 等不支持当前档位的模型选择最高兼容档位。任务结果中的 `selectionSource` 与 `autoSelected` 用于汇报实际智选、指定或封顶情况。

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

汇总结果时给出实际模型、思考档位、`selectionSource`、`autoSelected` 和 `threadId`。`stepcode_ui` 提供该对话的面板入口与任务状态。[StepCode Bridge](sidecar://agy-stepcode-bridge/panel/)
