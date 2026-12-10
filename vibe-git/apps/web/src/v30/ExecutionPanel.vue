<script setup lang="ts">
import { computed, ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { statuses, useVNext } from "./store";
const s = useVNext();
const d = computed(() => s.detail!),
  run = computed(() => d.value.run);
const self = computed(() => s.data!.member.id),
  sponsor = computed(() => run.value.sponsorMemberId === self.value);
const reason = ref<Record<string, string>>({}),
  acting = ref<Record<string, string>>({});
const bounds = ref<Record<string, string>>({}),
  notes = ref<Record<string, string>>({});
const evidenceAnchors = ref<Record<string, string>>({});
const selected = ref<string[]>([]);
const title = (id: string) => s.data?.runs.find((r) => r.id === id)?.title ?? id;
function post(path: string, body: unknown = {}) {
  return s.act(() => s.api(s.runBase + path, "POST", body));
}
function select(id: string) {
  return s.act(() => s.selectRun(id));
}
function adjust(t: V.WorkstreamTask) {
  return s.act(async () => {
    const changes = JSON.parse(bounds.value[t.id]!);
    await s.api(s.runBase + "/overlap", "POST", { action: "adjust_boundaries", tasks: [{ ...changes, taskId: t.id }] });
  });
}
function boundaries(t: V.WorkstreamTask) {
  bounds.value[t.id] = JSON.stringify(
    {
      ownedPaths: t.ownedPaths,
      excludedPaths: t.excludedPaths,
      touchedModuleIds: t.touchedModuleIds ?? [],
      contractIds: t.contractIds
    },
    null,
    2
  );
}
function signal(t: V.WorkstreamTask, kind: V.TaskSignal["kind"]) {
  return s.act(() =>
    s.api(s.runBase + "/tasks/" + encodeURIComponent(t.id) + "/signals", "POST", {
      kind,
      summary: notes.value[t.id],
      anchors: JSON.parse(evidenceAnchors.value[t.id] || "[]")
    })
  );
}
</script>
<template>
  <section v-if="d.jobs.length" class="vn-panel">
    <h3>算力调度</h3>
    <article v-for="j in d.jobs" :key="j.id" :id="'vn-runner-'+j.id">
      <strong>{{ s.name(j.billingMemberId) }}</strong> · <code>{{ j.status }}</code>
      <button
        v-if="self === j.billingMemberId && ['QUEUED_OFFLINE', 'WAITING_WAKEUP'].includes(j.status)"
        :disabled="s.busy"
        @click="post('/jobs/' + j.id + '/takeover')"
      >
        本次使用我的 BYOK
      </button>
      <form
        v-if="sponsor && j.status === 'TIMED_OUT_ESCALATED'"
        @submit.prevent="
          post('/jobs/' + j.id + '/escalate', {
            action: acting[j.id] ? 'acting_dri' : 'exclude',
            reason: reason[j.id],
            ...(acting[j.id] ? { actingMemberId: acting[j.id] } : {})
          })
        "
      >
        <label
          >超时处置<select v-model="acting[j.id]">
            <option value="">排除非关键参与者</option>
            <option v-for="id in run.participantMemberIds.filter((id) => id !== j.billingMemberId)" :value="id">
              代理 DRI · {{ s.name(id) }}
            </option>
          </select></label
        >
        <label>ADR 理由<input required v-model="reason[j.id]" /></label><button :disabled="s.busy">记录并继续</button>
      </form>
    </article>
  </section>
  <section v-if="run.dependsOnRunIds.length || run.parentRunId || run.status === 'OVERLAP_BLOCKED'" class="vn-panel">
    <h3>Run 依赖</h3>
    <button v-if="run.parentRunId" @click="select(run.parentRunId)">父 Run · {{ title(run.parentRunId) }}</button>
    <p v-for="id in run.dependsOnRunIds">
      <button @click="select(id)">上游 · {{ title(id) }}</button>
      {{ statuses[s.data!.runs.find((r) => r.id === id)!.status] }}
    </p>
    <template v-if="run.status === 'OVERLAP_BLOCKED'">
      <article v-for="w in run.overlapWarnings">
        <strong>与 {{ title(w.conflictingRunId) }} 重叠</strong>
        <p v-if="w.ownedPaths.length">路径 · {{ w.ownedPaths.join("、") }}</p>
        <p v-if="w.touchedModuleIds.length">模块 · {{ w.touchedModuleIds.join("、") }}</p>
        <p v-if="w.contractIds.length">契约 · {{ w.contractIds.join("、") }}</p>
        <label v-if="sponsor && !run.dependsOnRunIds.includes(w.conflictingRunId)" class="vn-check">
          <input type="checkbox" v-model="selected" :value="w.conflictingRunId" /> 设为上游
        </label>
      </article>
      <button
        v-if="sponsor && selected.length"
        @click="post('/overlap', { action: 'declare_dependency', dependsOnRunIds: selected })"
      >
        声明依赖
      </button>
      <details v-if="sponsor" v-for="t in d.tasks" @toggle="!bounds[t.id] && boundaries(t)">
        <summary>调整 {{ t.title }} 的边界</summary>
        <label>路径、模块与契约<textarea v-model="bounds[t.id]" rows="7" /></label>
        <button @click="adjust(t)">更新并重新签收</button>
      </details>
    </template>
  </section>
  <section v-if="run.frozenAt && d.tasks.length" class="vn-panel">
    <h3>执行任务</h3>
    <article v-for="t in d.tasks" :key="t.id">
      <strong>{{ t.title }}</strong> · {{ s.name(t.assigneeMemberId) }} · <code>{{ t.status }}</code>
      <p>负责路径 · {{ t.ownedPaths.join("、") || "无" }}</p>
      <p v-if="t.dependencies.length">上游任务 · {{ t.dependencies.map((x) => x.upstreamTaskId).join("、") }}</p>
      <details v-if="t.completionEvidence">
        <summary>验收证据 · {{ t.completionEvidence.ownershipViolations.length }} 项越界</summary>
        <p>
          <code>{{ t.completionEvidence.baseSha }} … {{ t.completionEvidence.headSha }}</code>
        </p>
        <p>变更文件 · {{ t.completionEvidence.changedPaths.join("、") }}</p>
        <p v-for="p in t.completionEvidence.ownershipViolations">越界 · {{ p }}</p>
        <p v-for="v in t.completionEvidence.resolvedViolations">{{ v.path }} → {{ v.target ?? "仓库外或无法解析" }}</p>
        <p v-for="r in t.completionEvidence.commandResults">
          <code>{{ r.command }}</code> · 退出码 {{ r.exitCode }}<br />{{ r.summary }}
        </p>
        <p v-for="a in t.ownershipApprovals">{{ s.name(a.memberId) }} · {{ a.paths.join("、") }} · {{ a.note }}</p>
        <form
          v-if="s.data?.ownershipReviews.some(r => r.runId === run.id && r.taskId === t.id)"
          @submit.prevent="
            post('/tasks/' + encodeURIComponent(t.id) + '/approve-ownership', {
              headSha: t.completionEvidence!.headSha,
              note: reason[t.id]
            })
          "
        >
          <label>受影响 Owner 确认说明<input required v-model="reason[t.id]" /></label
          ><button>确认本人负责的越界路径</button>
        </form>
      </details>
      <template v-if="run.status === 'FROZEN_EXECUTING' && self === t.assigneeMemberId && t.status !== 'DONE'">
        <label>执行中发现的事实<textarea v-model="notes[t.id]" /></label>
        <label
          >支持这一发现的事实锚点（JSON 数组）<textarea
            v-model="evidenceAnchors[t.id]"
            placeholder='[{"kind":"clause","clauseId":"…","revision":1}]'
          />
        </label>
        <button :disabled="!notes[t.id]?.trim()" @click="signal(t, 'FLAG_FOLLOWUP')">记入后续 Run</button>
        <button :disabled="!notes[t.id]?.trim() || !evidenceAnchors[t.id]?.trim()" @click="signal(t, 'FATAL_BLOCKER')">
          报告致命阻塞
        </button>
        <button
          v-if="t.completionEvidence && d.confirmableTaskIds.includes(t.id)"
          @click="
            post('/tasks/' + encodeURIComponent(t.id) + '/done', {
              headSha: t.completionEvidence.headSha,
              confirmed: true
            })
          "
        >
          我已核对证据，确认 DONE
        </button>
      </template>
      <p v-for="f in d.signals.filter((f) => f.taskId === t.id)">
        {{ f.kind }} · {{ f.summary }}
        <button v-if="f.childRunId" @click="select(f.childRunId)">打开后续 Run</button>
      </p>
    </article>
    <button
      v-if="sponsor && run.status === 'FROZEN_EXECUTING' && d.signals.some((x) => x.kind === 'FATAL_BLOCKER')"
      @click="
        s.act(async () => {
          const result = await s.api<V.AbortAndRealignResult>(s.runBase + '/abort-and-realign', 'POST', {});
          await s.selectRun(result.replacementRun.id);
        })
      "
    >
      中止当前 Run 并带入阻塞事实重新对齐
    </button>
  </section>
</template>
