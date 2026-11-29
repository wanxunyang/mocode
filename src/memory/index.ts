// Memory barrel: Tier-2 JSONL store + knowledge-graph layer + background reflection.
// AGENTS.md is intentionally not loaded here either: config/index.ts
// (buildAgentsImportSection) auto-imports the workspace-root AGENTS.md body into the
// system prompt — independent of the memory switch — truncating it when it exceeds the cap.

export {
  buildMemoryIndexSection,
  loadAll,
  gcMemories,
  supersedeEntry,
  updateEntry,
  flushRecallStats,
  pendingRecallCount,
  computeDedupKey,
  computeStaleness,
  loadStalenessMap,
  __resetPendingRecallForTests,
  // R8.2 / R8.5 / R8.3 / R9.2:用户主权面
  purgeEntries,
  importEntries,
  forgetEntry,
  searchEntries,
  setMemoryWritesPaused,
  isMemoryWritesPaused,
  memoryWriteBlockReason,
  memoryWriteBlockedMessage,
  __resetMemoryPauseForTests,
  type PurgeOptions,
  type PurgeResult,
  type ImportEntriesResult,
  type SearchOpts,
  type MemoryEntry,
  type MemoryIndexItem,
  type MemoryType,
  type MemoryStatus,
  type MemoryScope,
  type EntryStaleness,
} from './store.js';

export { appendAudit, readAudit, auditPath, type AuditRecord } from './audit.js';

export {
  buildPack,
  writePack,
  parsePack,
  applyPack,
  importPackFile,
  defaultPackPath,
  MEMORY_PACK_SCHEMA_VERSION,
  type MemoryPack,
  type ApplyPackResult,
  type ParsePackResult,
} from './portable.js';

export {
  addTriple,
  upsertEntity,
  loadAllGraph,
  importGraphPart,
  type GraphFile,
  type GraphImportResult,
  findEntity,
  searchGraph,
  searchGraphFacts,
  neighborsOf,
  pathBetween,
  graphStats,
  ensurePrimaryPerson,
  mergeEntities,
  canonicalizePrimaryPerson,
  invalidateEdge,
  promoteEdge,
  demoteProfileEdge,
  voteEdge,
  invalidateProfileEdges,
  migrateLegacyProfileProvenance,
  __resetLegacyMigrationForTests,
  PRIMARY_PERSON_ID,
  type GraphEntity,
  type GraphEdge,
  type EdgeProvenance,
  type EdgeVote,
  type EdgeVoteResult,
  type TripleInput,
  type AddTripleResult,
  type CanonicalizeReport,
} from './graph.js';

export {
  buildAboutYouSection,
  initPersona,
  isInternalizedEdge,
  listProfileCandidates,
  listInternalizedProfile,
  // R1.2:global 条目 → 画像边
  listPromotableEntries,
  promoteEntryToProfile,
  inspectPrimaryProfile,
  __resetPersonaInitForTests,
  ABOUT_YOU_MAX_CHARS,
  type ProfileCandidate,
  type PromotableEntry,
  type PromoteEntryOptions,
  type PromoteEntryResult,
} from './persona.js';

export { buildProjectGraphHint, GRAPH_HINT_MAX_CHARS } from './recall.js';

export {
  isProactiveEnabled,
  proactiveHint,
  resetProactiveTurn,
  proactiveTurnCount,
  proactiveFiredIds,
  proactiveCounters,
  flushProactiveStats,
  __resetProactiveForTests,
  __resetProactiveCountersForTests,
  type ProactiveMatch,
  type ProactiveCounters,
} from './proactive.js';

export {
  buildMemoryHealth,
  writeMemoryHealth,
  readMemoryHealth,
  formatMemoryHealth,
  MEMORY_HEALTH_SCHEMA_VERSION,
  type MemoryHealth,
} from './health.js';

export {
  recordMemoryDelivery,
  recordMemorySuppression,
  flushAdoptionSuppressions,
  adoptionEvaluationInstruction,
  extractAdoptionEvaluations,
  applyAdoptionEvaluations,
  adoptionStats,
  adoptionEvents,
  pruneAdoptionLedger,
  __resetAdoptionForTests,
  type AdoptionChannel,
  type AdoptionEvent,
  type AdoptionStats,
  type AdoptionVerdict,
  type AdoptionSuppressionReason,
} from './adoption.js';

export {
  captureMemoryBaseline,
  buildMemoryTailSection,
  buildMemoryTailSnapshot,
  __resetMemoryBaselineForTests,
  type MemoryBaseline,
  type MemoryTailSnapshot,
} from './tail.js';

export {
  buildTurnRecallSection,
  isTurnRecallEnabled,
  flushTurnRecallStats,
  turnRecallCounters,
  __resetTurnRecallForTests,
  type TurnRecallOptions,
  type TurnRecallCounters,
} from './turn-recall.js';

export {
  isCompactHandoffEnabled,
  appendPendingCandidates,
  loadPendingCandidates,
  trimPendingCandidates,
  pendingCandidateCount,
  extractMemoryCandidates,
  formatPendingForReflect,
  memoryCandidatesInstruction,
  MEMORY_CANDIDATES_HEADING,
  type MemoryCandidate,
} from './pending.js';

export {
  kickoffReflection,
  reflectOnExit,
  drainMemoryBackground,
  getLastReflectResult,
  clearLastReflectResult,
  snapshotTranscript,
  formatReflectResult,
  runReflection,
  kickoffConsolidation,
  runConsolidation,
  parseConsolidationPlan,
  getLastConsolidationResult,
  clearLastConsolidationResult,
  formatConsolidationResult,
  type ReflectResult,
  type ConsolidationResult,
} from './reflect.js';

export {
  isEpisodicEnabled,
  isConsolidationEnabled,
  collectChangedFiles,
  extractCompactionSummary,
  parsePendingSteps,
  buildEpisode,
  recordSessionEpisode,
  listEpisodes,
  buildEpisodeSection,
  episodeFactsOf,
  findConsolidationGroups,
  applyConsolidation,
  CONSOLIDATED_NAME_SUFFIX,
  type EpisodeInput,
  type EpisodeDraft,
  type RecordEpisodeResult,
  type EpisodeFacts,
  type ConsolidationGroup,
  type ConsolidationDraft,
  type ConsolidationApplyResult,
} from './episodic.js';
export {
  collectSeedCandidates,
  applySeedCandidates,
  extractConventionBullets,
  seedNameOf,
  SEED_MAX_CANDIDATES,
  type SeedCandidate,
  type SeedScan,
  type SeedWriteResult,
} from './seed.js';

export {
  collectAnchorCandidates,
  applyAnchorCandidates,
  extractAnchorPaths,
  looksLikePath,
  ANCHOR_BACKFILL_MAX_ENTRIES,
  ANCHOR_BACKFILL_MAX_PATHS,
  type AnchorCandidate,
  type AnchorScan,
  type AnchorApplyResult,
} from './anchor-backfill.js';

export {
  collectRelocationProposals,
  applyRelocations,
  describeRelocation,
  RELOCATE_MAX_FILES,
  RELOCATE_MAX_PROPOSALS,
  type RelocateProposal,
  type RelocateScan,
  type RelocateApplyResult,
} from './anchor-relocate.js';

// R2.8:锚点复核执行面原本只服务 Electron 的 host command,终端侧走同一份
// 判定与令牌逻辑(见 anchor-review.ts 末尾),避免出现第二套哈希口径。
export {
  listAnchorIssues,
  inspectAnchorIssue,
  refreshReviewedAnchor,
  listReviewQueue,
  inspectReviewItem,
  applyReviewPick,
} from './anchor-review.js';
