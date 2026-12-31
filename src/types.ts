export type CompactMode = "fusion" | "penro" | "classic";
export type PenroPreset = "latest" | "paper-v1" | "experimental";
export type BillingMode = "auto" | "metered" | "local" | "flat";
export type FoldConservatism = "auto" | "standard" | "light" | number;
export type ArchiveKind = "ingress" | "cut" | "fold";
export type EngineKind = "cloud" | "local";
export type CutTriggerKind = "mid-turn" | "turn-end" | "stage-fold";

export interface LiveCompactSettings {
  mode: CompactMode;
  preset: PenroPreset;
  activeWorkHysteresis: number;
  penroUsableWindow?: number;
  billingMode?: BillingMode;
  enabled: boolean;
  frozen: boolean;
  showStatusPill: boolean;
  standDown: boolean;
  firstStepPrefix: boolean;
  localCut: boolean;
  ingressOffload: boolean;
  stageFold: boolean;
  midTurnCut: boolean;
  ingressMinTokens: number;
  foldConservatism: FoldConservatism;
  minTokens: number;
  minTokensExplicit?: boolean;
  midTurnMinTokens: number;
  keepRounds: number;
  keepRoundTokens: number;
  chunkMinTokens: number;
  chunkMaxTokens: number;
  pointerTokens: number;
  stopCutCeiling: number;
  bigGateExplicit?: boolean;
  cooldownMs: number;
  engine: EngineKind;
  engineMode?: "auto" | EngineKind;
  appendOnlyReasoningGuard: "auto" | "on" | "off";
  statelessResponsesRoutes?: Array<{ provider: string; model: string }>;
  turnEndMinGain?: number;
  cardUsage: boolean;
  thresholdRatio: number;
  auto?: boolean;
  modelPolicies?: Array<{
    provider: string;
    model: string;
    thresholdRatio?: number;
    headroomTokens?: number;
    maxTokens?: number;
    minSummaryTokens?: number;
    retainTokens?: number;
    retainRatio?: number;
    retainTail?: boolean;
  }>;
  headroomTokens: number;
  implicitHeadroomTokens?: boolean;
  maxTokens?: number;
  minSummaryTokens?: number;
  retainTail?: boolean;
  retainTokens: number;
  retainRatio?: number;
  compactionRetries?: number;
  maxOverflowRetries?: number;
  forceCurrentModel?: boolean;
  shadowDir: string;
  shadowMaxBytes: number;
  gatewayPort: number;
  codeAssistUpstream: string;
  codeAssistFallbackUpstream: string;
  geminiApiUpstream: string;
  upstreamProxy: string;
  noProxy: string;
  proxyRefreshIntervalMs: number;
  activeModel: string;
  contextWindow: number;
}

export interface HookCommonInput {
  origin?: string;
  isSubagent?: boolean;
  subagentName?: string;
  isSeeded?: boolean;
  lastUserInput?: string;
  conversationId?: string;
  rootConversationId?: string;
  modelName?: string;
  parentConversationId?: string;
  parent_conversation_id?: string;
  workspacePaths?: string[];
  artifactDirectoryPath?: string;
  cwd?: string;
  parentTranscriptPath?: string;
  parent_transcript_path?: string;
  transcriptPath?: string;
  initialNumSteps?: number;
  hookEventName?: string;
  _meta?: Record<string, unknown>;
}

export interface PostToolUseInput extends HookCommonInput {
  resultMeta?: Record<string, unknown>;
  ptcDispatches?: import("./economics/penro-ingress.js").IngressPtcDispatch[];
  stepIdx?: number;
  toolName?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  result?: string;
  isError?: boolean;
  error?: string;
}

export interface PreInvocationInput extends HookCommonInput {
  invocationNum?: number;
  initialNumSteps?: number;
}

export interface StopHookInput extends HookCommonInput {
  executionNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export interface PostToolUseOutput {
  overwriteResult?: string;
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
}

export interface ProgressAnchor {
  target: string;
  summary: string;
  decisions?: string[];
  constraints?: string[];
  files?: string[];
  next?: string[];
  archives?: string[];
}

export interface StepReading {
  state: "pending" | "observed" | "absent" | "unavailable" | "inherited";
  instructions?: boolean;
  skills?: boolean;
  cacheReadTokens?: number | null;
  measuredPromptTokens?: number | null;
}

// Updated independently from the request planner. A late Bridge response
// must never overwrite a newly saved anchor or rearm a delivered notice.
export interface CheckpointState {
  firstStep?: StepReading;
  afterCompact?: StepReading;
  parentAgent?: { id: string; createdAt: number; seeded: boolean };
  childAgents?: Array<{
    id: string;
    name?: string;
    createdAt: number;
    startAnchor?: string;
    invocationNum?: number;
    initialNumSteps?: number;
    settled?: { anchor?: string; reason?: string };
  }>;
  requestSavings?: {
    usd: number | null;
    // Operations before this boundary are already in the opening balance.
    since: number;
    charged: Array<[time: number, operation: string]>;
  };
  anchor?: ProgressAnchor;
  officialBackups?: Array<{
    target: string;
    refId?: string;
    sha256: string;
    responseSha256?: string;
    summarySha256: string;
  }>;
  l3?: {
    attachment: string;
    counts: { requests: number; evaluations: number; notices: number; submissions: number; commits: number };
  };
  checkpointStep?: number;
  forkOfficialChecked?: boolean;
  // Verified original AGY steps, before Bridge applied any wire replacements.
  forkReplay?: { parentId: string; boundary: number; events: number; until: number };
  // A canonical prefix must first match a pre-upgrade cut with all raw
  // fingerprints, including the fold receipt. No conversation text is saved.
  replayBindings?: Record<string, string>;
  nativeReplacement?: {
    count: number;
    step?: number;
    wire?: string;
    receipt?: string;
    summaryHash?: string;
  };
  modelStep?: number;
  promptTokens?: number;
  deltas?: number[];
  warned?: boolean;
  bridgeCheckpoint?: string;
  awaitingTranscript?: boolean;
  hookReceipts?: string[];
  hookReadIngress?: string[];
  hookPtcExclusions?: string[];
  hookPtcSearches?: Array<{
    binding: string;
    stepIdx?: number;
    dispatches: Array<{ type: string; name: string; subCallId: string; isError?: false }>;
  }>;
  hookNotices?: Array<[string, number]>;
}

export interface ArchivePointer {
  target: string;
  tool: string;
  bytes: number;
}

export interface ShadowBlobRecord {
  refId: string;
  rootConversationId: string;
  conversationId: string;
  kind: ArchiveKind;
  toolName: string;
  filePath: string;
  sha256: string;
  byteLen: number;
  tokenEst: number;
  isError: boolean;
  metaJson: string;
  rawText: string;
  createdAt: number;
}

export interface SearchMatchItem {
  refId: string;
  kind: ArchiveKind;
  toolName: string;
  filePath?: string;
  query: string;
  line: number;
  column?: number;
  rrfScore: number;
  snippet: string;
  byteLen: number;
  tokenEst: number;
}

export interface ReadSliceOptions {
  ref: string;
  conversationId?: string;
  offset?: number;
  limit?: number;
  column?: number;
  maxColumns?: number;
  query?: string;
}

export interface ReadSliceResult {
  found: boolean;
  refId: string;
  kind?: ArchiveKind;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  content: string;
  nextOffset?: number;
  nextColumn?: number;
  meta?: Record<string, unknown>;
}

export interface SpineCutRecord {
  cutId: string;
  conversationKey: string;
  startMsgFp: string;
  endMsgFp: string;
  cutSpanHash?: string;
  cardText: string;
  pointerOnly: boolean;
  savedTokens: number;
  rewriteTokens: number;
  triggerType: CutTriggerKind;
  stepEndSeq: number;
  createdAt: number;
}

export interface CommittedFoldSpanPlan {
  foldTokenDelta?: number;
  /** A correction is appended after the matching tool receipt, never substituted in place. */
  append?: boolean;
  isDeleted?: boolean;
  receiptCallId?: string;
  receiptAttachment?: string;
  receiptAction?: string;
  receiptFingerprint?: string;
  receiptUserHash?: string;
  target: string;
  compactionId: string;
  startId: string;
  endId: string;
  startMsgFp: string;
  endMsgFp: string;
  msgFps?: string[];
  predecessorHash?: string;
  checkpointText: string;
  // Older pending plans included a second copy of the upstream fold price.
  removedTokens?: number;
  summaryTokens?: number;
  summaryTextTokens?: number;
  observation?: {
    kind: "fold" | "append" | "delete" | "correction";
    removedTokens: number;
    summaryTokens: number;
    removedSummaryTokens: number;
    removedSummaryCount: number;
    pool: "fold" | "active" | "done";
    compactionOutputTokens?: number;
  };
}

export interface PendingStageFoldRecord {
  foldId: string;
  conversationId: string;
  stageTitle: string;
  summary: string;
  directoryXml: string;
  userSectionsJson: string;
  plansJson: string;
  bound: boolean;
  createdAt: number;
}

export interface SerializedSurfaceGroupMessage {
  evidence?: import("./host/replacement-evidence.js").ReplacementEvidence;
  resultOrdinal?: number;
  isDeleted?: boolean;
  isError?: boolean;
  role: "user" | "assistant" | "tool";
  toolCallId?: string;
  text: string;
  calls?: Array<{ id: string; name: string; arguments: string }>;
  /** Mixed assistant messages store text separately, with calls at these UTF-16 offsets. */
  callOffsets?: number[];
  isCheckpoint?: boolean;
  foldId?: string;
  compactionId?: string;
  hasBackup?: boolean;
}

export interface SerializedSurfaceGroup {
  /** Ordered event fingerprints when one Gemini message carries multiple results. */
  eventFps?: string[];
  rawMsgFps?: string[];
  rawEventFps?: string[];
  rawReceiptGroups?: Array<Pick<SerializedSurfaceGroup, "id" | "kind" | "startMsgFp" | "msgFps" | "eventFps"> & {
    soleCallId?: string;
  }>;
  genuineUser?: boolean;
  trailingTokens?: number;
  id: string;
  kind: "user" | "work" | "summary";
  complete: boolean;
  tokens: number;
  startIdx: number;
  endIdx: number;
  startMsgFp: string;
  endMsgFp: string;
  msgFps: string[];
  title: string;
  tool: boolean;
  toolCallCount: number;
  messages: SerializedSurfaceGroupMessage[];
}

export interface SessionRuntimeState {
  conversationId: string;
  mode: CompactMode;
  gatewayActiveUntil: number;
  totalTokensEst: number;
  prevMeasuredTokens: number;
  transcriptByteCursor: number;
  stepCountEst: number;
  recallCount: number;
  archiveCount: number;
  lastFoldNoticeStep: number;
  lastFoldTokensEst: number;
  consecutiveFoldFailures: number;
  foldRetryNotBeforeMs: number;
  lastMidTurnAttemptStep: number;
  lastCutStep: number;
  lastCutTokensEst: number;
  lastTurnAnchorFp: string;
  rollingWindowStartStep: number;
  rollingCutCount: number;
  rollingRewriteTokens: number;
  lastSeenOfficialCompactionFp: string;
  skipNextCutForOfficialCompaction: boolean;
  lastOfficialCompactionMs: number;
  shadowWarnedOnce: boolean;
  penroStateJson: string;
  surfaceGroupsJson: string;
  updatedAt: number;
}

export interface SpineStatsSummary {
  version: string;
  backend: "node:sqlite+dual-fts5" | "node:sqlite+instr" | "fs-jsonl-fallback";
  dbPath: string;
  mode: CompactMode;
  layers: {
    standDown: boolean;
    firstStepPrefix: boolean;
    localCut: boolean;
    ingressOffload: boolean;
    stageFold: boolean;
    midTurnCut: boolean;
  };
  totalBlobs: number;
  totalBytesUsed: number;
  maxBytesCap: number;
  byKind: Record<ArchiveKind, { count: number; bytes: number; tokens: number }>;
  cuts: {
    totalCommitted: number;
    midTurn: number;
    turnEnd: number;
    stageFoldReplacements: number;
    pointerOnly: number;
    savedTokens: number;
    rewriteTokens: number;
  };
  ingressSavedTokensEst: number;
  totalSavedTokensEst: number;
  activeSessions: number;
  bridgeActiveSessions: number;
}

// Host-only occurrence of a repeated call ID. Symbols stay off the wire.
export const RESULT_ORDINAL = Symbol("resultOrdinal");

export interface GeminiPart {
  [RESULT_ORDINAL]?: number;
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    id?: string;
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name: string;
    meta?: Record<string, unknown>;
    response?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
  interrupted?: boolean;
}

export interface GeminiRequestInner {
  contents?: GeminiContent[];
  systemInstruction?: GeminiContent;
  tools?: unknown[];
  generationConfig?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DualProtocolGeminiPayload {
  model?: string;
  project?: string;
  user_prompt_id?: string;
  session_id?: string;
  conversation_id?: string;
  request?: GeminiRequestInner;
  contents?: GeminiContent[];
  systemInstruction?: GeminiContent;
  tools?: unknown[];
  generationConfig?: Record<string, unknown>;
  [key: string]: unknown;
}
