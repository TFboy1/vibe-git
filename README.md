<p align="center"><img src="docs/assets/vibe-git-logo-readme.svg" alt="Vibe-Git" width="150" /></p>

# Vibe-Git vNext

团队在飞书或网页里说清需求，各自的 AI 根据代码仓和文档核对分歧。需要人拍板时，负责人收到决策卡。所有人签收同一份规范原文，开发 Agent 据此领取任务、回报 Git 变更和验证结果。

## 快速开始

源码运行需要 Node.js 24+ 和 Git。从仓库根目录进入应用目录，一条命令安装依赖、构建并启动 Host。

```sh
cd vibe-git
npm run start:vnext
```

打开本机工作区即可创建空间。已经装好本分支 CLI 的用户可直接运行 `vibe-git start` 或 `vibe-git open`。使用 Docker 时，在同一目录运行 `docker compose up -d`。[打开本机工作区](http://localhost:8787/vnext)

### 约 30 秒接入飞书

运行 `vibe-git feishu setup`，或在网页引导中选择「在飞书里用」并生成二维码。用飞书扫码确认后，Host 自动保存应用凭证、连接机器人，机器人会发来第一条私聊。实际用时取决于扫码和租户审批。

### 直接从网页对话开始

1. 在使用引导选「不用飞书，直接网页 / 本地用」，填名字创建空间。侧栏的「邀请队友」会复制适合当前网络的地址。同 Wi-Fi 可使用局域网链接，跨网络可在设置开启 Cloudflare 临时公网链接。
2. 在 Host 电脑点「使用 OpenAI OAuth 登录」连接本机 Codex，或用自己的 API Key（BYOK）测试连接。成员可以先跳过 AI 配置，发送 `/help` 查看设置，发送 `/status` 查看进度。
3. 在聊天框写下一个目标，例如「给登录加上自动续期，老用户不能掉线」。团队确认各自的要求后启动协商。手机打开飞书待办链接也能阅读决策卡、签收原文。

## 从共同规范到代码交付

| 团队需要做的事 | vNext 中的操作 |
| --- | --- |
| 核对已有实现 | 在「代码仓与文档」连接前后端双仓并上传 PRD。检索增强生成（RAG）可引用具体 Git 提交、文件行号和文档章节。 |
| 处理分歧 | 在聊天里选择方案、共签或提交折中方案。进入微对齐时，5 分钟简报汇总待决问题和边界。 |
| 确认同一份内容 | 规范与架构决策记录（ADR）支持 Markdown 排版。「查看纯文本原文」可逐字核对签收文本，冻结后可导出到 Git。 |
| 接入开发 Agent | `vibe-git mcp` 提供 9 个 MCP 工具，覆盖上下文、访谈回执、个人待办、规范、任务领取、阻塞和交付验证。 |

安装本分支 CLI、连接成员算力及部署方式见[使用手册](vibe-git/README.md)。完整协作流程与浏览器截图见[端到端验证记录](evidence/v30-e2e-report.md)。

## 历史 v0.20 房间

已有需求、阶段或任务的 Host 会保留「旧版工作台」入口。空间管理员可在「更多与设置 → 通知与团队治理 → 旧版归档」导入只读快照。[历史房间说明](docs/guide/legacy.md) · [历史 CLI 手册](https://github.com/TFboy1/vibe-git/blob/624a01b8bdbd85a60d2446a58f0eeea6f21b91f3/vibe-git/README.md)

[更新日志](vibe-git/CHANGELOG.md) · [Issues](https://github.com/TFboy1/vibe-git/issues) · [Discord](https://discord.gg/DrqtEjk6) · [Codex Skill](https://skills.sh/tfboy1/vibe-git-skill/vibe-git) · [爱发电](https://www.ifdian.net/item/1a20ed042f0711f1865a52540025c377) · [Buy Me a Coffee](https://www.creem.io/payment/prod_1yc40mIhKwwrc7iqFOG9G2)

[English](docs/README_EN.md) · [日本語](docs/README_JA.md) · [Français](docs/README_FR.md) · [Deutsch](docs/README_DE.md)
