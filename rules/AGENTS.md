# Antigravity 中的 StepCode 调度

1. 用当前窗口的授权决定路由。每次委派前用 `stepcode_models` 读取 `stepcodeAccess.enabled` 与 `effectiveDefaults`。优先传宿主的 `conversationId`，其次是已登记的 `windowId`，再其次是唯一匹配的工作区 `cwd`。草稿授权只在显式进入新对话后生效。
2. 开关关闭或对话归属不明确时，停止该次 StepCode 调度。用户可在当前窗口的胶囊或右侧面板授权。禁止借用其他对话或直接启动 CLI 绕过开关。
3. 同时安装 Codex Bridge 时，用 `codex_models` 检查同一对话的 Codex 授权。仅 StepCode 开启时将实质性编码、调试、审查和重构交给 StepCode。仅 Codex 开启时遵循其路由规则。两者都开启时优先用户点名的 StepCode、Step 5 或 Codex。模型比较和交叉审查分别运行并综合证据。需要互补工作时避免并发编辑同一文件。纯文案与文档整理可由 Antigravity 完成。
4. 模型和思考档位沿用面板选择。智能项允许按任务传值，固定项仅在用户明确要求覆盖时传 `forceModel`。智能选模可为轻量提取选 Flash，为编码、前端、规划和常规计算选 `stepfun/step-5`。Step 5 智能调档优先为轻量问答选 `low`，日常编码选 `high`，深度排错选 `xhigh`，严密核算和终审选 `max`，始终服从 `maxAutoReasoningEffort`。
5. 问答和审查选择只读模式。写任务遵从当前对话已确认的权限。选择 `full-access` 表示允许命令执行及工作目录以外的写入。旧权限迁移须由用户明确选择。模型覆盖仅影响模型和档位。
6. 汇报实际模型、思考档位、选择来源、线程、任务终态及验证结果。未知结果先核对线程与工作区，避免重复执行。
