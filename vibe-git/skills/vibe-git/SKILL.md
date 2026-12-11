---
name: vibe-git
description: 在日常 IDE 中领取 Vibe-Git 冻结任务、核对契约、上报执行信号与提交验收证据。
---

配置 stdio MCP 命令 `vibe-git mcp`，工作目录使用本任务 checkout。在客户端环境设置 `VIBE_GIT_HOST`（默认 http://127.0.0.1:8787）、`VIBE_GIT_SPACE` 与从工作台「成员与算力」取得的 `VIBE_GIT_TOKEN`。将本目录复制到客户端的 skills 目录。

1. 议题在梳理阶段时，用 `vibe-grill` 按设计树前沿访谈，逐轮记录本人选择，确认边界后进入团队协商。调用 `vibe_inbox_list` 处理待答、决策和签收。通过 `vibe_spec_read(runId)` 展示权威原文、本人相关条款、让步差异和 Give/Get 契约，再由本人签收。
2. 用 `vibe_task_pull(runId)` 列出个人任务。在开始编辑前指定 taskId 领取就绪任务，并核对返回的 Git 基线、仓库、依赖和路径。已配置镜像时优先采用镜像基线。仅在本任务 checkout 中运行已签收、已审阅的验证命令。
3. 非致命发现用 `vibe_task_flag_followup` 记录事实和锚点，保存返回的子 Run ID。致命阻塞用 `vibe_task_report_blocker` 通知 DRI 和 Sponsor，由 Sponsor 在工作台决定是否中止重对齐。
4. 提交修改后，用 `vibe_task_verify_and_done` 执行任务和契约的验证命令，检查变更路径与符号链接。命令使用可执行文件加参数，含复杂引号或 Windows 路径时可以声明 JSON 字符串数组。检查返回的每项退出码和所有权违规，修复后重新验证，或由受影响 Owner 在工作台针对该提交填写说明。证据通过后，由任务负责人在工作台核对 headSha 并确认 DONE。

本人使用本机代理时，在工作台选择 codex_local 或 orca_orchestration（填写本机实际启用的 agent ID），在同样的环境变量下运行 `vibe-git v30 runner`。Runner 使用本人身份接单。

空间默认开启队长共享算力。Host 优先使用本人的可用 AI，协商中已连接的个人 Runner 继续接单。缺少个人算力时，Host 依次检查 Run 发起人、活跃空间管理员的共享 API Key 或已登录的 Host 本机 Codex。管理员可以关闭共享。共享仅提供模型执行，成员仍以本人身份决策、授权与签收，凭据保存在 Host。

工作台、IDE 与已接入的飞书围绕同一个 Run 协作。飞书私聊可继续边界访谈、采纳推荐、回答待办并确认签收。在绑定群聊的议题话题内汇报进度或催办时，先从对应 Run 核对阶段、已确认人数、待办负责人及下一步，再按成员提出的范围发送。群内催办指向对应成员的私聊待办，个人访谈草稿和凭据保留在本人上下文。切换入口继续对话时，以 Host 中最新的边界、待办与回执为准。

### IDE 待办提示

支持 Claude Code 风格 hooks 的 IDE 可将下列片段合入项目设置。命令与 MCP 的 `vibe_inbox_list` 读取同一个个人收件箱。让 IDE 从受信任的本机环境继承成员凭证。

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "vibe-git v30 inbox" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "vibe-git v30 inbox" }] }]
  }
}
```
