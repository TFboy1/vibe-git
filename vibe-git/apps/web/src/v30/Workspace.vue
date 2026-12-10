<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { modes, roles, statuses, useVNext } from "./store";
import GovernancePanel from "./GovernancePanel.vue";
import RunWorkbench from "./RunWorkbench.vue";
import KnowledgePanel from "./KnowledgePanel.vue";
import "./vnext.css";
const s = useVNext(),
  tab = ref<"runs" | "team" | "ledger" | "knowledge" | "governance">("runs"),
  setup = ref(false),
  createRun = ref(false);
const invite = new URLSearchParams(location.hash.slice(1)),
  joinSpace = ref(invite.get("space") ?? ""),
  joinToken = ref(invite.get("invite") ?? "");
const linkCredential=ref("");
const spaceName = ref(""),
  inviteLink = ref(""),
  displayName = ref(""),
  kind = ref<V.Member["kind"]>("stakeholder"),
  selectedRoles = ref<V.DomainRole[]>(["pm"]),
  modules = ref(""),
  mode = ref<V.DelegationMode>("tiered");
const provider = ref<NonNullable<V.ComputeBackendSpec["provider"]>>("openai"),
  model = ref(""),
  baseUrl = ref(""),
  apiKey = ref("");
const backend=ref<V.ComputeBackendSpec["kind"]>("api_key"), agent=ref("codex"), fallback=ref(false), token=ref("");
const reviewNotes=ref<Record<string,string>>({});
const draft = reactive({
  dependsOnRunIds: [] as string[],
  parentRunId: "",
  title: "",
  objective: "",
  participantMemberIds: [] as string[],
  tokenBudget: 100000,
  maxRounds: 3,
  timeBudgetMs: 300000
});
const profile = computed(() => ({
  displayName: displayName.value,
  kind: kind.value,
  roles: selectedRoles.value,
  ownedModuleIds: modules.value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean),
  defaultDelegationMode: mode.value
}));
watch(
  () => s.data?.member.id,
  () => {
    const m = s.data?.member;
    if (!m) return;
    displayName.value = m.displayName;
    kind.value = m.kind;
    selectedRoles.value = [...m.roles];
    modules.value = m.ownedModuleIds.join(", ");
    mode.value = m.defaultDelegationMode;
    provider.value = m.computeBackend.primary.provider ?? "openai";
    model.value = m.computeBackend.primary.model ?? "";
    baseUrl.value = m.computeBackend.primary.baseUrl ?? "";
    apiKey.value = "";
    backend.value=m.computeBackend.primary.kind;
    agent.value=m.computeBackend.primary.orcaAgentId??"codex";
    fallback.value=!!m.computeBackend.fallback;
    token.value="";
    draft.participantMemberIds = [m.id];
    draft.dependsOnRunIds = [];
    draft.parentRunId = "";
    inviteLink.value = "";
  }
);
onMounted(() =>
  s.act(async () => {
    await s.init();
    if (joinToken.value) setup.value = true;
  })
);
onBeforeUnmount(() => s.stop());
function link(id: string, token: string) {
  return location.origin + location.pathname + "#" + new URLSearchParams({ space: id, invite: token });
}
async function enroll() {
  const joining = !!joinToken.value;
  const r = await s.api<{ space: V.Space; invite?: string }>(
    joining ? "/spaces/" + encodeURIComponent(joinSpace.value) + "/join" : "/spaces",
    "POST",
    joining ? { invite: joinToken.value, profile: profile.value } : { name: spaceName.value, profile: profile.value }
  );
  setup.value = false;
  joinToken.value = "";
  history.replaceState(null, "", location.pathname);
  await s.init();
  await s.enter(r.space.id);
  if (r.invite) inviteLink.value = link(r.space.id, r.invite);
  tab.value = "team";
}
async function bind() {
  await s.api(s.base + "/me/credential", "PUT", {
    provider: provider.value,
    model: model.value,
    apiKey: apiKey.value,
    ...(provider.value === "openai_compatible" ? { baseUrl: baseUrl.value } : {})
  });
  apiKey.value = "";
}
async function start() {
  const run = await s.api<V.Run>(s.base + "/runs", "POST", {
    title: draft.title,
    objective: draft.objective,
    participantMemberIds: draft.participantMemberIds,
    dependsOnRunIds: draft.dependsOnRunIds,
    ...(draft.parentRunId ? { parentRunId: draft.parentRunId } : {}),
    negotiationConfig: { tokenBudget: draft.tokenBudget, maxRounds: draft.maxRounds, timeBudgetMs: draft.timeBudgetMs }
  });
  createRun.value = false;
  draft.title = "";
  draft.objective = "";
  await s.selectRun(run.id);
}
</script>
<template>
  <section class="vnext">
    <header class="vn-head">
      <div>
        <p class="vn-kicker">Vibe-Git / 对齐空间</p>
        <h1>{{ s.data?.space.name ?? "跨职能对齐" }}</h1>
      </div>
      <div class="vn-actions">
        <select
          v-if="s.spaces.length"
          :value="s.spaceId"
          aria-label="切换空间"
          @change="s.act(() => s.enter(($event.target as HTMLSelectElement).value))"
        >
          <option v-for="x in s.spaces" :value="x.id">{{ x.name }}</option>
        </select>
        <button @click="setup = !setup">创建或加入空间</button>
      </div>
    </header>
    <p v-if="s.error" role="alert" class="vn-error">{{ s.error }} <button @click="s.error = ''">关闭</button></p>
    <form v-if="s.pendingLink" class="vn-panel" @submit.prevent="s.act(async()=>{await s.unlockLink(linkCredential);linkCredential=''})">
      <h2>登录以处理私聊待办</h2><label>本人空间 API 凭证<input type="password" required autocomplete="off" v-model="linkCredential" /></label>
      <button :disabled="s.busy">打开待办</button>
    </form>
    <form v-else-if="setup || !s.data" class="vn-panel" @submit.prevent="s.act(enroll)">
      <h2>{{ joinToken ? "加入空间" : "创建空间" }}</h2>
      <label>空间名称<input v-model="spaceName" :required="!joinToken" /></label>
      <details :open="!!joinToken">
        <summary>通过邀请加入</summary>
        <label>空间 ID<input v-model="joinSpace" /></label
        ><label>邀请码<input v-model="joinToken" type="password" /></label>
      </details>
      <label>你的姓名<input v-model="displayName" required /></label
      ><label
        >节点类型<select v-model="kind">
          <option value="stakeholder">StakeholderNode · 业务成员</option>
          <option value="code">CodeNode · 研发成员</option>
        </select></label
      >
      <fieldset>
        <legend>领域角色</legend>
        <label v-for="r in roles" class="vn-check"
          ><input type="checkbox" :value="r" v-model="selectedRoles" />{{ r }}</label
        >
      </fieldset>
      <button class="primary" :disabled="s.busy || !selectedRoles.length">进入空间</button>
    </form>
    <template v-if="s.data && !setup">
      <nav class="vn-tabs">
        <button v-for="item in ['runs', 'team', 'knowledge', 'ledger', 'governance'] as const" :aria-pressed="tab === item" @click="tab = item">
          {{ { runs: "Run 看板", team: "成员与算力", knowledge: "知识与导出", ledger: "现行规范与 ADR", governance:"团队治理" }[item] }}</button><small
          >{{ s.live ? "实时连接" : "正在连接" }} · {{ s.data.member.displayName }}</small
        >
      </nav>
      <GovernancePanel v-if="tab === 'governance'" :key="s.spaceId" />
      <KnowledgePanel v-if="tab === 'knowledge'" :key="s.spaceId" />
      <template v-if="tab === 'team'">
        <div class="vn-grid">
          <section class="vn-panel">
            <h2>空间成员</h2>
            <article v-for="m in s.data.members" :key="m.id">
              <strong>{{ m.displayName }}</strong> · {{ m.roles.join(" / ")
              }}<small
                >{{ m.kind === "code" ? "CodeNode" : "StakeholderNode" }} · {{ m.defaultDelegationMode }} ·
                {{ m.computeBackend.primary.kind }}</small
              >
            </article>
            <button
              @click="
                s.act(async () => {
                  const r = await s.api<{ invite: string }>(s.base + '/invites', 'POST');
                  inviteLink = link(s.spaceId, r.invite);
                })
              "
            >
              生成成员邀请链接</button
            ><label v-if="inviteLink"
              >复制给受邀成员<input :value="inviteLink" readonly @focus="($event.target as HTMLInputElement).select()"
            /></label>
          </section>
          <form class="vn-panel" @submit.prevent="s.act(() => s.api(s.base + '/me', 'PATCH', profile))">
            <h2>我的资料</h2>
            <label>姓名<input required v-model="displayName" /></label
            ><label
              >节点<select v-model="kind">
                <option value="code">CodeNode</option>
                <option value="stakeholder">StakeholderNode</option>
              </select></label
            >
            <fieldset>
              <legend>角色</legend>
              <label v-for="r in roles" class="vn-check"
                ><input type="checkbox" v-model="selectedRoles" :value="r" />{{ r }}</label
              >
            </fieldset>
            <label>负责模块（逗号分隔）<input v-model="modules" /></label
            ><label
              >默认授权<select v-model="mode">
                <option v-for="m in modes">{{ m }}</option>
              </select></label
            ><button :disabled="s.busy">保存资料</button>
          </form>
          <section class="vn-panel">
            <h2>Runner 连接</h2>
            <form @submit.prevent="s.act(()=>s.api(s.base+'/me/backend','PUT',{kind:backend,fallback,...(backend==='orca_orchestration'?{orcaAgentId:agent}:{})}))">
              <label>主算力<select v-model="backend"><option v-for="k in ['api_key','codex_local','orca_orchestration']">{{ k }}</option></select></label>
              <label v-if="backend==='orca_orchestration'">Orca Agent ID<input required v-model="agent" /></label>
              <label v-if="backend!=='api_key'" class="vn-check"><input type="checkbox" v-model="fallback" />离线时自动使用我的 BYOK</label>
              <button :disabled="s.busy">保存调度设置</button>
            </form>
            <button @click="s.act(async()=>{token=(await s.api<{token:string}>(s.base+'/me/cli-token','POST',{})).token})">生成个人 CLI 凭证</button>
            <label v-if="token">VIBE_GIT_TOKEN<input type="password" readonly :value="token" @focus="($event.target as HTMLInputElement).select()" /></label>
            <small>VIBE_GIT_SPACE · {{ s.spaceId }}</small>
          </section>
          <form class="vn-panel" @submit.prevent="s.act(bind)">
            <h2>个人算力</h2>
            <label
              >供应商<select v-model="provider">
                <option v-for="p in ['openai', 'anthropic', 'google', 'openai_compatible']">{{ p }}</option>
              </select></label
            ><label>模型<input required v-model="model" placeholder="模型 ID" /></label
            ><label v-if="provider === 'openai_compatible'"
              >API 基址<input required type="url" v-model="baseUrl" /></label
            ><label
              >个人 API Key<input
                required
                type="password"
                autocomplete="new-password"
                v-model="apiKey"
                :placeholder="
                  s.data.member.computeBackend.primary.credentialVaultRef ? '••••••••' : '输入密钥'
                " /></label
            ><button :disabled="s.busy">绑定密钥</button>
          </form>
        </div></template
      >
      <template v-if="tab === 'runs'"
        ><div class="vn-head">
          <h2>并行 Run</h2>
          <button @click="createRun = !createRun">{{ createRun ? "收起" : "创建 Run" }}</button>
        </div>
        <form v-for="r in s.data.ownershipReviews" class="vn-panel" @submit.prevent="s.act(()=>s.api(s.base+'/runs/'+encodeURIComponent(r.runId)+'/tasks/'+encodeURIComponent(r.taskId)+'/approve-ownership','POST',{headSha:r.headSha,note:reviewNotes[r.runId+r.taskId]}))">
          <h3>待本人确认的路径 · {{ r.title }}</h3><code>{{ r.headSha }}</code><p>{{ r.paths.join('、') }}</p>
          <label>核对提交后的确认说明<input required v-model="reviewNotes[r.runId+r.taskId]"/></label><button>确认这些路径</button>
        </form>
        <form v-if="createRun" class="vn-panel" @submit.prevent="s.act(start)">
          <label>标题<input required v-model="draft.title" /></label
          ><label>目标<textarea required v-model="draft.objective" /></label>
          <fieldset>
            <legend>参与者</legend>
            <label class="vn-check" v-for="m in s.data.members"
              ><input
                type="checkbox"
                :value="m.id"
                v-model="draft.participantMemberIds"
                :disabled="m.id === s.data.member.id"
              />{{ m.displayName }}</label
            >
          </fieldset>
          <div class="vn-row">
            <label>Token 硬上限<input type="number" min="1" required v-model.number="draft.tokenBudget" /></label
            ><label>最多轮数<input type="number" min="1" max="3" required v-model.number="draft.maxRounds" /></label
            ><label>时间预算（毫秒）<input type="number" min="1" required v-model.number="draft.timeBudgetMs" /></label>
          </div>
          <details v-if="s.data.runs.length">
            <summary>关联已有 Run</summary>
            <label
              >父 Run<select v-model="draft.parentRunId">
                <option value="">无</option>
                <option v-for="r in s.data.runs" :value="r.id">{{ r.title }}</option>
              </select></label
            >
            <fieldset>
              <legend>须先完成的上游 Run</legend>
              <label class="vn-check" v-for="r in s.data.runs"
                ><input type="checkbox" v-model="draft.dependsOnRunIds" :value="r.id" />{{ r.title }}</label
              >
            </fieldset>
          </details>
          <button :disabled="s.busy">创建</button>
        </form>
        <div class="vn-board">
          <button
            v-for="r in s.data.runs"
            :key="r.id"
            :aria-pressed="r.id === s.runId"
            :disabled="!r.participantMemberIds.includes(s.data.member.id)"
            @click="s.act(() => s.selectRun(r.id))"
          >
            <small>{{ statuses[r.status] }} · {{ r.participantMemberIds.length }} 位成员</small
            ><strong>{{ r.title }}</strong
            ><span>{{ r.objective }}</span>
          </button>
        </div>
        <p v-if="!s.data.runs.length" class="vn-muted">创建第一个 Run，邀请成员澄清本轮边界。</p>
        <section v-if="s.linkedDelivery?.runId===s.runId && s.linkedDelivery" :id="'vn-delivery-'+s.linkedDelivery.id" class="vn-panel">
          <h2>本次私聊待办</h2>
          <button v-for="item in s.linkedDelivery.items" @click="s.focusTarget(({HUMAN_ASK_REQUIRED:'ask',DECISION_CARD_ASSIGNED:'decision',SIGNOFF_READY:'signoff',LOCAL_RUNNER_OFFLINE:'runner'})[item.kind],item.targetId)">{{item.summary}}</button>
        </section>
        <RunWorkbench v-if="s.detail" :key="s.runId"
      /></template>
      <template v-if="tab === 'ledger'"
        ><div class="vn-grid">
          <section class="vn-panel">
            <h2>现行条款</h2>
            <article v-for="c in s.data.clauses.filter((c) => c.status === 'ACTIVE')" :key="c.clauseId">
              <small>{{ c.moduleId }} · r{{ c.revision }} · {{ c.clauseId }}</small>
              <p class="vn-verbatim">{{ c.canonicalText }}</p>
              <a v-for="id in c.historyDecisionIds" :href="'#' + id">{{ id }} </a>
            </article>
            <p v-if="!s.data.clauses.length">首个 Run 冻结后生成。</p>
          </section>
          <section class="vn-panel">
            <h2>ADR 决议账本</h2>
            <article v-for="a in [...s.data.ledger].reverse()" :id="a.id" :key="a.id">
              <strong>{{ a.id }} · {{ a.title }}</strong>
              <p class="vn-verbatim">{{ a.decision }}</p>
              <small>{{ a.rationale }} · {{ a.decidedByMemberIds.map(s.name).join("、") }}</small>
              <details>
                <summary>理由与溯源</summary>
                <p>{{ a.context }}</p>
                <p v-for="r in a.rejectedAlternatives">舍弃 {{ r.option }} · {{ r.reason }}</p>
                <p>{{ a.revisitCondition }}</p>
                <code>{{ a.evidenceAnchors }}</code>
              </details>
            </article>
          </section>
        </div></template
      >
    </template>
  </section>
</template>
