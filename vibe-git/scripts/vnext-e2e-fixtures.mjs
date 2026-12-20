import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Ajv } from "ajv";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import protobuf from "protobufjs";
import { join } from "node:path";
import { text } from "node:stream/consumers";

export const people = [
  { role: "pm", name: "林远", mode: "strict", platform: "feishu", handle: "ou_product", path: "/open-apis/im/v1/messages" },
  { role: "design", name: "周宁", mode: "tiered", platform: "wecom", handle: "design", path: "/cgi-bin/message/send" },
  { role: "frontend", name: "陈默", mode: "autonomous_ratify", platform: "dingtalk", handle: "frontend", path: "/v1.0/robot/oToMessages/batchSend" },
  { role: "backend", name: "李杉", mode: "tiered", platform: "slack", handle: "UBACKEND", path: "/api/chat.postMessage" }
];
export const git = (dir, ...args) => execFileSync("git", [
  "-c", "user.name=Vibe E2E", "-c", "user.email=e2e@localhost", "-c", "core.hooksPath=/dev/null",
  "-c", "commit.gpgsign=false", ...args
], { cwd: dir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

export async function repositories(root) {
  const repos = join(root, "repos"), fe = join(repos, "demo-fe"), be = join(repos, "demo-be");
  const bare = join(repos, "demo-spec-export.git"), prd = join(root, "session-prd.md");
  const anchors = [];
  for (const [dir, id, source] of [
    [fe, "demo-fe", 'export function readSession() { return fetch("/api/v1/session"); }'],
    [be, "demo-be", 'export function handle(req: Request) {\n  if (req.method === "POST" && new URL(req.url).pathname === "/api/v2/auth/refresh") return Response.json({ refreshed: true });\n  return new Response(null, { status: 404 });\n}']
  ]) {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src/session.ts"), source + "\n", "utf8");
    await writeFile(join(dir, "README.md"), "# " + id + "\n", "utf8");
    if (dir === be) {
      await writeFile(join(dir, "package.json"), '{"private":true,"type":"module"}\n', "utf8");
      await writeFile(join(dir, "verify.mjs"),
        'import assert from "node:assert/strict";\nimport { handle } from "./src/session.ts";\n' +
        'assert.equal(handle(new Request("http://fixture/api/v1/session")).status, 404);\n' +
        'assert.deepEqual(await handle(new Request("http://fixture/api/v2/auth/refresh", { method: "POST" })).json(), { refreshed: true });\n' +
        'console.log("refresh contract OK");\n', "utf8");
    }
    git(dir, "init", "-b", "main");
    git(dir, "config", "core.autocrlf", "false");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "Session interface baseline");
    anchors.push({ kind: "code", repoId: id, commitSha: git(dir, "rev-parse", "HEAD"), path: "src/session.ts", startLine: dir === be ? 2 : 1, endLine: dir === be ? 2 : 1 });
  }
  git(repos, "init", "--bare", bare);
  await writeFile(prd, "# 会话续期\n客户端需要连续登录体验。\n\n## 验收约定\nSession refresh 必须在 2 秒内反馈结果。\n", "utf8");
  anchors.push({ kind: "doc", docId: "session-prd", revision: 1, sectionId: "sec1.1" });
  return { repos, fe, be, bare, prd, anchors };
}

function boundaries(role, second, anchors) {
  const node = (id, tier, statement, clauseId = id) => ({
    id, clauseId, tier, statement, domain: role, parentId: null, moduleId: second ? "audit" : "session",
    supportingAnchors: anchors
  });
  if (role === "pm") return [
    node(second ? "AUDIT" : "SCOPE", "HARD", second ? "记录续期耗时" : "已有用户保持登录"),
    { ...node("Q", "OPEN_Q", "前后端目前使用哪个续期接口？", second ? "AUDIT.FACT" : "SESSION.FACT"), targetDomain: "backend" }
  ];
  if (role === "backend") return [node(second ? "TRACE" : "API", "HARD", second ? "记录刷新请求耗时" : "提供 POST /api/v2/auth/refresh")];
  if (role === "design") return [node("UX", "FLEXIBLE", "过期时使用确认弹窗", "SESSION.UX")];
  return [node("UI", "DELEGATED", "过期时使用行内提示", "SESSION.UX")];
}

function plan(data, anchors, second) {
  const result = { actions: [], contracts: [], tasks: [] };
  const owner = role => data.members.find(m => m.roles.includes(role)).id;
  if (["飞书话题测试", "本机订阅协作"].includes(data.objective)) {
    if (data.phase==="FACTS") result.actions.push({kind:"query",grillTreeId:data.trees[0].id,nodeId:"SCOPE",targetMemberId:owner("pm"),question:"请核对已冻结的登录要求",anchors:[]});
    return result;
  }
  if (data.objective === "确认发布窗口") {
    if (data.phase === "FACTS") result.actions.push({
      kind: "challenge", grillTreeId: data.trees[0].id, nodeId: "SCOPE", targetMemberId: owner("pm"),
      question: "请你确认发布窗口。", anchors
    });
    return result;
  }
  if (data.phase === "FACTS") {
    result.actions.push({ kind: "query", grillTreeId: data.trees.find(t => t.ownerMemberId === owner("pm")).id,
      nodeId: "Q", targetMemberId: owner("backend"), question: "请核对两个仓库的基线。", anchors });
  } else if (data.phase === "CONVERGENCE") {
    const clauseIds = [second ? "TRACE" : "API"];
    if (!second) result.contracts.push({ id: "REFRESH", title: "续期接口", providerMemberId: owner("backend"),
      consumerMemberIds: [owner("frontend")], clauseIds, signature: "POST /api/v2/auth/refresh", errorCodes: ["401"],
      examples: ["{}"], verificationCommands: ["node verify.mjs"], evidenceAnchors: anchors });
    result.tasks.push({ id: second ? "TRACE-TASK" : "REFRESH-TASK", assigneeMemberId: owner("backend"), repoId: "demo-be",
      title: second ? "记录刷新耗时" : "交付会话刷新接口", clauseIds, contractIds: second ? [] : ["REFRESH"],
      dependencies: [], ownedPaths: ["src/**"], excludedPaths: [], verificationCommands: ["node verify.mjs"],
      status: "PENDING", followUpFlags: [] });
  }
  return result;
}

export const keyFor = new Map(people.map(p => [p.role, "e2e-only-" + randomUUID()]));
// Some Windows dynamic port ranges include 5060/5061, which Fetch rejects before connecting.
async function listenHttp(server) {
  for (let attempt = 0; ; attempt++) {
    try {
      await once(server.listen(randomInt(49152, 65536), "127.0.0.1"), "listening");
      return;
    } catch (error) {
      if (attempt >= 7 || !["EADDRINUSE", "EACCES"].includes(error.code)) throw error;
    }
  }
}
export async function listen(handler) {
  const server = createServer(handler);
  await listenHttp(server);
  return { origin: "http://127.0.0.1:" + server.address().port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

// pbbp2 data frames consumed by the official Feishu SDK.
const frame = protobuf.parse(`syntax="proto2"; message Header {required string key=1;required string value=2;}
  message Frame {required uint32 seq=1;required uint32 log=2;required int32 service=3;required int32 method=4;
  repeated Header headers=5;optional bytes payload=8;}`).root.lookupType("Frame");
export async function fakeFeishu() {
  const messages = [], requests = [], historyMessages = [], secret = "fake-"+randomUUID(), token = randomUUID();
  const codes = new Map(), groups = [], invitedBots = [], invitedUsers = [];
  const resources = new Map(), cloudDocs = new Map(), blockOpenIds = new Set();
  const socket = new WebSocketServer({noServer:true});
  const callbacks = new Map();
  function actionMessage(value, recipient) {
    const matches = element => element && (element.value && JSON.stringify(element.value) === JSON.stringify(value) ||
      [...(element.actions ?? []), ...(element.elements ?? [])].some(matches));
    return messages.find(m => (!recipient || m.recipient === recipient) && matches(m.content));
  }
  function applyCard(msg, result) {
    if (msg && result?.card?.type === "raw") {
      msg.content = result.card.data;
      msg.updates.push({ method: "CALLBACK", content: msg.content, at: performance.now() });
    }
  }
  socket.on("connection", ws => ws.on("message", bytes => {
    const ack = frame.decode(bytes), id = ack.headers.find(h => h.key === "message_id")?.value;
    const msg = callbacks.get(id);
    if (!msg) return;
    callbacks.delete(id);
    const data = JSON.parse(Buffer.from(ack.payload).toString("utf8")).data;
    if (data) applyCard(msg, JSON.parse(Buffer.from(data, "base64").toString("utf8")));
  }));
  const server = createServer(async (req,res) => {
    const url = new URL(req.url,"http://localhost"), raw = await text(req);
    requests.push(url.pathname);
    if (url.pathname === "/oauth/v1/app/registration") {
      const fields = new URLSearchParams(raw);
      let data;
      if (fields.get("action") === "begin") {
        assert.equal(fields.get("request_user_info"), "open_id");
        const device = randomUUID(), user = randomUUID();
        codes.set(device, { user, confirmed: false });
        data = { device_code: device, verification_uri_complete: "https://accounts.feishu.cn/activate?user_code=" + user, expires_in: 600, interval: 1 };
      } else {
        const code = codes.get(fields.get("device_code"));
        data = code?.confirmed ? { client_id: "cli_fe15800000000001", client_secret: secret, user_info: { open_id: "ou_pm", tenant_brand: "feishu" } }
          : { error: code ? "authorization_pending" : "expired_token" };
      }
      res.writeHead(data.error ? 400 : 200, { "content-type": "application/json" }).end(JSON.stringify(data));
      return;
    }
    const body = raw ? JSON.parse(raw) : {};
    let result = {code:0};
    if (url.pathname === "/callback/ws/endpoint") {
      if (body.AppSecret !== secret) result.code=1;
      result.data={ URL: "ws://127.0.0.1:"+server.address().port+"/ws?device_id=test&service_id=1",
        ClientConfig:{PingInterval:30,ReconnectCount:1,ReconnectInterval:1,ReconnectNonce:0} };
    } else if (url.pathname.endsWith("/tenant_access_token/internal")) {
      if (body.app_secret !== secret) result.code=1;
      else Object.assign(result,{tenant_access_token:token,expire:7200});
    } else if(req.headers.authorization!=="Bearer "+token) result.code=2;
    else if(url.pathname.endsWith("/bot/v3/info/")) result.bot={open_id:"ou_host",app_name:"共识助手"};
    else if(req.method === "POST" && url.pathname.endsWith("/chats")) {
      assert.equal(url.searchParams.get("user_id_type"), "open_id");
      const chat_id = "oc_auto_" + groups.length;
      groups.push({ ...body, chat_id }); result.data = {chat_id};
    } else if(req.method === "POST" && /\/chats\/[^/]+\/members$/.test(url.pathname)) {
      const idType=url.searchParams.get("member_id_type");
      assert.ok(["open_id","app_id"].includes(idType));
      (idType==="app_id" ? invitedBots : invitedUsers).push({chatId:url.pathname.split("/").at(-2), ids:body.id_list});
      result.data = {invalid_id_list: body.id_list.filter(id => id === "cli_invalid")};
    } else if(url.pathname.endsWith("/chats")) result.data=url.searchParams.get("page_token")==="next"
      ? {has_more:false,items:[{chat_id:"oc_project",name:"项目讨论群"}, ...groups]}
      : {has_more:true,page_token:"next",items:[{chat_id:"oc_relay",name:"Agent 协商专用群",description:"团队机器人话题"}]};
    else if(url.pathname.includes("/contact/v3/users/")) result.data={user:{name:"飞书队友"}};
    else if(req.method==="GET" && url.pathname.includes("/resources/")) {
      const content = url.searchParams.get("type") === "file" && resources.get(url.pathname.split("/").at(-1));
      if (!content) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write(content); return res.end();
    } else if(req.method==="GET" && url.pathname.endsWith("/raw_content")) {
      const content = cloudDocs.get(url.pathname.split("/").at(-2));
      if (content === undefined) return res.writeHead(403).end(JSON.stringify({ code: 99991672 }));
      result.data = { content };
    } else if(req.method==="GET") result.data={items:historyMessages};
    else if(req.method==="PATCH") {
      const msg=messages.find(m=>m.id===url.pathname.split("/").pop());
      if(msg) {
        msg.content=JSON.parse(body.content);
        msg.updates.push({method:"PATCH",content:msg.content,at:performance.now()});
      } else result.code=3;
    } else if (url.searchParams.get("receive_id_type") === "open_id" && blockOpenIds.has(body.receive_id)) {
      result = { code: 230101, msg: "Sending messages to users is temporarily unavailable." };
    } else {
      const msg={id:"om_"+randomUUID(),root:url.pathname.endsWith("/reply")?url.pathname.split("/").at(-2):null,
        recipient:body.receive_id,receiveIdType:url.searchParams.get("receive_id_type"),type:body.msg_type,content:JSON.parse(body.content)};
      msg.updates=[{method:"POST",content:msg.content,at:performance.now()}];
      messages.push(msg);
      result.data={message_id:msg.id,...(msg.root || msg.recipient==="oc_relay"?{thread_id:"omt_"+(msg.root??msg.id)}:{})};
    }
    res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(result));
  });
  server.on("upgrade",(req,conn,head)=>socket.handleUpgrade(req,conn,head,ws=>socket.emit("connection",ws,req)));
  await listenHttp(server);
  function send(type,event,id=randomUUID()) {
    assert.equal(socket.clients.size,1,"official SDK WebSocket connected");
    if (type === "card.action.trigger") {
      const msg = event.context?.open_message_id ? messages.find(m => m.id === event.context.open_message_id)
        : actionMessage(event.action.value, event.context?.open_chat_id ?? event.operator.open_id);
      if (msg) {
        callbacks.set(id, msg);
        event = { ...event, context: { ...event.context, open_message_id: msg.id } };
      }
    }
    const body={schema:"2.0",header:{event_type:type,event_id:id,app_id:"cli_fe15800000000001"},event};
    const headers=Object.entries({type:"event",message_id:id,sum:"1",seq:"0"}).map(([key,value])=>({key,value}));
    [...socket.clients][0].send(frame.encode({seq:1,log:1,service:1,method:1,headers,payload:Buffer.from(JSON.stringify(body))}).finish());
  }
  return {origin:"http://127.0.0.1:"+server.address().port,secret,requests,messages,historyMessages,groups,invitedBots,invitedUsers,resources,cloudDocs,blockOpenIds,send,actionMessage,applyCard,
    confirmScan(url) {
      const user = new URL(url).searchParams.get("user_code");
      const code = [...codes.values()].find(c => c.user === user);
      assert.ok(code, "QR belongs to an issued device code");
      code.confirmed = true;
    },
    close: async()=>{for(const ws of socket.clients) ws.terminate();socket.close();await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}};
}
export async function fixtureServers(anchors, cleanup) {
  const turns = [], deliveries = [], errors = [];
  const proxyReached = Promise.withResolvers(), continueProxy = Promise.withResolvers();
  const authorization = Promise.withResolvers();
  const firstInterview = Promise.withResolvers();
  let codexAuthorized = false;
  async function jsonServer(handle) {
    const server = await listen(async (req, res) => {
      try {
        assert.equal(req.method, "POST");
        const data = await handle(new URL(req.url, "http://localhost"), JSON.parse(await text(req)), req.headers);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
      } catch (err) {
        errors.push(err.message);
        res.writeHead(400).end("Invalid fixture request");
      }
    });
    cleanup.push(server.close);
    return server.origin;
  }
  const llm = await jsonServer(async (url, body, headers) => {
    if (url.pathname === "/fixture/codex/login") await authorization.promise;
    if (url.pathname.startsWith("/fixture/codex/")) return { authorized: codexAuthorized };
    const chat = url.pathname === "/v1/chat/completions";
    if (!chat) assert.equal(url.pathname, "/v1/responses");
    if (chat && body.messages.length === 1 && body.messages[0].content === "Hi") {
      assert.equal(body.max_completion_tokens ?? body.max_tokens, 1);
      assert.ok([...keyFor.values()].some(key => headers.authorization === "Bearer " + key));
      return { choices: [{ message: { content: "OK" } }] };
    }
    const raw = chat ? body.messages.at(-1).content : body.input;
    const data = chat ? JSON.parse(raw.match(/^<untrusted_data>(.*)<\/untrusted_data>$/s)[1]
      .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")) : JSON.parse(raw);
    const second = data.objective?.includes("耗时");
    let role, bill, result;
    if (data.currentMemberId && data.message) {
      role = "space_assistant"; bill = data.profile.roles[0];
      if (data.message.startsWith("同步")) result = {tool:"sync_repo_mirrors",repoId:"demo-fe"};
      else if (data.message.startsWith("添加仓库 ")) result = {tool:"add_repo_mirror",repoId:"chat-demo",remote:data.message.slice("添加仓库 ".length)};
      else if (data.message.includes("删除镜像")) result = {tool:"delete_repo_mirror",repoId:"chat-demo"};
      else if (data.message==="把周宁移出空间") result = {tool:"remove_member",memberId:data.members.find(m=>m.displayName==="周宁").id};
      else if (data.message.includes("解绑飞书机器人")) result = {tool:"unbind_feishu_app"};
      else if (data.message.includes("关闭共享算力")) result = {tool:"configure_shared_compute",enabled:false};
      else throw Error("未配置的设置请求 " + data.message);
    } else if (data.roles) {
      if (data.objective === "本机订阅协作") await firstInterview.promise;
      role = "local_grill"; bill = data.roles[0];
      result = { question: "请确认验收条件与以下基线证据。", nodes: ["飞书话题测试","本机订阅协作"].includes(data.objective) ? boundaries(bill,false,[]).slice(0,1) : boundaries(bill, second, anchors) };
    } else if (data.phase) {
      role = "coordinator"; bill = "pm"; result = plan(data, anchors, second);
    } else if (data.origin) {
      role = "member_proxy"; bill = data.ownTree.nodes[0].domain;
      result = { kind: "fact", statement: "客户端调用 /api/v1/session，服务端提供 /api/v2/auth/refresh。", anchors };
      if (body.model === "host-codex-fixture") result = { kind: "fact", statement: data.origin.node.statement,
        anchors: [{ kind: "grill", grillTreeId: data.ownTree.id, nodeId: data.origin.node.id }] };
    } else {
      assert.ok(data.conflict && data.statement);
      role = "ambiguity_checker"; bill = "design";
      result = { clear: data.statement.includes("2 秒"), notes: "以 2 秒为反馈时限，验收涉及设计和客户端。" };
    }
    if (chat) {
      assert.ok(headers.authorization === "Bearer " + keyFor.get(bill), "Unexpected billing key for " + role);
      assert.equal(body.model, "gpt-4o-mini");
    } else if (body.model === "host-codex-fixture") assert.equal(headers.authorization, undefined);
    else assert.equal(headers.authorization, "Bearer fixture-runner");
    turns.push({ role, bill, model: body.model, path: url.pathname, at: Date.now() });
    if (chat && role === "member_proxy") {
      proxyReached.resolve();
      await continueProxy.promise;
    }
    const output = JSON.stringify(result);
    return chat ? { choices: [{ message: { role: "assistant", content: output } }], usage: { prompt_tokens: 24, completion_tokens: 12 } }
      : { object: "response", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: output }] }], usage: { input_tokens: 24, output_tokens: 12 } };
  });
  const im = await jsonServer((url, payload, headers) => {
    const member = people.find(p => p.path === url.pathname);
    assert.ok(member, "Unexpected IM path");
    const { platform, handle } = member;
    let recipient, type, links, reply;
    if (platform === "feishu") {
      recipient = payload.receive_id; type = payload.msg_type;
      links = JSON.parse(payload.content).elements.flatMap(el => (el.actions ?? []).map(a => a.url));
      reply = { code: 0 };
    } else if (platform === "wecom") {
      recipient = payload.touser; type = payload.msgtype;
      links = [...payload.markdown.content.matchAll(/\[查看\]\(([^)]+)\)/g)].map(m => m[1]);
      assert.equal(url.searchParams.get("access_token"), "fixture-" + platform);
      reply = { errcode: 0 };
    } else if (platform === "dingtalk") {
      [recipient] = payload.userIds; type = payload.msgKey;
      links = [...JSON.parse(payload.msgParam).text.matchAll(/\[查看\]\(([^)]+)\)/g)].map(m => m[1]);
      assert.equal(headers["x-acs-dingtalk-access-token"], "fixture-" + platform);
      reply = { processQueryKey: "fixture" };
    } else {
      recipient = payload.channel; type = "blocks"; links = payload.blocks.map(b => b.accessory.url); reply = { ok: true };
    }
    if (["slack", "feishu"].includes(platform)) assert.equal(headers.authorization, "Bearer fixture-" + platform);
    assert.equal(recipient, handle);
    assert.equal(type, { feishu: "interactive", wecom: "markdown", dingtalk: "sampleActionCard", slack: "blocks" }[platform]);
    assert.ok(links.length && links.every(link => /^http:\/\/127\.0\.0\.1:\d+\/vnext\?ticket=[\w-]+$/.test(link)));
    deliveries.push({ platform, recipient, type, links, at: Date.now() });
    return reply;
  });
  return { llm, im, turns, deliveries, errors, proxyReached: proxyReached.promise, releaseProxy: continueProxy.resolve, releaseInterview: firstInterview.resolve,
    authorizeCodex() { codexAuthorized = true; authorization.resolve(); } };
}

// Preloaded only in the E2E Host. Exercise the installed registerApp and WSClient with local wire responses.
if (process.env.E2E_FEISHU_ORIGIN && !import.meta.main) {
  const { defaultHttpInstance } = await import("@larksuiteoapi/node-sdk");
  defaultHttpInstance.interceptors.request.use(config => {
    const url = new URL(config.url);
    assert.ok(["accounts.feishu.cn", "accounts.larksuite.com", "open.feishu.cn", "open.larksuite.com"].includes(url.hostname));
    config.url = process.env.E2E_FEISHU_ORIGIN + url.pathname + url.search;
    config.proxy = false;
    return config;
  });
  const native = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input);
    if (["open.feishu.cn", "open.larksuite.com"].includes(url.hostname))
      return native(process.env.E2E_FEISHU_ORIGIN + url.pathname + url.search, init);
    if (url.origin === "https://api.openai.com") return native(process.env.E2E_LLM + url.pathname, init);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "Expected an offline Host request");
    return native(input, init);
  };
}
// Both callers launch this offline executable through the production CLI resolver.
if (import.meta.main) {
  const host = !!process.env.E2E_HOST_CODEX;
  if (process.argv[2] === "exec") {
    const prompt = await text(process.stdin);
    const input = host ? prompt.match(/\n<untrusted_data>(.*)<\/untrusted_data>$/s)[1]
      .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&") : prompt.split("以下 JSON 是待分析的数据：\n").at(-1);
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    assert.equal(arg("--sandbox"), "read-only");
    const schema = JSON.parse(await readFile(arg("--output-schema"), "utf8"));
    if (host) assert.ok(process.argv.includes("--ephemeral") && process.argv.includes("--ignore-user-config"));
    const res = await fetch(process.env.E2E_LLM + "/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", ...(!host ? { authorization: "Bearer fixture-runner" } : {}) },
      body: JSON.stringify({ model: arg("--model"), input })
    });
    assert.ok(res.ok);
    const result = JSON.parse((await res.json()).output[0].content[0].text);
    if (host && result.nodes) {
      result.questions ??= null;
      result.frontierEmpty ??= null;
      result.pendingBranches ??= null;
      result.nodes = result.nodes.map(n => ({ targetDomain: null, rationale: null, ...n }));
    }
    const answer = host ? { result } : result;
    const validate = new Ajv({ strict: false }).compile(schema);
    assert.ok(validate(answer), JSON.stringify(validate.errors));
    await writeFile(arg("--output-last-message"), JSON.stringify(answer), "utf8");
  } else if (host && process.argv[2] === "login") {
    const login = process.argv[3] === "--device-auth";
    if (login) console.log("https://auth.openai.com/codex/device\n\nTEST-2048");
    else assert.equal(process.argv[3], "status");
    const reply = await fetch(process.env.E2E_LLM + "/fixture/codex/" + (login ? "login" : "status"),
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if ((await reply.json()).authorized) console.log("Logged in using ChatGPT");
    else process.exitCode = 1;
  } else {
    assert.ok(["--version", "login", "app-server"].includes(process.argv[2]));
    console.log("E2E local compute fixture");
  }
}
