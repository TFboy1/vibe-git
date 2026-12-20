<script setup lang="ts">
import { computed, ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { useVNext } from "./store";
import { statuses, jobs, tasks, signals, shortSha } from "./labels";
import FindingForm from "./FindingForm.vue";
const s = useVNext();
const d = computed(() => s.detail!),
  run = computed(() => d.value.run);
const self = computed(() => s.data!.member.id),
  sponsor = computed(() => s.canSponsor && run.value.sponsorMemberId === self.value);
const reason = ref<Record<string, string>>({}),
  acting = ref<Record<string, string>>({});
const bounds = ref<Record<string, Record<string, string>>>({});
const selected = ref<string[]>([]);
const related = (id: string) => s.data?.runs.find((r) => r.id === id);
const title = (id: string) => related(id)?.title ?? "未公开的议题";
const warnings = computed(() => run.value.overlapWarnings?.filter(w => {
  const status = related(w.conflictingRunId)?.status;
  return status !== "COMPLETED" && status !== "ABORTED";
}) ?? []);
const pendingIds = computed(() => warnings.value.map(w => w.conflictingRunId)
  .filter(id => selected.value.includes(id) && !run.value.dependsOnRunIds.includes(id)));
function post(path: string, body: unknown = {}) {
  return s.act(async () => {
    const result = await s.api<{ status?: string; gitExportError?: string }>(s.runBase + path, "POST", body);
    if (result.gitExportError) s.error = result.gitExportError;
    else if (result.status === "SIGNOFF_REFRESH_REQUIRED") s.error = "规范已更新，请重新核对并签收。";
  });
}
function releaseDependency(id: string) {
  if (!d.value.spec || !window.confirm("解除对「" + title(id) + "」的依赖并重新检查冻结条件？其余条件满足后，当前议题将开始执行。")) return;
  return post("/overlap", { action: "release_aborted_dependency", upstreamRunId: id, specHash: d.value.spec.specHash });
}
function select(id: string) {
  return s.act(() => s.selectRun(id), { reload: false });
}
function realign() {
  if (!window.confirm("中止「" + run.value.title + "」并把阻塞事实带入新议题？当前议题将停止执行，无法恢复。")) return;
  return s.act(async () => {
    const result = await s.api<V.AbortAndRealignResult>(s.runBase + "/abort-and-realign", "POST", {});
    await s.selectRun(result.replacementRun.id);
  }, { reload: false });
}
function adjust(t: V.WorkstreamTask) {
  return s.act(async () => {
    const changes = Object.fromEntries(
      Object.entries(bounds.value[t.id]!).map(([key, text]) => [
        key,
        text
          .split("\n")
          .map((x) => x.trim())
          .filter(Boolean)
      ])
    );
    await s.api(s.runBase + "/overlap", "POST", { action: "adjust_boundaries", tasks: [{ ...changes, taskId: t.id }] });
  });
}
function boundaries(t: V.WorkstreamTask) {
  bounds.value[t.id] = {
    ownedPaths: t.ownedPaths.join("\n"),
    excludedPaths: t.excludedPaths.join("\n"),
    touchedModuleIds: (t.touchedModuleIds ?? []).join("\n"),
    contractIds: t.contractIds.join("\n")
  };
}
const activeJobs = computed(() =>
  d.value.jobs.some(
    (j) =>
      (!s.readOnly && self.value === j.billingMemberId && ["QUEUED_OFFLINE", "WAITING_WAKEUP"].includes(j.status)) ||
      (sponsor.value && j.status === "TIMED_OUT_ESCALATED")
  )
);
</script>
<template>
  <section v-if="run.dependsOnRunIds.length || run.parentRunId || run.status === 'OVERLAP_BLOCKED'" class="vn-panel">
    <h3>议题依赖</h3>
    <button v-if="run.parentRunId" :disabled="s.busy || !s.canOpen(related(run.parentRunId))" @click="select(run.parentRunId)">上级议题 · {{ title(run.parentRunId) }}</button>
    <p v-for="id in run.dependsOnRunIds" :key="id" class="vn-actions">
      <button :disabled="s.busy || !s.canOpen(related(id))" @click="select(id)">上游 · {{ title(id) }}</button>
      {{ related(id) ? statuses[related(id)!.status] : "暂无查看权限" }}
      <button v-if="sponsor && run.status === 'OVERLAP_BLOCKED' && related(id)?.status === 'ABORTED'"
        :disabled="s.busy" @click="releaseDependency(id)">解除已中止的依赖</button>
    </p>
    <template v-if="run.status === 'OVERLAP_BLOCKED'">
      <article v-for="w in warnings" :key="w.conflictingRunId">
        <strong>与 {{ title(w.conflictingRunId) }} 重叠</strong>
        <p v-if="w.ownedPaths.length">路径 · {{ w.ownedPaths.join("、") }}</p>
        <p v-if="w.touchedModuleIds.length">模块 · {{ w.touchedModuleIds.join("、") }}</p>
        <p v-if="w.contractIds.length">契约 · {{ w.contractIds.join("、") }}</p>
        <button
          v-if="sponsor && !run.dependsOnRunIds.includes(w.conflictingRunId)"
          class="primary"
          :disabled="s.busy"
          @click="
            post('/overlap', {
              action: 'declare_dependency',
              dependsOnRunIds: [w.conflictingRunId]
            })
          "
        >
          等上游完成后自动开始
        </button>
        <label
          v-if="sponsor && warnings.length > 1 && !run.dependsOnRunIds.includes(w.conflictingRunId)"
          class="vn-check"
        >
          <input type="checkbox" v-model="selected" :value="w.conflictingRunId" /> 设为上游
        </label>
      </article>
      <button
        v-if="sponsor && warnings.length > 1 && pendingIds.length"
        :disabled="s.busy"
        @click="post('/overlap', { action: 'declare_dependency', dependsOnRunIds: pendingIds })"
      >
        声明依赖
      </button>
      <details v-if="sponsor" v-for="t in d.tasks" :key="t.id" @toggle="!bounds[t.id] && boundaries(t)">
        <summary>调整 {{ t.title }} 的边界</summary>
        <template v-if="bounds[t.id]"
          ><label
            v-for="(name, key) in {
              ownedPaths: '负责路径',
              excludedPaths: '排除路径',
              touchedModuleIds: '涉及模块',
              contractIds: '接口约定'
            }"
            >{{ name }}（每行一项）<textarea v-model="bounds[t.id]![key]" /></label
        ></template>
        <button :disabled="s.busy || !bounds[t.id]" @click="adjust(t)">更新并重新签收</button>
      </details>
    </template>
  </section>
  <section v-if="run.frozenAt && d.tasks.length" class="vn-panel">
    <h3>执行任务</h3>
    <article v-for="t in d.tasks" :key="t.id" :id="'vn-task-' + t.id">
      <strong>{{ t.title }}</strong> · {{ s.name(t.assigneeMemberId) }} ·
      <span class="vn-badge" :class="{ warning: t.status === 'BLOCKED' || t.status === 'AWAITING_VERIFY', success: t.status === 'DONE' }">{{
        tasks[t.status]
      }}</span>
      <p>负责路径 · {{ t.ownedPaths.join("、") || "无" }}</p>
      <p v-if="t.dependencies.length">上游任务 · {{ t.dependencies.map((x) => x.upstreamTaskId).join("、") }}</p>
      <details v-if="t.completionEvidence" open>
        <summary>验收证据 · {{ t.completionEvidence.ownershipViolations.length }} 项越界</summary>
        <p>
          <code
            ><span :title="t.completionEvidence.baseSha">{{ shortSha(t.completionEvidence.baseSha) }}</span> →
            <span :title="t.completionEvidence.headSha">{{ shortSha(t.completionEvidence.headSha) }}</span></code
          >
        </p>
        <p>变更文件 · {{ t.completionEvidence.changedPaths.join("、") }}</p>
        <p v-for="p in t.completionEvidence.ownershipViolations">越界 · {{ p }}</p>
        <p v-for="v in t.completionEvidence.resolvedViolations">{{ v.path }} → {{ v.target ?? "仓库外或无法解析" }}</p>
        <p v-for="r in t.completionEvidence.commandResults">
          <code>{{ r.command }}</code>
          <span class="vn-badge" :class="r.exitCode === 0 ? 'success' : 'warning'">退出码 {{ r.exitCode }}</span
          ><br />{{ r.summary }}
        </p>
        <p v-for="a in t.ownershipApprovals">{{ s.name(a.memberId) }} · {{ a.paths.join("、") }} · {{ a.note }}</p>
        <form
          v-if="s.canDecide && s.data?.ownershipReviews.some((r) => r.runId === run.id && r.taskId === t.id)"
          @submit.prevent="
            post('/tasks/' + encodeURIComponent(t.id) + '/approve-ownership', {
              headSha: t.completionEvidence!.headSha,
              note: reason[t.id]
            })
          "
        >
          <label>受影响 Owner 确认说明<input required v-model.trim="reason[t.id]" /></label
          ><button :disabled="s.busy || !reason[t.id]">确认本人负责的越界路径</button>
        </form>
      </details>
      <template v-if="!s.readOnly && run.status === 'FROZEN_EXECUTING' && self === t.assigneeMemberId && t.status !== 'DONE'">
        <button
          class="primary"
          v-if="t.completionEvidence && d.confirmableTaskIds.includes(t.id)"
          :disabled="s.busy"
          @click="
            post('/tasks/' + encodeURIComponent(t.id) + '/done', {
              headSha: t.completionEvidence.headSha,
              confirmed: true
            })
          "
        >
          确认完成
        </button>
        <FindingForm :task="t" />
      </template>
      <p v-for="f in d.signals.filter((f) => f.taskId === t.id)" :key="f.id" :id="'vn-blocker-' + f.id">
        {{ signals[f.kind] }} · {{ f.summary }}
        <button v-if="f.childRunId" :disabled="s.busy || !s.canOpen(related(f.childRunId))" @click="select(f.childRunId)">打开后续议题</button>
      </p>
    </article>
    <button
      v-if="sponsor && run.status === 'FROZEN_EXECUTING' && d.signals.some((x) => x.kind === 'FATAL_BLOCKER')"
      class="vn-danger"
      :disabled="s.busy"
      @click="realign"
    >
      中止当前议题并重新对齐
    </button>
  </section>
  <details v-if="d.jobs.length" class="vn-panel" :open="activeJobs">
    <summary>{{ activeJobs ? "你的助手需要处理" : "算力调度明细" }}</summary>
    <article v-for="j in d.jobs" :key="j.id" :id="'vn-runner-' + j.id">
      <strong>{{ s.name(j.billingMemberId) }}</strong> · <code>{{ jobs[j.status] }}</code>
      <button
        v-if="!s.readOnly && self === j.billingMemberId && ['QUEUED_OFFLINE', 'WAITING_WAKEUP'].includes(j.status)"
        :disabled="s.busy"
        @click="post('/jobs/' + j.id + '/takeover')"
      >
        本次用我的网页密钥接手
      </button>
      <form
        v-if="sponsor && j.status === 'TIMED_OUT_ESCALATED'"
        @submit.prevent="
          post('/jobs/' + j.id + '/escalate', {
            action: acting[j.id] === 'exclude' ? 'exclude' : 'acting_dri',
            reason: reason[j.id],
            ...(acting[j.id] === 'exclude' ? {} : { actingMemberId: acting[j.id] })
          })
        "
      >
        <label
          >超时处置<select required v-model="acting[j.id]">
            <option disabled :value="undefined">请选择处理方式</option>
            <option value="exclude">排除非关键参与者</option>
            <option v-for="id in run.participantMemberIds.filter((id) => id !== j.billingMemberId)" :value="id">
              代理负责人 · {{ s.name(id) }}
            </option>
          </select></label
        >
        <label>处置理由<input required v-model.trim="reason[j.id]" /></label><button :disabled="s.busy || !acting[j.id] || !reason[j.id]">记录并继续</button>
      </form>
    </article>
  </details>
</template>
