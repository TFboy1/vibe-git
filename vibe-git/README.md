# Vibe-Git vNext 使用手册

Vibe-Git 是一个从聊天开始的跨职能协作空间。团队可以在网页或飞书私聊梳理需求、核对前后端双仓的实现、共签规范，再让开发 Agent 按冻结版本交付。新空间只需要一个名字即可开始。

## 启动工作区

| 当前环境 | 执行命令 |
| --- | --- |
| 已安装本分支 CLI | `vibe-git start` 启动或复用 Host 并打开工作区，`vibe-git open` 可再次打开。 |
| 源码，本目录有 `package.json` | `npm run start:vnext` 安装依赖、构建并启动。需要 Node.js 24+ 和 Git。 |
| Docker，本目录有 `docker-compose.yml` | `docker compose up -d` 构建并启动后台服务。 |

默认网页地址为 `http://localhost:8787/vnext`。需要在其他目录使用这份源码的 CLI 时，在本目录执行以下命令。

```sh
npm ci
npm run build
npm link
```

## 约 30 秒扫码连接飞书

```sh
vibe-git feishu setup
```

用飞书扫描二维码，确认机器人权限。Host 自动创建或接入机器人、保存凭证并建立长连接，随后在私聊里询问你的角色和协作偏好。网页也能完成同一流程，打开 `/vnext`，选择「在飞书里用」，点击「生成飞书扫码授权」。有租户审批时，等待管理员批准后继续。

CLI 支持 `--space <空间 ID>`、`--lark` 和 `--no-open`。空 Host 会创建默认空间，已有空间使用当前管理员的空间凭证。

## 从网页邀请到逐字签收

1. **加入空间。** 选「不用飞书，直接网页 / 本地用」，填自己的名字。点击侧栏「邀请队友」复制链接，接收方打开链接即可入组。邀请按已配置的 `VIBE_GIT_PUBLIC_ORIGIN`、正在运行的 Quick Tunnel、检测到的局域网 IPv4、当前页面地址依次选择。手机通过左上角「☰ 议题与成员」切换议题。
2. **连接个人 AI。** 在安装了 Codex CLI 的 Host 电脑，点「使用 OpenAI OAuth 登录」并完成设备授权。远端成员可以使用 BYOK，在「个人 API Key」中选供应商、填写模型并点「测试连接」。每位成员使用自己的算力。
3. **用聊天操作。** 第一句需求会开启一个议题。发送 `/help` 查看自然语言设置示例，发送 `/invite` 获取邀请，发送 `/status` 查看谁还需要确认。设置、邀请和查看进度可在连接 AI 前使用。
4. **核对分歧。** 成员提交各自的边界，主持助手从双仓与 PRD 检索事实，再将分歧交给主责人及共签人。决策卡显示方案，5 分钟微对齐简报帮助团队回录共识。
5. **确认交付。** 签收单、现行规范和 ADR 以 Markdown 显示。在签收单点击「查看纯文本原文」，即可核对带原始空格、换行和标记的同一份条款。全员签收后，发起人可冻结规范并启动执行。

### 同 Wi-Fi 与跨网络分享

原生 Host 默认在 8787 端口监听。局域网邀请需要队友能访问 Host 的该端口。跨网络时，在 Host 安装 `cloudflared`，确保 Host 进程可从 PATH 找到它，或使用已有的受管安装。在「更多与设置 → 我的资料与 AI 算力 → 网页邀请」开启临时公网链接，复制新邀请即可使用。关闭后该临时地址失效。启用 RBAC 的空间由管理员操作此开关。

有固定域名时，在启动 Host 前设置 `VIBE_GIT_PUBLIC_ORIGIN` 为团队可访问的 HTTPS 地址。Docker 默认仅发布到回环地址；要提供局域网访问，可在 Compose 的 `.env` 中将 `VIBE_GIT_BIND_ADDRESS` 设为宿主机的局域网 IP，并将 `VIBE_GIT_PUBLIC_ORIGIN` 设为同一宿主机的完整访问地址。

## 双仓 RAG、Git 和 MCP

在「代码仓与文档」添加前端、后端镜像并选择分支，上传 Markdown PRD。中心索引支持目录、精确文本和语义检索。代码证据定位到提交、路径和行号，PRD 证据定位到修订和章节。本地镜像默认位于 Host 数据目录的 `git-remotes/`，也可用 `VIBE_GIT_LOCAL_GIT_ROOT` 指定允许的父目录。

配置规范导出后，可以在冻结时把规范和 ADR 推送到目标 Git 仓库，默认分支为 `docs/vibe-git-spec`。在开发 Agent 的环境中配置 `VIBE_GIT_HOST`、`VIBE_GIT_SPACE` 和本人成员的 `VIBE_GIT_TOKEN`，再注册 MCP 服务。

```sh
codex mcp add vibe-git -- vibe-git mcp
```

| 9 个 MCP 工具 | 用途 |
| --- | --- |
| `vibe_run_context`、`vibe_inbox_list`、`vibe_spec_read` | 获取议题上下文、个人待办与签收原文。 |
| `vibe_grill_prepare`、`vibe_grill_submit` | 生成访谈回执，在本人确认后提交。 |
| `vibe_task_pull`、`vibe_task_flag_followup`、`vibe_task_report_blocker`、`vibe_task_verify_and_done` | 领取任务，登记后续事项或阻塞，提交基于 Git 和命令结果的验收证据。 |

发布包随附 `skills/vibe-git` 和 `skills/vibe-grill`。成员的 CLI 凭证在「更多与设置 → 我的资料与 AI 算力 → 研发本地连接」生成，远程 CLI 使用 HTTPS。

## 存储和团队治理

单机默认使用 SQLite，Docker 使用 `workspace` 卷。备份时一起保留数据库与数据目录中的私有主密钥；自管 `VIBE_GIT_MASTER_KEY` 时单独保管这份 32 字节密钥。需要 PostgreSQL 时，设置 `POSTGRES_PASSWORD` 并运行 `docker compose --profile postgres up -d postgres`。数据库就绪后，设置 `VIBE_GIT_DB_DRIVER=postgres` 和 `VIBE_GIT_PG_URL`，再启动 control-plane。

「通知与团队治理」支持 RBAC、成员私聊通知和预算审计。私聊待办按成员与议题聚合，票据使用一次后即失效。检查服务可访问 `GET /health`。空间列表接口 `GET /api/v30/spaces` 返回 `{ spaces, hasLegacyV20 }`，其中 `spaces` 仅列出当前凭证可访问的空间。

## 历史 v0.20 房间

Host 检测到已有需求、阶段或任务时，会显示「旧版工作台」和治理页的「旧版归档」。空间管理员可用源房间队长凭证创建只读快照，也可运行 `vibe-git v30 migrate-v20`。相同内容会复用已有归档。[历史命令与兼容说明](https://github.com/TFboy1/vibe-git/blob/624a01b8bdbd85a60d2446a58f0eeea6f21b91f3/vibe-git/README.md) · [更新日志](CHANGELOG.md)
