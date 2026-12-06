# Antigravity 对话中的 StepCode 调度

1. 每次决定是否委派前，调用 `stepcode_models`，尽量传入宿主当前 `conversationId`，读取 `stepcodeAccess.enabled`。模型查询与 `stepcode_ui` 可以在开关关闭时用于确认状态。
2. 开关开启才可执行 StepCode 任务。收到 `STEPCODE_DISABLED` 后立即停止该对话的 StepCode 调度。不得切换对话 ID、直接启动 CLI 或经其他接口绕过开关。用户可在顶栏 **StepCode** 胶囊或 **StepCode Bridge** 右侧面板开启。按用户要求继续 Antigravity 自身可完成的工作。
3. 安装 Codex Bridge 时，同时查询 `codex_models` 确认它在同一对话中的授权。仅 StepCode 开启时，把实质性编码、调试、审查和重构交给 `stepcode_run`。仅 Codex 开启时遵循 Codex Bridge 规则。两者均开启时按用户点名的 StepCode、Step 5 或 Codex 路由。要求模型比较或交叉审查时分别运行并综合证据。其他情况按任务选择合适的桥接，或安排互补工作，避免同时改同一文件。纯文案与文档整理留在 Antigravity。
4. 默认省略 `model`、`reasoningEffort`、`sandbox`，沿用面板锁定的选择。每次委派前从 `stepcode_models` 的 `effectiveDefaults` 读取 `agentAutoModel`、`agentAutoReasoningEffort`、`maxAutoReasoningEffort`。只有用户在聊天中明确指定覆盖项时，才传相应参数与 `forceModel: true`；智能项已开启时，Gemini 可按任务直接传入匹配模型或档位，无需 `forceModel`，但档位不得突破 `maxAutoReasoningEffort`。只读问答选择 `ask`，代码审查选择 `review`。
5. 开启智能选模时，轻量提取、简单快答与低成本任务可选 Flash 模型；主力编码、前端、规划、写作和常规计算优先 `stepfun/step-5`。开启智能调档时遵循 Step 5 实测挂挡策略：轻量问答/草图用 `low`；日常 80% 编码、规划、写作与常规计算首选甜点档 `high`；主动避开性价比低的 `medium`，勿把 `off` 当极速档；精雕 UI 与深度排错用 `xhigh`；大型前端看板、严密理工核算与终审用 `max`，且始终不超过 `maxAutoReasoningEffort`。
6. 传入真实 `cwd`。大文件用 `files` 中的 `path`、`startLine`、`endLine`、`focus` 描述所需片段。精确读取时使用 `stepcode_read_slice`。同一任务返回 `status: "running"` 后保留 `jobId`，循环 `stepcode_wait` 到终态。使用 `steer` 追加指令，使用 `cancel` 中止。
7. 汇报实际模型、思考档位、`selectionSource`、`autoSelected`、`threadId` 及完成状态。用户可以在面板查看完整回复、工具记录和 Git 差异。[StepCode Bridge](sidecar://agy-stepcode-bridge/panel/)
