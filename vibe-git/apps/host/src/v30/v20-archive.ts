import type { DatabaseSync } from "node:sqlite";
import type { v30 as V } from "@vibe-git/protocol";
import { forbidden, notFound } from "../domain/errors.js";
import { V20Repository } from "../v20/repository.js";
import { hash, now, type Repository } from "./repository.js";

const collections = {
  versions: ["v20_requirement_versions", "revision"],
  documents: ["v20_documents", "id"],
  alignments: ["v20_alignments", "id"],
  draftVersions: ["v20_alignment_draft_versions", "alignment_id,revision"],
  workstreams: ["v20_workstreams", "id"],
  stages: ["v20_stages", "sequence"],
  tasks: ["v20_stage_tasks", "id"],
  contracts: ["v20_interface_contracts", "id"],
  pullRequests: ["v20_pull_requests", "id"],
  changes: ["coordination_changes", "id"],
  reviews: ["v20_impact_reviews", "id"],
  nodes: ["v20_nodes", "id"]
} as const;
export function migrateV20(
  repo: Repository,
  source: DatabaseSync,
  space: string,
  captainToken: string
): V.LegacyV20MigrationResult {
  repo.get("spaces", "", space);
  const legacy = new V20Repository(source);
  // Each host has one legacy room. Destination space membership alone grants no access to its contents.
  source.exec("BEGIN");
  let content: V.LegacyV20Archive["content"], roomId: string;
  try {
    const captain = legacy.getNodeByCredentialHash(hash(captainToken));
    if (captain?.role !== "captain" || captain.revoked) throw forbidden("需要源房间队长凭证");
    const room = legacy.room();
    if (!room) throw notFound("找不到 v0.20 房间");
    roomId = room.id;
    const rows = Object.fromEntries(
      Object.entries(collections).map(([name, [table, order]]) => [
        name,
        source
          .prepare("SELECT data FROM " + table + " ORDER BY " + order)
          .all()
          .map((r) => JSON.parse(String(r.data)))
      ])
    ) as Omit<V.LegacyV20Archive["content"], "requirement" | "revision">;
    content = { requirement: legacy.requirementMarkdown(), revision: legacy.requirementRevision(), ...rows };
    source.exec("COMMIT");
  } catch (e) {
    source.exec("ROLLBACK");
    throw e;
  }
  const sha256 = hash(JSON.stringify(content)),
    id = hash(JSON.stringify([roomId, sha256]));
  return repo.atomic(() => {
    const old = repo.find("archives", space, id);
    if (old) return { archive: old, created: false };
    const archive = repo.put("archives", space, id, {
      id,
      spaceId: space,
      sourceRoomId: roomId,
      sha256,
      createdAt: now(),
      content
    });
    repo.event(space, null, "archive.created", id);
    return { archive, created: true };
  });
}
