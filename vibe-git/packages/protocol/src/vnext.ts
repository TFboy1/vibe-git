export const vNextDomains = ["pm", "design", "frontend", "backend", "mobile", "infra", "qa", "lead"] as const;
export type VNextDomain = (typeof vNextDomains)[number];
export type VNextMode = "strict" | "tiered" | "autonomous_ratify";
export type VNextTier = "HARD" | "FLEXIBLE" | "DELEGATED" | "OPEN_Q";
export type VNextStatus =
  | "GRILLING"
  | "NEGOTIATING"
  | "AWAITING_DECISIONS"
  | "AWAITING_SIGNOFF"
  | "OVERLAP_BLOCKED"
  | "FROZEN_EXECUTING"
  | "COMPLETED"
  | "ABORTED";
export interface VNextParticipant {
  memberId: string;
  domain: VNextDomain;
}
export interface VNextBoundary {
  id: string;
  tier: VNextTier;
  statement: string;
  targetDomain?: VNextDomain;
  clauseId?: string;
  anchors?: string[];
}
export interface VNextGrill {
  ownerMemberId: string;
  delegationMode: VNextMode;
  nodes: VNextBoundary[];
  hash: string;
  frozenAt: string;
}
export interface VNextClause {
  clauseId: string;
  canonicalText: string;
  domain: VNextDomain;
  ownerMemberIds: string[];
  baseRevision: number;
  revision: number;
  lastDecisionId: string | null;
  anchors: string[];
  annotations: Array<{
    memberId: string;
    original: string;
    proposed: string;
    tier: VNextTier;
    kind?: "PROPOSED_OVERRIDE";
    anchors?: string[];
  }>;
}
export interface VNextCard {
  id: string;
  question: string;
  domain: VNextDomain;
  approverMemberId: string;
  cosignerMemberIds: string[];
  options: Array<{
    id: string;
    text: string;
    tradeOffs?: string;
  }>;
  anchors: string[];
  status: "OPEN" | "AWAITING_COSIGN" | "MICRO_SYNC_RECOMMENDED" | "RESOLVED";
  selectedText: string | null;
  rationale: string;
  confirmations: string[];
  bounceCount: number;
  brief: string | null;
}
export interface VNextADR {
  id: string;
  runId: string;
  clauseId: string;
  decision: string;
  revision: number;
  supersedes: string | null;
  sourceCardId: string | null;
  rationale: string;
  rejectedAlternatives: string[];
  decidedByMemberIds: string[];
  anchors: string[];
  createdAt: string;
}
export interface VNextRun {
  contracts: VNextContract[];
  objections: Array<{
    memberId: string;
    clauseId: string;
    hash: string;
    reason: string;
    proposedText: string | null;
    at: string;
  }>;
  rounds: Array<{
    number: number;
    facts: string[];
    replies: Array<{
      memberId: string;
      nodeId: string;
      text: string;
      needsHuman: boolean;
      proposedOverride?: boolean;
      anchors?: string[];
    }>;
    conflicts: Array<{
      question: string;
      anchors: string[];
    }>;
    tokens: number;
  }>;
  id: string;
  title: string;
  objective: string;
  sponsorMemberId: string;
  participants: VNextParticipant[];
  parentRunId: string | null;
  dependsOnRunIds: string[];
  status: VNextStatus;
  createdAt: string;
  grills: VNextGrill[];
  cards: VNextCard[];
  clauses: VNextClause[];
  canonicalHash: string | null;
  signatures: string[];
  currentRound: number;
  maxRounds: number;
  tokenBudget: number;
  tokensUsed: number;
  facts: string[];
  signals: Array<{
    kind: "FLAG_FOLLOWUP" | "FATAL_BLOCKER";
    summary: string;
    memberId: string;
    childRunId: string | null;
  }>;
  resourceKeys: string[];
  blockers: string[];
  revision: number;
  frozenAt: string | null;
  completedAt: string | null;
}
export interface VNextWorkspace {
  me: {
    id: string;
    label: string;
    role: "captain" | "member";
  };
  members: Array<{
    id: string;
    label: string;
  }>;
  runs: VNextRun[];
  clauses: VNextClause[];
  ledger: VNextADR[];
}
export interface VNextContract {
  id: string;
  title: string;
  providerMemberId: string;
  consumerMemberIds: string[];
  signature: string;
  errors: string[];
  examples: string[];
  verificationCommands: string[];
  anchors: string[];
}
