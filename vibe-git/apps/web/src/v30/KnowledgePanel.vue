<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { v30 as V } from "@vibe-git/protocol";
import { shortSha, anchorLabel } from "./labels";
import { useVNext } from "./store";

const repoForm = ref<HTMLDetailsElement>(), docForm = ref<HTMLDetailsElement>();
const s = useVNext(),
  base = s.base;
const loading = ref(true), loadFailed = ref(false), reading = ref(false), message = ref("");
const canEdit = computed(() => s.data?.canEditRoles);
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
const selectedDoc = ref<V.IndexedDocument>();
const existingDoc = computed(() => docs.value.find(d => d.docId === doc.docId));
const currentMirror = computed(() => editing.value ? mirrors.value.find(m => m.repoId === form.repoId) : undefined);
const requiresCredential = computed(() => form.kind !== "none" && form.kind !== currentMirror.value?.credentialKind);
watch(() => form.kind, () => { form.credential = ""; }, { flush: "sync" });
const config = reactive({ remote: "", branch: "docs/vibe-git-spec", autoExport: false }),
  exported = ref<V.GitExportResult>(), savedConfig = ref<V.GitExportConfig>();
const canExport = computed(() => savedConfig.value?.remote === config.remote &&
  savedConfig.value.branch === config.branch && savedConfig.value.autoExport === config.autoExport);
const mode = ref<"tree" | "symbol" | "semantic">("tree"),
  query = ref(""),
  repoId = ref(""),
  searched = ref(false);
const entries = ref<V.RepoTreeEntry[]>([]),
  declarations = ref<V.InterfaceDeclarationEntry[]>([]),
  hits = ref<(V.SymbolSearchHit | V.SemanticSearchHit)[]>([]),
  truncated = ref(false);
const mirrorPath = (id: string) => base + "/mirrors/" + encodeURIComponent(id);
async function load() {
  [mirrors.value, docs.value] = await Promise.all([
    s.api<V.RepositoryMirror[]>(base + "/mirrors"),
    s.api<V.IndexedDocument[]>(base + "/docs")
  ]);
  if (!mirrors.value.some(m => m.repoId === repoId.value)) repoId.value = "";
  resetSearch();
}
function applyConfig(c: V.GitExportConfig) {
  savedConfig.value = c;
  Object.assign(config, { remote: c.remote, branch: c.branch, autoExport: c.autoExport });
  exported.value = undefined;
}
let mounted = true;
onBeforeUnmount(() => { mounted = false; });
async function init() {
  if (loadFailed.value) s.error = "";
  loading.value = true;
  loadFailed.value = false;
  try {
    const [, result] = await Promise.all([load(), s.api<{ config: V.GitExportConfig | null }>(base + "/git-export")]);
    if (result.config) applyConfig(result.config);
  } catch (e) {
    loadFailed.value = true;
    if (mounted) s.fail(e);
  } finally {
    loading.value = false;
  }
}
onMounted(init);
async function saveConfig() {
  applyConfig(await s.api<V.GitExportConfig>(base + "/git-export", "PUT", config));
}
async function exportNow() {
  if (!canExport.value || !window.confirm("将当前规范与决议推送至 " + config.remote + " 的 " + config.branch + " 分支？")) return;
  exported.value = undefined;
  exported.value = await s.api(base + "/git-export", "POST");
}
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
  if (m) void nextTick(() => repoForm.value?.querySelector<HTMLInputElement>("input:not(:disabled)")?.focus());
}
async function saveMirror() {
  const removeCredential = form.kind === "none" && currentMirror.value?.credentialKind && currentMirror.value.credentialKind !== "none";
  if (removeCredential && !window.confirm("确认删除仓库「" + form.repoId + "」已保存的读取凭据？")) return;
  if (requiresCredential.value && !form.credential.trim()) throw new Error("切换认证方式后需要填写对应的读取凭据。");
  message.value = "";
  const data = {
    branch: form.branch,
    moduleIds: [...new Set(form.modules.split(/[,，、]/).map(x => x.trim()).filter(Boolean))],
    syncIntervalSec: form.interval,
    ...(form.credential || removeCredential
      ? { credential: { kind: form.kind, value: form.credential || undefined } }
      : {}),
    ...(form.hook ? { webhookSecret: form.hook } : {})
  };
  try {
    if (editing.value) {
      await s.api(mirrorPath(form.repoId), "PATCH", data);
      message.value = "已保存 " + form.repoId + " 的配置。同步后可查看最新索引。";
    } else {
      await s.api(base + "/mirrors", "POST", { ...data, repoId: form.repoId, remote: form.remote });
      message.value = "已添加并同步 " + form.repoId + "。";
    }
    edit();
  } catch (e) {
    const created = !editing.value && !mirrors.value.some(m => m.repoId === form.repoId);
    await load().catch(() => {});
    if (created && mirrors.value.some(m => m.repoId === form.repoId)) {
      edit(mirrors.value.find(m => m.repoId === form.repoId));
      throw new Error("仓库配置已保存，但首次同步未完成。请检查配置后重试同步。" + (e as Error).message);
    }
    throw e;
  } finally {
    form.credential = "";
    form.hook = "";
  }
  await load();
}
async function sync(id: string) {
  message.value = "";
  await s.api(mirrorPath(id) + "/sync", "POST");
  message.value = "已同步 " + id + "。";
  await load();
}
async function remove(id: string) {
  if (!window.confirm("删除 " + id + " 的镜像？引用该镜像的代码锚点将无法验证。")) return;
  await s.api(mirrorPath(id), "DELETE");
  message.value = "已删除 " + id + " 的镜像。";
  if (form.repoId === id) edit();
  await load();
}
async function readFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file || reading.value) return;
  input.value = "";
  if (doc.markdown.trim() && !window.confirm("用「" + file.name + "」替换当前未保存的文档内容？")) return;
  reading.value = true;
  s.error = "";
  try {
    if (file.size > V.MAX_REQUEST_BYTES) throw new Error("文件超过服务的 " + V.MAX_REQUEST_BYTES / 1024 + " KiB 请求上限，请分篇上传。");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (!text.trim()) throw new Error("所选文件没有正文，请检查内容。");
    const replacing = !!doc.markdown.trim();
    Object.assign(doc, {
      docId: replacing ? file.name : doc.docId || file.name,
      title: replacing ? file.name : doc.title || file.name,
      markdown: text
    });
  } catch (e) {
    if (mounted) s.fail(e instanceof TypeError ? "文件读取失败，请选择 UTF-8 编码的 Markdown 文件。" : e);
  } finally {
    reading.value = false;
  }
}
async function preview(d: V.IndexedDocument) {
  sections.value = await s.api(base + "/docs/" + encodeURIComponent(d.docId) + "/sections?revision=" + d.revision);
  selectedDoc.value = d;
}
async function upload() {
  const expectedRevision = existingDoc.value?.revision ?? 0;
  if (expectedRevision && !window.confirm("「" + doc.docId + "」已有 r" + expectedRevision + "，确定新增一个修订版本？")) return;
  let saved: V.IndexedDocument;
  try {
    saved = await s.api(base + "/docs", "POST", { ...doc, expectedRevision });
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "REVISION_CONFLICT") await load().catch(() => {});
    throw e;
  }
  Object.assign(doc, { docId: "", title: "", markdown: "" });
  if (docForm.value) docForm.value.open = false;
  try {
    await Promise.all([load(), preview(saved)]);
  } catch {
    throw new Error("文档已保存为 r" + saved.revision + "，但预览加载失败。请重新打开设置查看，无需再次上传。");
  }
}
function resetSearch() {
  hits.value = [];
  entries.value = [];
  declarations.value = [];
  truncated.value = false;
  searched.value = false;
}
watch([mode, query, repoId], resetSearch);
async function search() {
  const filter = repoId.value ? { repoId: repoId.value } : {};
  resetSearch();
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
  <div class="vn-settings-stack" :aria-busy="loading">
    <p v-if="loading" class="vn-muted" role="status">正在读取仓库和文档…</p>
    <p v-else-if="loadFailed" role="status">仓库和文档加载失败。<button @click="init">重试</button></p>
    <template v-else>
    <p v-if="!canEdit" class="vn-note">可浏览文档和检索索引。仓库、文档与导出配置由空间管理员维护。</p>
    <section class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h3>代码仓库</h3>
        <p class="vn-field-hint">关联只读 Git 仓库镜像，让 AI 在讨论时直接核对真实文件与接口，不再凭空猜测。</p>
      </div>
      <p v-if="!mirrors.length" class="vn-empty-hint">还没有关联代码仓库。<template v-if="canEdit">点击下方「添加代码仓库」即可接入。</template></p>
      <div v-else class="vn-repo-list">
        <article v-for="m in mirrors" :key="m.repoId" class="vn-repo-row">
          <div class="vn-repo-meta">
            <div class="vn-repo-title">
              <strong>{{ m.repoId }}</strong>
              <span class="vn-pill-meta">{{ m.branch }}</span>
              <code class="vn-sha-chip" :title="m.commitSha ?? undefined">{{ m.commitSha ? shortSha(m.commitSha) : "等待首次同步" }}</code>
            </div>
            <small v-if="m.webhookEnabled" class="vn-repo-hook">Webhook：/api/v30{{ mirrorPath(m.repoId) }}/webhook</small>
          </div>
          <div v-if="canEdit" class="vn-actions">
            <button :disabled="s.busy" @click="s.act(() => sync(m.repoId))">同步</button>
            <button :disabled="s.busy" @click="edit(m)">编辑</button>
            <button class="vn-danger" :disabled="s.busy" @click="s.act(() => remove(m.repoId))">删除</button>
          </div>
        </article>
      </div>
      <p v-if="message" role="status" class="vn-connected">{{ message }}</p>
      <details v-if="canEdit" ref="repoForm" class="vn-sub-details">
        <summary>{{ editing ? "编辑仓库" : "添加代码仓库" }}</summary>
        <form class="vn-sub-form" :inert="s.busy" @submit.prevent="s.act(saveMirror)">
          <div class="vn-form-row-2">
            <label>仓库标识<input v-model.trim="form.repoId" required maxlength="100" :disabled="editing" placeholder="例如：web-app" /></label>
            <label>基线分支<input v-model.trim="form.branch" required placeholder="HEAD 或 main" /></label>
          </div>
          <label
            >Git 地址<input
              v-model.trim="form.remote"
              required
              :disabled="editing"
              placeholder="HTTPS、ssh:// 或本机仓库路径"
          /></label>
          <details class="vn-sub-details">
            <summary>模块、定时同步与凭据</summary>
            <div class="vn-form-row-2">
              <label>模块（逗号分隔）<input v-model="form.modules" placeholder="选填，例如：auth, billing" /></label>
              <label
                >同步间隔（秒，0 为关闭）<input type="number" required min="0" max="2147483" v-model.number="form.interval"
              /></label>
            </div>
            <label
              >认证方式<select v-model="form.kind">
                <option value="none">无（公开或本机免密仓库）</option>
                <option value="access_token">只读 Access Token</option>
                <option value="deploy_key">只读 SSH Deploy Key</option>
              </select></label
            >
            <label v-if="form.kind === 'access_token'"
              >Access Token<input
                type="password"
                autocomplete="new-password"
                v-model="form.credential"
                :required="requiresCredential"
            /></label>
            <label v-if="form.kind === 'deploy_key'"
              >SSH 私钥<textarea v-model="form.credential" :required="requiresCredential" autocomplete="off" />
            </label>
            <small v-if="editing && !requiresCredential && form.kind !== 'none'">留空沿用已保存的仓库读取凭据。</small>
            <label>Webhook 签名密钥<input type="password" maxlength="512" autocomplete="new-password" v-model="form.hook" placeholder="选填，用于自动推送触发同步" /></label>
          </details>
          <div class="vn-actions">
            <button :disabled="s.busy || !form.repoId || !form.remote || !form.branch">{{ editing ? "保存配置" : "添加并同步" }}</button>
            <button v-if="editing" type="button" :disabled="s.busy" @click="edit()">取消编辑</button>
          </div>
        </form>
      </details>
    </section>

    <section class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h2>PRD 与设计文档</h2>
        <p class="vn-field-hint">上传 Markdown 需求或设计说明，讨论与验收时可直接精确引用到对应章节。</p>
      </div>
      <p v-if="!docs.length" class="vn-empty-hint">还没有上传文档，上传后可按章节快速预览与检索。</p>
      <div v-else class="vn-actions">
        <button
          v-for="d in docs"
          :key="d.docId"
          :disabled="s.busy"
          :aria-pressed="selectedDoc?.docId === d.docId && selectedDoc.revision === d.revision"
          @click="s.act(() => preview(d), { reload: false })"
        >
          {{ d.title }} · r{{ d.revision }}{{ d.archived ? "（已归档）" : "" }}
        </button>
      </div>
      <div v-if="selectedDoc" class="vn-doc-sections">
        <header class="vn-head">
          <strong role="status">{{ selectedDoc.title }} · r{{ selectedDoc.revision }}</strong>
          <button @click="selectedDoc = undefined; sections = []">收起预览</button>
        </header>
        <p v-if="!sections.length" class="vn-muted">此版本没有可预览的章节。</p>
        <details v-for="sec in sections" :key="sec.citation" class="vn-sub-details">
          <summary>{{ sec.title }} · {{ sec.citation }}</summary>
          <p class="vn-verbatim" v-for="(p, i) in sec.paragraphs" :key="i">{{ p }}</p>
        </details>
      </div>
      <details v-if="canEdit" ref="docForm" class="vn-sub-details">
        <summary>上传 PRD 文档</summary>
        <form class="vn-sub-form" :inert="reading || s.busy" @submit.prevent="s.act(upload)">
          <label>Markdown 文件<input type="file" accept=".md,.markdown,text/markdown" @change="readFile" /></label>
          <div class="vn-form-row-2">
            <label>文档标识（沿用标识可新增修订）<input v-model.trim="doc.docId" required placeholder="例如：session-prd" /></label>
            <label>标题<input v-model.trim="doc.title" required placeholder="例如：会话续期 PRD" /></label>
          </div>
          <label>Markdown 原文<textarea v-model="doc.markdown" required placeholder="选择文件后自动填充，也可直接粘贴 Markdown" /></label>
          <p v-if="existingDoc" class="vn-field-hint">该标识已用于「{{ existingDoc.title }}」r{{ existingDoc.revision }}。另存文档请更换标识。</p>
          <div class="vn-form-foot">
            <button :disabled="s.busy || reading || !doc.docId || !doc.title || !doc.markdown.trim()">{{ reading ? "读取中…" : existingDoc ? "新增修订并索引" : "保存并索引" }}</button>
          </div>
        </form>
      </details>
    </section>

    <section class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h2>中心索引</h2>
        <p class="vn-field-hint">测试 AI 能否准确查到代码目录、符号接口或 PRD 原文片段。</p>
      </div>
      <form class="vn-index-bar" :inert="s.busy" @submit.prevent="s.act(search, { reload: false })">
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
          }}<input v-model.trim="query" :required="mode !== 'tree'" :placeholder="mode === 'tree' ? '例如：src' : '输入关键词或接口路径'" /></label
        >
        <button :disabled="s.busy || (mode !== 'tree' && !query)">检索</button>
      </form>
      <p v-if="searched && !entries.length && !hits.length && !declarations.length" class="vn-empty-hint" role="status">没有找到匹配结果，可以换个关键词试试。</p>
      <div v-if="entries.length" class="vn-index-entries">
        <code v-for="e in entries" :key="e.repoId + e.path"
          >{{ e.repoId }} / {{ e.path }}{{ e.kind === "directory" ? "/" : "" }}</code
        >
      </div>
      <div v-if="declarations.length || hits.length" class="vn-index-hits">
        <article v-for="d in declarations" :key="d.citation + d.name" class="vn-hit-card">
          <div class="vn-hit-head"><strong>{{ d.name }}</strong><code>{{ anchorLabel(d.anchor) }}</code></div>
          <code>{{ d.declaration }}</code>
        </article>
        <article v-for="(h, i) in hits" :key="i" class="vn-hit-card">
          <code>{{ anchorLabel(h.anchor) }}</code>
          <p class="vn-verbatim">{{ h.snippet }}</p>
        </article>
      </div>
      <small v-if="truncated" class="vn-field-hint">结果较多已截断，可输入更具体的目录范围缩小查询。</small>
    </section>

    <section v-if="canEdit" class="vn-panel vn-setting-section">
      <div class="vn-sec-head">
        <h2>规范与 ADR 导出</h2>
        <p class="vn-field-hint">当议题达成共识并冻结后，把最终规范与决议快照自动提交到指定的 Git 仓库分支。</p>
      </div>
      <form class="vn-sub-form" :inert="s.busy" @submit.prevent="s.act(saveConfig, { reload: false })">
        <div class="vn-form-row-2">
          <label>目标 Git 仓库<input v-model.trim="config.remote" required placeholder="输入可推送的 Git 仓库地址" /></label>
          <label>目标分支<input v-model.trim="config.branch" required placeholder="docs/vibe-git-spec" /></label>
        </div>
        <label class="vn-check"><input v-model="config.autoExport" type="checkbox" />议题冻结时自动导出</label>
        <div class="vn-actions">
          <button :disabled="s.busy || !config.remote || !config.branch || canExport">保存配置</button>
          <button type="button" :disabled="s.busy || !canExport" @click="s.act(exportNow, { reload: false })">按已保存配置导出</button>
          <small role="status">{{ canExport ? "配置已保存" : "请先保存当前配置" }}</small>
        </div>
      </form>
      <p v-if="exported && canExport" role="status" class="vn-field-hint">
        {{ exported.changed ? "已导出" : "快照已是最新" }} · {{ exported.branch }} · <span :title="exported.commitSha">{{ exported.commitSha && shortSha(exported.commitSha) }}</span>
      </p>
    </section>
    </template>
  </div>
</template>
