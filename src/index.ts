export {
  AGENT_TARGETS,
  isAgentTarget,
  JOURNAL_KINDS,
  PACKAGE_VERSION,
  parseJournalKind,
  type AgentTarget,
  type BatonCapsule,
  type CapsuleMetrics,
  type CommitEntry,
  type DirtyFileEntry,
  type DriftCheckResult,
  type DriftFileChange,
  type GitSnapshot,
  type JournalEntry,
  type JournalKind,
} from './types.js';

export {
  estimateTokens,
  trimToTokenBudget,
  type TrimTokenOptions,
} from './tokens.js';

export {
  redactSensitiveText,
  type RedactionResult,
} from './redact/secrets.js';

export {
  checkGitDrift,
  collectGitSnapshot,
  extractProjectInvariants,
  isInternalBatonPath,
  shouldSkipDiffFile,
  type CollectGitSnapshotOptions,
} from './git/snapshot.js';

export {
  extractTranscriptHighlights,
  extractTranscriptReport,
  type TranscriptExtractionReport,
} from './transcripts/extract.js';

export {
  appendJournalEntry,
  clearJournal,
  computeCapsuleChecksum,
  listCapsules,
  loadCapsuleById,
  loadLatestCapsule,
  readJournal,
  saveCapsule,
  validateSafeId,
  type AppendJournalInput,
  type SavedCapsulePaths,
} from './store/storage.js';

export {
  packCapsule,
  type PackCapsuleOptions,
} from './capsule/pack.js';

export {
  diffCapsules,
  resolveCapsuleSelector,
  type HopDiffResult,
  type HopEndpoint,
  type HopGitDiff,
  type StringListDiff,
  type ValueChange,
} from './capsule/diff.js';

export {
  formatCapsuleMarkdown,
  formatResumePrompt,
  getAgentLaunchHint,
  type AgentLaunchHint,
} from './capsule/format.js';

export { getDemoRelayChain } from './demo/fixtures.js';

export {
  isColorEnabled,
  renderCheckView,
  renderDemoView,
  renderDiffView,
  renderHistoryView,
  renderPackView,
  renderResumeView,
  type TerminalRenderOptions,
} from './render/terminal.js';

export {
  escapeHtml,
  renderTimelineHtml,
  type HtmlRenderOptions,
} from './render/html.js';

export {
  escapeXml,
  renderRelayCardSvg,
} from './render/svg.js';

export {
  processMcpJsonRpcLine,
  startMcpServer,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpServerOptions,
} from './mcp/server.js';

export {
  installSkill,
  isSkillInstallTarget,
  loadBundledSkillMarkdown,
  resolveSkillInstallPath,
  SKILL_INSTALL_TARGETS,
  type InstallSkillOptions,
  type InstallSkillResult,
  type SkillInstallTarget,
} from './skill/install.js';

export { runCli, type CliIo } from './cli.js';
