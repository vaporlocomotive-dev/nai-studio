export type Model = 'v4.5-full' | 'v4.5-curated' | 'v5-full' | 'v5-curated';
export type Framing = 'full_body' | 'cowboy_shot' | 'upper_body';
export type BackgroundMode = 'white' | 'transparent' | 'custom' | 'ai';
export interface Settings {
  stylePrompt: string; qualityPrompt: string; suffixPrompt: string; negativePrompt: string; addQualityTags: boolean; allowAiStyleEdit: boolean; allowMcpAgentCall?: boolean; agentSystemPrompt?: string;
  model: Model; framing: Framing; background: BackgroundMode; backgroundPrompt?: string; width: number; height: number;
  steps: number; guidance: number; cfgRescale: number; sampler: string; seed: number | null;
  delayMs: number; autoSwitchAccounts: boolean; minQuotaPercent: number; allowAnlas: boolean;
  exportQuality: number; exportMaxSide: number; githubRepo?: string;
}
export type ReferenceMode = 'character' | 'style' | 'character&style' | 'outfit';
export interface Reference { assetId: string; enabled: boolean; strength: number; fidelity: number; mode: ReferenceMode; preferSameOutfit?: boolean }
export interface DesignIdentityPart { description: string; tags: string }
export interface CharacterDesignInput {
  concept: string;
  naturalLanguage?: string;
  sourceFacts: string[];
  inferences: { decision: string; reason: string }[];
  identity: {
    body: DesignIdentityPart; face: DesignIdentityPart; hair: DesignIdentityPart;
    eyes: DesignIdentityPart; skin: DesignIdentityPart; outfit: DesignIdentityPart; accessories: DesignIdentityPart;
  };
  personality: { disposition: string; socialBehavior: string; emotionalTension: string; expressionHabits: string[] };
}
export interface CharacterDesign extends CharacterDesignInput { version: 1; sourceSheetHash: string; createdAt: string; promptModel?: Model; promptPolicyVersion?: 1 }
export interface Preset {
  id: string; key: string; label: string; prompt: string; negativePrompt: string; enabled: boolean;
  resultAssetId: string | null; revision: number; suppressed: boolean; interpretation?: string; naturalLanguage?: string;
  framing?: string; background?: string; width?: number | null; height?: number | null; seed?: number | null;
  detachCharacterDesign?: boolean;
}
export interface Project {
  id: string; name: string; exportName: string; sheet: string; characterTags: string; negativeTags: string; characterNaturalLanguage?: string;
  folderId?: string | null; stylePresetId?: string | null;
  presets: Preset[]; references: Reference[]; revision: number; createdAt: string; updatedAt: string;
  source?: string; importWarnings?: string[]; design?: CharacterDesign;
}
export interface ProjectFolder { id: string; name: string; stylePresetId?: string | null; createdAt: string; updatedAt: string }
export type SnapshotSource = 'ai-plan' | 'manual' | 'folder-style' | 'checkpoint' | 'pre-rollback';
export interface ProjectSnapshot {
  id: string;
  projectId: string;
  folderId: string | null;
  batchId?: string | null;
  source: SnapshotSource;
  label: string;
  createdAt: string;
  project: Project;
}
export type LlmProviderKind = 'openai-compatible' | 'gemini' | 'anthropic';
export type LlmServiceTier = 'auto' | 'flex';
export type LlmReasoningEffort = 'default' | 'none' | 'low' | 'medium' | 'high';
export type GeminiSafetyThreshold = 'default' | 'BLOCK_MEDIUM_AND_ABOVE' | 'BLOCK_ONLY_HIGH' | 'BLOCK_NONE' | 'OFF';
export interface LlmProfile {
  id: string;
  name: string;
  provider: LlmProviderKind;
  baseUrl: string;
  model: string;
  keyHint: string;
  maxTurns: number;
  serviceTier?: LlmServiceTier;
  temperature?: number | null;
  topP?: number | null;
  maxTokens?: number | null;
  frequencyPenalty?: number | null;
  presencePenalty?: number | null;
  reasoningEffort?: LlmReasoningEffort;
  geminiSafetyThreshold?: GeminiSafetyThreshold;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface LlmRunStep {
  at: string;
  kind: 'info' | 'tool_call' | 'tool_result' | 'assistant' | 'error';
  projectId?: string;
  projectName?: string;
  tool?: string;
  summary: string;
}
export interface LlmChatMessage {
  role: 'user' | 'assistant';
  content: string;
  at: string;
}
export type RisuToggleControl =
  | { kind: 'group'; label: string }
  | { kind: 'groupEnd' }
  | { kind: 'divider'; label: string }
  | { kind: 'boolean'; key: string; label: string }
  | { kind: 'select'; key: string; label: string; options: string[] }
  | { kind: 'text'; key: string; label: string };
export interface RisuPromptBlock {
  type: string;
  role?: string;
  name?: string;
  text?: string;
}
export interface RisuPromptPreset {
  id: string;
  name: string;
  sourceFilename?: string;
  builtin?: boolean;
  enabled: boolean;
  controls: RisuToggleControl[];
  variables: Record<string, string>;
  blocks: RisuPromptBlock[];
  createdAt: string;
  updatedAt: string;
}
export type RisuPromptPresetSummary = Omit<RisuPromptPreset, 'blocks'> & { blockCount: number };
export interface LlmRunState {
  id: string;
  mode: 'chat' | 'single' | 'folder';
  title?: string;
  profileId: string;
  profileName: string;
  model: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  startedAt: string;
  completedAt?: string;
  instruction: string;
  folderId?: string | null;
  projectId?: string;
  allowQueueGeneration: boolean;
  concurrency: number;
  targetProjectIds: string[];
  completedProjectIds: string[];
  failedProjectIds: string[];
  resumable: boolean;
  totalProjects: number;
  completedProjects: number;
  failedProjects: number;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  externalMcp?: boolean;
  messages?: LlmChatMessage[];
  steps: LlmRunStep[];
  reply: string;
  error?: string;
}
export interface Asset {
  id: string; projectId: string; presetId: string | null; filename: string; mime: string;
  width: number; height: number; size: number; createdAt: string;
  kind: 'generated' | 'imported' | 'edited' | 'reference'; url: string; stale?: boolean;
  edit?: { sourceAssetId: string; contextToken: string; summary: string; provider: 'codex-built-in' };
  generation?: { prompt: string; negativePrompt: string; seed: number; settings: Settings; accountId?: string };
}
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'uncertain' | 'waiting';
export interface Job {
  id: string; batchId: string; projectId: string; presetId: string; projectName: string; presetLabel: string;
  status: JobStatus; error?: string; createdAt: string; startedAt?: string; completedAt?: string;
  projectRevision: number; presetRevision: number; settings: Settings; prompt: string; negativePrompt: string;
  references: Reference[]; seed: number; accountId?: string; assetId?: string;
}
export interface Account {
  id: string; name: string; tokenHint: string; enabled: boolean; priority: number; active: boolean | null;
  tier: number | null; quota: number | null; unavailable: boolean; anlas: number | null;
  status: 'unchecked' | 'ready' | 'exhausted' | 'invalid' | 'error'; checkedAt?: string; error?: string;
}
export type StyleGenerationSettings = Partial<Pick<Settings, 'model' | 'framing' | 'background' | 'backgroundPrompt' | 'width' | 'height' | 'steps' | 'guidance' | 'cfgRescale' | 'sampler' | 'seed' | 'addQualityTags'>>;
export interface StylePreset { id: string; name: string; stylePrompt: string; qualityPrompt: string; suffixPrompt: string; negativePrompt: string; generation?: StyleGenerationSettings; source?: string; raw?: unknown }
export interface GuideModule { id: string; name: string; description: string; content: string; enabled: boolean; builtin?: boolean; createdAt: string; updatedAt: string }
export interface StudioState { settings: Settings; projects: Project[]; folders: ProjectFolder[]; assets: Asset[]; jobs: Job[]; accounts: Account[]; styles: StylePreset[]; modules: GuideModule[]; paused: boolean; activeAccountId: string | null }
export interface ExportOptions { projectIds?: string[]; presetIds?: string[]; presetKeys?: string[]; assetIds?: string[]; quality?: number; maxSide?: number; folders?: boolean }
export interface ExportFile { name: string; size: number; assetId: string }
export interface ExportResult { id: string; files: ExportFile[]; totalBytes: number; downloadUrl: string; folderPath?: string }
export interface UpdateCheckResult {
  configured: boolean; repo: string; currentVersion: string; latestVersion: string | null;
  updateAvailable: boolean; releaseUrl: string | null; releaseNotes: string | null; publishedAt: string | null; error?: string;
}
export const DEFAULT_SETTINGS: Settings = {
  stylePrompt: '', qualityPrompt: '', suffixPrompt: '', negativePrompt: '', addQualityTags: false, allowAiStyleEdit: false, allowMcpAgentCall: false,
  model: 'v4.5-full', framing: 'upper_body', background: 'white', backgroundPrompt: '', width: 832, height: 1216,
  steps: 28, guidance: 5, cfgRescale: 0, sampler: 'k_euler_ancestral', seed: null,
  delayMs: 2000, autoSwitchAccounts: true, minQuotaPercent: 1, allowAnlas: false,
  exportQuality: 80, exportMaxSide: 0, githubRepo: 'hyo0076/nai-studio'
};
export const EMOTIONS = [
  ['neutral', '평온'], ['happy', '기쁨'], ['excited', '신남'], ['sad', '슬픔'],
  ['angry', '분노'], ['surprised', '놀람'], ['embarrassed', '부끄러움'], ['shy', '수줍음'],
  ['worried', '걱정'], ['confused', '당황'], ['disappointed', '실망'], ['contempt', '경멸'],
  ['smug', '의기양양'], ['tired', '피곤'], ['crying', '울음'], ['affectionate', '애정']
] as const;
