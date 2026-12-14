// The v30 store is independent of the legacy host database in PostgreSQL mode.
const documents = [
  "spaces",
  "feishu_configs",
  "feishu_threads",
  "repo_mirrors",
  "documents",
  "git_exports",
  "members",
  "runs",
  "grills",
  "messages",
  "cards",
  "ledger",
  "clauses",
  "contracts",
  "tasks",
  "byok_configs",
  "dispatch_jobs",
  "local_runners",
  "task_signals",
  "signoffs",
  "im_configs",
  "im_deliveries",
  "rbac",
  "archives"
];
const relations = (
  postgres: boolean
) => `      CREATE TABLE IF NOT EXISTS v30_document_sections(spaceId TEXT,docId TEXT,revision INTEGER,sectionId TEXT,data TEXT NOT NULL,
        ${postgres ? "rowid BIGSERIAL," : ""} PRIMARY KEY(spaceId,docId,revision,sectionId));
      CREATE TABLE IF NOT EXISTS v30_index_files(spaceId TEXT,repoId TEXT,path TEXT,parent TEXT,kind TEXT,oid TEXT,
        lineCount INTEGER, declarations TEXT NOT NULL, body TEXT, PRIMARY KEY(spaceId,repoId,path));
      CREATE INDEX IF NOT EXISTS v30_index_children ON v30_index_files(spaceId,repoId,parent,path);
      CREATE TABLE IF NOT EXISTS v30_index_chunks(spaceId TEXT,kind TEXT,sourceId TEXT,citation TEXT,anchor TEXT,body TEXT,terms TEXT,
        embedding TEXT, externalEmbedding TEXT, part INTEGER, ${postgres ? "rowid BIGSERIAL," : ""} PRIMARY KEY(spaceId,kind,sourceId,citation,part));
      CREATE TABLE IF NOT EXISTS v30_feishu_events(spaceId TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(spaceId,id));
      CREATE TABLE IF NOT EXISTS v30_assistant_pending(id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, memberId TEXT NOT NULL,
        expiresAt BIGINT NOT NULL, action TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v30_feishu_bindings(spaceId TEXT, appId TEXT, openId TEXT, memberId TEXT NOT NULL,
        PRIMARY KEY(spaceId,appId,openId), UNIQUE(spaceId,appId,memberId));
      CREATE TABLE IF NOT EXISTS v30_feishu_cards(spaceId TEXT, target TEXT, appId TEXT NOT NULL, recipient TEXT NOT NULL,
        messageId TEXT, pending TEXT, PRIMARY KEY(spaceId,target));
      CREATE TABLE IF NOT EXISTS v30_index_models(spaceId TEXT PRIMARY KEY, chunkCount INTEGER, df TEXT);
      CREATE TABLE IF NOT EXISTS v30_access (digest TEXT PRIMARY KEY, spaceId TEXT NOT NULL, memberId TEXT);
      CREATE TABLE IF NOT EXISTS v30_vault(memberId TEXT PRIMARY KEY, wrapped TEXT NOT NULL, ciphertext TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v30_events(cursor ${postgres ? "BIGSERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT"}, spaceId TEXT NOT NULL,runId TEXT,kind TEXT NOT NULL,entityId TEXT NOT NULL,createdAt TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS v30_events_space ON v30_events(spaceId,cursor);
      CREATE TABLE IF NOT EXISTS v30_event_notices(cursor BIGINT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v30_usage(turnId TEXT PRIMARY KEY,runId TEXT NOT NULL,memberId TEXT NOT NULL,role TEXT NOT NULL,
        provider TEXT NOT NULL,model TEXT NOT NULL,input INTEGER NOT NULL,output INTEGER NOT NULL,status TEXT NOT NULL,createdAt TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS v30_usage_run ON v30_usage(runId,role);
      CREATE TABLE IF NOT EXISTS v30_snapshots(runId TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v30_submissions(runId TEXT,memberId TEXT,submissionId TEXT,digest TEXT, PRIMARY KEY(runId,memberId));
      CREATE TABLE IF NOT EXISTS v30_round_steps(runId TEXT, round INTEGER, step INTEGER, PRIMARY KEY(runId,round,step));
      CREATE TABLE IF NOT EXISTS v30_interviews(runId TEXT,memberId TEXT,data TEXT NOT NULL,PRIMARY KEY(runId,memberId));

      CREATE TABLE IF NOT EXISTS v30_pending(spaceId TEXT NOT NULL, runId TEXT NOT NULL, memberId TEXT NOT NULL,
        kind TEXT NOT NULL, targetId TEXT NOT NULL, summary TEXT NOT NULL, dueAt BIGINT NOT NULL,
        PRIMARY KEY(spaceId,runId,memberId,kind,targetId));
      CREATE INDEX IF NOT EXISTS v30_pending_due ON v30_pending(dueAt);
      CREATE TABLE IF NOT EXISTS v30_tickets(digest TEXT PRIMARY KEY, spaceId TEXT NOT NULL, runId TEXT NOT NULL,
        memberId TEXT NOT NULL, targetKind TEXT NOT NULL, targetId TEXT NOT NULL, expiresAt TEXT NOT NULL, consumedAt TEXT);
      CREATE TABLE IF NOT EXISTS v30_budget_audit(runId TEXT NOT NULL, threshold INTEGER NOT NULL, usedTokens INTEGER NOT NULL,
        tokenBudget INTEGER NOT NULL, createdAt TEXT NOT NULL, PRIMARY KEY(runId,threshold));`;
const immutable = { ledger: ["scope", "id"], archives: ["scope", "id"], budget_audit: ["runId", "threshold"] };
export function storageSchema(postgres = false) {
  const order = postgres ? ", rowid BIGSERIAL" : "";
  const sql = documents
    .map(
      (table) => `CREATE TABLE IF NOT EXISTS v30_${table} (
    scope TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL CHECK(${postgres ? "data::jsonb IS NOT NULL" : "json_valid(data)"}), PRIMARY KEY(scope,id)${order});`
    )
    .join("\n");
  const view = postgres ? "CREATE OR REPLACE VIEW" : "CREATE VIEW IF NOT EXISTS";
  const guards = Object.entries(immutable)
    .map(([table, keys]) =>
      postgres
        ? `DROP TRIGGER IF EXISTS v30_${table}_immutable ON v30_${table};
     CREATE TRIGGER v30_${table}_immutable BEFORE UPDATE OR DELETE ON v30_${table} FOR EACH ROW EXECUTE FUNCTION v30_immutable();`
        : `CREATE TRIGGER IF NOT EXISTS v30_${table}_no_update BEFORE UPDATE ON v30_${table} BEGIN SELECT RAISE(ABORT,'immutable ${table === "ledger" ? "ADR" : table}'); END;
     CREATE TRIGGER IF NOT EXISTS v30_${table}_no_delete BEFORE DELETE ON v30_${table} BEGIN SELECT RAISE(ABORT,'immutable ${table === "ledger" ? "ADR" : table}'); END;
     CREATE TRIGGER IF NOT EXISTS v30_${table}_no_replace BEFORE INSERT ON v30_${table}
       WHEN EXISTS(SELECT 1 FROM v30_${table} WHERE ${keys.map((k) => k + "=NEW." + k).join(" AND ")}) BEGIN SELECT RAISE(ABORT,'immutable ${table === "ledger" ? "ADR" : table}'); END;`
    )
    .join("\n");
  // Provider turns reserve a bound, then settle exactly once. Local turns are inserted already settled.
  const usageGuards = postgres
    ? `CREATE OR REPLACE FUNCTION v30_settle_usage() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF TG_OP = 'DELETE' OR OLD.status <> 'pending' THEN RAISE EXCEPTION 'immutable usage'; END IF; RETURN NEW; END; $$;
    DROP TRIGGER IF EXISTS v30_usage_immutable ON v30_usage;
    CREATE TRIGGER v30_usage_immutable BEFORE UPDATE OR DELETE ON v30_usage FOR EACH ROW EXECUTE FUNCTION v30_settle_usage();`
    : `CREATE TRIGGER IF NOT EXISTS v30_usage_no_update BEFORE UPDATE ON v30_usage WHEN OLD.status <> 'pending'
         BEGIN SELECT RAISE(ABORT,'immutable usage'); END;
       CREATE TRIGGER IF NOT EXISTS v30_usage_no_delete BEFORE DELETE ON v30_usage BEGIN SELECT RAISE(ABORT,'immutable usage'); END;
       CREATE TRIGGER IF NOT EXISTS v30_usage_no_replace BEFORE INSERT ON v30_usage WHEN EXISTS(SELECT 1 FROM v30_usage WHERE turnId=NEW.turnId)
         BEGIN SELECT RAISE(ABORT,'immutable usage'); END;`;
  return [
    sql,
    relations(postgres),
    usageGuards,
    view + " v30_canonical_clauses AS SELECT * FROM v30_clauses;",
    view + " v30_grill_trees AS SELECT * FROM v30_grills;",
    postgres
      ? `CREATE OR REPLACE FUNCTION v30_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'immutable'; END; $$;
      CREATE OR REPLACE FUNCTION v30_json_extract(doc text, path text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
      SELECT doc::jsonb #>> string_to_array(substr(path,3),'.') $$;
      CREATE OR REPLACE FUNCTION v30_json_set(doc text, path text, val text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
      SELECT jsonb_set(doc::jsonb,string_to_array(substr(path,3),'.'),to_jsonb(val))::text $$;
      CREATE OR REPLACE FUNCTION v30_json_each(doc text, path text DEFAULT '$') RETURNS TABLE(value text) LANGUAGE sql IMMUTABLE AS $$
      SELECT item #>> '{}' FROM jsonb_array_elements(CASE WHEN path='$' THEN doc::jsonb ELSE doc::jsonb #> string_to_array(substr(path,3),'.') END) AS item $$;`
      : "",
    guards
  ].join("\n");
}
export const V30_PG_SCHEMA = storageSchema(true);
