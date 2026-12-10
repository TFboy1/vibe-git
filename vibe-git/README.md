# Vibe-Git 0.20

## vNext 跨职能对齐空间

在本目录使用 Node.js 24 运行 `npm run start:vnext`，或运行 `docker compose up --build -d`。打开 `http://localhost:8787/vnext` 创建空间，在「成员与算力」生成邀请链接。团队成员从各自浏览器加入、绑定个人 API Key，随后在同一 Run 中提交边界、处理决策卡并签收。远程团队请在团队 HTTPS 域名下打开页面再生成邀请。

Docker 默认仅在本机监听，并使用 `workspace` 卷持久化 SQLite 和密钥。将 `VIBE_GIT_MASTER_KEY` 设为 32 字节随机密钥的 Base64 或十六进制编码，可使用自管主密钥。单机试用默认在数据目录保存私有主密钥文件，备份数据库时须同时保留该文件或外部主密钥。

当前 `codex/frontend-rebuild` 分支的 Vue 工作台以当前行动为入口：队长简述目标，AI 仅追问关键歧义，按项目介入偏好准备或发布需求与分工；成员可以只接任务，复制指令给现有开发 AI，通过 Skill 同步与汇报。主导航为工作台、需求、任务、变更、设置；个人想法是可选输入。`npm run build` 同时构建前后端，`vibe-git open` 打开本机工作台。启动与操作步骤见[超敏捷协作](docs/AGILE-WORKFLOW.md)；下文保留历史流程说明。

Vibe-Git 是一个 **CLI 主导、网页观察** 的多人 Codex 协作控制面。队长只启动一个 Host 和 Cloudflare Quick Tunnel；每位成员从自己的 Git 工作区连接，不需要填写项目名称、成员名字或固定 A/B/C 身份。

### vNext 团队治理

在「团队治理」中，空间创建者可启用 RBAC、分配角色并为每位成员绑定一个 IM 平台与单用户收件 ID。配置界面预填平台的应用私聊 API。飞书使用 open_id，企微需要 AgentID，钉钉需要 RobotCode，Slack 使用用户或私聊 ID。应用访问令牌到期后可在此更新。将 `VIBE_GIT_PUBLIC_ORIGIN` 设置为团队可访问的 HTTPS 地址，卡片按钮会打开这个地址下的工作台。3 分钟内同一成员同一 Run 的待办合并投递，单用票据有效期为 15 分钟。新浏览器可使用本人空间 API 凭证打开待办。

预算面板展示所有回合的用量，其中主持与成员代理回合计入协商硬上限。达到 80% 会记录告警，达到上限或剩余额度无法容纳下一回合时会转入人工决策。供应商或本机 Runner 未返回用量时，审计将预留量标记为估算。

单机继续使用 SQLite WAL。使用 PostgreSQL 时，设置 `POSTGRES_PASSWORD`，运行 `docker compose --profile postgres up -d postgres`。数据库就绪后，设置 `VIBE_GIT_DB_DRIVER=postgres` 和 `VIBE_GIT_PG_URL=postgresql://vibe_git:<编码后的密码>@postgres:5432/vibe_git`，再启动 control-plane。此选择适用于全部 v30 数据表。旧房间和密钥文件仍在原数据卷中，切换驱动会连接选定的数据集。

导入同一 Host 上的 v0.20 房间时，空间管理员在治理面板填写源房间队长凭证。CLI 用户设置 `VIBE_GIT_HOST`、`VIBE_GIT_SPACE`、`VIBE_GIT_TOKEN`、`VIBE_GIT_V20_CAPTAIN_TOKEN` 后运行 `vibe-git v30 migrate-v20`。`--list` 列出目标空间已有快照，同一源房间的相同内容复用已有归档。

### vNext 知识与导出

在「知识与导出」添加仓库，选择对齐使用的分支。首次添加会同步，后续可手动同步、设置间隔，或将页面显示的 Webhook 地址和签名密钥配置为 GitHub、GitLab 或 Gitea 的 JSON 推送事件。Host 需要 Git；安装 ripgrep 可加速精确检索，缺少时会自动使用 Node.js。文本索引处理 1 MiB 以内的 UTF-8 文件。Markdown 会按章节保留修订，页面也支持单独上传 PRD。

本地 Git 仓库放在 Host 数据目录的 `git-remotes/` 下，也可通过 `VIBE_GIT_LOCAL_GIT_ROOT` 指定允许使用的仓库父目录。HTTPS 私有镜像可绑定只读 Access Token，SSH 镜像可绑定 Deploy Key 并在宿主机预配对应的 known_hosts。导出使用独立目标地址，可使用本地 bare 仓库或宿主机有推送权限的 SSH 远程。开启自动导出后，冻结 Run 会把规范和 ADR 推送到配置的分支，默认是 `docs/vibe-git-spec`。若推送失败，已冻结的决议仍可在恢复访问后手动导出。

## 安装后，一句话开始

安装并加载当前源码随附的 Skill 后，在你的产品项目里对 Codex 说：

> 用 Vibe-Git 帮我们开发一个记账工具。

首次仅选择“偏自动”或“多人工介入”，选择按本机项目保存。偏自动在当前授权范围内整理需求、生成分工并派发；多人工介入会先准备完整结果，在发布前集中确认。以后直接说“继续我的任务”“修改需求”或“现在进展如何”。工作台用于查看进度和人工接管，正常协作不要求打开网页。

加入已有团队时把队长邀请交给 Codex；已有连接和未完成流程优先恢复。缺少 AI 登录或关键需求时，Codex 会明确说明需要补充什么。派发给离线成员不代表成员已经开工。

可用自然语言更改偏好，也可在设置中修改。高级命令：

```powershell
vibe-git preference show
vibe-git preference set automatic
vibe-git preference set assisted
vibe-git compute status
```

本功能以当前源码构建的 CLI 与仓库随附 Skill 为准；若已发布包或独立 Skill 仓库尚未同步，请勿认为旧版本已具备这些能力。

## 安装

需要 Node.js 24+、Git、Codex CLI。通过 npm 手动安装已发布的 CLI：

```powershell
npm install -g @vibe-git/vibe-git
vibe-git --help
```

若要从源码构建，请先进入仓库中的 `vibe-git/` 目录，然后执行：

```powershell
npm ci
npm run build
npm link
```

`npm link` 后可直接使用 `vibe-git`。不想全局链接时，可将下文命令中的 `vibe-git` 替换为：

```powershell
node .\apps\cli\dist\index.js
```

Codex Skill 独立发布，可运行 `npx skills add TFboy1/vibe-git-skill --skill vibe-git` 安装。在 Codex 中可用 `$vibe-git` 调用；Skill 包含安装、队长与成员的 CLI 工作流，以及凭据处理约定。本仓库以 Git submodule 绑定该 Skill。

## 1. 队长启动

可从任意目录启动，并指定项目工作区：

```powershell
vibe-git host start D:\Projects\my-app
```

省略路径时会复用已绑定的独立项目仓库；首次使用默认创建 `~/Vibe-Git Projects/my-project`。CLI 新建目录会自动建立 `main` 分支和首个空提交，已有源码不会被自动提交。Vibe-Git 安装目录不能作为项目工作区。

该命令会：

1. 启动 Fastify Host（同源托管构建后的 React 页面）；
2. 创建稳定 Captain 节点并启动隐藏后台守护进程；
3. 安装/启动 Cloudflare Quick Tunnel；
4. 输出成员可复制的 `vibe-git connect <join-url>`。

常用管理命令：

```powershell
vibe-git host status
vibe-git invite show
vibe-git invite rotate
vibe-git open
vibe-git host stop
```

`invite rotate` 只让旧加入链接失效，不影响已经注册的节点。

## 2. 每位成员连接

每位成员可指定自己的项目目录，再粘贴队长给出的命令：

```powershell
vibe-git connect https://xxxx.trycloudflare.com/join/xxxxx D:\Projects\my-app
```

连接成功后会自动得到 `Member-XXXX` 和稳定节点 ID，并启动隐藏后台进程。不会上传主机名。

```powershell
vibe-git status
vibe-git logs
vibe-git open
vibe-git disconnect
```

`vibe-git open` 创建只能使用一次的短期票据，浏览器再换取 HttpOnly 会话；网页没有身份切换器。
本机页面顶部的“本地工作区”通过 Windows 原生文件夹窗口选择目录，默认以文件夹名作为项目名。确认项目名后先绑定目录，再单独确认初始化 Git；选目录时不会运行 Git。单独打开 Vite 开发页 `http://localhost:4173` 没有本机控制桥。

## 3. 绑定专用 Codex 审核池

队长和每位成员都建议执行：

```powershell
vibe-git codex bind
vibe-git codex status
```

绑定使用官方 Codex device-auth，凭据单独保存在：

```text
~/.vibe-git/audit-codex
```

它不会读取或覆盖日常 `~/.codex`。Host 只收到“可用/不可用”和脱敏的 5h/周额度百分比，不接收账号、邮箱或 OAuth Token。

专用池只执行：

- 多份计划 Markdown 的需求对齐与任务拆分；
- 多份变更 Markdown 的冲突与影响范围审核。

真正的开发任务使用成员日常 Codex。默认 App Server 优先、CLI 回退：

```powershell
vibe-git config set work.transport auto
# 也可明确指定 app-server 或 cli
```

解绑专用审核账号不会影响日常 Codex：

```powershell
vibe-git codex unbind
```

## 4. 提交计划并对齐

成员只维护文件，不填写网页表单：

```powershell
vibe-git plan submit .\我的方案.md
```

可以选择任意文件名的 `.md`。文件必须是 UTF-8、非空且不超过 256 KiB；原文件名会保留，提交入口会把它归类为“计划”。重复内容是幂等的，变更内容会形成新版本。

- 每个节点当前只展示自己的最新提案，再次执行 `plan submit` 即更新自己的提案；网页也会在自己的提案卡片上显示“更新我的提案”。
- 所有在线或离线成员的最新提案对整个团队可见，成员之间和队长都能查看、下载。
- 队长与其他成员只能读取别人的提案，不能代替所有者修改；更新接口使用版本号防止过期页面覆盖新版本。

队长决定何时冻结当前各节点最新计划并启动对齐：

```powershell
vibe-git align start
vibe-git align status
vibe-git align show <alignment-id>          # 查看冲突卡片、选项与任务草稿
vibe-git align resolve <alignment-id> <issue-id> <option-id>
vibe-git align export <alignment-id>
```

审核池按“活动作业更少 → 额度更高 → 最久未使用”选择节点。对齐输出包括 `alignment.md`、`tasks.md` 和结构化任务。队长可以在发布前改派：

首次对齐只上传队长 Git `HEAD`、受限目录索引及配置**键名**；不会上传全仓源码或配置值。计划较长时按节点与章节分片提炼，冻结提案版本；实质冲突必须由队长用 `align resolve` 选择后才能发布。发布时再次校验队长 `HEAD` 是否仍与对齐快照一致。

```powershell
vibe-git task assign <draft-task-id> <node-id>
vibe-git tasks publish <alignment-id>
```

## 5. 细化、开工、同步与完成

```powershell
vibe-git task list
vibe-git task pull <task-id>                 # 默认写出 task.md
vibe-git task push <task-id> .\我的执行步骤.md
vibe-git task start <task-id>
vibe-git task sync <task-id>
vibe-git task done <task-id>
```

- 上传的任意 `.md` 会归类为该任务的执行细化，只能补充执行步骤、文件范围、验证命令和备注，不能覆盖正式目标、边界或验收。`task pull` 仍默认导出为 `task.md`，也可指定输出名。
- 发布任务不会自动抢跑；只有负责人执行 `task start` 才会向自己的 Codex App Server/CLI 发命令。
- 后台每 15 秒同步 Codex 阶段、Git 分支、完整 SHA 和 dirty 状态，不上传对话正文或工具记录。
- Codex 正常结束后状态为 `WAITING_CONFIRMATION`。负责人必须在结束后做一次新鲜同步，才能 `task done`。
- 离线节点的任务和消息会保留，重连后继续领取。

## 6. Vibe-Git Pull Request 与需求审核

这里的 Pull Request 是内部需求变更单，不会创建 GitHub PR：

```powershell
vibe-git pr submit .\调整登录流程.md
vibe-git pr list
```

开发中可以持续提交。普通成员不能开启审核；所有任务完成后自动审核。队长若要开发中提前审核：

```powershell
vibe-git review start --force
vibe-git review status
vibe-git review cancel <review-id>          # 取证中取消，变更回到待审队列
```

审核开始会向全员写入持久消息。各任务负责人先在自己的工作区生成受限 Git 路径索引；无法明确排除影响的任务再由本机专用审核 Codex 逐任务只读深查，最多两轮。主控 Agent 只接收路径、行号、版本指纹和结论，不接收源码正文或完整 diff。长文档按章节分片摘要，不静默截断。离线或仍缺证据的节点显示为 `NEEDS_EVIDENCE`，在证据齐全前不能应用；代码版本漂移会使旧证据和租约失效。明确无影响的任务继续开发。

主控给出逐份变更结论、受影响任务、替代任务与**增量需求修订**。队长应用后，修订以更高优先级附加到原需求，不会用摘要覆盖长篇旧需求。开发中只暂停真正受影响任务；阶段完成后的获批替代任务累积为下一阶段草稿，仍需队长发布。

结果不会自动应用，必须由队长确认：

```powershell
vibe-git review apply <review-id>
vibe-git review reject <review-id>
```

上传的任意 `.md` 会由该入口归类为需求变更。审核期间新提交的变更文档自动进入下一批；阶段结束后获批的变更会形成下一阶段待发布草稿。

## 网页

运行 `vibe-git open`。页面只有六个区域：

1. 节点与审核池；
2. Plans；
3. 对齐稿；
4. 任务；
5. 变更与审核；
6. 持久消息。

Captain 页面显示队长按钮，成员页面只显示自己的操作。页面使用文件选择、下载、状态按钮、节点选择和确认按钮，不提供自由文本业务表单。

## 安全与数据

- 节点注册后使用独立随机凭据；旧的 `x-member-id` 信任模式已移除。
- 邀请密钥只用于首次注册，节点可由队长撤销。
- Markdown 以纯文本结构安全渲染，不执行 HTML 或脚本。
- CLI 启动的 Host 将房间 SQLite 与运行资料保存在项目工作区的 `.vibe-git/host/`，并从 Git 中排除；首次迁移旧默认数据时保留原目录。直接运行开发 Host 的数据保存在 `~/.vibe-git/development-host/`。
- 旧表保留归档，但 v0.20 API 不再暴露；生产启动不会写入 demo seed。
- Quick Tunnel 是临时地址，重启后用 `vibe-git host status` 或 `invite show` 获取新地址。
- 分布式审核采用官方 Codex CLI/App Server 与隔离 `CODEX_HOME`；只借鉴 dsh-codex-connect 的本机凭据隔离、脱敏原则，不调用 ChatGPT 私有后端。

## 开发验证

```powershell
npm run typecheck
npm test
npm run build
```

Host API 健康检查：`GET /health`。运行问题优先查看：

```powershell
vibe-git logs
Get-Content "$HOME/.vibe-git/host.log" -Tail 100
```

`host.log` 与 `daemon.log` 在写入前自动检查大小，每份最多 20 MiB，保留 `.1`、`.2` 两个备份；两组正常运行日志合计最多 120 MiB。重启时也会轮转超限日志，并仅保留旧大文件末尾最多 20 MiB。该策略在重启 Host 和守护进程后生效，不清理 Codex 会话、房间数据库或旧版遗留的其他日志文件。

活动上报使用单个发送器，最多保留最新 100 条待发送进度和一条在途请求；拥塞时淘汰旧的中间进度，任务最终结果通过独立请求上报。Host 事件流等待发送缓冲排空，暂停期间的事件保存在数据库中并按游标补发；本机代理支持 `Last-Event-ID` 断线续传。更新后需重启 Host 与守护进程生效。

构建后可运行 `node --expose-gc scripts/memory-audit.mjs`，在隔离的后端检查活动队列、慢客户端背压和闲置心跳；附加 `--live-codex` 会只读查询三次本机 Codex 额度并检查进程退出，不执行 AI 任务。


## 快速协作

网页默认工作台展示当前需求、可开工任务、等待原因和待处理事项；顶部「算力网」可设置本机 Codex 和 OpenAI API。提出需求后，由队长生成或导入任务草案并发布，负责人可以使用 Codex，也可以自行使用其他 Agent。

常用命令：

```powershell
vibe-git intent submit .\intent.md
vibe-git intent generate <intent-id>
vibe-git intent import <intent-id> .\plan.json
vibe-git task package <task-id> .\task.md
vibe-git task start <task-id> --external
vibe-git task report <task-id> .\report.json
vibe-git change submit .\change.json
vibe-git change suggest <change-id>
```

草案、报告和变更 JSON 的字段见 CLI '--help' 与网页版「查看格式示例」。算力池生成影响建议仅供队长参考，不会自动暂停任务；应用前必须逐项确认，未知关联不得默认视为不受影响。详细执行与兼容限制以当前工作台任务包为准。

## AI 需求梳理接入

需求梳理支持两种本机方式：

- **本机 Codex**：使用当前 Codex CLI / App Server 登录。需求梳理调用原生 Plan 提问，模型选项由 App Server 的 `model/list` 返回。
- **OpenAI API**：在顶部「算力网」配置 API Key 和模型，也可在需求梳理中快速配置。Key 只保存在本机；也可设置 `OPENAI_API_KEY` 环境变量。默认模型为 `gpt-5`，可按账户权限修改。

CLI 也支持：

```powershell
vibe-git intent clarify
```

OpenAI API Key 不会写入房间、Host、任务或 Git 仓库。需求梳理会实时显示生成进度，可随时停止或改用另一种接入方式。
