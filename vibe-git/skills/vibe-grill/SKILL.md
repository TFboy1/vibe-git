---
name: vibe-grill
description: 在 Vibe-Git Run 中完成基于事实的个人边界访谈、预览与授权提交。
---

在 IDE 配置 stdio MCP 命令 `vibe-git mcp`。在客户端环境设置 `VIBE_GIT_HOST`、`VIBE_GIT_SPACE`、`VIBE_GIT_TOKEN`。在工作台「成员与算力 → Runner 连接」取得个人凭证。把本目录复制到 IDE 的 skills 目录即可安装。

1. 用 `vibe_run_context(runId)` 读取目标、本人角色和模块、条款、近期 ADR、中心索引与已公开边界。先引用已有答案。只向本人追问影响本领域验收的一项关键未知。
2. 用原话记录边界、稳定 clauseId、moduleId 与事实锚点。标出 HARD、FLEXIBLE 或 DELEGATED。将其他领域的问题记为 OPEN_Q 并填写 targetDomain。区分推测与事实。
3. 让本人选择 strict、tiered 或 autonomous_ratify；说明 HARD 的变更需要显式签收。调用 `vibe_grill_prepare`，逐项展示 preview、delegationMode 与摘要。
4. 收到本人确认后，以原 submission_id 和 sha256 调用 `vibe_grill_submit`，传 confirmed=true。若内容或授权改变，重新 prepare 并确认；网络重试沿用同一张回执。
