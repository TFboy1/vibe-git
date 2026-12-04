import type { DatabaseSync } from "node:sqlite";
import type { VNextADR, VNextClause, VNextRun } from "@vibe-git/protocol";
import { transaction } from "../db/database.js";
import { notFound } from "../domain/errors.js";
export class RunStore {
  constructor(readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS vnext_runs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS vnext_clauses(clause_id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS vnext_ledger(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,clause_id TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS vnext_ledger_no_update BEFORE UPDATE ON vnext_ledger
        BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
      CREATE TRIGGER IF NOT EXISTS vnext_ledger_no_delete BEFORE DELETE ON vnext_ledger
        BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
      CREATE TABLE IF NOT EXISTS vnext_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL,kind TEXT NOT NULL,actor_id TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS vnext_events_by_run ON vnext_events(run_id,seq);
    `);
  }
  tx<T>(action: () => T): T {
    return transaction(this.db, action);
  }
  get(id: string): VNextRun {
    const row = this.db.prepare("SELECT data FROM vnext_runs WHERE id=?").get(id);
    if (!row) throw notFound("Run 不存在");
    return JSON.parse(String(row.data));
  }
  list(): VNextRun[] {
    return this.db
      .prepare("SELECT data FROM vnext_runs ORDER BY rowid DESC")
      .all()
      .map((row) => JSON.parse(String(row.data)));
  }
  clauses(): VNextClause[] {
    return this.db
      .prepare("SELECT data FROM vnext_clauses ORDER BY clause_id")
      .all()
      .map((row) => JSON.parse(String(row.data)));
  }
  ledger(): VNextADR[] {
    return this.db
      .prepare("SELECT data FROM vnext_ledger ORDER BY rowid DESC")
      .all()
      .map((row) => JSON.parse(String(row.data)));
  }
  save(run: VNextRun, actor: string, kind: string): VNextRun {
    run.revision++;
    this.db
      .prepare("INSERT INTO vnext_runs VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(run.id, JSON.stringify(run));
    this.db
      .prepare("INSERT INTO vnext_events(run_id,kind,actor_id,created_at) VALUES(?,?,?,?)")
      .run(run.id, kind, actor, new Date().toISOString());
    return run;
  }
  publish(clause: VNextClause, entry: VNextADR): void {
    this.db
      .prepare("INSERT INTO vnext_ledger(id,run_id,clause_id,data) VALUES(?,?,?,?)")
      .run(entry.id, entry.runId, clause.clauseId, JSON.stringify(entry));
    this.db
      .prepare(
        "INSERT INTO vnext_clauses(clause_id,data) VALUES(?,?) ON CONFLICT(clause_id) DO UPDATE SET data=excluded.data"
      )
      .run(clause.clauseId, JSON.stringify(clause));
  }
}
