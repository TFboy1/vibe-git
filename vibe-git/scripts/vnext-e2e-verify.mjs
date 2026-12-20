import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { v30 as V } from "@vibe-git/protocol";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { chromium } from "playwright-core";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import { fakeFeishu, fixtureServers, git, keyFor, listen, people, repositories } from "./vnext-e2e-fixtures.mjs";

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
async function checkPending(page, input, path, send) {
  const gate = Promise.withResolvers();
  await page.route("**/api/v30/spaces/*" + path, async route => { await gate.promise; await route.continue(); }, { times: 1 });
  const response = send();
  try {
    await visible(page.locator(".vn-pending-chat .user").getByText(input, { exact: true }));
    await visible(page.locator(".vn-pending-chat").getByRole("status").filter({ hasText: "助手正在思考..." }));
    assert.ok(await btn(page.locator(".vn-composer"), "发送").isDisabled());
    if (path === "/runs") {
      const next = label(page, "对话消息");
      await next.fill("正在写下一句");
      await next.press("Enter");
      assert.equal(await next.inputValue(), "正在写下一句");
    }
  } finally { gate.resolve(); }
  return response;
}
async function shot(page, file, target) {
  await page.evaluate(() => document.fonts.ready);
  if (target) await target.evaluate(el => el.scrollIntoView({block:"start"}));
  else await page.evaluate(() => scrollTo(0, 0));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Horizontal overflow: " + file);
  assert.ok(!(await page.locator("body").innerText()).includes("Host 内部错误"));
  if (await page.locator(".vn-chat").count()) assert.doesNotMatch(await page.locator(".vn-chat").innerText(), /\b(?:StakeholderNode|CodeNode|tiered|strict|autonomous_ratify|api_key|codex_local|orca_orchestration|HARD|FLEXIBLE|DELEGATED|OPEN_Q|VALIDATING_CUSTOM_OPTION|AWAITING_VERIFY|NO_PROGRESS|CLARIFY_QUERY|QUERY_RESPONSE|CONTRACT_DRAFT|FACTS|CONVERGENCE)\b|\b[a-f0-9]{40,64}\b/);
  await page.setViewportSize({width:1024,height:768});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll(".vn-chat,.vn-panel,.vn-drawer[open],.vn-sidebar")].every(el => !el.clientWidth || el.scrollWidth <= el.clientWidth + 1)), "Compact overflow: " + file);
  await page.setViewportSize({width:1440,height:900});
  if (target) await target.evaluate(el => el.scrollIntoView({block:"start"}));
  const buffer = await page.screenshot({ path: join(shots, file + ".png"), animations: "disabled" });
  assert.equal(buffer.readUInt32BE(16), 1440);
  assert.equal(buffer.readUInt32BE(20), 900);
  assert.ok(buffer.length > 20000, "Blank screenshot: " + file);
}
async function checkMobile(page, capture = false) {
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    const menu = btn(page, "☰ 议题与成员"), drawer = page.locator("dialog.vn-sidebar");
    await visible(menu);
    assert.ok((await menu.boundingBox()).height >= 40);
    assert.ok((await btn(page.locator(".vn-composer"), "发送").boundingBox()).height >= 40);
    const checkWidth = async () => {
      const overflow = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(
        ".vn-chat,.vn-scroll,.vn-thread,.vn-panel,.vn-bubble,.vn-composer,.vn-sidebar[open]"
      )].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth).map(el => ({
        element: el.className || el.tagName, width: el.clientWidth, content: el.scrollWidth
      })));
      assert.deepEqual(overflow, [], "390×844 横向溢出");
    };
    await checkWidth();
    assert.equal(await drawer.isVisible(), false);
    if (capture) {
      await menu.click();
      await visible(drawer.getByRole("navigation", { name: "协作议题" }));
      assert.ok(await drawer.evaluate(el => el.matches(":modal") && el.contains(document.activeElement)));
      await checkWidth();
      await page.mouse.click(386, 230);
      await drawer.waitFor({ state: "hidden" });
      assert.equal(await menu.getAttribute("aria-expanded"), "false");
      await menu.click();
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      assert.ok(await menu.evaluate(el => el === document.activeElement));
      await page.locator(".vn-live-toast").waitFor({ state: "hidden" });
      await page.locator(".vn-topic-head h2").click();
      await page.evaluate(() => document.fonts.ready);
      const image = await page.screenshot({ path: join(shots, "13-mobile-vnext.png"), animations: "disabled" });
      assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [390, 844]);
      assert.ok(image.length > 12000);
      assert.ok(await page.locator(".vn-progress-people").evaluate(el => el.children.length === 4 && el.scrollWidth <= el.clientWidth + 1),
        "手机上四人进度应完整可见");
      const composer = label(page, "对话消息"), saved = await composer.inputValue();
      try {
        await composer.fill("第一行\n第二行\n第三行\n第四行\n第五行");
        await page.evaluate(() => {
          Object.defineProperty(visualViewport, "height", { configurable: true, value: 390 });
          visualViewport.dispatchEvent(new Event("resize"));
        });
        await visible(page.locator(".vn-overview-toggle"));
        const bottom = await page.locator(".vn-composer").evaluate(el => el.getBoundingClientRect().bottom);
        assert.ok(bottom <= 391, "软键盘弹出时发送按钮被遮挡");
      } finally {
        await page.evaluate(() => { delete visualViewport.height; visualViewport.dispatchEvent(new Event("resize")); });
        await composer.fill(saved);
      }
      out("390×844 四人进度完整可见，软键盘下多行输入区可用，移动抽屉关闭后还原焦点");
    }
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
    await visible(page.locator("aside.vn-sidebar"));
  }
}
async function walkthrough() {
  await mkdir(shots);
  const repos = await repositories(root), fx = await fixtureServers(repos.anchors, cleanup);
  const port = await listen((_q, r) => r.end());
  await port.close();
  const origin = port.origin, target = origin + "/vnext";
  const fsBot = await fakeFeishu();
  cleanup.push(fsBot.close);
  secrets.push(fsBot.secret);
  await mkdir(env.CODEX_HOME, { recursive: true });
  await writeFile(join(env.CODEX_HOME, "config.toml"), 'model = "host-codex-fixture"\n[profiles.other]\nmodel = "other-model"\n', "utf8");
  async function startHost(publicOrigin) {
    const host = start(["--import",new URL("./vnext-e2e-fixtures.mjs", import.meta.url).href,join(project, "apps/host/dist/index.js")], project, {
      E2E_FEISHU_ORIGIN: fsBot.origin,
      E2E_HOST_CODEX: "1", CODEX_BIN: fileURLToPath(new URL("./vnext-e2e-fixtures.mjs", import.meta.url)),
      E2E_LLM: fx.llm, HOST: "127.0.0.1", PORT: new URL(origin).port, VIBE_GIT_DATA_DIR: join(root, publicOrigin ? "host" : "lan-host"),
      VIBE_GIT_LOCAL_GIT_ROOT: repos.repos, ...(publicOrigin ? { VIBE_GIT_PUBLIC_ORIGIN: publicOrigin } : {}), VIBE_GIT_IM_LOCAL_ORIGIN: fx.im,
      VIBE_GIT_IM_WINDOW_MS: String(imWindowMs)
    });
    await until(async () => {
      if (host.p.exitCode !== null) throw Error("Host startup: " + host.log());
      return fetch(origin + "/health").then(r => r.json()).then(r => r.pid === host.p.pid).catch(() => false);
    }, "Host /health");
    return host;
  }
  const executablePath = process.env.CHROME_PATH ?? (process.platform === "win32"
    ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome");
  await access(executablePath);
  const browser = await chromium.launch({ executablePath, headless: true });
  cleanup.push(() => browser.close());
  async function newPage() {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions:["clipboard-read","clipboard-write"], locale: "zh-CN", timezoneId: "Asia/Shanghai" });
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
  async function settings(p, tab) {
    if (!(await p.locator("dialog.vn-drawer[open]").isVisible())) await btn(p,"更多与设置").click();
    await btn(p,tab).click();
  }
  async function closeSettings(p) {
    if (await p.locator("dialog.vn-drawer[open]").isVisible()) await btn(p,"关闭设置").click();
    await p.locator("dialog.vn-drawer").waitFor({ state: "hidden" });
  }
  async function expand(scope, caption) {
    const el = scope.locator("summary").filter({hasText:caption}).first();
    if (!(await el.evaluate(el => el.parentElement.open))) await el.click();
  }
  async function verifyCodex() {
    const p = await newPage();
    await p.goto(target);
    await p.getByRole("button", { name: /不用飞书，直接网页/ }).click();
    await label(p, "你的名字").fill("本机成员");
    const enrolled = await mutate(p, btn(p,"创建并进入"), "/spaces");
    await visible(p.getByRole("heading", { name: "连接你的 AI 助手" }));
    assert.equal(await p.locator(".vn-layout").count(), 0);
    await mutate(p, btn(p,"使用 OpenAI OAuth 登录"), "/codex/login");
    const authorize = p.getByRole("link", { name: "打开 OpenAI 授权页 ↗" });
    await visible(authorize);
    assert.equal(await authorize.getAttribute("href"), "https://auth.openai.com/codex/device");
    await visible(p.getByText("TEST-2048", {exact:true}));
    await btn(p,"复制").click();
    assert.equal(await p.evaluate(() => navigator.clipboard.readText()), "TEST-2048");
    await shot(p,"11-ai-setup-codex-oauth");
    fx.authorizeCodex();
    const activate = btn(p,"使用本机 Codex，进入工作区");
    await visible(activate);
    assert.equal(await label(p,"模型（可选）").inputValue(), "host-codex-fixture");
    const member = await mutate(p, activate, "/codex/activate");
    assert.deepEqual(member.computeBackend, { primary: { kind: "codex_local", model: "host-codex-fixture", localRunnerNodeId: "host-local-codex" } });
    const composer = label(p,"对话消息");
    await visible(composer);
    await composer.fill("　\n ");
    assert.ok(await btn(p,"发送").isDisabled());
    await composer.fill("中文输入法选词");
    await composer.dispatchEvent("keydown", { key:"Enter", code:"Enter", keyCode:229, isComposing:true, bubbles:true });
    await composer.press("Shift+Enter");
    assert.equal(await composer.inputValue(), "中文输入法选词\n");
    await p.emulateMedia({ reducedMotion:"reduce" });
    await p.locator(".vn-welcome .vn-cat-live").waitFor({ state:"hidden" });
    await btn(p,"空间助手").click();
    assert.equal(await composer.inputValue(), "");
    await composer.fill("助手独立草稿");
    await btn(p,"返回首页").click();
    assert.equal(await composer.inputValue(), "中文输入法选词\n");
    assert.equal(await p.locator(".vn-composer").evaluate(el => el.getAnimations({subtree:true}).length), 0);
    await p.emulateMedia({ reducedMotion:"no-preference" });
    await visible(p.locator(".vn-welcome .vn-cat-live"));
    out("中文选词、换行、空白拦截、草稿隔离和减少动态效果");
    assert.equal(await p.locator(".ai-setup,.vn-connect,.vn-ai-pill").count(), 0);
    const list = await (await p.request.get(origin + "/api/v30/spaces")).json();
    assert.equal(list.hasLegacyV20, false);
    assert.equal(await p.getByRole("link", { name: "旧版工作台 ↗" }).count(), 0);
    const networkPath = "/api/v30/spaces/" + enrolled.space.id + "/network";
    const network = await (await p.request.get(origin + networkPath)).json();
    assert.equal(network.publicOrigin, null);
    // Offline CI can still exercise the browser's LAN selection with an isolated interface fixture.
    if (!network.lanOrigins.length) {
      network.lanOrigins.push("http://192.0.2.20:" + new URL(origin).port);
      await p.route(origin + networkPath, route => route.fulfill({ json: network }), { times: 1 });
    }
    const issued = await mutate(p, btn(p,"邀请队友（复制链接）"), "/invites");
    await visible(p.getByText("局域网链接 · 同 Wi-Fi 队友可直接打开", { exact: true }));
    await visible(btn(p, "邀请链接已复制"));
    const link = new URL(await p.evaluate(() => navigator.clipboard.readText()));
    assert.equal(link.origin, network.lanOrigins[0]);
    assert.equal(link.pathname, "/vnext");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(link.hash.slice(1))), { space: enrolled.space.id, invite: issued.invite });
    out("空旧房间隐藏旧版入口；未配置公网域名时，复制的 Web 邀请使用第一条局域网地址");
    await label(p,"对话消息").fill("本机订阅协作");
    const [exchange] = await Promise.all([
      checkPending(p, "本机订阅协作", "/runs", () => mutate(p,btn(p,"发送"),"/grill")),
      visible(p.locator(".vn-pending-chat").getByText("正在查证代码仓与历史规范…")).finally(fx.releaseInterview)
    ]);
    await p.locator(".vn-pending-chat").waitFor({ state: "hidden" });
    assert.equal(exchange.nodes[0].statement, "已有用户保持登录");
    assert.equal(await composer.inputValue(), "正在写下一句");
    assert.equal(await p.locator(".vn-accept-round").count(), 0);
    const draft = p.locator(".vn-boundary").first();
    await expand(draft, "微调明细");
    await expand(draft, "高级标识");
    const anchors = label(draft, "事实锚点 JSON"), original = await anchors.inputValue();
    await anchors.fill("[123]");
    assert.ok(await p.getByRole("button",{name:/确认我的想法$/}).isDisabled());
    await anchors.fill(original);
    const tree = await mutate(p,p.getByRole("button",{name:/确认我的想法$/}),"/grill/freeze");
    const run = await mutate(p,btn(p,"让 AI 自动对齐"),"/negotiate");
    assert.equal(run.status, "AWAITING_SIGNOFF");
    const detail = await (await p.request.get(origin + "/api/v30/spaces/" + enrolled.space.id + "/runs/" + run.id)).json();
    assert.ok(detail.messages.some(m => m.kind === "QUERY_RESPONSE" && m.fromActor.memberId === member.id));
    assert.equal(tree.ownerMemberId, member.id);
    assert.deepEqual([...new Set(fx.turns.filter(t => t.model === "host-codex-fixture").map(t => t.role))].sort(),
      ["coordinator", "local_grill", "member_proxy"]);
    await p.getByLabel("管理议题").click();
    await btn(p,"修改标题").click();
    await label(p,"议题标题").fill("订阅协作归档");
    const renamed = await mutate(p,btn(p,"保存"),"/runs/"+run.id,"PATCH");
    assert.equal(renamed.title, "订阅协作归档");
    await visible(p.getByRole("heading", { name: renamed.title }));
    await p.getByLabel("管理议题").click();
    await btn(p,"取消此议题").click();
    const canceled = await mutate(p,btn(p,"确认取消议题"),"/cancel");
    assert.equal(canceled.status, "ABORTED");
    const archive = p.locator(".vn-history");
    await visible(archive.getByText("历史议题（1）"));
    assert.equal(await archive.evaluate(el => el.open), false);
    assert.equal(await archive.getByRole("button", { name: /订阅协作归档/ }).isVisible(), false);
    await archive.locator("summary").click();
    await visible(archive.getByRole("button", { name: /订阅协作归档/ }));
    out("Web 首条消息在建题请求前显示，WebSocket 更新查证进度；改名与确认取消后议题进入折叠历史");
    await settings(p,"我的资料与 AI 算力");
    await btn(p,"个人 API Key").click();
    await label(p,"个人 API Key").fill(keyFor.get("pm"));
    const byok = await mutate(p,btn(p,"使用个人 API Key"),"/me/credential","PUT");
    assert.equal(byok.member.computeBackend.primary.credentialVaultRef, member.id);
    await p.getByRole("button",{name:/Codex.*OAuth/}).click();
    const switched = await mutate(p,btn(p,"使用本机 Codex"),"/codex/activate");
    assert.equal(switched.computeBackend.primary.localRunnerNodeId, "host-local-codex");
    assert.deepEqual(switched.computeBackend.fallback, byok.member.computeBackend.primary);
    const legacyDb = new DatabaseSync(join(root, "lan-host/workspace.db"));
    try { legacyDb.prepare("UPDATE meta SET value=? WHERE key='v20_requirement_markdown'").run("已有团队需求"); }
    finally { legacyDb.close(); }
    await p.reload();
    await visible(p.getByRole("link", { name: "旧版工作台 ↗" }));
    await settings(p, "通知与团队治理");
    await visible(panel(p, "旧版归档").getByRole("link", { name: "打开 v0.20 工作台 ↗" }));
    out("已有旧版需求的 Host 在顶部和治理页提供归档入口");
    await p.context().close();
    out("独立 AI 配置页、设备码复制与授权轮询、本机默认模型、零密钥零 Runner 的访谈与协商");
  }
  const lanHost = await startHost();
  await verifyCodex();
  assert.equal(await lanHost.stop(), 0);
  await startHost(origin);
  const users = {};
  let invite, space;
  for (const person of people) {
    const p = await newPage(), {role,name}=person;
    if (role === "design") await p.setExtraHTTPHeaders({"x-forwarded-for":"192.0.2.10"});
    let connections=0;
    p.on("websocket", ws => { if (ws.url().includes("/api/v30/")) connections++; });
    await p.goto(invite ?? target);
    if (!invite) {
      await visible(p.getByRole("heading",{name:"你想在哪里和团队协作？"}));
      await shot(p,"08-onboarding-choice");
      await p.getByRole("button",{name:/不用飞书，直接网页/}).click();
    }
    const form=p.locator("form.vn-enroll");
    await label(form,"你的名字").fill(name);
    assert.equal(await form.locator("select,input[type=checkbox]").count(),0);
    assert.equal(await form.locator("input:visible").count(), invite ? 1 : 2);
    const enrolled=await mutate(p,btn(form,invite ? "加入" : "创建并进入"), invite ? "/join" : "/spaces");
    assert.equal(enrolled.space.name,"我的协作空间");
    assert.deepEqual(enrolled.member.roles,["pm"]);
    space=enrolled.space.id;
    users[role]={p,id:enrolled.member.id,...person};
    await visible(p.getByRole("heading",{name:"连接你的 AI 助手"}));
    assert.equal(await p.locator(".vn-chat").count(), 0);
    if (role === "design") {
      await visible(label(p,"个人 API Key"));
      await p.getByRole("button",{name:/Codex.*OAuth/}).click();
      await visible(p.getByText(/远端成员请使用个人 API Key/));
      await btn(p,"使用个人 API Key").click();
    } else {
      if (role === "frontend") {
        await btn(p,"稍后再配，先逛工作区 →").click();
        assert.equal(await p.locator(".vn-chat .vn-connect").count(), 0);
        await btn(p,"未连接 AI · 去连接 →").click();
      }
      await btn(p,"个人 API Key").click();
    }
    await visible(btn(p,"DeepSeek"));
    const key=label(p,"个人 API Key");
    assert.equal(await key.getAttribute("type"),"password");
    await key.fill(keyFor.get(role));
    if (role === "pm") {
      const test = await mutate(p,btn(p,"测试连接"),"/me/credential/test");
      assert.equal(test.ok, true);
      await visible(p.getByRole("status").filter({ hasText: "连接成功 · 延迟 " + test.latencyMs + "ms" }));
    }
    const bound=await mutate(p,btn(p,"连接并进入工作区"),"/me/credential","PUT");
    assert.equal(bound.masked,"••••••••");
    await key.waitFor({state:"hidden"});
    assert.ok(!(await p.content()).includes(keyFor.get(role)));
    await visible(p.locator(".vn-chat"));
    assert.equal(await p.locator(".ai-setup,.vn-chat .vn-connect,.vn-ai-pill").count(), 0);
    if (!invite) {
      const toggle = await p.request.post(origin + "/api/v30/spaces/" + space + "/assistant", { data: { message: "关闭共享算力" } });
      assert.equal(toggle.status(), 200);
      await btn(p,"使用引导 / 飞书接入").click();
      await p.getByRole("button",{name:/不用飞书，直接网页/}).click();
      await mutate(p,btn(p,"复制邀请链接发给队友"),"/invites");
      await btn(p,"下一步 · 连接 AI 助手").click();
      await btn(p,"下一步 · 开始对话").click();
      assert.equal(await p.locator(".vn-starters button").count(),3);
      await btn(p,"我来写第一句话").click();
    }
    await settings(p,"我的资料与 AI 算力");
    await btn(p,"个人 API Key").click();
    await visible(key);
    assert.match(await key.getAttribute("placeholder"), /已保存/);
    assert.equal(await key.inputValue(),"");
    if (role === "pm") {
      await key.fill("provider-specific-draft");
      await btn(p,"DeepSeek").click();
      assert.equal(await key.inputValue(), "");
      assert.ok(await btn(p,"测试连接").isDisabled());
      await btn(p,"OpenAI").click();
      assert.ok((await mutate(p,btn(p,"测试连接"),"/me/credential/test")).ok);
      out("AI 面板显示连接延迟，校验后保存，新密钥与已保存凭据均可测试");
    }
    await expand(p,"研发本地连接");
    users[role].token=(await mutate(p,btn(p,"生成个人 CLI 凭证"),"/me/cli-token")).token;
    await closeSettings(p);
    assert.equal(connections,1,"One WebSocket per enrollment");
    if (!invite) {
      const result=await mutate(p,btn(p,"邀请队友（复制链接）"),"/invites");
      invite=await until(async()=>{
        const value=await p.evaluate(()=>navigator.clipboard.readText());
        return value && new URLSearchParams(new URL(value).hash.slice(1)).get("invite")===result.invite && value;
      },"copied invite");
      assert.equal(new URL(invite).origin,origin);
      await visible(p.getByText("团队链接 · 使用已配置地址", {exact:true}));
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
  await visible(p.locator(".vn-member").filter({hasText:be.name}));
  await visible(p.locator(".vn-members").getByText("4 人在线"));
  out("四个独立 Chrome 上下文入组，个人 BYOK 掩码及响应脱敏");
  async function chat(page, message) {
    await label(page, "对话消息").fill(message);
    return mutate(page, btn(page, "发送"), "/assistant");
  }
  const guide = await checkPending(p, "有哪些设置", "/assistant", () => chat(p, "有哪些设置"));
  assert.ok(guide.sections.some(s => s.title === "议题管理"));
  await p.locator(".vn-pending-chat").waitFor({ state: "hidden" });
  await visible(p.getByRole("heading",{name:"空间设置指南"}));
  const inviteReply = await chat(p, "/invite");
  await btn(p, "复制邀请链接").click();
  await visible(btn(p.locator(".vn-assistant"), "邀请链接已复制"));
  assert.equal(await p.evaluate(()=>navigator.clipboard.readText()), inviteReply.inviteUrl);
  await btn(p,"返回首页").click();
  assert.equal((await get()).runs.length, 0);
  await settings(p,"代码仓与文档");
  for (const [id, dir] of [["demo-fe", repos.fe], ["demo-be", repos.be]]) {
    await expand(p,"添加代码仓库");
    await label(p, "仓库标识").fill(id);
    await label(p, "Git 地址").fill(dir);
    const mirror = await mutate(p, btn(p, "添加并同步"), "/mirrors");
    assert.equal(mirror.commitSha, git(dir, "rev-parse", "HEAD"));
    const row = panel(p, "代码仓库").locator("article").filter({ hasText: id });
    assert.equal((await mutate(p, btn(row, "同步"), "/sync")).commitSha, mirror.commitSha);
  }
  await expand(p,"上传 PRD 文档");
  await label(p, "Markdown 文件").setInputFiles(repos.prd);
  await until(async () => (await label(p, "Markdown 原文").inputValue()).includes("2 秒"), "PRD file read");
  await p.getByLabel("文档标识").fill("session-prd");
  await label(p, "标题").fill("会话续期 PRD");
  await mutate(p, btn(p, "保存并索引"), "/docs");
  await visible(p.getByText("验收约定 · session-prd@1#sec1.1", { exact: true }));
  const index = panel(p, "中心索引");
  for (const [mode, query, expected] of [["tree", "src", "src/session.ts"], ["symbol", "/api/v1/session", "/api/v1/session"], ["semantic", "Session refresh", "session-prd · 第 1 版 · sec1.1"]]) {
    await index.locator("select").first().selectOption(mode);
    await index.locator("input").fill(query);
    await mutate(p, btn(index, "检索"), "/index/" + mode);
    await visible(index.getByText(expected, { exact: false }).first());
  }
  await label(p, "目标 Git 仓库").fill(repos.bare);
  await label(p, "议题冻结时自动导出").check();
  await mutate(p, btn(p, "保存配置"), "/git-export", "PUT");
  await shot(p, "02-knowledge-mirrors", p.locator("#vn-settings-title"));
  out("双仓 Git SHA、PRD 章节、目录/精确/语义检索及自动导出配置");
  await closeSettings(p);
  assert.match((await chat(p,"同步仓库 demo-fe")).text, /已同步 demo-fe/);
  assert.match((await chat(p,"添加仓库 "+repos.fe)).text, /chat-demo/);
  const removal = async () => {
    const result = await chat(p,"删除镜像 chat-demo");
    assert.ok(result.pendingAction.pendingId);
    assert.ok((await get("/mirrors")).some(m => m.repoId === "chat-demo"));
  };
  await removal();
  await mutate(p, btn(p.locator(".vn-assistant"),"取消"), "/assistant/confirm");
  await removal();
  await mutate(p, btn(p,"确认执行"), "/assistant/confirm");
  assert.ok(!(await get("/mirrors")).some(m => m.repoId === "chat-demo"));
  await btn(p,"返回首页").click();
  out("无议题时可请求设置指南、复制邀请，在主聊天同步及添加镜像并取消或确认删除");
  await settings(p,"通知与团队治理");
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
  async function selectRun(u,title) {
    await closeSettings(u.p);
    await u.p.locator(".vn-topics button").filter({has:u.p.getByText(title,{exact:true})}).click();
    await visible(u.p.locator(".vn-run h2").getByText(title,{exact:true}));
  }
  const roleName={pm:"产品",design:"设计",frontend:"前端",backend:"后端"};
  async function newRun(goal,members) {
    await closeSettings(p);
    await btn(p,"新议题").click();
    if (members.length!==all.length) {
      await settings(p,"我的资料与 AI 算力");
      await expand(p,"下一议题的参与人");
      await label(p,"邀请所有可参与的成员").uncheck();
      for (const u of all.filter(u=>u!==pm)) await label(p,u.name).setChecked(members.includes(u));
      await closeSettings(p);
    }
    const starter=btn(p,goal);
    const quick=await starter.count();
    const homeDraft = "尚未发出的另一条想法";
    await label(p,"对话消息").fill(quick ? homeDraft : goal);
    const [run]=await Promise.all([
      mutate(p,quick ? starter : btn(p,"发送"),"/runs"),
      p.waitForResponse(r=>r.request().method()==="POST" && new URL(r.url()).pathname.endsWith("/grill"))
    ]);
    assert.deepEqual([...run.participantMemberIds].sort(),members.map(u=>u.id).sort());
    if (quick) {
      assert.equal(run.objective,goal);
      assert.equal(await label(p,"对话消息").inputValue(),"");
    }
    assert.equal(run.negotiationConfig.maxRounds,3);assert.equal(run.negotiationConfig.tokenBudget,100000);
    for (const u of members) {
      if (u!==pm) {
        await selectRun(u,run.title);
        const input = "我是"+roleName[u.role]+"，请核对会话续期范围及验收证据。";
        await label(u.p,"对话消息").fill(input);
        await checkPending(u.p, input, "/runs/*/grill", () => mutate(u.p,btn(u.p,"发送"),"/grill"));
      }
      await visible(u.p.getByRole("button",{name:/确认我的想法$/}));
      assert.equal(await u.p.getByLabel("节点 ID",{exact:true}).first().isVisible(),false);
      if (members.length === all.length && u === pm) {
        await shot(p, "01-space-members", p.locator(".vn-thread").first());
        await checkMobile(p, true);
      }
      if (u.mode!=="tiered") {
        await expand(u.p,"补充想法与本轮授权");
        await u.p.getByLabel("本轮授权").selectOption(u.mode);
      }
      const tree=await mutate(u.p,u.p.getByRole("button",{name:/确认我的想法$/}),"/grill/freeze");
      assert.equal(tree.delegationMode,u.mode);
      assert.match(tree.sha256,/^[a-f0-9]{64}$/);
      if (members.length === all.length) {
        const n = members.indexOf(u)+1, bar = p.locator(".vn-progress");
        await visible(bar.getByText("已提交 "+n+" / 4",{exact:true}));
        assert.equal(await bar.locator(".vn-progress-people button").count(), n);
        if (n === 2) {
          await visible(p.locator(".vn-live-toast").getByText(/周宁 刚刚提交了想法.*陈默、李杉/));
          assert.ok(await p.locator(".vn-live-toast").last().evaluate(el =>
            el.getBoundingClientRect().bottom <= document.querySelector(".repository-header").getBoundingClientRect().bottom),
            "通知不应遮挡待办和议题操作");
          await bar.getByRole("button",{name:/周宁/}).click();
          await visible(bar.getByText("周宁的确认边界"));
          await bar.getByRole("button",{name:/周宁/}).click();
          assert.ok((await mutate(p,btn(p,"/help"),"/assistant")).sections.some(s => s.title === "议题管理"));
          await visible(p.locator(".vn-help-grid").last());
          assert.ok(Number(await p.locator(".vn-bell summary b").innerText()) > 0);
          await shot(p,"12-assistant-help-progress");
          await btn(p,"新议题").click();
          await visible(p.getByRole("heading",{name:"想和团队对齐什么？"}));
          if (quick) {
            assert.equal(await label(p,"对话消息").inputValue(),homeDraft);
            await label(p,"对话消息").fill("");
          }
          await p.getByLabel("团队通知",{exact:true}).click();
          const pop=p.locator(".vn-notice-pop");
          await visible(pop.getByText(/周宁 刚刚提交了想法/));
          await btn(pop,"全部已读").click();
          assert.equal(await p.locator(".vn-bell summary b").count(),0);
          await pop.getByRole("button",{name:/周宁 刚刚提交了想法/}).click();
          await visible(p.locator(".vn-run h2").getByText(run.title,{exact:true}));
          assert.equal(await p.locator(".vn-bell").evaluate(el=>el.open),false);
        }
      }
    }
    return run;
  }
  const run=await newRun("给登录接口加上刷新令牌，老用户不能掉线",all);
  const detail = () => get("/runs/" + run.id);
  const trees = (await detail()).trees;
  assert.deepEqual([...new Set(trees.flatMap(t => t.nodes.map(n => n.tier)))].sort(), ["DELEGATED", "FLEXIBLE", "HARD", "OPEN_Q"]);
  assert.equal(fx.deliveries.length, 0);
  const timeline = be.p.locator(".vn-log");
  const [negotiated] = await Promise.all([
    mutate(p, btn(p, "让 AI 自动对齐"), "/negotiate"),
    (async () => {
      try {
        // The remote member sees this query before the initiating browser gets its HTTP response.
        await expand(be.p,"AI 协商明细日志");
        await visible(timeline.getByText(/询问事实/));
        await visible(p.getByRole("status").filter({ hasText: "正在向队友助手核对事实…" }));
        await shot(be.p, "03-grill-negotiation");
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
  await expand(be.p,"AI 协商明细日志");
  await visible(timeline.getByText(/事实答复/));
  assert.ok(frames.some(e => e.page === be.p && e.runId === run.id && e.kind === "QUERY_RESPONSE"));
  await visible(fe.p.locator(".vn-todo strong").getByText("轮到你了 · 2 项待办"));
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
  const designCard = card(design), finalText = "### 续期反馈\n\n- 续期结果在 `2 秒`内行内提示。\n- 失败后显示重试入口。";
  await designCard.getByText("原始证据", { exact: true }).click();
  for (const a of repos.anchors) {
    const caption = a.kind === "doc" ? "session-prd · 第 1 版 · sec1.1" : a.repoId + " · src/session.ts 第 " + a.startLine + " 行";
    const link = designCard.getByRole("link", { name: caption, exact: true });
    if (a.kind === "code") assert.equal(await link.getAttribute("title"),a.commitSha);
    await link.click();
    assert.equal(await design.p.locator(":focus").innerText(), caption);
  }
  await expand(designCard,"补充决策理由");
  await label(designCard, "决策理由").fill("兼顾续期体验和存量客户端。");
  await designCard.getByText("原始证据", {exact:true}).click();
  await designCard.getByText("补充决策理由（选填）", {exact:true}).click();
  await expand(designCard,"自定义折中方案");
  await label(designCard, "我的折中方案").fill("显示续期结果");
  assert.equal((await mutate(design.p, btn(designCard, "检查方案歧义"), "/custom")).customOptionD.checkStatus, "ambiguous");
  await label(designCard, "我的折中方案").fill(finalText);
  assert.equal((await mutate(design.p, btn(designCard, "检查方案歧义"), "/custom")).customOptionD.checkStatus, "clear");
  await shot(design.p, "04-decision-card", designCard);
  await checkMobile(design.p);
  await mutate(design.p, btn(designCard, "确认方案 D 并通知影响方"), "/decision");
  async function decide(u, c, button, reason) {
    if (reason) {
      if (button==="驳回并说明理由") await label(card(u,c),"反提理由（驳回时必填）").fill(reason);
      else { await expand(card(u,c),"补充决策理由"); await label(card(u,c),"决策理由").fill(reason); }
    }
    return mutate(u.p, btn(card(u, c), button), "/decision");
  }
  await decide(pm, ux, "驳回并说明理由", "请确认失败反馈时限。");
  await decide(design, ux, "采纳此方案", "优先核验交互。");
  const bounced = await decide(fe, ux, "驳回并说明理由", "还需对齐重试入口。");
  assert.equal(bounced.asyncBounceCount, 2);
  assert.equal(bounced.status, "MICRO_SYNC_RECOMMENDED");
  await visible(card(pm).getByRole("heading", { name: "《5分钟微对齐简报》" }));
  await visible(card(pm).locator(".vn-markdown li").first());
  await label(card(pm), "讨论后的共识").fill(finalText);
  await decide(pm, ux, "回录共识", "三方确认反馈与重试行为。");
  await decide(design, ux, "同意并共签");
  await decide(fe, ux, "同意并共签");
  await decide(be, api, "采纳此方案", "依据双仓基线及 PRD 章节确认接口。");
  await decide(fe, api, "同意并共签");
  const spec = u => panel(u.p, "最终共识确认单");
  for (const u of all) await visible(spec(u));
  const canonical = (await detail()).spec.clauses.map(c => c.canonicalText);
  const canon = u => spec(u).locator("article > pre.vn-verbatim").allTextContents();
  assert.ok(canonical.includes(finalText));
  for (const u of all) {
    await visible(spec(u).getByRole("heading", { name: "续期反馈" }));
    await visible(spec(u).locator("li code").getByText("2 秒", { exact: true }));
    await btn(spec(u), "查看纯文本原文").click();
    assert.deepEqual(await canon(u), canonical);
  }
  await checkMobile(be.p);
  const before = await spec(be).locator(".vn-relevant").count();
  assert.ok(before > 0);
  await label(spec(be), "高亮与我相关").uncheck();
  assert.equal(await spec(be).locator(".vn-relevant").count(), 0);
  assert.deepEqual(await canon(be), canonical);
  await label(spec(be), "高亮与我相关").check();
  for (const u of all) await btn(spec(u), "返回排版视图").click();
  await visible(spec(design).locator(".vn-diff").filter({ hasText: "我的原边界 · 偏好" }));
  for (const [u, side] of [[be, "我交付"], [fe, "我依赖"]]) {
    const checklist = spec(u).locator(".vn-contracts > div").filter({ hasText: side });
    await checklist.getByText("续期接口", { exact: true }).click();
    await visible(checklist.getByText("POST /api/v2/auth/refresh", { exact: true }));
  }
  await shot(fe.p, "05-zero-translation-spec", spec(fe));
  const sign = u => mutate(u.p, btn(spec(u), "我已确认，签收"), "/signoff");
  for (const [i,u] of all.entries()) {
    await sign(u);
    await visible(p.getByLabel("团队签收进度",{exact:true}).getByText("已签收 "+(i+1)+" / 4",{exact:true}));
  }
  const frozen = await mutate(p, btn(spec(pm), "冻结并开始执行"), "/freeze");
  assert.ok(frozen.gitExport?.changed, frozen.gitExportError);
  const ref = "docs/vibe-git-spec", firstCommit = git(repos.bare, "rev-parse", ref);
  assert.equal(firstCommit, frozen.gitExport.commitSha);
  const files = git(repos.bare, "ls-tree", "-r", "--name-only", ref).split("\n");
  assert.ok(files.includes("docs/spec/session.md"));
  assert.ok(git(repos.bare, "show", ref + ":docs/spec/session.md").includes(finalText));
  const ledger = (await get()).ledger;
  assert.ok(ledger.length && ledger.every(a => files.includes("docs/decisions/" + a.id + ".md")));
  await settings(p,"生效规范与历史决议");
  const adr = ledger.find(a => a.decision === finalText);
  await visible(p.locator("#" + adr.id).getByRole("heading", { name: "续期反馈" }));
  await visible(panel(p, "生效规范").locator("li code").getByText("2 秒", { exact: true }));
  await panel(p, "生效规范").getByRole("link", { name: adr.id, exact: true }).first().click();
  assert.equal(await p.locator(".vn-ledger-card:focus").getAttribute("id"), adr.id);
  assert.equal(new URL(p.url()).hash, "");
  out("Markdown 条款、ADR 与微对齐简报按结构显示；四名成员切换纯文本后均与 Host 原文逐字符相同");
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
  await visible(execPanel.getByText("验收证据 · 1 项越界"));
  await visible(execPanel.getByText("越界 · README.md", { exact: true }));
  assert.equal(await btn(execPanel, "确认本人负责的越界路径").count(), 0);
  assert.equal(await btn(execPanel, "确认完成").count(), 0);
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
  await visible(execPanel.getByText("待验收", { exact: true }));
  await visible(execPanel.getByText("变更文件 · src/session.ts", { exact: true }));
  await visible(execPanel.getByText("验收证据 · 0 项越界", { exact: true }));
  for(const sha of [valid.completionEvidence.baseSha,valid.completionEvidence.headSha]) await visible(execPanel.getByTitle(sha,{exact:true}).getByText(sha.slice(0,7),{exact:true}));
  await visible(execPanel.getByText(/refresh contract OK/));
  await shot(be.p, "06-execution-guardrails", execPanel);
  await expand(execPanel,"记录新发现或反馈阻塞");
  await label(execPanel,"你的发现").fill("需继续观察续期响应时长");
  assert.equal(await btn(execPanel,"报告交付阻塞").isDisabled(),true);
  await label(execPanel,"任务 · 交付会话刷新接口").check();
  const webFinding = await mutate(be.p,btn(execPanel,"记入后续议题"),"/signals");
  assert.equal(webFinding.kind,"FLAG_FOLLOWUP");
  assert.ok(webFinding.anchors.length && webFinding.anchors.every(a=>a.kind==="clause" && a.revision>0));
  const followup = await call("vibe_task_flag_followup", { ...task, summary: "研究后续会话指标", anchors: [repos.anchors[2]] });
  assert.equal(followup.childRunId,webFinding.childRunId);
  assert.equal((await get("/runs/" + followup.childRunId, be)).run.parentRunId, run.id);
  assert.equal((await get("/runs/" + followup.childRunId, be)).run.status, "GRILLING");
  assert.equal((await detail()).run.status, "FROZEN_EXECUTING");
  out("构建版 MCP：真实 Git 越界阻塞、撤销后校验成功、Host 与 Vue 显示同一证据、后续草案");
  console.log("  README.md → BLOCKED；src/session.ts → AWAITING_VERIFY；" + command.command + " exit " + command.exitCode);

  const run2 = await newRun("记录刷新耗时",[pm,be]);
  await settings(be.p,"我的资料与 AI 算力");
  await expand(be.p,"研发本地连接");
  await be.p.getByLabel("运行位置").selectOption("codex_local");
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
  await mutate(p, btn(p, "让 AI 自动对齐"), "/negotiate");
  try {
    await visible(btn(spec(pm), "我已确认，签收"));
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
  const blocked = await mutate(p, btn(spec(pm), "冻结并开始执行"), "/freeze");
  assert.equal(blocked.status, "OVERLAP_BLOCKED");
  assert.ok(blocked.warnings.find(w => w.conflictingRunId === run.id).ownedPaths.some(path => path.includes("src/**")));
  const dependency = await mutate(p, btn(p, "等上游完成后自动开始"), "/overlap");
  assert.deepEqual(dependency.run.dependsOnRunIds, [run.id]);
  await selectRun(be, run.title);
  await mutate(be.p, btn(execPanel, "确认完成"), "/done");
  assert.equal((await detail()).run.status, "COMPLETED");
  const unblocked = await get("/runs/" + run2.id);
  assert.equal(unblocked.run.status, "FROZEN_EXECUTING");
  await visible(p.locator(".vn-topic-head .vn-eyebrow").filter({ hasText: "交付中" }).first());
  assert.equal(git(repos.bare, "rev-parse", ref + "^"), firstCommit);
  assert.deepEqual((await get()).ledger.filter(a => a.runId === run.id || ledger.some(old => old.id === a.id)), ledger);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND tbl_name='v30_ledger'").get().n, 3);
  out("真实 Runner 连接、自费作业、跨成员领取拒绝、正常退出；上游 DONE 自动解锁并导出 Run 2");
  console.log("  docs/vibe-git-spec " + git(repos.bare, "rev-parse", ref) + "；跨成员领取 HTTP " + denied.status);
  await settings(p,"通知与团队治理");
  await visible(panel(p, "私聊投递").getByText("已送达",{exact:true}).first());
  await shot(p, "07-governance-im", p.locator("#vn-settings-title"));
  const askRun = await newRun("确认发布窗口", [pm]);
  await mutate(p, btn(p, "让 AI 自动对齐"), "/negotiate");
  await btn(p, "新议题").click();
  await btn(p.locator(".vn-todo"), "回答助手提问").click();
  await visible(p.locator(".vn-bubble.agent").filter({hasText:"请你确认发布窗口。"}));
  await label(p, "对话消息").fill("发布窗口定在周五下午。");
  await checkPending(p, "发布窗口定在周五下午。", "/runs/*/reply", () => mutate(p, btn(p, "发送"), "/reply"));
  const answered = await get("/runs/" + askRun.id);
  const ask = answered.messages.find(m => m.kind === "ASK_HUMAN");
  assert.ok(answered.messages.some(m => m.inReplyToId === ask.id && m.kind === "HUMAN_REPLY" && m.body === "发布窗口定在周五下午。"));
  out("个人待办在未打开议题时仍可一键定位，聊天答复关联原始追问");
  const ledgerBefore = (await get()).ledger;
  assert.ok(ledgerBefore.some(entry => entry.decidedByMemberIds.includes(design.id)));
  await chat(p,"把周宁移出空间");
  assert.ok((await get()).members.some(m=>m.id===design.id));
  const beforeRemoval=frames.length;
  await mutate(p,btn(p,"确认执行"),"/assistant/confirm");
  const remaining=await get();
  assert.equal(remaining.formerMemberNames[design.id],"周宁");
  assert.ok(!remaining.members.some(m=>m.id===design.id));
  assert.deepEqual(remaining.ledger,ledgerBefore);
  assert.equal((await design.p.request.get(base)).status(),403);
  assert.equal((await fetch(base,{headers:{authorization:"Bearer "+design.token}})).status,403);
  await until(() => frames.slice(beforeRemoval).some(e => e.page === p && e.kind === "presence" && !e.memberIds.includes(design.id)
    && e.memberIds.includes(pm.id)), "removed member session");
  out("移出成员经聊天确认，原 cookie 与 CLI 凭证失效，历史 ADR 逐条一致并保留署名");
  assert.deepEqual([...new Set(fx.turns.map(t => t.role))].sort(), ["ambiguity_checker", "coordinator", "local_grill", "member_proxy", "space_assistant"]);
  assert.ok(fx.turns.some(t => t.path === "/v1/responses" && t.bill === "backend"));
  assert.deepEqual(fx.errors, []);
  console.log("  Fake LLM HTTP " + fx.turns.filter(t => t.path === "/v1/chat/completions").length +
    " chat/completions + " + fx.turns.filter(t => t.path === "/v1/responses").length + " responses");
  await verifyFeishu();
  async function verifyFeishu() {
  const p=await newPage(), externalRequests=[];
  p.on("request", req => {
    const url = new URL(req.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== origin) externalRequests.push(url.origin);
  });
  await p.goto(target);
  await p.getByRole("button",{name:/在飞书里用（团队推荐）/}).click();
  const manual = p.locator("details").filter({has: p.locator("summary", {hasText:"手动配置"})}).first();
  assert.equal(await manual.evaluate(el => el.open), false);
  const started = await mutate(p, btn(p,"生成飞书扫码授权"), "/register/start");
  const getFS=async(path)=>(await p.request.get(origin+"/api/v30/spaces/"+started.spaceId+path)).json();
  const fastTimes=[];
  for (const message of ["/help","/status","有哪些设置","/进度","你能帮我做什么"]) {
    const t=performance.now();
    const reply=await p.request.post(origin+"/api/v30/spaces/"+started.spaceId+"/assistant",{data:{message}});
    assert.equal(reply.status(),200); await reply.json();
    fastTimes.push(performance.now()-t);
  }
  const median=fastTimes.sort((a,b)=>a-b)[2];
  assert.ok(median<50,"本机零密钥快路径中位耗时 "+median);
  out("Chrome 请求无 AI 密钥的帮助与进度，中位往返 "+median.toFixed(1)+" 毫秒");
  const qr = p.getByRole("img", {name:"飞书扫码授权二维码"}).locator("svg");
  await visible(qr);
  assert.equal(await qr.getAttribute("shape-rendering"), "crispEdges");
  const png = PNG.sync.read(await qr.screenshot());
  const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  assert.equal(decoded?.data, started.url, "Rendered QR decodes to the full SDK confirmation URL");
  assert.equal(await p.getByRole("link", {name:"在浏览器中打开确认页"}).getAttribute("href"), decoded.data);
  assert.equal(new URL(decoded.data).searchParams.get("name"), "Vibe-Git 协作助手");
  assert.equal(new URL(decoded.data).searchParams.get("createOnly"), "true");
  const addons=JSON.parse(gunzipSync(Buffer.from(new URL(decoded.data).searchParams.get("addons"),"base64url")).toString("utf8"));
  assert.ok(addons.scopes.tenant.includes("im:chat"));
  assert.deepEqual(externalRequests, []);
  await shot(p,"10-feishu-qr-scan");
  fsBot.confirmScan(decoded.data);
  await visible(p.getByText("已连接 · 共识助手",{exact:true}));
  await visible(p.getByText("已自动绑定你的飞书账号", {exact:true}));
  assert.ok(frames.some(f => f.page === p && f.kind === "feishu.connected" && f.entityId === started.sessionId));
  assert.equal((await getFS("")).member.imHandles.feishu, "ou_pm");
  const feishuButtons = card => card.content.elements.flatMap(e => [...(e.actions ?? []), ...(e.elements ?? [])]).filter(b => b.value);
  const welcome = await until(() => fsBot.messages.find(m => m.recipient === "ou_pm" &&
    m.content.header?.title.content === "开始协作前，先点选 3 个问题"), "proactive scanner DM");
  assert.equal(welcome.content.elements.filter(e => e.text?.content.startsWith("问题 ")).length, 3);
  const relay = p.locator("details.fs-relay");
  assert.equal(await relay.evaluate(el => el.open), false);
  await visible(btn(p,"下一步：连接 AI 助手 →"));
  await shot(p,"09-feishu-wizard");
  assert.equal(await manual.evaluate(el => el.open), false);
  await btn(p,"下一步：连接 AI 助手 →").click();
  await visible(p.getByRole("heading",{name:"连接你的 AI 助手"}));
  await btn(p,"稍后再配，先逛工作区 →").click();
  await btn(p,"使用引导 / 飞书接入").click();
  await p.getByRole("button",{name:/在飞书里用（团队推荐）/}).click();
  await expand(p,"手动配置");
  await p.getByRole("navigation",{name:"飞书引导步骤"}).getByRole("button",{name:/凭证与启动/}).click();
  await btn(manual,"返回工作区").click();
  await visible(btn(p,"未连接 AI · 去连接 →"));
  await btn(p,"使用引导 / 飞书接入").click();
  await p.getByRole("button",{name:/在飞书里用（团队推荐）/}).click();
  await expand(p,"把 AI 内部协商过程直播到飞书群");
  await label(p,"选择直播群").locator("option[value=oc_project]").waitFor({state:"attached"});
  assert.equal(await label(p,"选择直播群").locator("option").count(), 3);
  const group = await mutate(p, btn(p,"自动建协商群"), "/relay-group");
  assert.ok(fsBot.groups.some(g => g.chat_id === group.agentRelayChatId && g.user_id_list.includes("ou_pm")));
  const holder = (await getFS("")).member, fsBase=origin+"/api/v30/spaces/"+started.spaceId;
  fsBot.historyMessages.push({sender:{sender_type:"app",id:"cli_external",open_bot_id:"ou_agent"}});
  const botRequest=await p.request.post(fsBase+"/feishu/external-bots",{data:{memberId:holder.id,appId:"cli_external"}});
  assert.equal((await botRequest.json()).openId,"ou_agent");
  fsBot.historyMessages.length=0;
  await label(p,"允许群里其他外部 AI 机器人直接回复参与协商").check();
  await until(async()=>(await getFS("/feishu/config")).allowExternalAgentReplies,"relay enabled");
  function sendDm(type, content){ fsBot.send("im.message.receive_v1",{sender:{sender_type:"user",sender_id:{open_id:"ou_pm"}},
    message:{message_id:"om_"+crypto.randomUUID(),message_type:type,chat_type:"p2p",content:JSON.stringify(content)}}); }
  const dm = text => sendDm("text", {text});
  const clickCard = (value, form_value = {}) => fsBot.send("card.action.trigger",{operator:{open_id:"ou_pm"},action:{value,form_value}});
  for (const text of ["你好", "菜单"]) {
    const count = welcome.updates.length;
    dm(text);
    await until(() => welcome.updates.length > count, "menu DM patched in place");
    assert.equal(welcome.updates.at(-1).method, "PATCH");
    assert.equal((await getFS("")).runs.length, 0);
  }
  dm("飞书话题测试");
  await until(() => welcome.content.elements[0].text?.content.includes("已记住你刚发的内容：「飞书话题测试」"), "saved topic");
  for (const [action, field, value] of [["onboard_role","role","pm"], ["onboard_goal","goalKind","change_align"],
    ["onboard_delegation","delegation","tiered"]]) {
    const count = welcome.updates.length, pick = () => feishuButtons(welcome).find(b => b.value.action === action && b.value[field] === value);
    clickCard(pick().value);
    await until(() => welcome.updates.length > count && pick().type === "primary", "selected " + value);
  }
  assert.equal((await getFS("")).runs.length, 0);
  const confirmAt = performance.now();
  clickCard(feishuButtons(welcome).find(b => b.value.action === "onboard_confirm").value);
  const card = await until(() => fsBot.messages.find(m => m.recipient === "ou_pm" && m.type === "interactive" &&
    m.content.elements.some(e => e.name === "form_bind_ai")), "ai setup in Feishu");
  const transitions = () => card.updates.map(u => [u.method, u.content.header.title.content]);
  assert.deepEqual(transitions(), [["POST","正在思考 · 飞书话题测试"], ["PATCH","访谈需要 AI · 飞书话题测试"]]);
  assert.equal(fsBot.messages.filter(m => m.recipient === "ou_pm").length, 2);
  sendDm("post", { zh_cn: { content: [[{tag:"text",text:"/help"}]] } });
  const help = await until(()=>fsBot.messages.find(m => m.content.header?.title.content.includes("/help")), "Feishu help");
  assert.ok(JSON.stringify(help.content).includes("代码仓与 PRD"));
  assert.equal((await getFS("")).runs.length, 1);
  fsBot.resources.set("file_wave_a", Buffer.from("# 发布验收\n验收窗口\n## 最晚时间\n当天十八点前确认。"));
  sendDm("file", {file_name:"发布验收.md",file_key:"file_wave_a"});
  await until(() => fsBot.messages.some(m => JSON.stringify(m.content).includes("已导入文档「发布验收.md」，拆分为 2 个章节")), "Feishu file confirmation");
  const result = await getFS("/docs/feishu-file:file_wave_a/sections");
  assert.equal(result[1].citation, "feishu-file:file_wave_a@1#sec1.1");
  sendDm("image", {image_key:"img_fixture"});
  await until(() => fsBot.messages.some(m => m.type === "text" && m.content.text.includes("暂时还看不懂图片/语音消息")), "unsupported DM reply");
  out("飞书富文本指令、Markdown 文件下载并索引两个章节、图片私聊回复均已送达");
  const bind=card.content.elements.flatMap(e=>e.elements??[]).find(b=>b.value?.action==="bind_ai").value;
  fsBot.send("card.action.trigger",{operator:{open_id:"ou_pm"},action:{value:bind,form_value:{key:keyFor.get("pm")}}});
  await until(()=>feishuButtons(card).some(b=>b.value.action==="grill_freeze"),"personal AI enabled and initial grill rendered");
  const confirm=feishuButtons(card).find(b=>b.value.action==="grill_freeze");
  const beforeGrill = card.updates.length, beforeTurns = fx.turns.length, dmAt = performance.now();
  dm("保持老用户登录");
  await until(()=>card.content.elements.flatMap(e=>e.actions??[]).some(b=>b.value.revision && b.value.revision!==confirm.value.revision),"continued interview");
  const value=card.content.elements.flatMap(e=>e.actions??[]).find(b=>b.value.action==="grill_freeze").value;
  assert.deepEqual(transitions().slice(beforeGrill), [["PATCH","正在思考 · 飞书话题测试"], ["PATCH","整理我的想法 · 飞书话题测试"]]);
  assert.ok(fx.turns.slice(beforeTurns).some(t => t.role === "local_grill" && t.bill === "pm"));
  out("扫码后主动私聊三问，问候与菜单零建题、需求暂存、按钮原位高亮；访谈占位 POST 后按同一消息 ID PATCH，个人 AI 追问再原位更新");
  console.log("  本机飞书夹具收到等待卡：确认建题 " + Math.round(card.updates[0].at - confirmAt) +
    " ms，后续私聊 " + Math.round(card.updates[beforeGrill].at - dmAt) + " ms");
  fsBot.send("card.action.trigger",{operator:{open_id:"ou_pm"},action:{value}});
  const query=await until(()=>fsBot.messages.find(m=>m.root && m.content.text.includes('"kind":"CLARIFY_QUERY"')),"Feishu thread query");
  assert.match(query.content.text, /<at user_id="ou_agent">/);
  const envelope=JSON.parse(query.content.text.match(/\[VG-AGENT (.*)\]$/s)[1]);
  fsBot.send("im.message.receive_v1",{sender:{sender_type:"app",sender_id:{open_id:"ou_agent"}},message:{
    chat_type:"group",chat_id:group.agentRelayChatId,root_id:query.root,message_type:"text",message_id:"om_external",
    content:JSON.stringify({text:"[VG-AGENT "+JSON.stringify({...envelope,kind:"QUERY_RESPONSE",inReplyToId:envelope.messageId,body:"已有用户保持登录"})+"]"})}});
  await until(async()=>(await getFS("/runs/"+value.runId)).messages.some(m=>m.kind==="QUERY_RESPONSE" && m.body==="已有用户保持登录"),"external Feishu agent result");
  assert.ok(fsBot.messages.every(m=>!m.recipient?.startsWith("ou_") || !JSON.stringify(m.content).includes("[VG-AGENT ")));
  assert.ok(fsBot.requests.includes("/callback/ws/endpoint"));
  await expand(p,"手动配置");
  await btn(p,"复制权限清单").click();
  assert.match(await p.evaluate(()=>navigator.clipboard.readText()),/im:message:send_as_bot/);
  await btn(p,"下一步 · 选择接入方式").click();
  const longConnection=p.getByRole("radio",{name:/长连接模式/});
  assert.ok(await longConnection.isChecked());
  await expand(p,"HTTP 回调模式");
  await p.getByRole("radio",{name:"使用 HTTP 回调"}).check();
  assert.ok(await label(p,"Verification Token").isVisible());
  for (const [caption,suffix] of [["复制事件地址","events"],["复制卡片地址","card-action"]]) {
    await btn(p,caption).click();
    assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),origin+"/api/v30/feishu/"+suffix);
  }
  await longConnection.check();
  await btn(p,"下一步 · 填入凭证").click();
  assert.equal(await label(p,"App ID").inputValue(), "cli_fe15800000000001");
  assert.equal(await label(p,"App Secret").inputValue(), "");
  await mutate(p,btn(p,"断开连接"),"/disconnect");
  await mutate(p,btn(p,"测试连接并启用"),"/connect");
  await visible(p.getByText("已连接 · 共识助手",{exact:true}));
  assert.deepEqual(externalRequests, []);
  const memberToken = await p.request.post(origin + "/api/v30/spaces/" + started.spaceId + "/me/cli-token");
  assert.ok(memberToken.ok());
  const command = start([cli, "feishu", "setup", "--space", started.spaceId, "--no-open"], project, {
    VIBE_GIT_HOST: origin, VIBE_GIT_TOKEN: (await memberToken.json()).token
  });
  const exited = once(command.p, "exit");
  command.p.disconnect();
  const cliUrl = await until(() => {
    if (command.p.exitCode !== null) throw Error("feishu setup: " + command.log());
    return command.log().match(/https:\/\/accounts\.feishu\.cn\/activate\?[^\s]+/)?.[0];
  }, "CLI authorization URL");
  fsBot.confirmScan(cliUrl);
  assert.equal((await bounded(exited, "CLI scan completion"))[0], 0, command.log());
  assert.match(command.log(), /已连接 · 共识助手/);
  assert.ok(!command.log().includes(fsBot.secret));
  await btn(p,"进入工作区 →").click();
  await visible(p.locator(".vn-chat"));
  const teammate = await newPage(), peerProfile={displayName:"飞书队友",kind:"stakeholder",roles:["pm"],ownedModuleIds:[],defaultDelegationMode:"tiered"};
  const invite=await (await p.request.post(fsBase+"/invites")).json();
  const peer=await (await teammate.request.post(fsBase+"/join",{data:{invite:invite.invite,profile:peerProfile}})).json();
  const linkPeer=await (await teammate.request.post(fsBase+"/feishu/link")).json();
  fsBot.send("im.message.receive_v1",{sender:{sender_type:"user",sender_id:{open_id:"ou_peer"}},message:{message_id:crypto.randomUUID(),message_type:"text",chat_type:"p2p",content:JSON.stringify({text:linkPeer.command})}});
  await until(async()=>(await getFS("")).members.some(m=>m.id===peer.member.id && m.imHandles?.feishu==="ou_peer"),"linked Feishu teammate");
  const progressRun=await (await p.request.post(fsBase+"/runs",{data:{title:"双端提交进度",objective:"飞书话题测试",participantMemberIds:[peer.member.id],negotiationConfig:{tokenBudget:1}}})).json();
  const preview={nodes:[{id:"node",domain:"pm",parentId:null,tier:"HARD",statement:"保留旧版",moduleId:"session",clauseId:"keep-old",supportingAnchors:[]}],delegationMode:"tiered",attachedDocIds:[]};
  const cards=()=>fsBot.messages.filter(m=>m.content.header?.title.content==="团队进度 · 双端提交进度");
  let progressIds;
  for (const [page, member, count] of [[teammate,peer.member,1],[p,holder,2]]) {
    const sha256=createHash("sha256").update(V.grillSubmissionBytes(progressRun.id,member.id,preview)).digest("hex");
    const result=await page.request.post(fsBase+"/runs/"+progressRun.id+"/grill/submit",{data:{submissionId:"grill-"+sha256,sha256,preview,confirmed:true}});
    assert.equal(result.status(),200,await result.text());
    await until(()=>cards().length===2 && cards().every(m=>JSON.stringify(m.content).includes("已提交 "+count+" / 2")),"Feishu progress "+count);
    if(count===1) progressIds=cards().map(m=>m.id);
    else {
      assert.deepEqual(cards().map(m=>m.id), progressIds);
      assert.ok(cards().every(m=>m.updates.map(u=>u.method).join(",")==="POST,PATCH"));
    }
  }
  dm("/config 解绑飞书机器人");
  const confirmCard=await until(()=>fsBot.messages.find(m=>m.content.header?.title.content==="请确认空间操作"),"Feishu destructive confirmation");
  assert.equal(confirmCard.updates[0].content.header.title.content,"正在思考…");
  clickCard(feishuButtons(confirmCard).find(b=>b.value.action==="assistant_cancel").value);
  await until(()=>JSON.stringify(confirmCard.content).includes("已取消操作"),"Feishu cancel");
  const release=await p.request.post(fsBase+"/feishu/unbind");
  assert.equal(release.status(),200);
  assert.equal((await release.json()).hasAppSecret,false);
  const switched=await (await p.request.post(origin+"/api/v30/spaces",{data:{name:"切换后的团队",profile:peerProfile}})).json();
  const nextBase=origin+"/api/v30/spaces/"+switched.space.id;
  const rebound=await p.request.put(nextBase+"/feishu/config",{data:{appId:"cli_fe15800000000001",appSecret:fsBot.secret}});
  assert.equal(rebound.status(),200,await rebound.text());
  const connected=await p.request.post(nextBase+"/feishu/connect");
  assert.equal((await connected.json()).status,"connected");
  assert.equal((await getFS("/feishu/config")).appId,"");
  out("两端帮助、固定 1/4 到 4/4 进度、实时通知跳转；双人飞书单卡 PATCH、自动建群和定向 @、释放后跨空间重绑");
  out("真实 SDK registerApp、浏览器 SVG 独立解码、零外部请求、扫码自动绑定、WebSocket 通知、长连接与两个分页群");
  out("构建版 vibe-git feishu setup --no-open 复用 Host，以当前管理员身份扫码完成并正常退出");
  out("折叠手动三步接入、HTTP 回调复制、凭证复用、私聊两轮访谈、冻结与外部 Agent 话题回帖");
  }
  await Promise.all(reads);
  assert.deepEqual(problems, []);
  assert.equal(await mcp.stop(), 0);
  await cp(shots, process.env.VIBE_GIT_E2E_SHOTS ?? resolve(project, "../evidence/v30-e2e-screenshots"), { recursive: true });
  out("Chrome " + browser.version() + "：12 张 1440×900 截图、1 张 390×844 截图，console.error / pageerror / HTTP 5xx 均为 0");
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
