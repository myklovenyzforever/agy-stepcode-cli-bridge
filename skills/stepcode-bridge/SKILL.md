---
name: stepcode-bridge
description: 在当前 Antigravity 对话中调用 StepCode Bridge MCP 查询能力、运行任务、读取文件切片和管理线程。
---

# StepCode Bridge 工具

调度与模型选择遵循仓库的 rules/AGENTS.md。以下示例中的标识符取自宿主或上一次工具返回值。

## 查询和运行

`stepcode_models({ conversationId })` 默认返回授权和有效参数。`compact: false` 获取模型及账户额度，`forceRefresh: true` 刷新。用 `providersSummary` 查看各账户的 `quotaStatus`、`pools` 和 `checkedAt`。`stepcode_ui` 返回侧栏入口。

```json
{
  "conversationId": "<current-conversation>",
  "mode": "review",
  "prompt": "检查读取逻辑的边界条件并给出行号。",
  "files": [{ "path": "src/reader.js", "startLine": 80, "endLine": 160 }],
  "waitSec": 15
}
```

将上述参数传给 `stepcode_run`。相对附件按任务工作目录解析。`stepcode_read_slice` 接受 `path`、`startLine`、`endLine`、`maxBytes` 及相同的对话来源。遇到行内截断可提高字节预算，单次最多 49152 字节。

## 等待与线程

- `stepcode_wait({ conversationId, jobId, waitSec: 30 })` 可重复调用。运行中的任务沿用同一个 jobId。终态摘要提供 `replyPreview`、`changedFiles`、`diffStat` 和可用性标志。传 `includeFullOutput: true` 读取归档回复，传 `includeDiff: true` 读取补丁。完整字段位于 `structuredContent`。
- 追加指令传 `steer` 与本次操作的 `requestId`，重试复用该标识。查看 `deliveryState` 判断排队、送达、结束或重复。取消用 `cancel: true` 并检查 `cancelAccepted`。
- `stepcode_sessions({ conversationId, action: "preview", threadId, previewLimit: 5 })` 查看最近消息。`list` 列出当前对话的线程，`read` 取全量，`compact` 压缩，`fork` 返回分支 threadId，`close` 移除绑定。续接任务可传 `threadId` 或同一对话的 `sessionKey`。

## 错误处理

| 返回值 | 处理 |
| --- | --- |
| `CONVERSATION_REQUIRED` | 核对宿主当前对话，补充来源后重试。 |
| `STEPCODE_DISABLED` | 等待用户在当前对话开启开关。 |
| `SANDBOX_CONFIRMATION_REQUIRED` | 请用户迁移到 `read-only` 或 `full-access`。仅在已明确授权本次全权限后传 `confirmFullAccess: true`。 |
| `SANDBOX_PERMISSION_DENIED` | 当前策略限定只读。需要写入时由用户修改对话权限。 |
| `PROVIDER_KEY_UNBOUND` / `cross_origin_blocked` | 核对账户、模型来源与费用来源，再由用户绑定密钥或授权跨来源费用请求。 |
| `unknown_outcome` | 按 `recovery` 检查线程最近消息、Git 变化和 `diffNote` 后决定是否重试。 |
