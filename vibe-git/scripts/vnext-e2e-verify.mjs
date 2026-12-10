import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { fixtureServers, git, keyFor, listen, people, repositories } from "./vnext-e2e-fixtures.mjs";

const project = resolve(import.meta.dirname, ".."), cli = join(project, "apps/cli/dist/index.js");
const tempRoot = resolve(tmpdir()), root = await mkdtemp(join(tempRoot, "vnext-live-"));
assert.equal(dirname(root), tempRoot);
assert.match(basename(root), /^vnext-live-[a-z0-9]+$/i);
const shots = join(root, "screenshots"), cleanup = [], problems = [], frames = [], secrets = [...keyFor.values()];
const reads = new Set();
const timeout = 20000;
const imWindowMs = 3000;
const btn = (scope, name) => scope.getByRole("button", { name, exact: true });
const label = (scope, name) => scope.getByLabel(name, { exact: true });
const panel = (page, title) => page.locator(".vn-panel").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
const visible = loc => loc.waitFor({ state: "visible", timeout });
const out = message => console.log("PASS " + message);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(path|pathext|systemroot|windir|comspec|lang|lc_all|systemdrive)$/i.test(k)));
Object.assign(env, { TEMP: root, TMP: root, TMPDIR: root, USERPROFILE: root, HOME: root,
  APPDATA: join(root, "roaming"), LOCALAPPDATA: join(root, "local"), CODEX_HOME: join(root, "codex"),
  VIBE_GIT_HOME: join(root, "cli"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "gitconfig") });

async function until(work, name, ms = timeout) {
  const end = Date.now() + ms;
  do {
    const result = await work();
    if (result) return result;
    await delay(100);
  } while (Date.now() < end);
  throw Error("Timeout: " + name);
}
async function bounded(promise, name) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("Timeout: " + name)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}
function start(args, cwd, extra = {}) {
  // Windows kill() terminates a process before JS signal handlers run. Deliver SIGTERM via private test IPC.
  const bridge = "process.on('message',m=>{if(m==='stop'){process.disconnect();process.emit('SIGTERM')}})";
  const p = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(bridge), ...args], {
    cwd, env: { ...env, ...extra }, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "ipc"]
  });
  let log = "";
  const ended = once(p, "exit");
  const capture = data => { log = (log + data).slice(-10000); };
  p.stderr.setEncoding("utf8").on("data", capture);
  p.stdout.setEncoding("utf8").on("data", capture);
  let stopping;
  const stop = () => stopping ??= (async () => {
    if (p.exitCode === null && p.signalCode === null) {
      p.stdin.end();
      if (p.connected) p.send("stop");
      const kill = setTimeout(() => p.kill(), 5000);
      try { await ended; } finally { clearTimeout(kill); }
    }
    return p.exitCode;
  })();
  cleanup.push(stop);
  return { p, stop, log: () => log };
}
async function mutate(page, button, suffix, method = "POST") {
  const [res] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname.endsWith(suffix)),
    button.click()
  ]);
  const json = await res.json();
  assert.ok(res.ok(), method + " " + suffix + " -> " + res.status() + " " + (json.error ?? ""));
  return json;
}
async function shot(page, file, target) {
  await page.evaluate(() => document.fonts.ready);
  if (target) await target.evaluate(el => { window.scrollTo(0, window.scrollY + el.getBoundingClientRect().top - 24); });
  else await page.evaluate(() => scrollTo(0, 0));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Horizontal overflow: " + file);
  assert.ok(!(await page.locator("body").innerText()).includes("Host 内部错误"));
  const buffer = await page.screenshot({ path: join(shots, file + ".png"), animations: "disabled" });
  assert.equal(buffer.readUInt32BE(16), 1440);
  assert.equal(buffer.readUInt32BE(20), 900);
  assert.ok(buffer.length > 20000, "Blank screenshot: " + file);
}
async function walkthrough() {
  await mkdir(shots);
  const repos = await repositories(root), fx = await fixtureServers(repos.anchors, cleanup);
  const port = await listen((_q, r) => r.end());
  await port.close();
  const origin = port.origin, target = origin + "/vnext";
  const host = start([join(project, "apps/host/dist/index.js")], project, {
    HOST: "127.0.0.1", PORT: new URL(origin).port, VIBE_GIT_DATA_DIR: join(root, "host"),
    VIBE_GIT_LOCAL_GIT_ROOT: repos.repos, VIBE_GIT_PUBLIC_ORIGIN: origin, VIBE_GIT_IM_LOCAL_ORIGIN: fx.im,
    VIBE_GIT_IM_WINDOW_MS: String(imWindowMs)
  });
  await until(async () => {
    if (host.p.exitCode !== null) throw Error("Host startup: " + host.log());
    return fetch(origin + "/health").then(r => r.json()).then(r => r.pid === host.p.pid).catch(() => false);
  }, "Host /health");
  const executablePath = process.env.CHROME_PATH ?? (process.platform === "win32"
    ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome");
  await access(executablePath);
  const browser = await chromium.launch({ executablePath, headless: true });
  cleanup.push(() => browser.close());
  async function newPage() {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN", timezoneId: "Asia/Shanghai" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(timeout);
    page.on("console", msg => { if (msg.type() === "error") problems.push("console: " + msg.text().split("?ticket=")[0]); });
    page.on("pageerror", e => problems.push("pageerror: " + e.message));
    page.on("websocket", ws => ws.on("framereceived", ({ payload }) => frames.push({ page, ...JSON.parse(String(payload)) })));
    ctx.on("response", res => {
      if (res.status() >= 500) problems.push(res.status() + " " + new URL(res.url()).pathname);
      if (new URL(res.url()).pathname.startsWith("/api/v30/")) {
        const scan = res.text().then(body => {
          if (secrets.some(key => body.includes(key))) problems.push("Plaintext BYOK in API response");
        }).catch(() => { /* navigation can cancel an in-flight refresh */ });
        reads.add(scan);
        void scan.finally(() => reads.delete(scan));
      }
    });
    return page;
  }
  const users = {};
  let invite, space;
  for (const person of people) {
    const p = await newPage(), { role, name } = person;
    let connections = 0;
    p.on("websocket", ws => { if (ws.url().includes("/api/v30/")) connections++; });
    await p.goto(invite ?? target);
    const form = p.locator("form").filter({ has: p.getByRole("heading", { name: role === "pm" ? "创建空间" : "加入空间" }) });
    if (!invite) await label(form, "空间名称").fill("会话续期协作组");
    await label(form, "你的姓名").fill(name);
    if (["frontend", "backend"].includes(role)) await form.locator("select").selectOption("code");
    if (role !== "pm") {
      await label(form, "pm").uncheck();
      await label(form, role).check();
    }
    const enrolled = await mutate(p, btn(form, "进入空间"), invite ? "/join" : "/spaces");
    space = enrolled.space.id;
    users[role] = { p, id: enrolled.member.id, ...person };
    await visible(panel(p, "空间成员"));
    await p.getByLabel("供应商").selectOption("openai_compatible");
    await label(p, "模型").fill("fixture-" + role);
    await label(p, "API 基址").fill(fx.llm + "/v1");
    const key = label(p, "个人 API Key");
    assert.equal(await key.getAttribute("type"), "password");
    await key.fill(keyFor.get(role));
    const bound = await mutate(p, btn(p, "绑定密钥"), "/me/credential", "PUT");
    assert.equal(bound.masked, "••••••••");
    await visible(p.getByPlaceholder("••••••••"));
    assert.equal(await key.inputValue(), "");
    assert.ok(!(await p.content()).includes(keyFor.get(role)));
    const issued = await mutate(p, btn(p, "生成个人 CLI 凭证"), "/me/cli-token");
    users[role].token = issued.token;
    assert.equal(connections, 1, "One WebSocket per enrollment");
    if (!invite) {
      const result = await mutate(p, btn(p, "生成成员邀请链接"), "/invites");
      invite = await until(async () => {
        const value = await label(p, "复制给受邀成员").inputValue();
        return new URLSearchParams(new URL(value).hash.slice(1)).get("invite") === result.invite && value;
      }, "new invite");
      assert.equal(new URL(invite).origin, origin);
    }
  }
  const { pm, design, frontend: fe, backend: be } = users;
  const all = Object.values(users), p = pm.p;
  const base = origin + "/api/v30/spaces/" + space;
  async function get(path = "", who = pm) {
    const res = await fetch(base + path, { headers: { authorization: "Bearer " + who.token } });
    assert.equal(res.status, 200, path);
    return res.json();
  }
  const team = await get();
  assert.deepEqual(team.members.map(m => m.id).sort(), all.map(m => m.id).sort());
  assert.ok(team.members.every(m => m.computeBackend.primary.credentialVaultRef === m.id));
  await visible(panel(p, "空间成员").getByText(be.name, { exact: true }));
  // Reopen the tab to keep short-lived invite/CLI credentials out of evidence.
  await p.reload();
  await btn(p, "成员与算力").click();
  await visible(panel(p, "空间成员"));
  await shot(p, "01-space-members");
  out("四个独立 Chrome 上下文入组，个人 BYOK 掩码及响应脱敏");
  await btn(p, "知识与导出").click();
  for (const [id, dir] of [["demo-fe", repos.fe], ["demo-be", repos.be]]) {
    await label(p, "仓库标识").fill(id);
    await label(p, "Git 地址").fill(dir);
    const mirror = await mutate(p, btn(p, "添加并同步"), "/mirrors");
    assert.equal(mirror.commitSha, git(dir, "rev-parse", "HEAD"));
    const row = panel(p, "仓库镜像").locator("article").filter({ hasText: id });
    assert.equal((await mutate(p, btn(row, "同步"), "/sync")).commitSha, mirror.commitSha);
  }
  await label(p, "Markdown 文件").setInputFiles(repos.prd);
  await until(async () => (await label(p, "Markdown 原文").inputValue()).includes("2 秒"), "PRD file read");
  await p.getByLabel("文档标识").fill("session-prd");
  await label(p, "标题").fill("会话续期 PRD");
  await mutate(p, btn(p, "保存并索引"), "/docs");
  await visible(p.getByText("验收约定 · session-prd@1#sec1.1", { exact: true }));
  const index = panel(p, "中心索引");
  for (const [mode, query, expected] of [["tree", "src", "src/session.ts"], ["symbol", "/api/v1/session", "/api/v1/session"], ["semantic", "Session refresh", "session-prd@1#sec1.1"]]) {
    await index.locator("select").first().selectOption(mode);
    await index.locator("input").fill(query);
    await mutate(p, btn(index, "检索"), "/index/" + mode);
    await visible(index.getByText(expected, { exact: false }).first());
  }
  await label(p, "目标 Git 仓库").fill(repos.bare);
  await label(p, "Run 冻结时自动导出").check();
  await mutate(p, btn(p, "保存配置"), "/git-export", "PUT");
  await shot(p, "02-knowledge-mirrors", panel(p, "仓库镜像"));
  out("双仓 Git SHA、PRD 章节、目录/精确/语义检索及自动导出配置");
  await btn(p, "团队治理").click();
  const imForm = p.locator("form").filter({ has: p.getByRole("heading", { name: "成员私聊设置" }) });
  for (const u of all) {
    await imForm.locator("select").nth(0).selectOption(u.id);
    await imForm.locator("select").nth(1).selectOption(u.platform);
    await label(imForm, "单用户 ID").fill(u.handle);
    await label(imForm, "应用消息 API").fill(fx.im + u.path);
    if (u.platform === "wecom") await label(imForm, "AgentID").fill("123");
    if (u.platform === "dingtalk") await label(imForm, "RobotCode").fill("fixturebot");
    await imForm.getByLabel("应用访问令牌").fill("fixture-" + u.platform);
    await mutate(p, btn(imForm, "保存私聊设置"), "/im/webhooks/" + u.id, "PUT");
  }
  await imForm.locator("select").first().selectOption(pm.id);
  assert.equal(await label(imForm, "应用消息 API").inputValue(), fx.im + pm.path);
  async function selectRun(u, title) {
    await btn(u.p, "Run 看板").click();
    await u.p.locator(".vn-board button").filter({ has: u.p.getByText(title, { exact: true }) }).click();
    await visible(u.p.locator(".vn-run h2").getByText(title, { exact: true }));
  }
  async function newRun(title, objective, members) {
    await btn(p, "Run 看板").click();
    await btn(p, "创建 Run").click();
    const form = p.locator("form").filter({ has: label(p, "目标") });
    await label(form, "标题").fill(title);
    await label(form, "目标").fill(objective);
    for (const u of all.filter(u => u !== pm)) await label(form, u.name).setChecked(members.includes(u));
    const run = await mutate(p, btn(form, "创建"), "/runs");
    assert.deepEqual(run.participantMemberIds.sort(), members.map(u => u.id).sort());
    for (const u of members) {
      if (u !== pm) await selectRun(u, title);
      await u.p.getByLabel("目标、约束或对问题的回答").fill("请核对会话续期范围及验收证据。");
      await mutate(u.p, btn(u.p, "发送给个人助手"), "/grill");
      await u.p.getByLabel("本轮授权").selectOption(u.mode);
      const tree = await mutate(u.p, btn(u.p, "冻结并提交我的边界"), "/grill/freeze");
      assert.equal(tree.delegationMode, u.mode);
      assert.match(tree.sha256, /^[a-f0-9]{64}$/);
    }
    return run;
  }
  const run = await newRun("会话续期 · 接口对齐", "统一跨仓续期接口与用户反馈", all);
  const detail = () => get("/runs/" + run.id);
  const trees = (await detail()).trees;
  assert.deepEqual([...new Set(trees.flatMap(t => t.nodes.map(n => n.tier)))].sort(), ["DELEGATED", "FLEXIBLE", "HARD", "OPEN_Q"]);
  assert.equal(fx.deliveries.length, 0);
  const timeline = panel(be.p, "协商时间线");
  const [negotiated] = await Promise.all([
    mutate(p, btn(p, "开始有界协商"), "/negotiate"),
    (async () => {
      try {
        // The remote member sees this query before the initiating browser gets its HTTP response.
        await visible(timeline.getByText(/CLARIFY_QUERY/));
        await bounded(fx.proxyReached, "member_proxy HTTP");
        await delay(imWindowMs + 1100); // include a full aggregation window and the Host's 1 s dispatcher tick
        assert.equal(fx.deliveries.length, 0);
      } finally { fx.releaseProxy(); }
    })()
  ]);
  assert.equal(negotiated.status, "AWAITING_DECISIONS");
  assert.equal(negotiated.rounds[0].closedQuestions, 1);
  assert.ok(negotiated.rounds.length >= 2 && negotiated.rounds.length <= 3);
  assert.equal(fx.deliveries.length, 0);
  const state = await detail();
  assert.ok(state.messages.some(m => m.kind === "QUERY_RESPONSE"));
  assert.ok(state.messages.every(m => m.kind !== "ASK_HUMAN" && m.subject !== "主持回合未采纳"));
  await visible(timeline.getByText(/QUERY_RESPONSE/));
  assert.ok(frames.some(e => e.page === be.p && e.runId === run.id && e.kind === "QUERY_RESPONSE"));
  await shot(be.p, "03-grill-negotiation", timeline);
  out("四种边界、三种授权、有界协商、跨浏览器 WebSocket 更新；协商期 IM 投递为 0");
  await until(() => new Set(fx.deliveries.map(d => d.platform)).size === 4, "四平台私聊聚合");
  assert.equal(fx.deliveries.length, 4);
  const batches = (await get("/governance")).deliveries;
  assert.equal(batches.length, 4);
  assert.ok(batches.every(d => d.items.every(i => i.kind === "DECISION_CARD_ASSIGNED")));
  const grouped = fx.deliveries.find(d => d.platform === "dingtalk");
  assert.equal(grouped.links.length, 2);
  // A fresh browser redeems a real card URL, then authenticates as its recipient.
  const ticketUrl = grouped.links[0], fresh = await newPage();
  assert.equal(new URL(ticketUrl).origin, origin);
  await fresh.goto(ticketUrl);
  await label(fresh, "本人空间 API 凭证").fill(fe.token);
  const redeemed = await mutate(fresh, btn(fresh, "打开待办"), "/tickets/redeem");
  await fresh.waitForFunction(() => document.activeElement?.id.startsWith("vn-decision-"));
  assert.equal(redeemed.runId, run.id);
  assert.equal(await fresh.locator(":focus").getAttribute("id"), "vn-decision-" + redeemed.targetId);
  const replay = await newPage();
  await replay.goto(ticketUrl);
  await visible(replay.getByRole("alert").filter({ hasText: "票据已过期或已兑换" }));
  assert.equal(new URL(replay.url()).search, "");
  out("四平台真实 HTTP 卡片、按收件人合并、一次性链接定位及重放拒绝");
  for (const card of fx.deliveries.slice(0, 4))
    console.log("  " + new Date(card.at).toISOString() + " " + card.platform + " " + card.recipient + " " + card.type + " ×" + card.links.length);

  const ux = state.cards.find(c => c.category === "experience"), api = state.cards.find(c => c.category === "contract");
  assert.equal(state.cards.length, 2);
  const card = (u, c = ux) => u.p.locator("#vn-decision-" + c.id);
  const designCard = card(design), finalText = "续期结果在 2 秒内行内提示，失败后显示重试入口。";
  await designCard.getByText("原始证据", { exact: true }).click();
  for (const a of repos.anchors) {
    const caption = a.kind === "doc" ? "session-prd@1#sec1.1" : a.repoId + "@" + a.commitSha + ":src/session.ts:L" + a.startLine + "-L" + a.endLine;
    const link = designCard.getByRole("link", { name: caption, exact: true });
    await link.click();
    assert.equal(await design.p.locator(":focus").innerText(), caption);
  }
  await label(designCard, "决策或反提理由").fill("兼顾续期体验和存量客户端。");
  await label(designCard, "自定义方案 D").fill("显示续期结果");
  assert.equal((await mutate(design.p, btn(designCard, "检查方案歧义"), "/custom")).customOptionD.checkStatus, "ambiguous");
  await label(designCard, "自定义方案 D").fill(finalText);
  assert.equal((await mutate(design.p, btn(designCard, "检查方案歧义"), "/custom")).customOptionD.checkStatus, "clear");
  await shot(design.p, "04-decision-card", designCard);
  await mutate(design.p, btn(designCard, "确认方案 D 并通知影响方"), "/decision");
  async function decide(u, c, button, reason) {
    if (reason) await label(card(u, c), "决策或反提理由").fill(reason);
    return mutate(u.p, btn(card(u, c), button), "/decision");
  }
  await decide(pm, ux, "驳回并说明理由", "请确认失败反馈时限。");
  await decide(design, ux, "采纳所选方案", "优先核验交互。");
  const bounced = await decide(fe, ux, "驳回并说明理由", "还需对齐重试入口。");
  assert.equal(bounced.asyncBounceCount, 2);
  assert.equal(bounced.status, "MICRO_SYNC_RECOMMENDED");
  await visible(card(pm).locator("pre").filter({ hasText: "5分钟微对齐简报" }));
  await label(card(pm), "微对齐最终条款").fill(finalText);
  await decide(pm, ux, "回录结论并请求确认", "三方确认反馈与重试行为。");
  await decide(design, ux, "共签此决议");
  await decide(fe, ux, "共签此决议");
  await decide(be, api, "采纳所选方案", "依据双仓基线及 PRD 章节确认接口。");
  await decide(fe, api, "共签此决议");
  const spec = u => panel(u.p, "权威规范与签收");
  for (const u of all) await visible(spec(u));
  const canon = u => spec(u).locator("article > p.vn-verbatim").allTextContents();
  const canonical = await canon(pm);
  assert.ok(canonical.includes(finalText));
  assert.deepEqual(await canon(be), canonical);
  const before = await spec(be).locator(".vn-relevant").count();
  assert.ok(before > 0);
  await label(spec(be), "高亮与我相关").uncheck();
  assert.equal(await spec(be).locator(".vn-relevant").count(), 0);
  assert.deepEqual(await canon(be), canonical);
  await label(spec(be), "高亮与我相关").check();
  await visible(spec(design).locator(".vn-diff").filter({ hasText: "原边界 · FLEXIBLE" }));
  for (const [u, side] of [[be, "Give · 我交付"], [fe, "Get · 我依赖"]]) {
    const checklist = spec(u).locator(".vn-row > div").filter({ hasText: side });
    await checklist.getByText("续期接口", { exact: true }).click();
    await visible(checklist.getByText("POST /api/v2/auth/refresh", { exact: true }));
  }
  await shot(fe.p, "05-zero-translation-spec", spec(fe));
  const sign = u => mutate(u.p, btn(spec(u), "我已核对原文、让步和契约，显式签收"), "/signoff");
  for (const u of all) await sign(u);
  const frozen = await mutate(p, btn(spec(pm), "冻结 Run 并写入 ADR"), "/freeze");
  assert.ok(frozen.gitExport?.changed, frozen.gitExportError);
  const ref = "docs/vibe-git-spec", firstCommit = git(repos.bare, "rev-parse", ref);
  assert.equal(firstCommit, frozen.gitExport.commitSha);
  const files = git(repos.bare, "ls-tree", "-r", "--name-only", ref).split("\n");
  assert.ok(files.includes("docs/spec/session.md"));
  assert.ok(git(repos.bare, "show", ref + ":docs/spec/session.md").includes(finalText));
  const ledger = (await get()).ledger;
  assert.ok(ledger.length && ledger.every(a => files.includes("docs/decisions/" + a.id + ".md")));
  await btn(p, "现行规范与 ADR").click();
  const adr = ledger.find(a => a.decision === finalText);
  await visible(p.locator("#" + adr.id).getByText(finalText, { exact: true }));
  out("方案 D 歧义检查、两次反提与微对齐、规范原文、Give/Get、四人签收、ADR 及 Git 导出");
  console.log("  " + ledger.length + " ADR · docs/vibe-git-spec " + firstCommit);

  const task = { runId: run.id, taskId: "REFRESH-TASK" };
  const clientEnv = { VIBE_GIT_HOST: origin, VIBE_GIT_SPACE: space, VIBE_GIT_TOKEN: be.token };
  const mcp = start([cli, "mcp"], repos.be, clientEnv);
  const lines = createInterface({ input: mcp.p.stdout })[Symbol.asyncIterator]();
  let requestId = 0;
  async function rpc(method, params) {
    const id = ++requestId;
    mcp.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const line = await bounded(lines.next(), "MCP " + method);
    assert.ok(!line.done, "MCP closed: " + mcp.log());
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id); assert.ok(!reply.error);
    return reply.result;
  }
  const call = async (name, args, blocked = false) => {
    const r = await rpc("tools/call", { name, arguments: args });
    assert.equal(!!r.isError, blocked, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  assert.ok((await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } })).capabilities.tools);
  mcp.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  assert.equal((await call("vibe_task_pull", task)).task.baseSha, repos.anchors[1].commitSha);
  await writeFile(join(repos.be, "README.md"), "Out of scope\n", "utf8");
  git(repos.be, "commit", "-am", "Edit outside declared ownership");
  const rejected = await call("vibe_task_verify_and_done", task, true);
  assert.equal(rejected.status, "BLOCKED");
  assert.deepEqual(rejected.completionEvidence.ownershipViolations, ["README.md"]);
  const execPanel = panel(be.p, "执行任务");
  await execPanel.getByText("验收证据 · 1 项越界").click();
  await visible(execPanel.getByText("越界 · README.md", { exact: true }));
  assert.equal(await btn(execPanel, "确认本人负责的越界路径").count(), 0);
  assert.equal(await btn(execPanel, "我已核对证据，确认 DONE").count(), 0);
  git(repos.be, "revert", "--no-edit", "HEAD");
  const handler = join(repos.be, "src/session.ts");
  await writeFile(handler, (await readFile(handler, "utf8")).replace(
    'Response.json({ refreshed: true })', 'Response.json({ refreshed: true }, { headers: { "cache-control": "no-store" } })'), "utf8");
  git(repos.be, "commit", "-am", "Implement the contracted refresh method");
  const valid = await call("vibe_task_verify_and_done", task);
  assert.equal(valid.status, "AWAITING_VERIFY");
  assert.deepEqual(valid.completionEvidence.changedPaths, ["src/session.ts"]);
  assert.deepEqual(valid.completionEvidence.ownershipViolations, []);
  const command = valid.completionEvidence.commandResults[0];
  assert.equal(command.command, "node verify.mjs"); assert.equal(command.exitCode, 0); assert.match(command.summary, /refresh contract OK/);
  assert.deepEqual((await detail()).tasks[0].completionEvidence, valid.completionEvidence);
  await visible(execPanel.getByText("AWAITING_VERIFY", { exact: true }));
  await visible(execPanel.getByText("变更文件 · src/session.ts", { exact: true }));
  await visible(execPanel.getByText("验收证据 · 0 项越界", { exact: true }));
  await visible(execPanel.getByText(valid.completionEvidence.baseSha + " … " + valid.completionEvidence.headSha, { exact: true }));
  await visible(execPanel.getByText(/refresh contract OK/));
  await shot(be.p, "06-execution-guardrails", execPanel);
  const followup = await call("vibe_task_flag_followup", { ...task, summary: "研究后续会话指标", anchors: [repos.anchors[2]] });
  assert.equal((await get("/runs/" + followup.childRunId, be)).run.parentRunId, run.id);
  assert.equal((await get("/runs/" + followup.childRunId, be)).run.status, "GRILLING");
  assert.equal((await detail()).run.status, "FROZEN_EXECUTING");
  out("构建版 MCP：真实 Git 越界阻塞、撤销后校验成功、Host 与 Vue 显示同一证据、后续草案");
  console.log("  README.md → BLOCKED；src/session.ts → AWAITING_VERIFY；" + command.command + " exit " + command.exitCode);

  const run2 = await newRun("续期监控 · 耗时采样", "记录刷新耗时", [pm, be]);
  await btn(be.p, "成员与算力").click();
  await be.p.getByLabel("主算力").selectOption("codex_local");
  await mutate(be.p, btn(be.p, "保存调度设置"), "/me/backend", "PUT");
  await mkdir(env.VIBE_GIT_HOME, { recursive: true });
  await writeFile(join(env.VIBE_GIT_HOME, "codex-model.json"), JSON.stringify({ model: "runner-backend" }), "utf8");
  const runner = start([cli, "v30", "runner"], repos.be, { ...clientEnv,
    CODEX_BIN: fileURLToPath(new URL("./vnext-e2e-fixtures.mjs", import.meta.url)), E2E_LLM: fx.llm });
  const db = new DatabaseSync(join(root, "host/workspace.db"), { readOnly: true });
  cleanup.push(() => db.close());
  const session = await until(() => {
    if (runner.p.exitCode !== null) throw Error("Runner: " + runner.log());
    const row = db.prepare("SELECT data FROM v30_local_runners WHERE scope=? AND json_extract(data,'$.memberId')=?").get(space, be.id);
    return row && JSON.parse(row.data);
  }, "real runner registration");
  await selectRun(be, run2.title);
  await mutate(p, btn(p, "开始有界协商"), "/negotiate");
  try {
    await visible(btn(spec(pm), "我已核对原文、让步和契约，显式签收"));
  } catch (error) {
    const d = await get("/runs/" + run2.id);
    throw Error("Runner " + d.run.status + ": " + d.messages.map(m => m.body).join(" / ") + " " + runner.log(), { cause: error });
  }
  const second = await get("/runs/" + run2.id);
  assert.equal(second.run.status, "AWAITING_SIGNOFF");
  const ownerJob = second.jobs.find(j => j.billingMemberId === pm.id);
  const denied = await fetch(base + "/runs/" + run2.id + "/jobs/claim", { method: "POST",
    headers: { authorization: "Bearer " + be.token, "content-type": "application/json" },
    body: JSON.stringify({ runnerId: session.id, jobId: ownerJob.id }) });
  assert.equal(denied.status, 403);
  assert.match((await denied.json()).error, /本人/);
  const billed = db.prepare("SELECT data FROM v30_dispatch_jobs WHERE json_extract(data,'$.runnerId')=?").all(session.id).map(r => JSON.parse(r.data));
  assert.equal(billed.length, 1);
  assert.equal(billed[0].billingMemberId, be.id);
  assert.equal(billed[0].request.billingMemberId, be.id);
  assert.equal(billed[0].result.status, "completed");
  assert.equal(await runner.stop(), 0, runner.log());
  assert.equal(db.prepare("SELECT 1 FROM v30_local_runners WHERE scope=? AND id=?").get(space, session.id), undefined);
  await sign(pm); await sign(be);
  const blocked = await mutate(p, btn(spec(pm), "冻结 Run 并写入 ADR"), "/freeze");
  assert.equal(blocked.status, "OVERLAP_BLOCKED");
  assert.ok(blocked.warnings.find(w => w.conflictingRunId === run.id).ownedPaths.some(path => path.includes("src/**")));
  await label(p, "设为上游").check();
  const dependency = await mutate(p, btn(p, "声明依赖"), "/overlap");
  assert.deepEqual(dependency.run.dependsOnRunIds, [run.id]);
  await selectRun(be, run.title);
  await mutate(be.p, btn(execPanel, "我已核对证据，确认 DONE"), "/done");
  assert.equal((await detail()).run.status, "COMPLETED");
  const unblocked = await get("/runs/" + run2.id);
  assert.equal(unblocked.run.status, "FROZEN_EXECUTING");
  await visible(p.locator(".vn-run .vn-head small").filter({ hasText: "已冻结 · 执行中" }).first());
  assert.equal(git(repos.bare, "rev-parse", ref + "^"), firstCommit);
  assert.deepEqual((await get()).ledger.filter(a => a.runId === run.id || ledger.some(old => old.id === a.id)), ledger);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND tbl_name='v30_ledger'").get().n, 3);
  out("真实 Runner 连接、自费作业、跨成员领取拒绝、正常退出；上游 DONE 自动解锁并导出 Run 2");
  console.log("  docs/vibe-git-spec " + git(repos.bare, "rev-parse", ref) + "；跨成员领取 HTTP " + denied.status);
  await btn(p, "团队治理").click();
  await visible(panel(p, "私聊投递").getByText(/sent/).first());
  await shot(p, "07-governance-im", panel(p, "响应闭环"));
  assert.deepEqual([...new Set(fx.turns.map(t => t.role))].sort(), ["ambiguity_checker", "coordinator", "local_grill", "member_proxy"]);
  assert.ok(fx.turns.some(t => t.path === "/v1/responses" && t.bill === "backend"));
  assert.deepEqual(fx.errors, []);
  console.log("  Fake LLM HTTP " + fx.turns.filter(t => t.path === "/v1/chat/completions").length +
    " chat/completions + " + fx.turns.filter(t => t.path === "/v1/responses").length + " responses");
  await Promise.all(reads);
  assert.deepEqual(problems, []);
  assert.equal(await mcp.stop(), 0);
  await cp(shots, resolve(project, "../evidence/v30-e2e-screenshots"), { recursive: true });
  out("Chrome " + browser.version() + "：7 张 1440×900 截图；console.error / pageerror / HTTP 5xx 均为 0");
}

try {
  await walkthrough();
} catch (error) {
  console.error(error);
  if (problems.length) console.error("浏览器诊断", problems);
  process.exitCode = 1;
} finally {
  const failures = [];
  try {
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  if (failures.length) throw new AggregateError(failures, "E2E cleanup");
}
