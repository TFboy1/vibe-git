---
name: vibe-git
description: 在日常 IDE 中领取 Vibe-Git 冻结任务、核对契约、上报执行信号与提交验收证据。
---

配置 stdio MCP 命令 `vibe-git mcp`，工作目录使用本任务 checkout。在客户端环境设置 `VIBE_GIT_HOST`（默认 http://127.0.0.1:8787）、`VIBE_GIT_SPACE` 与从工作台「成员与算力」取得的 `VIBE_GIT_TOKEN`。将本目录复制到客户端的 skills 目录。

1. 调用 `vibe_inbox_list` 处理待答、决策和签收。通过 `vibe_spec_read(runId)` 展示权威原文、本人相关条款、让步差异和 Give/Get 契约，再由本人在工作台签收。
2. 用 `vibe_task_pull(runId)` 列出个人任务。在开始编辑前指定 taskId 领取就绪任务，并核对返回的 Git 基线、仓库、依赖和路径。已配置镜像时优先采用镜像基线。仅在本任务 checkout 中运行已签收、已审阅的验证命令。
3. 非致命发现用 `vibe_task_flag_followup` 记录事实和锚点，保存返回的子 Run ID。致命阻塞用 `vibe_task_report_blocker` 通知 DRI 和 Sponsor，由 Sponsor 在工作台决定是否中止重对齐。
4. 提交修改后，用 `vibe_task_verify_and_done` 执行任务和契约的验证命令，检查变更路径与符号链接。命令使用可执行文件加参数，含复杂引号或 Windows 路径时可以声明 JSON 字符串数组。检查返回的每项退出码和所有权违规，修复后重新验证，或由受影响 Owner 在工作台针对该提交填写说明。证据通过后，由任务负责人在工作台核对 headSha 并确认 DONE。

本人使用本机代理时，在工作台选择 codex_local 或 orca_orchestration（填写本机实际启用的 agent ID），在同样的环境变量下运行 `vibe-git v30 runner`。Runner 使用本人身份接单。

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
