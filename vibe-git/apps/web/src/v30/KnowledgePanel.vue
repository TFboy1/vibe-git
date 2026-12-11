<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import type { v30 as V } from "@vibe-git/protocol";
import { shortSha, anchorLabel } from "./labels";
import { useVNext } from "./store";

const repoForm = ref<HTMLDetailsElement>(), docForm = ref<HTMLDetailsElement>();
const s = useVNext(),
  base = s.base;
const mirrors = ref<V.RepositoryMirror[]>([]),
  docs = ref<V.IndexedDocument[]>([]),
  sections = ref<V.DocumentSection[]>([]);
const empty = () => ({
  repoId: "",
  remote: "",
  branch: "HEAD",
  modules: "",
  interval: 0,
  kind: "none" as V.RepositoryMirror["credentialKind"],
  credential: "",
  hook: ""
});
const form = reactive(empty()),
  editing = ref(false),
  doc = reactive({ docId: "", title: "", markdown: "" });
const config = reactive({ remote: "", branch: "docs/vibe-git-spec", autoExport: false }),
  exported = ref<V.GitExportResult>();
const mode = ref<"tree" | "symbol" | "semantic">("tree"),
  query = ref(""),
  repoId = ref(""),
  searched = ref(false);
const entries = ref<V.RepoTreeEntry[]>([]),
  declarations = ref<V.InterfaceDeclarationEntry[]>([]),
  hits = ref<(V.SymbolSearchHit | V.SemanticSearchHit)[]>([]),
  truncated = ref(false);
const docPath = (id: string) => base + "/docs/" + encodeURIComponent(id) + "/sections";
const mirrorPath = (id: string) => base + "/mirrors/" + encodeURIComponent(id);
async function load() {
  [mirrors.value, docs.value] = await Promise.all([
    s.api<V.RepositoryMirror[]>(base + "/mirrors"),
    s.api<V.IndexedDocument[]>(base + "/docs")
  ]);
}
onMounted(async () => {
  try {
    await load();
    const r = await s.api<{ config: V.GitExportConfig | null }>(base + "/git-export");
    if (r.config)
      Object.assign(config, { remote: r.config.remote, branch: r.config.branch, autoExport: r.config.autoExport });
  } catch (e) {
    s.fail(e);
  }
});
function edit(m?: V.RepositoryMirror) {
  editing.value = !!m;
  if (repoForm.value) repoForm.value.open = !!m;
  Object.assign(
    form,
    empty(),
    m && {
      repoId: m.repoId,
      remote: m.remote,
      branch: m.branch,
      modules: m.moduleIds.join(", "),
      interval: m.syncIntervalSec,
      kind: m.credentialKind
    }
  );
}
async function saveMirror() {
  const data = {
    branch: form.branch,
    moduleIds: form.modules
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
    syncIntervalSec: form.interval,
    ...(form.credential || form.kind === "none"
      ? { credential: { kind: form.kind, value: form.credential || undefined } }
      : {}),
    ...(form.hook ? { webhookSecret: form.hook } : {})
  };
  try {
    if (editing.value) await s.api(mirrorPath(form.repoId), "PATCH", data);
    else await s.api(base + "/mirrors", "POST", { ...data, repoId: form.repoId, remote: form.remote });
    edit();
  } finally {
    form.credential = "";
    form.hook = "";
    await load();
  }
}
async function sync(id: string) {
  await s.api(mirrorPath(id) + "/sync", "POST");
  await load();
}
async function remove(id: string) {
  if (!window.confirm("删除 " + id + " 的镜像？引用该镜像的代码锚点将无法验证。")) return;
  await s.api(mirrorPath(id), "DELETE");
  if (form.repoId === id) edit();
  await load();
}
async function readFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) {
    doc.markdown = await file.text();
    doc.docId ||= file.name;
    doc.title ||= file.name;
  }
}
async function upload() {
  await s.api(base + "/docs", "POST", doc);
  sections.value = await s.api(docPath(doc.docId));
  await load();
  if (docForm.value) docForm.value.open = false;
}
async function search() {
  const filter = repoId.value ? { repoId: repoId.value } : {};
  hits.value = [];
  entries.value = [];
  declarations.value = [];
  truncated.value = false;
  searched.value = false;
  if (mode.value === "tree") {
    const r = await s.api<{
      entries: V.RepoTreeEntry[];
      declarations: V.InterfaceDeclarationEntry[];
      truncated: boolean;
    }>(base + "/index/tree", "POST", { ...filter, ...(query.value ? { path: query.value } : {}) });
    entries.value = r.entries;
    declarations.value = r.declarations;
    truncated.value = r.truncated;
  } else hits.value = await s.api(base + "/index/" + mode.value, "POST", { ...filter, query: query.value });
  searched.value = true;
}
</script>
<template>
  <div class="vn-grid">
    <section class="vn-panel">
      <h3>代码仓库</h3>
      <article v-for="m in mirrors" :key="m.repoId">
        <strong>{{ m.repoId }}</strong> · {{ m.branch }}
        <small :title="m.commitSha ?? undefined">{{ m.commitSha ? shortSha(m.commitSha) : "等待首次同步" }}</small>
        <small v-if="m.webhookEnabled">Webhook · /api/v30{{ mirrorPath(m.repoId) }}/webhook</small>
        <div class="vn-actions">
          <button :disabled="s.busy" @click="s.act(() => sync(m.repoId))">同步</button
          ><button @click="edit(m)">编辑</button
          ><button class="vn-danger" :disabled="s.busy" @click="s.act(() => remove(m.repoId))">删除</button>
        </div>
      </article>
      <details ref="repoForm"><summary>{{ editing ? "编辑仓库" : "添加代码仓库" }}</summary>
      <form @submit.prevent="s.act(saveMirror)">
        <label>仓库标识<input v-model.trim="form.repoId" required :disabled="editing" /></label>
        <label
          >Git 地址<input
            v-model.trim="form.remote"
            required
            :disabled="editing"
            placeholder="HTTPS、ssh:// 或宿主机仓库路径"
        /></label>
        <label>基线分支<input v-model.trim="form.branch" required /></label>
        <details>
          <summary>模块、定时同步与凭据</summary>
          <label>模块（逗号分隔）<input v-model="form.modules" /></label>
          <label
            >同步间隔（秒，0 为关闭）<input type="number" min="0" v-model.number="form.interval"
          /></label>
          <label
            >认证方式<select v-model="form.kind">
              <option value="none">无</option>
              <option value="access_token">只读 Access Token</option>
              <option value="deploy_key">只读 SSH Deploy Key</option>
            </select></label
          >
          <label v-if="form.kind === 'access_token'"
            >Access Token<input
              type="password"
              autocomplete="new-password"
              v-model="form.credential"
              :required="!editing"
          /></label>
          <label v-if="form.kind === 'deploy_key'"
            >SSH 私钥<textarea v-model="form.credential" :required="!editing" />
          </label>
          <label>Webhook 签名密钥<input type="password" autocomplete="new-password" v-model="form.hook" /></label>
        </details>
        <button :disabled="s.busy">{{ editing ? "保存配置" : "添加并同步" }}</button>
        <button v-if="editing" type="button" class="vn-danger" @click="edit()">取消编辑</button>
      </form></details>
    </section>
    <section class="vn-panel">
      <h2>PRD 与设计文档</h2>
      <div class="vn-actions">
        <button
          v-for="d in docs"
          :key="d.docId"
          @click="
            s.act(async () => {
              sections = await s.api(docPath(d.docId));
            })
          "
        >
          {{ d.title }} · r{{ d.revision }}
        </button>
      </div>
      <details v-for="sec in sections" :key="sec.citation">
        <summary>{{ sec.title }} · {{ sec.citation }}</summary>
        <p class="vn-verbatim" v-for="(p, i) in sec.paragraphs" :key="i">{{ p }}</p>
      </details>
      <details ref="docForm"><summary>上传 PRD 文档</summary>
      <form @submit.prevent="s.act(upload)">
        <label>Markdown 文件<input type="file" accept=".md,.markdown,text/markdown" @change="readFile" /></label>
        <label>文档标识（沿用标识可新增修订）<input v-model.trim="doc.docId" required /></label>
        <label>标题<input v-model.trim="doc.title" required /></label
        ><label>Markdown 原文<textarea v-model="doc.markdown" required /></label>
        <button :disabled="s.busy">保存并索引</button>
      </form></details>
    </section>
  </div>
  <section class="vn-panel">
    <h2>中心索引</h2>
    <form class="vn-actions" @submit.prevent="s.act(search)">
      <label
        >检索方式<select v-model="mode">
          <option value="tree">目录与接口</option>
          <option value="symbol">精确文本</option>
          <option value="semantic">语义检索</option>
        </select></label
      >
      <label
        >仓库<select v-model="repoId">
          <option value="">全部</option>
          <option v-for="m in mirrors" :key="m.repoId">{{ m.repoId }}</option>
        </select></label
      >
      <label
        >{{ mode === "tree" ? "目录或文件（可选）" : "查询"
        }}<input v-model="query" :required="mode !== 'tree'" /></label
      ><button :disabled="s.busy">检索</button>
    </form>
    <small v-if="searched && !entries.length && !hits.length">没有匹配结果</small>
    <code v-for="e in entries" :key="e.repoId + e.path"
      >{{ e.repoId }} / {{ e.path }}{{ e.kind === "directory" ? "/" : "" }}</code
    >
    <article v-for="d in declarations" :key="d.citation + d.name">
      <strong>{{ d.name }}</strong
      ><code>{{ d.declaration }}</code
      ><code>{{ anchorLabel(d.anchor) }}</code>
    </article>
    <article v-for="(h, i) in hits" :key="i">
      <code>{{ anchorLabel(h.anchor) }}</code>
      <p class="vn-verbatim">{{ h.snippet }}</p>
    </article>
    <small v-if="truncated">已达查询上限，请缩小目录范围。</small>
  </section>
  <section class="vn-panel">
    <h2>规范与 ADR 导出</h2>
    <form @submit.prevent="s.act(() => s.api(base + '/git-export', 'PUT', config))">
      <label>目标 Git 仓库<input v-model.trim="config.remote" required /></label
      ><label>目标分支<input v-model.trim="config.branch" required /></label>
      <label class="vn-check"><input v-model="config.autoExport" type="checkbox" />议题冻结时自动导出</label>
      <div class="vn-actions">
        <button :disabled="s.busy">保存配置</button
        ><button
          type="button"
          :disabled="s.busy"
          @click="
            s.act(async () => {
              exported = await s.api(base + '/git-export', 'POST');
            })
          "
        >
          按已保存配置导出
        </button>
      </div>
    </form>
    <p v-if="exported" role="status">
      {{ exported.changed ? "已导出" : "快照已是最新" }} · {{ exported.branch }} · <span :title="exported.commitSha">{{ exported.commitSha && shortSha(exported.commitSha) }}</span>
    </p>
  </section>
</template>
