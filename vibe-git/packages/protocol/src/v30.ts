import { Type as T, type Static, type TProperties, type TSchema } from "@sinclair/typebox";
import { Ajv, type ValidateFunction } from "ajv";
export * from "./v30-assistant.js";

export const MAX_REQUEST_BYTES = 600 * 1024;

// Each exported schema is also the source of its wire type.
export const object = <P extends TProperties>(properties: P) => T.Object(properties, { additionalProperties: false });
export const choice = <V extends string>(...values: V[]) => T.Unsafe<V>({ type: "string", enum: values });
export const str = T.String({ minLength: 1, pattern: "\\S" });
export const ids = T.Array(str, { uniqueItems: true });
const positive = T.Integer({ minimum: 1 }),
  count = T.Integer({ minimum: 0 });
const optional = T.Optional,
  nullable = T.Union([str, T.Null()]);
export const DomainRole = choice("pm", "design", "frontend", "backend", "mobile", "infra", "qa", "lead");
export type DomainRole = Static<typeof DomainRole>;
export const DelegationMode = choice("strict", "tiered", "autonomous_ratify");
export type DelegationMode = Static<typeof DelegationMode>;
export const EpistemicTier = choice("HARD", "FLEXIBLE", "DELEGATED", "OPEN_Q");
export type EpistemicTier = Static<typeof EpistemicTier>;
export const Provider = choice("openai", "anthropic", "google", "openai_compatible");
export const ComputeBackendSpec = object({
  kind: choice("api_key", "codex_local", "orca_orchestration"),
  credentialVaultRef: optional(str),
  provider: optional(Provider),
  model: optional(str),
  baseUrl: optional(str),
  orcaAgentId: optional(str),
  orcaEnvironment: optional(str),
  localRunnerNodeId: optional(str)
});
export type ComputeBackendSpec = Static<typeof ComputeBackendSpec>;
export const hostCodexNodeId = "host-local-codex";
export const isHostCodex = (spec: ComputeBackendSpec) =>
  spec.kind === "codex_local" && spec.localRunnerNodeId === hostCodexNodeId;
export const canRunOnHost = (spec: ComputeBackendSpec) =>
  isHostCodex(spec) || (spec.kind === "api_key" && !!spec.credentialVaultRef);
export interface CodexStatus {
  status: "available" | "connecting" | "login_required" | "unavailable";
  localHostAllowed: boolean;
  defaultModel?: string;
  verificationUrl?: string;
  userCode?: string;
  reason?: string;
}
export const MemberComputeBackendConfig = object({
  primary: ComputeBackendSpec,
  fallback: optional(T.Union([ComputeBackendSpec, T.Null()]))
});
export type MemberComputeBackendConfig = Static<typeof MemberComputeBackendConfig>;
export const ImPlatform = choice("feishu", "wecom", "dingtalk", "slack");
export type ImPlatform = Static<typeof ImPlatform>;
export const ImHighPriorityEventKind = choice(
  "HUMAN_ASK_REQUIRED",
  "DECISION_CARD_ASSIGNED",
  "SIGNOFF_READY",
  "LOCAL_RUNNER_OFFLINE"
);
export type ImHighPriorityEventKind = Static<typeof ImHighPriorityEventKind>;
export const ImWebhookConfig = object({
  spaceId: str,
  memberId: str,
  platform: ImPlatform,
  recipient: str,
  webhookUrl: optional(str),
  appId: optional(str),
  enabled: T.Boolean()
});
export type ImWebhookConfig = Static<typeof ImWebhookConfig>;
export const ImWebhookInput = object({
  platform: ImPlatform,
  recipient: str,
  webhookUrl: str,
  appId: optional(str),
  accessToken: optional(str),
  signingSecret: optional(str),
  enabled: T.Boolean()
});
export type ImWebhookInput = Static<typeof ImWebhookInput>;
export const DeepLinkTarget = object({
  spaceId: str,
  runId: str,
  targetKind: choice("ask", "decision", "signoff", "runner", "delivery"),
  targetId: str
});
export type DeepLinkTarget = Static<typeof DeepLinkTarget>;
export const OneTimeDeepLinkTicket = object({
  ...DeepLinkTarget.properties,
  memberId: str,
  digest: T.String({ pattern: "^[0-9a-f]{64}$" }),
  expiresAt: str,
  consumedAt: nullable
});
export type OneTimeDeepLinkTicket = Static<typeof OneTimeDeepLinkTicket>;
export const ImDeliveryRecord = object({
  id: str,
  spaceId: str,
  runId: str,
  memberId: str,
  platform: ImPlatform,
  createdAt: str,
  items: T.Array(object({ kind: ImHighPriorityEventKind, targetId: str, summary: str }), { minItems: 1 }),
  status: choice("sending", "sent", "failed", "unconfirmed")
});
export type ImDeliveryRecord = Static<typeof ImDeliveryRecord>;
export const SpaceRbacRole = choice("space_admin", "sponsor", "dri", "member", "viewer");
export type SpaceRbacRole = Static<typeof SpaceRbacRole>;
export const SpaceRbacPolicy = object({
  spaceId: str,
  rbacEnabled: T.Boolean(),
  roles: T.Record(T.String(), SpaceRbacRole)
});
export type SpaceRbacPolicy = Static<typeof SpaceRbacPolicy>;
export const StorageDriverKind = choice("sqlite", "postgres");
export type StorageDriverKind = Static<typeof StorageDriverKind>;
const recordCount = object({ open: count, closed: count });
export const ClosureMetrics = object({
  activeRuns: count,
  completedRuns: count,
  asks: recordCount,
  decisions: recordCount,
  signoffs: recordCount,
  closureRate: T.Number({ minimum: 0, maximum: 1 }),
  averageClosureMs: T.Number({ minimum: 0 }),
  suppressedMessages: count
});
export type ClosureMetrics = Static<typeof ClosureMetrics>;
const totals = { input: count, output: count, total: count };
export const BudgetAuditEntry = object({
  runId: str,
  threshold: T.Union([T.Literal(80), T.Literal(100)]),
  usedTokens: count,
  tokenBudget: positive,
  createdAt: str
});
export const TokenAuditReport = object({
  spaceId: str,
  members: T.Array(object({ memberId: str, ...totals })),
  runs: T.Array(
    object({ runId: str, tokenBudget: positive, budgetedTokens: count, ...totals, closure: ClosureMetrics })
  ),
  turns: T.Array(
    object({
      runId: str,
      memberId: str,
      turnId: str,
      role: str,
      provider: str,
      model: str,
      status: str,
      createdAt: str,
      ...totals
    })
  ),
  providers: T.Array(object({ provider: str, model: str, ...totals })),
  audit: T.Array(BudgetAuditEntry),
  closure: ClosureMetrics
});
export type TokenAuditReport = Static<typeof TokenAuditReport>;
const archiveRows = T.Array(T.Record(T.String(), T.Unknown()));
export const LegacyV20Archive = object({
  id: str,
  spaceId: str,
  sourceRoomId: str,
  sha256: T.String({ pattern: "^[0-9a-f]{64}$" }),
  createdAt: str,
  content: object({
    requirement: T.String(),
    revision: count,
    versions: archiveRows,
    documents: archiveRows,
    alignments: archiveRows,
    draftVersions: archiveRows,
    workstreams: archiveRows,
    stages: archiveRows,
    tasks: archiveRows,
    contracts: archiveRows,
    pullRequests: archiveRows,
    changes: archiveRows,
    reviews: archiveRows,
    nodes: archiveRows
  })
});
export type LegacyV20Archive = Static<typeof LegacyV20Archive>;
export const LegacyV20MigrationResult = object({ created: T.Boolean(), archive: LegacyV20Archive });
export type LegacyV20MigrationResult = Static<typeof LegacyV20MigrationResult>;

export const Space = object({ id: str, name: str, createdAt: str, sharedComputeEnabled: optional(T.Boolean()) });
export type Space = Static<typeof Space>;
export interface SpaceList { spaces: Space[]; hasLegacyV20: boolean }
export interface InviteNetwork {
  lanOrigins: string[];
  publicOrigin: string | null;
  tunnelStatus: { installed: boolean; running: boolean; url: string | null };
}
export interface SpaceNotice { text: string; actorId?: string; audience?: string[] }
export const MemberProfile = object({
  displayName: str,
  kind: choice("code", "stakeholder"),
  roles: T.Array(DomainRole, { minItems: 1, uniqueItems: true }),
  ownedModuleIds: ids,
  defaultDelegationMode: DelegationMode,
  imHandles: optional(
    object({ feishu: optional(str), wecom: optional(str), dingtalk: optional(str), slack: optional(str) })
  )
});
export const Member = object({
  id: str,
  spaceId: str,
  removedAt: optional(str),
  ...MemberProfile.properties,
  computeBackend: MemberComputeBackendConfig
});
export type MemberProfile = Static<typeof MemberProfile>;
export type Member = Static<typeof Member>;
export const FactAnchor = T.Union([
  object({ kind: T.Literal("clause"), clauseId: str, revision: positive }),
  object({ kind: T.Literal("grill"), grillTreeId: str, nodeId: str }),
  object({
    kind: T.Literal("code"),
    repoId: str,
    commitSha: T.String({ pattern: "^[a-fA-F0-9]{7,64}$" }),
    path: str,
    startLine: positive,
    endLine: positive
  }),
  object({ kind: T.Literal("doc"), docId: str, revision: positive, sectionId: str })
]);
export type FactAnchor = Static<typeof FactAnchor>;
export const FactAnchorValidationResult = object({ valid: T.Boolean(), anchor: FactAnchor, reason: optional(str) });
export type FactAnchorValidationResult = Static<typeof FactAnchorValidationResult>;
export const BoundaryNode = object({
  id: str,
  parentId: nullable,
  domain: DomainRole,
  statement: str,
  tier: EpistemicTier,
  targetDomain: optional(DomainRole),
  rationale: optional(str),
  supportingAnchors: T.Array(FactAnchor),
  clauseId: str,
  moduleId: str
});
export type BoundaryNode = Static<typeof BoundaryNode>;
export const GrillTree = object({
  id: str,
  runId: str,
  ownerMemberId: str,
  revision: positive,
  delegationMode: DelegationMode,
  nodes: T.Array(BoundaryNode, { minItems: 1 }),
  attachedDocIds: ids,
  frozenAt: str,
  sha256: T.String({ pattern: "^[a-f0-9]{64}$" })
});
export type GrillTree = Static<typeof GrillTree>;
export function evaluateDelegationPolicy(mode: DelegationMode, tier: EpistemicTier | "NEW", scopeImpact = true) {
  if (tier === "HARD") return mode === "autonomous_ratify" ? "PROPOSED_OVERRIDE" : "ASK_HUMAN";
  if (tier === "DELEGATED" || tier === "OPEN_Q") return mode === "strict" ? "FACT_ONLY" : "AUTONOMOUS";
  if (mode === "strict" || (mode === "tiered" && tier === "NEW" && scopeImpact)) return "ASK_HUMAN";
  return "RECORD_CONCESSION";
}
const actor = object({ type: choice("coordinator", "member_agent", "human"), memberId: optional(str) });
export const NegotiationMessage = object({
  id: str,
  runId: str,
  round: positive,
  kind: choice(
    "CLARIFY_QUERY",
    "QUERY_RESPONSE",
    "CHALLENGE",
    "CONCESSION_PROPOSAL",
    "CONTRACT_DRAFT",
    "ASK_HUMAN",
    "HUMAN_REPLY"
  ),
  fromActor: actor,
  toActors: T.Array(actor),
  subject: str,
  body: str,
  anchors: T.Array(FactAnchor),
  invalidEvidence: optional(FactAnchorValidationResult),
  concessionRecord: optional(
    object({
      originalGrillNodeId: str,
      originalTier: EpistemicTier,
      proposedChange: str,
      requiresExplicitSignoff: T.Boolean()
    })
  ),
  inReplyToId: optional(str),
  createdAt: str
});
export type NegotiationMessage = Static<typeof NegotiationMessage>;
export const FeishuConnectionMode = choice("long_connection", "webhook");
export type FeishuConnectionMode = Static<typeof FeishuConnectionMode>;
export const FeishuBridgeStatus = choice("disconnected", "connecting", "connected", "error");
export type FeishuBridgeStatus = Static<typeof FeishuBridgeStatus>;
export const FeishuBridgeConfig = object({
  spaceId: str, enabled: T.Boolean(), connectionMode: FeishuConnectionMode, appId: T.String(),
  hasAppSecret: T.Boolean(), hasVerificationToken: T.Boolean(), hasEncryptKey: T.Boolean(),
  apiBaseUrl: optional(str), agentRelayEnabled: T.Boolean(), agentRelayChatId: optional(str),
  reportChatEnabled: optional(T.Boolean()), reportChatId: optional(str),
  allowExternalAgentReplies: T.Boolean(), status: FeishuBridgeStatus,
  botOpenId: optional(str), botName: optional(str), lastConnectedAt: optional(str), lastError: optional(str),
  externalBots: optional(T.Array(object({ memberId: str, appId: str, openId: optional(str) })))
});
export type FeishuBridgeConfig = Static<typeof FeishuBridgeConfig>;
export const FeishuChatSummary = object({ chatId: str, name: str, description: optional(str) });
export const relayInput = object({ name: optional(T.String({ minLength: 1, maxLength: 60 })) });
export const botInput = object({ memberId: str, appId: T.String({ pattern: "^cli_[A-Za-z0-9_]{1,64}$" }),
  openId: optional(T.String({ pattern: "^ou_[A-Za-z0-9_]{1,128}$" })) });
export type FeishuChatSummary = Static<typeof FeishuChatSummary>;
export const feishuTenantScopes = [
  "im:message", "im:message:send_as_bot", "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly", "im:chat:readonly", "im:chat", "contact:user.base:readonly",
  "im:resource", "docx:document:readonly"
];
export const FeishuDomain = choice("feishu", "lark");
export const FeishuRegisterSession = object({
  sessionId: str, spaceId: str, domain: FeishuDomain,
  status: choice("starting", "awaiting_scan", "polling", "slow_down", "completed", "failed", "cancelled", "expired"),
  url: optional(str), qrSvg: optional(str), expireIn: optional(count), expiresAt: optional(str),
  botName: optional(str), botOpenId: optional(str), boundOpenId: optional(str),
  connected: optional(T.Boolean()), chats: optional(T.Array(FeishuChatSummary)), error: optional(str)
});
export type FeishuRegisterSession = Static<typeof FeishuRegisterSession>;
export const FeishuRunThread = object({ runId: str, spaceId: str, chatId: str, rootMessageId: str, threadId: optional(str), createdAt: str });
export type FeishuRunThread = Static<typeof FeishuRunThread>;
export const FeishuRelayEnvelope = object({
  version: T.Literal(1), runId: str, round: positive,
  kind: choice("CLARIFY_QUERY", "QUERY_RESPONSE", "CHALLENGE", "CONCESSION_PROPOSAL", "CONTRACT_DRAFT"),
  messageId: optional(str), inReplyToId: optional(str), memberId: optional(str), subject: str, body: str, anchors: T.Array(FactAnchor)
});
export type FeishuRelayEnvelope = Static<typeof FeishuRelayEnvelope>;
export const CircuitBreaker = choice("NO_PROGRESS", "MAX_ROUNDS", "TOKEN_BUDGET", "TIME_BUDGET");
export type CircuitBreaker = Static<typeof CircuitBreaker>;
export const BudgetState = object({
  usedTokens: count,
  warned: T.Boolean(),
  startedAt: optional(str),
  stopReason: optional(CircuitBreaker)
});
export type BudgetState = Static<typeof BudgetState>;
export const NegotiationRoundRecord = object({
  round: positive,
  phase: choice("FACTS", "CONVERGENCE", "RESIDUAL"),
  addedFacts: count,
  closedQuestions: count,
  reducedConflicts: count,
  finishedAt: str,
  stopReason: optional(CircuitBreaker)
});
export type NegotiationRoundRecord = Static<typeof NegotiationRoundRecord>;
export const Option = object({ id: str, label: str, tradeOffs: str, effortDelta: optional(str) });
export const DecisionCard = object({
  id: str,
  runId: str,
  domain: DomainRole,
  category: choice("scope", "experience", "module", "contract", "tradeoff"),
  clauseId: str,
  moduleId: str,
  title: str,
  summary: str,
  evidenceAnchors: T.Array(FactAnchor),
  approverMemberIds: ids,
  impactScope: object({ memberIds: ids, moduleIds: ids, contractIds: ids }),
  cosignerMemberIds: ids,
  tieBreakerMemberId: str,
  options: T.Array(Option, { minItems: 2, maxItems: 3 }),
  recommendedOptionId: str,
  customOptionD: optional(
    object({
      authorMemberId: str,
      statement: str,
      rationale: str,
      ambiguityCheckPassed: T.Boolean(),
      ambiguityNotes: optional(str),
      checkStatus: choice("checking", "clear", "ambiguous", "confirmed", "failed")
    })
  ),
  asyncBounceCount: count,
  microSyncBriefMarkdown: optional(str),
  selectedOutcome: optional(
    object({
      choice: choice("preset", "custom_d", "micro_sync"),
      optionId: optional(str),
      finalStatement: str,
      rationale: str,
      decidedByMemberIds: ids,
      decidedAt: str
    })
  ),
  rejectedProposals: optional(T.Array(object({ option: str, reason: str, memberId: str }))),
  status: choice(
    "OPEN",
    "VALIDATING_CUSTOM_OPTION",
    "AWAITING_COSIGN",
    "MICRO_SYNC_RECOMMENDED",
    "RESOLVED",
    "DISMISSED"
  )
});
export type DecisionCard = Static<typeof DecisionCard>;
const adrId = T.String({ pattern: "^ADR-[0-9]{4,}$" });
export const DecisionLedgerEntry = object({
  id: adrId,
  spaceId: str,
  runId: str,
  sourceCardId: optional(str),
  domain: DomainRole,
  title: str,
  context: str,
  decision: str,
  rejectedAlternatives: T.Array(object({ option: str, reason: str })),
  rationale: str,
  decidedByMemberIds: ids,
  supersedesDecisionIds: T.Array(adrId),
  affectedClauseIds: ids,
  evidenceAnchors: T.Array(FactAnchor),
  revisitCondition: optional(str),
  createdAt: str
});
export type DecisionLedgerEntry = Static<typeof DecisionLedgerEntry>;
export const CanonicalClause = object({
  clauseId: str,
  spaceId: str,
  moduleId: str,
  title: str,
  canonicalText: str,
  status: choice("ACTIVE", "DEPRECATED", "SUPERSEDED"),
  revision: positive,
  lastDecisionId: adrId,
  historyDecisionIds: T.Array(adrId),
  ownerMemberIds: ids,
  updatedAt: str
});
export type CanonicalClause = Static<typeof CanonicalClause>;
export const NegotiationConfig = object({
  maxRounds: T.Integer({ minimum: 1, maximum: 3 }),
  softOfflineTimeoutSec: positive,
  hardOfflineTimeoutSec: optional(positive),
  tokenBudget: positive,
  timeBudgetMs: positive
});
export const CrossRunOverlapWarning = object({
  conflictingRunId: str,
  ownedPaths: ids,
  touchedModuleIds: ids,
  contractIds: ids
});
export type CrossRunOverlapWarning = Static<typeof CrossRunOverlapWarning>;
export const OverlapResolution = T.Union([
  object({ action: T.Literal("release_aborted_dependency"), upstreamRunId: str, specHash: str }),
  object({
    action: T.Literal("declare_dependency"),
    dependsOnRunIds: T.Array(str, { minItems: 1, uniqueItems: true })
  }),
  object({
    action: T.Literal("adjust_boundaries"),
    tasks: T.Array(
      object({
        taskId: str,
        ownedPaths: ids,
        excludedPaths: ids,
        touchedModuleIds: ids,
        contractIds: ids
      }),
      { minItems: 1 }
    )
  })
]);
export type OverlapResolution = Static<typeof OverlapResolution>;
export const Run = object({
  id: str,
  spaceId: str,
  title: str,
  objective: str,
  sponsorMemberId: str,
  participantMemberIds: ids,
  parentRunId: optional(nullable),
  dependsOnRunIds: ids,
  overlapWarnings: optional(T.Array(CrossRunOverlapWarning)),
  actingDris: optional(T.Record(T.String(), str)),
  excludedMemberIds: optional(ids),
  status: choice(
    "GRILLING",
    "NEGOTIATING",
    "AWAITING_DECISIONS",
    "AWAITING_SIGNOFF",
    "OVERLAP_BLOCKED",
    "FROZEN_EXECUTING",
    "COMPLETED",
    "ABORTED"
  ),
  negotiationConfig: NegotiationConfig,
  currentRound: count,
  specSnapshotRevision: count,
  createdAt: str,
  frozenAt: optional(nullable),
  completedAt: optional(nullable),
  abortReason: optional(str),
  budget: BudgetState,
  rounds: T.Array(NegotiationRoundRecord),
  dispatchingRound: optional(T.Boolean()),
  waitingSince: optional(str),
  roundBaseline: optional(object({ questions: count, conflicts: count, facts: count }))
});
export type Run = Static<typeof Run>;
export const InterfaceContractV30 = object({
  id: str,
  runId: str,
  title: str,
  providerMemberId: str,
  consumerMemberIds: T.Array(str, { minItems: 1, uniqueItems: true }),
  clauseIds: ids,
  signature: str,
  errorCodes: ids,
  examples: T.Array(str),
  verificationCommands: ids,
  evidenceAnchors: T.Array(FactAnchor, { minItems: 1 })
});
export type InterfaceContractV30 = Static<typeof InterfaceContractV30>;
export const CompletionEvidence = object({
  baseSha: str,
  headSha: str,
  changedPaths: ids,
  ownershipViolations: ids,
  resolvedViolations: optional(T.Array(object({ path: str, target: nullable }))),
  commandResults: T.Array(object({ command: str, exitCode: T.Integer(), summary: T.String(), sha256: optional(str) })),
  verifiedAt: str
});
export type CompletionEvidence = Static<typeof CompletionEvidence>;
export const WorkstreamTask = object({
  id: str,
  runId: str,
  assigneeMemberId: str,
  repoId: optional(nullable),
  worktreeBranch: optional(nullable),
  baseSha: optional(str),
  title: str,
  clauseIds: ids,
  contractIds: ids,
  dependencies: T.Array(object({ upstreamTaskId: str, mode: choice("HARD", "CONTRACT"), contractId: optional(str) })),
  touchedModuleIds: optional(ids),
  ownedPaths: ids,
  excludedPaths: ids,
  verificationCommands: ids,
  status: choice("PENDING", "READY", "IN_PROGRESS", "BLOCKED", "AWAITING_VERIFY", "DONE"),
  followUpFlags: T.Array(object({ id: str, summary: str, anchors: T.Array(FactAnchor), createdAt: str })),
  completionEvidence: optional(CompletionEvidence),
  ownershipReview: optional(T.Array(object({ path: str, memberIds: ids }))),
  ownershipApprovals: optional(T.Array(object({ memberId: str, note: str, paths: ids, headSha: str })))
});
export type WorkstreamTask = Static<typeof WorkstreamTask>;
export const SignoffRecord = object({ runId: str, memberId: str, specHash: str, signedAt: str });
export type SignoffRecord = Static<typeof SignoffRecord>;
export const DraftClause = object({
  clauseId: str,
  moduleId: str,
  title: str,
  canonicalText: str,
  baseRevision: count,
  ownerMemberIds: ids,
  evidenceAnchors: T.Array(FactAnchor)
});
export type DraftClause = Static<typeof DraftClause>;
export const ZeroTranslationSpecView = object({
  runId: str,
  specHash: str,
  clauses: T.Array(DraftClause),
  deltaClauseIds: ids,
  relevantClauseIds: ids,
  concessions: T.Array(
    object({
      clauseId: str,
      originalText: str,
      canonicalText: str,
      tier: EpistemicTier,
      anchor: FactAnchor,
      evidence: T.Array(FactAnchor)
    })
  ),
  give: T.Array(InterfaceContractV30),
  get: T.Array(InterfaceContractV30),
  tasks: T.Array(WorkstreamTask),
  requiredMemberIds: ids,
  signoffs: T.Array(SignoffRecord)
});
export type ZeroTranslationSpecView = Static<typeof ZeroTranslationSpecView>;
export const RepositoryMirror = object({
  spaceId: str,
  repoId: str,
  remote: str,
  branch: str,
  moduleIds: ids,
  commitSha: nullable,
  syncedAt: nullable,
  syncIntervalSec: count,
  credentialKind: choice("none", "access_token", "deploy_key"),
  webhookEnabled: T.Boolean()
});
export type RepositoryMirror = Static<typeof RepositoryMirror>;
export const IndexedDocument = object({
  spaceId: str,
  docId: str,
  title: str,
  revision: positive,
  updatedAt: str,
  source: optional(object({ repoId: str, path: str, blobSha: str, commitSha: str })),
  archived: optional(T.Boolean())
});
export type IndexedDocument = Static<typeof IndexedDocument>;
export const DocumentSection = object({
  docId: str,
  revision: positive,
  sectionId: str,
  parentSectionId: nullable,
  title: str,
  depth: count,
  paragraphs: T.Array(str),
  citation: T.String({ pattern: "^.+@[1-9][0-9]*#sec[0-9]+(?:\\.[0-9]+)*$" }),
  anchor: FactAnchor.anyOf[3]
});
export type DocumentSection = Static<typeof DocumentSection>;
const location = { repoId: str, commitSha: str, path: str };
export const RepoTreeEntry = object({ ...location, kind: choice("directory", "file", "symlink", "submodule") });
export type RepoTreeEntry = Static<typeof RepoTreeEntry>;
const range = {
  ...location,
  startLine: positive,
  endLine: positive,
  citation: T.String({ pattern: "^.+@[a-fA-F0-9]{7,64}:.+:L[1-9][0-9]*-L[1-9][0-9]*$" }),
  anchor: FactAnchor.anyOf[2]
};
export const InterfaceDeclarationEntry = object({ ...range, name: str, declaration: str });
export type InterfaceDeclarationEntry = Static<typeof InterfaceDeclarationEntry>;
export const SymbolSearchHit = object({ ...range, snippet: T.String() });
export type SymbolSearchHit = Static<typeof SymbolSearchHit>;
export const SemanticSearchHit = object({
  citation: str,
  anchor: T.Union([FactAnchor.anyOf[2], FactAnchor.anyOf[3]]),
  snippet: str,
  score: T.Number()
});
export type SemanticSearchHit = Static<typeof SemanticSearchHit>;
export const GitExportConfig = object({ spaceId: str, remote: str, branch: str, autoExport: T.Boolean() });
export type GitExportConfig = Static<typeof GitExportConfig>;
export const GitExportResult = object({ branch: str, commitSha: str, changed: T.Boolean(), files: ids });
export type GitExportResult = Static<typeof GitExportResult>;
export const ReadOnlyTool = choice("query_central_index", "get_clause", "get_adr", "get_grill_node");
export type ReadOnlyTool = Static<typeof ReadOnlyTool>;
export const ReadOnlyToolCall = object({ tool: ReadOnlyTool, arguments: T.Record(T.String(), T.Unknown()) });
export type ReadOnlyToolCall = Static<typeof ReadOnlyToolCall>;
export const ComputeTurnRequest = object({
  turnId: str,
  runId: str,
  billingMemberId: str,
  targetActorMemberId: str,
  sponsorMemberId: optional(str),
  humanReply: optional(object({ turnId: str, answer: str })),
  actorRole: choice("coordinator", "member_proxy", "local_grill", "ambiguity_checker", "space_assistant"),
  systemPrompt: str,
  inputPayload: T.Unknown(),
  outputSchema: T.Record(T.String(), T.Unknown()),
  readOnlyTools: T.Array(ReadOnlyTool, { uniqueItems: true }),
  maxToolSteps: optional(T.Integer({ minimum: 0, maximum: 6 })),
  maxTokens: positive,
  timeoutMs: positive
});
export type ComputeTurnRequest = Static<typeof ComputeTurnRequest>;
export const ComputeTurnResult = object({
  status: choice("completed", "ask_human", "failed", "timeout"),
  structuredOutput: optional(T.Unknown()),
  humanAsk: optional(object({ question: str, contextAnchors: T.Array(FactAnchor), suggestedOptions: optional(ids) })),
  tokenUsage: optional(object({ input: count, output: count, provider: str, model: str })),
  error: optional(str)
});
export type ComputeTurnResult = Static<typeof ComputeTurnResult>;
/** A turn can perform bounded, run-scoped read-only queries before returning its final structured output. */
export interface MemberComputeAdapter {
  readonly kind: ComputeBackendSpec["kind"];
  checkAvailability(memberId: string): Promise<{ online: boolean; detail: string }>;
  executeTurn(memberId: string, req: ComputeTurnRequest): Promise<ComputeTurnResult>;
  cancelTurn(turnId: string): Promise<void>;
}
export const DispatchJobStatus = choice(
  "DISPATCHING",
  "RUNNING_SERVER_PROXY",
  "RUNNING_LOCAL_RUNNER",
  "QUEUED_OFFLINE",
  "WAITING_WAKEUP",
  "PAUSED_ASK_HUMAN",
  "COMPLETED",
  "TIMED_OUT_ESCALATED"
);
export type DispatchJobStatus = Static<typeof DispatchJobStatus>;
export const RunnerKind = choice("codex_local", "orca_orchestration");
export const LocalRunnerSession = object({ id: str, spaceId: str, memberId: str, kind: RunnerKind, heartbeatAt: str });
export type LocalRunnerSession = Static<typeof LocalRunnerSession>;
export const NegotiationDispatchJob = object({
  id: str,
  runId: str,
  targetMemberId: str,
  billingMemberId: str,
  sponsorMemberId: str,
  status: DispatchJobStatus,
  request: ComputeTurnRequest,
  result: optional(ComputeTurnResult),
  askId: optional(str),
  policyOnly: optional(T.Boolean()),
  runnerId: optional(str),
  claimId: optional(str),
  createdAt: str,
  updatedAt: str,
  softDeadline: str,
  hardDeadline: str
});
export type NegotiationDispatchJob = Static<typeof NegotiationDispatchJob>;
export const RunnerJobClaim = object({ runnerId: str, jobId: str });
export type RunnerJobClaim = Static<typeof RunnerJobClaim>;
export const RunnerJobResult = object({ runnerId: str, jobId: str, claimId: str, result: ComputeTurnResult });
export type RunnerJobResult = Static<typeof RunnerJobResult>;
export const TaskSignal = object({
  id: str,
  runId: str,
  taskId: str,
  memberId: str,
  kind: choice("FLAG_FOLLOWUP", "FATAL_BLOCKER"),
  summary: str,
  anchors: T.Array(FactAnchor),
  notifiedMemberIds: ids,
  childRunId: optional(str),
  createdAt: str
});
export type TaskSignal = Static<typeof TaskSignal>;
export const AbortAndRealignResult = object({ abortedRun: Run, replacementRun: Run, blockerIds: ids });
export type AbortAndRealignResult = Static<typeof AbortAndRealignResult>;
export const GrillDraft = object({
  nodes: GrillTree.properties.nodes,
  delegationMode: DelegationMode,
  attachedDocIds: ids
});
export const GrillPrepareReceipt = object({
  submissionId: str,
  sha256: GrillTree.properties.sha256,
  preview: GrillDraft
});
export type GrillPrepareReceipt = Static<typeof GrillPrepareReceipt>;
/** Stable bytes shared by local preparation and Host receipt verification. */
export function grillSubmissionBytes(runId: string, memberId: string, draft: Static<typeof GrillDraft>) {
  return JSON.stringify({ runId, memberId, draft }, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  );
}
export const effectiveSigners = (run: Run) => [
  ...new Set(
    run.participantMemberIds
      .filter((id) => !run.excludedMemberIds?.includes(id))
      .map((id) => run.actingDris?.[id] ?? id)
  )
];
export { normalizeOwnershipPath, checkPathOwnership, ownsPath } from "./v30-paths.js";
const validator = new Ajv({ strict: false });
const compiled = new Map<string, ValidateFunction>();
export function conforms<S extends TSchema>(schema: S, value: unknown): value is Static<S> {
  const key = JSON.stringify(schema);
  let validate = compiled.get(key);
  if (!validate) {
    validate = validator.compile(schema);
    compiled.set(key, validate);
  }
  return validate(value) === true;
}
