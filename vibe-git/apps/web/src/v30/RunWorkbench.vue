<script setup lang="ts">
import { computed, ref, watch, nextTick, onBeforeUnmount } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import Icon from "../components/Icon.vue";
import { useVNext } from "./store";
import MarkdownView from "./MarkdownView.vue";
import { statuses, tiers, tierHelp, roles, modes, phases, messages, stops, cardNeedsMe, shortSha } from "./labels";
import DecisionPanel from "./DecisionPanel.vue";
import ExecutionPanel from "./ExecutionPanel.vue";
import SpecPanel from "./SpecPanel.vue";
import EvidenceLink from "./EvidenceLink.vue";
import ChatComposer from "./ChatComposer.vue";
import RunMenu from "./RunMenu.vue";
import AssistantPanel from "./AssistantPanel.vue";
defineProps<{ connected: boolean }>();
const s = useVNext(),
  d = computed(() => s.detail!),
  me = computed(() => s.data!.member),
  run = computed(() => d.value.run);
const mine = computed(() => d.value.trees.find((t) => t.ownerMemberId === me.value.id));
const last = computed(() => d.value.context.exchanges.at(-1));
const hasSuggestions = computed(() => !!last.value?.questions?.length && !last.value.frontierEmpty);
const signing = computed(() => run.value.status === "AWAITING_SIGNOFF");
const progress = computed(() => (signing.value ? d.value.spec?.requiredMemberIds ?? [] : run.value.participantMemberIds)
  .map(id => ({ id, done: signing.value ? !!d.value.spec?.signoffs.some(x => x.memberId === id) : d.value.trees.some(t => t.ownerMemberId === id) })));
const submitted = computed(() => progress.value.filter(p => p.done).length);
const allReady = computed(() => submitted.value === progress.value.length);
const expandedMember = ref(""), overviewOpen = ref(false);
const expandedTree = computed(() => d.value.trees.find(t => t.ownerMemberId === expandedMember.value));
const defaultMode = me.value.defaultDelegationMode;
const mode = ref<V.DelegationMode>(defaultMode),
  quick = ref<"fast" | "full">("fast");
const nodes = ref<V.BoundaryNode[]>([]),
  answerId = ref(""),
  invalidAnchors = ref(new Map<V.BoundaryNode, string>());
const original = ref("[]"), draftRevision = ref<string>();
const previousDraft = ref("");
const edited = computed(() => !!invalidAnchors.value.size || JSON.stringify(nodes.value) !== original.value);
const outdated = computed(() => draftRevision.value !== d.value.draftRevision);
const drafts = s.drafts, draftKey = "boundaries:" + run.value.id;
const nodeKeys = new WeakMap<V.BoundaryNode, symbol>();
const rawAnchors = new WeakMap<V.BoundaryNode, string>();
function nodeKey(n: V.BoundaryNode) {
  if (!nodeKeys.has(n)) nodeKeys.set(n, Symbol());
  return nodeKeys.get(n)!;
}
const steps = ["各自梳理边界", "AI 自动协商", "拍板与签收", "交付与验收"];
const step = computed(
  () =>
    ({
      GRILLING: 0,
      NEGOTIATING: 1,
      AWAITING_DECISIONS: 2,
      AWAITING_SIGNOFF: 2,
      OVERLAP_BLOCKED: 2,
      FROZEN_EXECUTING: 3,
      COMPLETED: 3,
      ABORTED: 3
    })[run.value.status]
);
const cards = computed(() =>
  [...d.value.cards].sort((a, b) => Number(cardNeedsMe(b, me.value.id)) - Number(cardNeedsMe(a, me.value.id)))
);
const asks = computed(() =>
  run.value.status === "NEGOTIATING"
    ? d.value.messages.filter(
        (m) =>
          m.kind === "ASK_HUMAN" &&
          m.toActors.some((a) => a.memberId === me.value.id) &&
          !d.value.messages.some((r) => r.inReplyToId === m.id)
      )
    : []
);
const facts = computed(() => [
  ...new Map(
    [
      ...d.value.trees.flatMap((t) => t.nodes.flatMap((n) => n.supportingAnchors)),
      ...d.value.messages.flatMap((m) => m.anchors),
      ...d.value.cards.flatMap((c) => c.evidenceAnchors),
      ...(d.value.spec?.concessions.flatMap(c => c.evidence) ?? [])
    ]
      .filter((a) => a.kind !== "grill")
      .map((a) => [JSON.stringify(a, Object.keys(a).sort()), a])
  ).values()
]);
function loadDraft() {
  original.value = JSON.stringify(last.value?.nodes ?? []);
  nodes.value = JSON.parse(original.value);
  draftRevision.value = d.value.draftRevision;
  invalidAnchors.value.clear();
}
function saveDraft() {
  return JSON.stringify({
    nodes: nodes.value, original: original.value, revision: draftRevision.value, mode: mode.value, quick: quick.value,
    invalid: nodes.value.map(n => invalidAnchors.value.get(n))
  });
}
function restoreDraft(snapshot: string) {
  const saved = JSON.parse(snapshot);
  previousDraft.value = "";
  invalidAnchors.value.clear();
  nodes.value = saved.nodes;
  original.value = saved.original;
  draftRevision.value = saved.revision;
  mode.value = saved.mode;
  quick.value = saved.quick;
  nodes.value.forEach((node, i) => {
    if (saved.invalid[i] != null) invalidAnchors.value.set(node, saved.invalid[i]);
  });
}
// Keep manual edits when navigating between topics in the same signed-in workspace.
if (drafts[draftKey] && !mine.value && run.value.status === "GRILLING") restoreDraft(drafts[draftKey]);
delete drafts[draftKey];
onBeforeUnmount(() => {
  if (edited.value || mode.value !== defaultMode || quick.value !== "fast") drafts[draftKey] = saveDraft();
});
watch(
  [() => d.value.context.exchanges.length, () => d.value.draftRevision],
  () => { if (!edited.value) loadDraft(); },
  { immediate: true }
);
watch(
  asks,
  (list) => {
    if (!list.some((m) => m.id === answerId.value)) answerId.value = list[0]?.id ?? "";
  },
  { immediate: true }
);
const freshNode = ref("");
async function add() {
  const id = crypto.randomUUID?.() ?? "n-" + Date.now() + "-" + nodes.value.length;
  freshNode.value = id;
  nodes.value.push({
    id,
    parentId: null,
    clauseId: "C-" + id,
    moduleId: me.value.ownedModuleIds[0] || nodes.value[0]?.moduleId || "general",
    domain: me.value.roles[0]!,
    tier: "FLEXIBLE",
    statement: "",
    supportingAnchors: []
  });
  await nextTick();
  stream.value?.querySelector<HTMLTextAreaElement>(".vn-boundary:last-of-type textarea")?.focus();
}
function rename(n: V.BoundaryNode, e: Event) {
  const input = e.target as HTMLInputElement, id = input.value.trim();
  if (!id || nodes.value.some(other => other !== n && other.id === id)) {
    input.value = n.id;
    s.error = "节点 ID 不能为空或重复，已保留原 ID。";
    return;
  }
  for (const child of nodes.value) if (child.parentId === n.id) child.parentId = id;
  if (freshNode.value === n.id) freshNode.value = id;
  n.id = id;
}
function remove(n: V.BoundaryNode, index: number) {
  for (const child of nodes.value) if (child.parentId === n.id) child.parentId = n.parentId;
  nodes.value.splice(index, 1);
  invalidAnchors.value.delete(n);
}
function possibleParents(node: V.BoundaryNode) {
  const branch = new Set([node.id]);
  for (const id of branch) for (const n of nodes.value) if (n.parentId === id) branch.add(n.id);
  return nodes.value.filter(n => !branch.has(n.id));
}
function issue(n: V.BoundaryNode) {
  if (!n.statement.trim()) return "请在「微调明细」填写要求内容。";
  if (!n.clauseId.trim() || !n.moduleId.trim()) return "请补全高级标识中的条款 ID 和所属模块。";
  if (n.tier === "OPEN_Q" && !n.targetDomain) return "请选择回答问题的角色。";
  if (n.tier !== "OPEN_Q" && !me.value.roles.includes(n.domain)) return "超出你的角色范围，请选「待回答」或更改所属领域。";
  if (n.parentId && !possibleParents(n).some(o => o.id === n.parentId)) return "父节点缺失或形成循环，请在高级标识中重新选择。";
  if (invalidAnchors.value.has(n)) return "请检查高级标识中的事实锚点，格式应为有效的引用数组。";
}
const canFreeze = computed(() => !s.busy && !s.readOnly && !outdated.value && !!nodes.value.length && !nodes.value.some(issue));
function freezeDraft() {
  if (!canFreeze.value) return;
  return s.act(() => s.api(s.runBase + "/grill/freeze", "POST", {
    nodes: nodes.value, delegationMode: mode.value, revision: draftRevision.value
  }));
}
function anchors(n: V.BoundaryNode, e: Event) {
  const raw = (e.target as HTMLTextAreaElement).value;
  rawAnchors.set(n, raw);
  try {
    const value = JSON.parse(raw);
    if (!V.conforms(V.BoundaryNode.properties.supportingAnchors, value)) throw Error();
    n.supportingAnchors = value;
    invalidAnchors.value.delete(n);
  } catch {
    invalidAnchors.value.set(n, raw);
  }
}
function negotiate() {
  return s.act(() => s.api(s.runBase + "/negotiate", "POST"), { stream: true });
}
function send(text: string) {
  return s.chatTurn("run", text, () => asks.value.length
    ? s.api(s.runBase + "/reply", "POST", { askId: answerId.value, answer: text })
    : s.grill(text, quick.value));
}
const stream = ref<HTMLElement>();
watch(
  () => run.value.status,
  async () => {
    expandedMember.value = "";
    await nextTick();
    stream.value?.scrollTo({ top: 0 });
  }
);
watch(
  () => d.value.context.exchanges.length,
  async (next, prev) => {
    if (prev !== undefined && next > prev) {
      await nextTick();
      const answers = stream.value?.querySelectorAll(".vn-interview-reply");
      if (answers?.length) answers[answers.length - 1]?.scrollIntoView({ block: "start" });
    }
  }
);
</script>
<template>
  <div class="vn-run">
    <header class="vn-topic-head" :class="{ 'is-expanded': overviewOpen }">
      <div class="vn-eyebrow"><i class="vn-dot" :class="run.status.toLowerCase()"></i><span>{{ statuses[run.status] }}</span>
        <button class="vn-overview-toggle" :aria-expanded="overviewOpen" :aria-description="statuses[run.status]" @click="overviewOpen = !overviewOpen">
          {{ overviewOpen ? "收起详情" : "议题详情" }}
          <span v-if="!overviewOpen && (run.status === 'GRILLING' || signing)">{{ submitted }} / {{ progress.length }}</span>
        </button>
      </div>
      <div class="vn-head"><h2 :title="run.title">{{ run.title }}</h2><RunMenu :run="run" :trees="d.trees" /></div>
      <a v-if="s.detail?.feishuThread" class="vn-connected" target="_blank" rel="noopener noreferrer"
        :href="'https://applink.feishu.cn/client/chat/open?openChatId='+encodeURIComponent(s.detail.feishuThread.chatId)+'&messageId='+encodeURIComponent(s.detail.feishuThread.rootMessageId)">飞书话题同步中 ↗</a>
      <p v-if="run.objective !== run.title">{{ run.objective }}</p>
      <p v-if="run.abortReason">取消原因：{{ run.abortReason }}</p>
      <ol v-if="run.status !== 'ABORTED'" class="vn-steps" aria-label="议题进度">
        <li
          v-for="(title, i) in steps"
          :key="title"
          :class="{ current: i === step && run.status !== 'COMPLETED', done: i < step || run.status === 'COMPLETED' }"
          :aria-current="i === step && run.status !== 'COMPLETED' ? 'step' : undefined"
        >
          <b><Icon v-if="i < step || run.status === 'COMPLETED'" name="check" :size="13" /><template v-else>{{ i + 1 }}</template></b
          >{{ title }}
        </li>
      </ol>
      <section v-if="run.status === 'GRILLING' || signing" class="vn-progress" :aria-label="signing ? '团队签收进度' : '团队提交进度'">
        <div class="vn-progress-label"><strong>{{ signing ? "团队签收进度" : "团队提交进度" }}</strong>
          <span :key="submitted" role="status" aria-atomic="true">{{ signing ? "已签收" : "已提交" }} {{ submitted }} / {{ progress.length }}</span></div>
        <div class="vn-progress-track" role="progressbar" :aria-label="signing ? '已签收人数' : '已提交人数'" :aria-valuenow="submitted" :aria-valuemax="progress.length">
          <div class="vn-progress-fill" :style="{ transform: 'scaleX(' + (progress.length ? submitted / progress.length : 0) + ')' }"></div>
        </div>
        <div class="vn-progress-people">
          <template v-for="p in progress" :key="p.id">
            <button v-if="p.done" :aria-expanded="expandedMember === p.id" aria-description="查看确认边界" @click="expandedMember = expandedMember === p.id ? '' : p.id">
              <Icon name="check" :size="12" /><span>{{ s.name(p.id) }}<span class="vn-member-state">（{{ signing ? "已签收" : "已提交" }}）</span></span>
            </button>
            <span v-else><i class="vn-dot awaiting_decisions" aria-hidden="true"></i><span>{{ s.name(p.id) }}<span class="vn-member-state">（{{ signing ? "待签收" : "未提交" }}）</span></span></span>
          </template>
        </div>
        <div v-if="expandedMember && expandedTree" :key="expandedMember" class="vn-progress-summary vn-view-enter"><strong>{{ s.name(expandedMember) }}的确认边界</strong>
          <p v-for="n in expandedTree.nodes" :key="n.id">{{ tiers[n.tier] }} · {{ n.statement }}</p></div>
      </section>
    </header>
    <AssistantPanel v-if="s.assistantOpen" key="assistant" class="vn-view-enter" />
    <div v-show="!s.assistantOpen" class="vn-scroll vn-view-enter" ref="stream">
      <div class="vn-thread">
        <template v-if="run.status === 'GRILLING'">
          <p v-if="s.readOnly" class="vn-muted">你正在以只读身份查看这个议题。</p>
          <div v-else class="vn-bubble agent">
            <small>协作助手</small
            >{{
              mine
                ? "你的想法已确认。等大家都准备好后，发起人就可以开始对齐。"
                : "说说你希望达到什么效果，以及哪些要求必须满足。我会帮你整理。"
            }}
          </div>
          <template v-if="!mine && !s.readOnly">
            <p v-if="s.sharedCompute" class="vn-compute-hint">本轮可使用队长共享 AI 算力</p>
            <template v-for="(x, i) in d.context.exchanges" :key="i"
              ><div class="vn-bubble user">
                <small>{{ me.displayName }}</small
                >{{ x.input }}
              </div>
              <div class="vn-bubble agent vn-interview-reply" :class="{ 'vn-frontier-round': x.questions?.length }">
                <small>协作助手 · 第 {{ i + 1 }} 轮</small>
                <template v-if="x.questions?.length">
                  <section v-for="q in x.questions" :key="q.id" class="vn-frontier-question">
                    <h3><span class="vn-question-id">{{ q.id }}</span> · {{ q.title }}</h3>
                    <p>{{ q.body }}</p>
                    <div v-if="q.options?.length" class="vn-tags" :aria-label="q.id + ' 可选答案'" role="group">
                      <template v-for="option in q.options" :key="option">
                        <button v-if="x === last && !x.frontierEmpty" type="button" :disabled="s.busy || !connected" :class="{ 'vn-recommended-option': option === q.recommendedAnswer }"
                          @click="s.act(() => send(q.id + '（' + q.title + '）= ' + option))">{{ option }}</button>
                        <span v-else>{{ option }}</span>
                      </template>
                    </div>
                    <p class="vn-recommendation"><Icon name="arrow" :size="13" /> 推荐：{{ q.recommendedAnswer }}</p>
                  </section>
                </template>
                <template v-else>{{ x.question }}</template>
                <p v-if="x.pendingBranches?.length" class="vn-pending-branches">待展开分支：<span v-for="branch in x.pendingBranches" :key="branch">{{ branch }}</span></p>
              </div>
            </template>
            <button v-if="hasSuggestions" type="button" class="primary vn-accept-round" :disabled="s.busy || !connected"
              @click="s.act(() => send(last!.acceptanceText ?? '按本轮推荐继续，请展开下一轮前沿问题。'))">
              全部接受推荐，进入下一轮 →
            </button>
            <form
              v-if="d.context.exchanges.length"
              class="vn-panel vn-boundaries"
              @submit.prevent="freezeDraft"
            >
              <header class="vn-head">
                <h3>我帮你整理了 {{ nodes.length }} 条想法</h3>
                <button :class="{ 'primary vn-frontier-confirm': !hasSuggestions }"
                  :disabled="!canFreeze">
                  {{ last?.frontierEmpty ? "设计树已厘清 · 确认我的想法" : hasSuggestions ? "提前确认我的想法" : "确认我的想法" }}
                </button>
              </header>
              <div v-if="outdated" class="vn-note">
                <p role="alert">访谈已更新，下方保留了你编辑的旧稿。请核对新版后再确认。</p>
                <details>
                  <summary>预览最新内容</summary>
                  <p v-for="n in last?.nodes" :key="n.id">{{ tiers[n.tier] }} · {{ n.statement }}</p>
                </details>
                <button type="button" :disabled="s.busy" @click="previousDraft = saveDraft(); loadDraft()">载入最新内容</button>
              </div>
              <p v-else-if="previousDraft && !edited" class="vn-note" role="status">
                已载入最新内容。<button type="button" :disabled="s.busy" @click="restoreDraft(previousDraft)">撤销载入</button>
              </p>
              <p v-else-if="!nodes.length" class="vn-empty-hint">至少需要一条想法。<button type="button" @click="add">补充想法</button></p>
              <div v-for="(n, i) in nodes" :key="nodeKey(n)" class="vn-boundary" :inert="s.busy">
                <p class="vn-boundary-text">{{ n.statement || "补充一条想法" }}</p>
                <p v-if="issue(n)" class="vn-field-error" role="status">{{ issue(n) }}</p>
                <div class="vn-tags" role="group" aria-label="重要程度">
                  <button
                    v-for="(name, t) in tiers"
                    type="button"
                    :aria-pressed="n.tier === t"
                    :title="tierHelp[t]"
                    @click="n.tier = t; if (t !== 'OPEN_Q') delete n.targetDomain"
                  >
                    {{ name }}
                  </button>
                </div>
                <label v-if="n.tier === 'OPEN_Q'"
                  >请哪个角色回答<select required v-model="n.targetDomain">
                    <option disabled :value="undefined">选择角色</option>
                    <option v-for="(name, r) in roles" :value="r">{{ name }}</option>
                  </select></label
                >
                <details :open="n.id === freshNode">
                  <summary>微调明细</summary>
                  <label>要求内容<textarea rows="2" required v-model="n.statement" /></label>
                  <details>
                    <summary>高级标识与锚点（已自动生成）</summary>
                    <label>节点 ID<input required :value="n.id" @change="rename(n, $event)" /></label
                    ><label
                      >父节点<select v-model="n.parentId">
                        <option :value="null">无</option>
                        <option v-for="o in possibleParents(n)" :key="o.id" :value="o.id">
                          {{ o.statement || o.id }}
                        </option>
                      </select></label
                    >
                    <label>稳定条款 ID<input required v-model="n.clauseId" /></label
                    ><label>所属模块<input required v-model="n.moduleId" /></label>
                    <label
                      >所属领域<select v-model="n.domain">
                        <option v-for="(name, r) in roles" :value="r">{{ name }}</option>
                      </select></label
                    >
                    <label>理由<input v-model.trim="n.rationale" @change="!n.rationale && delete n.rationale" /></label>
                    <label
                      >事实锚点 JSON<textarea
                        :value="rawAnchors.get(n) ?? invalidAnchors.get(n) ?? JSON.stringify(n.supportingAnchors, null, 2)"
                        :aria-invalid="invalidAnchors.has(n)"
                        @input="anchors(n, $event)"
                      />
                    </label>
                  </details>
                  <button type="button" class="vn-danger" @click="remove(n, i)">移除此条</button>
                </details>
              </div>
              <details>
                <summary>补充想法与本轮授权</summary>
                <button type="button" :disabled="s.busy" @click="add">添加一条边界</button>
                <label
                  >本轮授权<select v-model="mode">
                    <option v-for="(name, id) in modes" :value="id">{{ name }}</option>
                  </select></label
                >
                <label
                  >访谈方式<select v-model="quick">
                    <option value="fast">快速梳理</option>
                    <option value="full">深入讨论</option>
                  </select></label
                >
              </details>
            </form>
          </template>
          <div v-if="mine && allReady && me.id === run.sponsorMemberId && !s.readOnly">
            <button
              class="primary"
              :disabled="s.busy"
              @click="negotiate"
            >
              让 AI 自动对齐
            </button>
          </div>
        </template>
        <div v-if="run.status === 'NEGOTIATING' && !s.pendingChat" class="vn-bubble agent">
          <small>协作助手 · 第 {{ run.currentRound }} 轮</small><span :class="{ 'vn-thinking': !asks.length }" role="status">{{ asks.length ? '正在等待答复。' : s.negotiationStep || 'AI 正在与队友的助手核对事实、整理分歧。' }}</span>
          <button
            v-if="!asks.length && !s.readOnly"
            :disabled="s.busy || run.dispatchingRound"
            @click="negotiate"
          >
            继续协商
          </button>
        </div>
        <div
          v-for="msg in asks"
          :key="msg.id"
          :id="'vn-ask-' + msg.id"
          tabindex="-1"
          @focus="answerId = msg.id"
          class="vn-bubble agent"
        >
          <small>{{ asks.length > 1 && answerId === msg.id ? "正在回答这条提问" : "需要你回答" }}</small
          >{{ msg.body }}
          <button v-if="asks.length > 1" @click="answerId = msg.id" :aria-pressed="answerId === msg.id">
            回答这条
          </button>
        </div>
        <DecisionPanel
          v-if="run.status === 'AWAITING_DECISIONS'"
          v-for="card in cards"
          :key="card.id"
          :card="card"
          :id="'vn-decision-' + card.id"
        />
        <SpecPanel
          v-if="d.spec && (run.status === 'AWAITING_SIGNOFF' || run.status === 'OVERLAP_BLOCKED')"
          :spec="d.spec"
          :id="'vn-signoff-' + d.spec.specHash"
        />
        <ExecutionPanel />
        <button
          v-if="run.status === 'FROZEN_EXECUTING' && !d.tasks.length && run.sponsorMemberId === me.id && s.canSponsor"
          class="primary"
          :disabled="s.busy"
          @click="s.act(() => s.api(s.runBase + '/close', 'POST', { status: 'COMPLETED' }))"
        >
          标记执行完成
        </button>
        <details v-if="d.spec && !['AWAITING_SIGNOFF', 'OVERLAP_BLOCKED'].includes(run.status)" class="vn-panel">
          <summary>{{ run.status === 'ABORTED' && !run.frozenAt ? '取消时的共识草案' : '已签收的最终共识' }}</summary>
          <SpecPanel :spec="d.spec" :id="'vn-signoff-' + d.spec.specHash" />
        </details>
        <details v-if="cards.length && run.status !== 'AWAITING_DECISIONS'" class="vn-panel">
          <summary>{{ run.status === 'ABORTED' ? '取消时的决策记录' : '已处理的决策' }}</summary>
          <DecisionPanel v-for="c in cards" :card="c" :id="'vn-decision-' + c.id" :key="c.id" />
        </details>
        <details v-if="d.messages.length || run.status !== 'GRILLING'" class="vn-panel vn-log">
          <summary>AI 协商明细日志</summary>
          <small
            >已用 {{ run.budget.usedTokens }} / {{ run.negotiationConfig.tokenBudget }} 个词元 · 最多
            {{ run.negotiationConfig.maxRounds }} 轮</small
          >
          <p v-if="run.budget.warned">已达到预算预警线。</p>
          <p v-if="run.budget.stopReason">{{ stops[run.budget.stopReason] }}</p>
          <p v-else-if="run.rounds.length && run.status !== 'NEGOTIATING'">协商已收敛</p>
          <article v-for="r in run.rounds">
            <strong>第 {{ r.round }} 轮 · {{ phases[r.phase] }}</strong
            ><small
              >新增事实 {{ r.addedFacts }} · 回答问题 {{ r.closedQuestions }} · 消解分歧 {{ r.reducedConflicts }}</small
            >
          </article>
          <article v-for="msg in d.messages" :id="asks.some((a) => a.id === msg.id) ? undefined : 'vn-ask-' + msg.id">
            <small
              >第 {{ msg.round }} 轮 · {{ messages[msg.kind] }} ·
              {{ msg.fromActor.memberId ? s.name(msg.fromActor.memberId) : "主持助手" }}</small
            >
            <p>{{ msg.subject }} · {{ msg.body }}</p>
          </article>
        </details>
        <details v-if="d.trees.length" class="vn-panel">
          <summary>冻结边界与事实来源</summary>
          <article v-for="t in d.trees">
            <strong>{{ s.name(t.ownerMemberId) }}</strong
            ><small :title="t.sha256">{{ modes[t.delegationMode] }} · {{ shortSha(t.sha256) }}</small>
            <div v-for="n in t.nodes">
              <EvidenceLink :anchor="{ kind: 'grill', grillTreeId: t.id, nodeId: n.id }" source />
              <p>{{ tiers[n.tier] }} · {{ n.statement }}</p>
            </div>
          </article>
          <p v-for="a in facts"><EvidenceLink :anchor="a" source /></p>
        </details>
        <details v-if="(mine || run.status === 'ABORTED') && d.context.exchanges.length" class="vn-panel">
          <summary>我的访谈记录</summary>
          <template v-for="(x, i) in d.context.exchanges" :key="i"
            ><p class="vn-bubble user">{{ x.input }}</p>
            <div class="vn-bubble agent"><MarkdownView :text="x.question" />
              <p v-if="x.pendingBranches?.length" class="vn-pending-branches">待展开分支：<span v-for="branch in x.pendingBranches" :key="branch">{{ branch }}</span></p>
            </div></template
          >
        </details>
        <details
          v-if="
            run.status === 'GRILLING' &&
            (d.context.clauses.length || d.context.adrs.length || d.context.publicBoundaries.length)
          "
          class="vn-panel"
        >
          <summary>助手参考的空间资料</summary>
          <article v-for="c in d.context.clauses">
            <strong>{{ c.title }}</strong>
            <MarkdownView :text="c.canonicalText" />
          </article>
          <details v-for="a in d.context.adrs">
            <summary>{{ a.title }}</summary>
            <MarkdownView :text="a.decision" />
          </details>
          <p v-for="b in d.context.publicBoundaries">{{ b.statement }}</p>
        </details>
      </div>
    </div>
    <ChatComposer
      :send="!s.readOnly && ((run.status === 'GRILLING' && !mine) || asks.length) ? send : undefined"
      :reply-id="answerId"
      :disabled="!connected && !asks.length"
      :placeholder="asks.length ? '在这里回答助手的问题…' : '说说你的目标、要求，或补充一个想法…'"
    />
  </div>
</template>
