# Vibe-Git vNext 单机端到端验证

2026-12-10，分支 `TFboy1/vnext-dev`，基线 `f0588a7`。系统为 Windows x64，使用 Node 24.21.0、npm 11.19.0、Git 2.55.0.windows.5 和系统 Chrome 158.0.8127.108。

## 验证结果

| 在 `vibe-git/` 执行 | 结果 |
| --- | --- |
| `npm run typecheck` | 协议、Host、CLI、Web 均通过 |
| `npm run test` | Host 142、CLI 68、Web 6，共 216 项通过 |
| `npm run build` | 四个工作区构建成功，包含 Vue 生产包 |
| `npm run e2e:vnext` | 完整流程通过。Chrome 控制台错误、未捕获页面异常、浏览器 HTTP 5xx 各 0 次 |

四条命令的逐行输出、退出码、本次 Git 导出提交 SHA 和首批四张 IM 卡片的接收时间均在[原始运行记录](v30-e2e-commands.txt)。

## 场景与证据

| 场景 | 实际核验 |
| --- | --- |
| 空间与 Vault | PM 通过网页建空间、生成邀请。设计、前端、后端用三个独立浏览器会话入组。四人分别绑定测试密钥，输入框为密码类型，保存后清空并显示掩码。检查了浏览器读取的 v30 API 响应，并在假模型服务端按角色核对实际收到的认证头。 |
| 知识与接口差异 | 创建并提交两个 Git 仓库。前端调用 `/api/v1/session`，后端实际处理 `POST /api/v2/auth/refresh`。在 UI 添加、同步镜像，核对本地 SHA，上传 Markdown 并读到 `session-prd@1#sec1.1`。目录、精确文本、语义查询均返回对应文件或章节。 |
| 访谈与协商 | 四个角色各自完成 Web grill-me，提交四类边界，使用三种授权模式。第一轮查询抵达后端代理时暂缓模型响应，另一浏览器已从 WebSocket 看到 `CLARIFY_QUERY`。等待完整聚合窗口和一个投递周期，IM 接收数仍为 0。释放响应后收到事实答复，生成接口契约和任务。 |
| 决策 | 从决策卡点击两个仓库的 SHA/行号以及 PRD 章节，焦点均转到正确事实。方案 D 的含糊版本要求澄清，包含 2 秒验收时限的版本通过检查。两次反提进入 `MICRO_SYNC_RECOMMENDED`，显示五分钟简报，PM 回录，设计与前端共签。 |
| 规范、ADR 与导出 | PM 与后端的全部规范条款逐字一致。切换个人高亮后原文仍一致。设计可见让步对照，后端 Give 和前端 Get 展开同一接口。四人签收后冻结 Run 1，核对页面 ADR 原文、SQLite 账本不可变触发器和裸库中实际提交的规范、决策文件。Run 2 自动冻结后产生直接子提交，原 ADR 记录仍逐项相等。 |
| IM 与一次性链接 | 网页配置四个平台的单用户端点。假接收器记录实际 POST 的时间、收件人、消息类型及链接。首批共四张卡，钉钉把两项决策合并给同一成员。新 Chrome 会话使用收件人凭证兑换后，页面焦点精确落到回执中的决策卡。再次打开同一 URL 显示已兑换。 |
| MCP 与执行 | 从后端仓库通过 stdio JSON-RPC 调用构建版 CLI。领取任务后提交越界的 `README.md`，Host 与网页显示 `BLOCKED` 和对应路径。Git revert 后仅提交 `src/session.ts`，`node verify.mjs` 验证接口响应并以 0 退出。核对 Host 和 Vue 的提交 SHA、路径及零越界结果。MCP follow-up 生成含 `parentRunId` 的访谈草案，原 Run 继续执行。 |
| 并行 Run 与 Runner | Run 2 与 Run 1 共享 `demo-be/src/**`，预冻结进入 `OVERLAP_BLOCKED`。PM 声明上游，后端在网页确认 Run 1 的 DONE 后，Run 2 自动冻结。真实 CLI Runner 注册、心跳、领取并完成后端计费的作业。用该 Runner 领取 PM 作业收到 HTTP 403，正常退出后 Host 会话记录已释放。 |

## 修复与回归

| 实测问题 | 修复和验收点 |
| --- | --- |
| 创建或加入空间时重复进入同一空间，建立两次 WebSocket 连接 | 初始化时选择本次加入的空间。E2E 对四位成员分别断言只建立一条连接。 |
| 未登录的浏览器会先消耗收件人的一次性票据，重放时出现 410 控制台错误 | Host 在同一事务中先验证收件人身份，再消费票据。浏览器收到登录或已失效的界面状态，API 客户端仍可按 403/410 处理。覆盖匿名、收件人、其他成员和重放路径。 |
| 执行面板向无审批权成员显示越界确认，并在证据仍被阻塞时显示 DONE | Vue 使用本人待审记录和 Host 的完成条件。测试核对阻塞时的按钮、重新验证后的 SHA 和可确认状态。 |
| Runner 正常退出后，Host 仍会在心跳过期前按在线状态派发 | 退出时释放本人的会话并立即重算调度。回归覆盖他人无法释放该会话，以及离线后未领取作业重新排队。 |
| 切换或保存私聊配置时，地址输入框回到平台默认值 | 保存并回显去除查询参数的端点。令牌和签名密钥留在 Vault，换地址需提供对应凭证。测试覆盖端点回显、固定平台路径和默认禁用回环中继。 |

## 截图

七张截图均为 1440 × 900 的完整浏览器视口。逐张查看了表单、事实锚点、让步文本、验收 SHA、退出码和收件人。截图脚本也核对 PNG 尺寸及页面横向溢出。

1. [空间成员与密钥掩码](v30-e2e-screenshots/01-space-members.png)
2. [仓库镜像、PRD 章节与索引](v30-e2e-screenshots/02-knowledge-mirrors.png)
3. [四人冻结与双轮协商时间线](v30-e2e-screenshots/03-grill-negotiation.png)
4. [决策卡、证据与自定义方案 D](v30-e2e-screenshots/04-decision-card.png)
5. [零转译原文、个人让步与 Get 契约](v30-e2e-screenshots/05-zero-translation-spec.png)
6. [执行面板与真实 Git 验收证据](v30-e2e-screenshots/06-execution-guardrails.png)
7. [治理、Token 用量与私聊投递](v30-e2e-screenshots/07-governance-im.png)

## 复跑

在 `vibe-git/` 安装锁定依赖并构建后，执行 `npm run e2e:vnext`。默认使用系统 Chrome，其他安装位置可用 `CHROME_PATH` 指定。[验证入口](../vibe-git/scripts/vnext-e2e-verify.mjs) · [本地模型、IM 与 Git 夹具](../vibe-git/scripts/vnext-e2e-fixtures.mjs)

Host、Vue、Vault、CLI、Git 和 WebSocket 均使用实际实现。外部模型和 IM 平台使用回环 HTTP 服务，Runner 的外部 Codex 可执行文件使用夹具适配器，将模型请求送到本地 `/v1/responses`。Host BYOK 实际走 `/v1/chat/completions`。聚合窗口在此次测试中设为 3 秒，生产默认值为 180 秒。SQLite、密钥、CLI 缓存、Git 仓库和浏览器配置使用临时目录，退出时关闭进程、连接并清理。此次覆盖单机 SQLite 与系统 Chrome，未调用付费供应商或真实企业 IM。
