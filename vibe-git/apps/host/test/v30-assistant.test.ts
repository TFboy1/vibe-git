import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { v30 as V } from "@vibe-git/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const profile = {displayName:"林远",roles:["pm"],ownedModuleIds:[],kind:"stakeholder",defaultDelegationMode:"tiered"};
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vg-asst-")), dbPath = join(dir, "vibe.db");
  cleanup.push(() => rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  let output: object = { tool:"show_help" };
  const model = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    expect(request.messages[0].content).toContain("空间设置助手");
    expect(request.messages.at(-1).content).toContain("currentMemberId");
    return Response.json({choices:[{message:{content:JSON.stringify(output)}}],usage:{prompt_tokens:8,completion_tokens:4}});
  });
  const app = await buildApp({dataDir:dir,dbPath,backupDatabase:false,v30Transport:model});
  cleanup.push(() => app.close());
  const db = new DatabaseSync(dbPath);
  cleanup.push(() => db.close());
  const made = await app.inject({method:"POST",url:"/api/v30/spaces",payload:{name:"产品团队",profile}});
  const {space,member,invite} = made.json(), base = "/api/v30/spaces/"+space.id;
  const cookie = String(made.headers["set-cookie"]).split(";")[0]!;
  const joined = await app.inject({method:"POST",url:base+"/join",payload:{invite,profile:{...profile,displayName:"周宁"}}});
  const peer = joined.json().member, other = String(joined.headers["set-cookie"]).split(";")[0]!;
  async function call(path: string, method: "GET"|"POST"|"PUT"|"DELETE" = "GET", payload?: object, who=cookie, status=200) {
    const response = await app.inject({method,url:base+path,headers:{cookie:who},...(payload ? {payload} : {})});
    expect(response.statusCode,response.body).toBe(status);
    return response.json();
  }
  const ask = (message: string, who=cookie, status=200) => call("/assistant","POST",{message},who,status);
  async function act(message: string, action: object, who=cookie, status=200) { output=action; return ask(message,who,status); }
  const bind = (who=cookie, apiKey="fixture-personal") => call("/me/credential","PUT",{provider:"openai",model:"fixture",apiKey},who);
  const confirm = (pendingId: string, approve=true, who=cookie, status=200) => call("/assistant/confirm","POST",{pendingId,approve},who,status);
  return {dir,db,app,call,ask,act,bind,confirm,space,member,peer,cookie,other,base,model};
}

describe("空间设置助手", () => {
  it("无模型时即刻返回设置指南、当前快照及邀请链接；通过成员提交回执统计实时进度", async () => {
    const f=await setup();
    for (const text of ["/help","/帮助","有哪些设置","你能帮我做什么？"]) {
      const help=await f.ask(text);
      expect(help.sections.map((s:{title:string})=>s.title)).toEqual(["议题管理","成员与邀请","我的角色与 AI","代码仓与 PRD","飞书机器人与协商群","规范导出","权限与通知"]);
      for (const section of help.sections) {
        expect(section.description.length).toBeGreaterThan(6);
        for (const example of [section.example, ...section.more]) expect(V.isSettingsMessage(example),example).toBe(true);
      }
      expect(help.text).toContain("产品团队 · 2 位成员");
    }
    expect((await f.ask("/进度")).text).toContain("没有进行中");
    const invitation=await f.ask("/invite");
    expect(new URLSearchParams(new URL(invitation.inviteUrl).hash.slice(1)).get("space")).toBe(f.space.id);
    expect(invitation.text).not.toContain("invite=");
    const run=await f.call("/runs","POST",{title:"移动端验收",objective:"对齐边界",participantMemberIds:[f.peer.id],negotiationConfig:{tokenBudget:100}});
    const draft: typeof V.GrillDraft.static={nodes:[{id:"n",parentId:null,tier:"HARD",domain:"pm",statement:"保留旧版",moduleId:"mobile",clauseId:"c1",supportingAnchors:[]}],delegationMode:"tiered",attachedDocIds:[]};
    const digest=createHash("sha256").update(V.grillSubmissionBytes(run.id,f.peer.id,draft)).digest("hex");
    await f.call("/runs/"+run.id+"/grill/submit","POST",{confirmed:true,submissionId:"grill-"+digest,sha256:digest,preview:draft},f.other);
    expect((await f.ask("/status")).text).toMatch(/已提交 1 \/ 2，待提交 林远[\s\S]*已提交成员：周宁[\s\S]*待决策 0/);
    expect((await f.call("/events")).at(-1).notice.text).toContain("周宁 刚刚提交了想法");
    expect(f.model).not.toHaveBeenCalled();
  });

  it("使用发言者自己的算力更改资料、镜像、导出、邀请和治理；以同一权限策略检查工具", async () => {
    const f=await setup();
    await f.bind(); await f.bind(f.other,"peer-private");
    await f.act("把我的角色改为后端，遇到分歧先问我",{tool:"update_my_profile",roles:["backend"],defaultDelegationMode:"strict"},f.other);
    expect((await f.call("","GET",undefined,f.other)).member).toMatchObject({roles:["backend"],defaultDelegationMode:"strict"});
    expect(new Headers(f.model.mock.calls[0]![1]?.headers).get("authorization")).toBe("Bearer peer-private");
    const remote=join(f.dir,"git-remotes","api");
    mkdirSync(remote,{recursive:true}); writeFileSync(join(remote,"README.md"),"# 测试仓库\n","utf8");
    const git=(...args:string[])=>execFileSync("git",args,{cwd:remote,windowsHide:true,stdio:"ignore"});
    git("init","-b","main"); git("add","."); git("-c","user.name=Tests","-c","user.email=test@localhost","commit","-m","初始规范");
    expect((await f.act("添加仓库 api",{tool:"add_repo_mirror",repoId:"api",remote})).text).toContain("api");
    expect((await f.act("同步所有仓库",{tool:"sync_repo_mirrors"})).text).toContain("已同步 api");
    const destination=join(f.dir,"git-remotes","exports.git");
    git("init","--bare",destination);
    await f.act("配置规范导出",{tool:"configure_git_export",remote:destination,branch:"spec",autoExport:true});
    expect((await f.act("立即导出规范",{tool:"trigger_git_export"})).text).toContain("spec");
    expect(execFileSync("git",["--git-dir",destination,"rev-parse","refs/heads/spec"],{encoding:"utf8",windowsHide:true}).trim()).toMatch(/^[a-f0-9]{40}$/);
    expect((await f.act("给队友发邀请",{tool:"create_invite_link"})).inviteUrl).toContain("#space=");
    expect((await f.act("查看用量",{tool:"get_governance_summary"})).text).toContain("Token");
    const usage=f.db.prepare("SELECT memberId,runId FROM v30_usage WHERE role='space_assistant'").all();
    expect(usage.map(x=>x.memberId)).toContain(f.peer.id);
    expect(usage.every(x=>x.runId==="space:"+f.space.id)).toBe(true);
    const removal=()=>f.act("删除 api 镜像",{tool:"delete_repo_mirror",repoId:"api"});
    const cancel=(await removal()).pendingAction.pendingId;
    await f.confirm(cancel,false);
    expect((await f.call("/mirrors")).length).toBe(1);
    await f.call("/assistant","POST",{message:"确认执行",confirmToken:(await removal()).pendingAction.pendingId});
    expect(await f.call("/mirrors")).toHaveLength(0);
    await f.act("开启 RBAC",{tool:"configure_rbac",rbacEnabled:true});
    await f.act("将周宁设为只读",{tool:"configure_rbac",memberId:f.peer.id,role:"viewer"});
    await f.ask("/invite",f.other,403);
    expect((await f.ask("/help",f.other)).sections).toHaveLength(7);
    await f.act("同步仓库",{tool:"sync_repo_mirrors"},f.other,403);
    await f.act("移出林远",{tool:"remove_member",memberId:f.member.id},f.other,403);
    await f.act("关闭权限控制",{tool:"configure_rbac",rbacEnabled:false},f.other,403);
    expect((await f.ask("apiKey: sk-do-not-repeat")).text).not.toContain("sk-do-not-repeat");
    expect(V.isSettingsMessage("apiKey: sk-do-not-repeat")).toBe(true);
    expect(V.isSettingsMessage("删除成员时必须保留历史订单")).toBe(false);
  });

  it("确认时再次复核权限，只接受协议内工具，敏感字段通过独立表单提交", async () => {
    const f=await setup();
    expect((await f.ask("配置我的 AI")).form).toBe("ai");
    const saved=await f.call("/assistant/settings","POST",{form:"ai",fields:{provider:"openai",model:"fixture",apiKey:"fixture-admin-key"}});
    expect(JSON.stringify(saved)).not.toContain("fixture-admin-key");
    await f.bind(f.other);
    const pending=(await f.act("把周宁移出空间",{tool:"remove_member",memberId:f.peer.id})).pendingAction;
    await f.act("开启权限控制",{tool:"configure_rbac",rbacEnabled:true});
    await f.act("将周宁设为管理员",{tool:"configure_rbac",memberId:f.peer.id,role:"space_admin"});
    await f.act("将林远设为成员",{tool:"configure_rbac",memberId:f.member.id,role:"member"},f.other);
    await f.confirm(pending.pendingId,true,f.cookie,403);
    expect((await f.call("")).members).toHaveLength(2);
    await f.act("查看设置",{tool:"invalid_tool"},f.other,409);
    await f.act("查看设置",{tool:"get_team_progress",extra:"unexpected"},f.other,409);
    expect((await f.act("说明凭证设置",{tool:"answer",text:"Bearer fixture-secret"},f.other)).text).not.toContain("fixture-secret");
  });

  it("移除需本人一次性确认，检查到期时间与最后一位管理员，撤销 cookie、CLI 和飞书身份并保留署名",async()=>{
    const f=await setup(); await f.bind(); await f.bind(f.other,"peer-personal");
    const {token}=await f.call("/me/cli-token","POST",undefined,f.other);
    const seedBinding=()=>f.db.prepare("INSERT INTO v30_feishu_bindings(spaceId,appId,openId,memberId) VALUES(?,?,?,?)").run(f.space.id,"cli_test","ou_peer",f.peer.id);
    seedBinding();
    await f.act("解绑周宁的飞书",{tool:"unbind_member_feishu",memberId:f.peer.id});
    expect(f.db.prepare("SELECT 1 FROM v30_feishu_bindings").get()).toBeUndefined();
    seedBinding();
    await f.act("开启权限控制",{tool:"configure_rbac",rbacEnabled:true});
    await f.call("/members/"+f.member.id,"DELETE",undefined,f.cookie,409);
    await f.call("/members/"+f.peer.id+"/feishu","DELETE",undefined,f.other,403);
    await f.act("移出林远",{tool:"remove_member",memberId:f.member.id},f.cookie,409);
    const request=()=>f.act("把周宁移出空间",{tool:"remove_member",memberId:f.peer.id});
    const expired=(await request()).pendingAction.pendingId;
    f.db.prepare("UPDATE v30_assistant_pending SET expiresAt=0 WHERE id=?").run(expired);
    await f.confirm(expired,true,f.cookie,403);
    const pending=(await request()).pendingAction;
    await f.confirm(pending.pendingId,true,f.other,403);
    expect((await f.call("")).members).toHaveLength(2);
    await f.confirm(pending.pendingId);
    await f.confirm(pending.pendingId,true,f.cookie,403);
    await f.call("","GET",undefined,f.other,403);
    expect((await f.app.inject({url:f.base,headers:{authorization:"Bearer "+token}})).statusCode).toBe(403);
    const state=await f.call("");
    expect(state.members).toHaveLength(1); expect(state.formerMemberNames[f.peer.id]).toBe("周宁");
    expect(f.db.prepare("SELECT 1 FROM v30_feishu_bindings").get()).toBeUndefined();
    expect(f.db.prepare("SELECT 1 FROM v30_vault WHERE memberId=?").get(f.peer.id)).toBeUndefined();
    expect((await f.app.inject({method:"POST",url:f.base+"/runs",headers:{cookie:f.cookie},payload:{title:"新议题",objective:"验收",participantMemberIds:[f.peer.id],negotiationConfig:{tokenBudget:10}}})).statusCode).toBeGreaterThanOrEqual(400);
  });
});
