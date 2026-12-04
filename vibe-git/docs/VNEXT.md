# Vibe-Git 对齐工作台

产品、设计和研发可以在同一个 Run 中提交各自的边界，引用仓库或需求文档里的原文，并签收同一份规范。工作台入口为 `/alignment`。已有项目的工作台和 CLI 仍使用原入口。

## 本机启动

主机需要 Node.js 24、npm 和 Git。在本目录的上一级，即包含工作区 `package.json` 的 `vibe-git/` 目录运行以下命令。

```sh
npm ci
npm run vnext
```

打开 `http://127.0.0.1:8787/alignment`。另开终端运行 `npm run vnext:access`，将输出的成员邀请路径拼到团队可达的 Host 地址后发给成员。每位成员在自己的浏览器中输入名字加入。浏览器会话保存在该设备。主机管理员可运行 `npm run vnext:access -- --captain`，自行打开额外输出的一次性登录路径，再进入「对齐空间」管理镜像。

本机默认监听环回地址，数据保存在用户主目录的 `.vibe-git/vnext`。可用 `PORT`、`HOST` 和 `VIBE_GIT_DATA_DIR` 指定端口、监听地址与存储位置。团队访问时用 HTTPS 反向代理转发同一域名的 HTTP 和 WebSocket 到 Host。管理员命令应使用与 Host 相同的数据目录及端口。

## 容器启动

```sh
docker compose up --build -d
docker compose exec host node scripts/vnext-access.mjs --captain
```

Compose 默认将端口映射到本机 8787，SQLite、镜像、导出结果和本地保险库密钥均保存在 `workspace` 持久卷。管理员可通过 `VIBE_GIT_VAULT_KEY` 注入 32 字节密钥的 Base64 编码；本地启动器会在首启时为未提供密钥的实例生成 `vault.key`。请同时备份密钥和数据卷。

## 跑完一次对齐

1. 每位成员进入个人算力设置，选择模型和端点并保存自己的 Key。默认只允许同机的 OpenAI-compatible 服务，标准地址为 `http://127.0.0.1:8000/v1`。容器内的环回地址指向容器自身。
2. 发起人创建 Run，写明目标，选择参与成员和领域，设置轮次和 Token 预算。各成员可先查询仓库、上传 PRD，或使用本人的 Agent 澄清边界，再按 HARD、FLEXIBLE、DELEGATED、OPEN_Q 分类并冻结提交。
3. 全员提交后，发起人启动协商。协调器用发起人的算力，定向问题由目标成员的算力回答。需要人判断的事项进入分域决策卡。同一领域有多名参与者时，成员列表中的第一位担任该领域 DRI，受影响成员共签。自定义方案 D 会经过提出者的模型校验。
4. 接口提供方可以引用检索到的代码片段起草并编辑契约，明确消费方、接口签名、错误、示例与验收命令。所有成员审阅同一版本的条款和契约，确认摘要后签收。冻结时，Host 在同一个 SQLite 事务中写入 ADR 和现行条款。

云端 BYOK 默认关闭。管理员设置 `VIBE_GIT_ALLOW_CLOUD_BYOK=true` 并重启 Host 后，成员可主动选择 OpenAI、Anthropic 或 Gemini，或使用管理员在 `VIBE_GIT_BYOK_ENDPOINTS` 中以逗号分隔列出的 HTTPS 兼容端点。成员同意后，选定服务可以收到当轮相关边界和检索片段。关闭云端开关后，已有云端绑定也会在执行时被拦截。

## 连接前后端仓库和需求文档

管理员准备 UTF-8 JSON 配置文件，用 `VIBE_GIT_MIRRORS_FILE` 指向其绝对路径，然后启动 Host。下例中的路径应替换为主机或容器可读的实际仓库路径。也支持 HTTPS 和 SSH 仓库地址。

```json
[
  {"id":"frontend","url":"/repos/frontend","branch":"main","include":["src/**","api/**"]},
  {"id":"backend","url":"/repos/backend","branch":"main","include":["src/**","contracts/**"]}
]
```

容器部署需将配置与本地源仓库以只读卷挂载，并将环境变量设为容器内路径。Host 抓取指定分支的已提交基线，把 bare 镜像放在数据目录中。启动时和每隔 900 秒自动同步，也可在工作台点击「同步代码镜像」。`VIBE_GIT_MIRROR_INTERVAL_SECONDS` 可设置为 10 到 86400 秒。GitHub、Gitea 或 GitLab 的 push webhook 可设为向 `/api/vnext/facts/webhook` 发送 JSON，并使用与 Host 的 `VIBE_GIT_MIRROR_WEBHOOK_SECRET` 相同的签名密钥或密令。

工作台支持上传 Markdown、检索当前版本和打开证据原文。代码引用包含仓库、不可变提交 SHA、路径及行号。PRD 引用包含文档标识、修订号和章节。更新索引后，已签收记录中的旧锚点仍可读取。

默认使用 SQLite FTS5 检索代码和文档，JS/TS 源码按语法树声明分块。需要语义检索时，将 `VIBE_GIT_LOCAL_EMBEDDINGS` 设为同机 OpenAI-compatible 向量服务的基础地址（例如 `http://127.0.0.1:8080/v1`），用 `VIBE_GIT_EMBED_MODEL` 选择模型，再同步仓库或更新文档。Host 在本地 SQLite 保存向量，并合并语义与关键词排名。索引只读取选定文本文件，跳过符号链接和依赖目录。单文件上限为 256 KiB，每仓索引输入上限为 32 MiB；大型仓库可按 `include` 拆分模块。

工作台的代码浏览器可按仓库查看目录、类型与接口声明，精确查找文本或符号，并查看 JS/TS 和 Proto 依赖。结果附源码位置；基线更新后重新查询，即可浏览最新版本。

## 导出已签收规范

设置 `VIBE_GIT_EXPORT_SPEC=1` 后，新增 ADR 会触发向本地专用 Git 分支的单向导出。管理员也可带身份凭据调用 `POST /api/vnext/spec/export`。分支为 `docs/vibe-git-spec`，仓库在 `<数据目录>/v20/exports/spec.git`。从该分支可读取 `docs/spec/<domain>.md` 和 `docs/decisions/<ADR>.md`。例如运行以下命令查看可用文件。

```sh
git --git-dir=/path/to/v20/exports/spec.git ls-tree -r --name-only docs/vibe-git-spec
```
