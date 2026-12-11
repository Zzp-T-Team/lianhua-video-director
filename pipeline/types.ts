import type {
  CharacterVoiceProfile,
  ImageApiConfig,
  ImageVariant,
  Pace,
  ShotMode,
  TextApiConfig,
  Workflow,
} from '../src/types';

export type StageName =
  | 'stage0_ingest'
  | 'stage1_analyze'
  | 'stage2_assets'
  | 'stage3_segment'
  | 'stage4_prompts'
  | 'stage5_keyframes'
  | 'stage6_videos'
  | 'stage7_assemble';

export const ORDERED_STAGES: readonly StageName[] = [
  'stage0_ingest',
  'stage1_analyze',
  'stage2_assets',
  'stage3_segment',
  'stage4_prompts',
  'stage5_keyframes',
  'stage6_videos',
  'stage7_assemble',
] as const;

export type AgentRoleId =
  | 'producer_orchestrator'
  | 'showrunner_writer'
  | 'casting_art_director'
  | 'voice_sound_director'
  | 'micro_director'
  | 'h3_prompt_writer'
  | 'cinematographer'
  | 'post_editor';

export type AgentTaskStatus = 'pending' | 'running' | 'completed' | 'skipped' | 'failed';

export interface AgentTaskItem {
  taskId: string;
  stage: StageName;
  assignedAgent: AgentRoleId;
  title: string;
  dependsOn: string[];
  status: AgentTaskStatus;
  episodeNumber?: number;
  segmentId?: string;
  segmentIndex?: number;
  sceneCutGroupId?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  outputSummary?: string;
  artifacts?: string[];
  error?: string;
}

export interface ProducerTaskBoard {
  version: 1;
  runId: string;
  updatedAt: string;
  agents: Array<{
    id: AgentRoleId;
    title: string;
    backingModel: string;
    responsibility: string;
  }>;
  tasks: AgentTaskItem[];
}

export interface EpisodeScript {
  bookId: string;
  bookTitle: string;
  artifactId?: string;
  episodeNumber: number;
  episodeTitle: string;
  rawText: string;
  summaryText?: string;
  annotatedDurationSec?: number;
  adaptedFromProse?: boolean;
}

export interface ScriptSourceConfig {
  mode: 'local_file' | 'inline_text' | 'sqlite_ssh' | 'http';
  localPath?: string;
  inlineText?: string;
  bookTitle?: string;
  autoAdaptProse?: 'auto' | 'always' | 'never';
  sshHost?: string;
  sqlitePath?: string;
  baseUrl?: string;
  authToken?: string;
  bookId: string;
  artifactId?: string;
  episodes: number[];
}

export interface PrecastAssetsConfig {
  castDir?: string;
  characterImages?: Record<string, string>;
  characterVoices?: Record<string, string>;
  locationImages?: Record<string, string>;
  propImages?: Record<string, string>;
}

export interface TtsPoolConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  speed?: number;
  voiceCatalog?: string[];
}

export type BgmMoodKey = 'hook' | 'development' | 'climax' | 'cliffhanger' | 'flashback';

export interface SegmentRetakeOverride {
  segmentKey: string;
  episodeNumber: number;
  segmentIndex: number;
  segmentId?: string;
  round: number;
  severity: 'P0' | 'P1' | 'P2';
  reasons: string[];
  forceKeyframePixelLock: boolean;
  seedOffset: number;
  extraRequirementAppend: string;
}

export interface CharacterWorldStateSnapshot {
  characterName: string;
  costumeStateKey?: string;
  outfit?: string;
  lastLocationName?: string;
  heldProps: string[];
  lastSeenEpisode: number;
  lastSeenSegmentIndex: number;
}

export interface EpisodeWorldState {
  version: 1;
  updatedAt: string;
  lastEpisodeNumber: number;
  lastEpisodeTitle: string;
  lastLocationName?: string;
  lastTimelineTag: 'present' | 'flashback';
  lastExitState?: string;
  characters: Record<string, CharacterWorldStateSnapshot>;
}

export type ClusterH3BackendMode =
  | 'local_cli'
  | 'http_gateway'
  | 'minimax_api'
  | 'runninghub_api'
  | 'comfyui'
  | 'mock';

export interface ClusterH3Config {
  mode: ClusterH3BackendMode;
  preferredTaskMode: 'ref2va' | 'keyframe' | 'auto';
  maxReferenceImages: number;
  defaultDurationSec: number;
  aspectRatio: '21:9' | '16:9' | '4:3' | '1:1' | '3:4' | '9:16' | '9:21';
  megapixels: number;
  promptLanguage: 'en' | 'zh';
  maxConcurrency: number;
  localCli?: {
    repoDir: string;
    venvPython: string;
    inferenceScript?: string;
    hfHubCache: string;
    modelId?: string;
    ref2vaLoraPath: string;
    ref2vaSteps: number;
    ref2vaLoraAlpha?: number;
    baseLoraPath: string;
    baseSteps: number;
    baseLoraAlpha?: number;
    baseVideoShift?: number;
    baseAudioShift?: number;
    gpuIds: number[];
    memoryLeaseScript?: string;
    checkRef2vaScript?: string;
    seedBase?: number;
    referenceResizeMode?: 'match' | 'max' | 'diffusers';
    memoryReserveMargin?: string;
  };
  httpGateway?: {
    baseUrl: string;
    apiKey?: string;
    model?: string;
    resolution?: string;
    pollIntervalMs?: number;
  };
  runningHub?: {
    baseUrl?: string;
    apiKey?: string;
    appId: string;
    requestTemplate: string;
    outputNodeIds?: string[];
    pollIntervalMs?: number;
  };
  comfyui?: {
    endpoints: string[];
    workflowJsonPath: string;
    apiKey?: string;
  };
}

export interface PipelineConfig {
  runId: string;
  runDir: string;
  /** Inherit ShowBible, cast face/costume cards, voice anchors, recurring sets & exit WorldState from an earlier runDir. */
  inheritFromRunDir?: string;
  replanShowBible?: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
  scriptSource: ScriptSourceConfig;
  precastAssets?: PrecastAssetsConfig;
  textPool: {
    director: TextApiConfig;
    worker: TextApiConfig;
    vision?: TextApiConfig;
    maxConcurrency?: number;
  };
  imagePool: ImageApiConfig & {
    maxConcurrency?: number;
  };
  ttsPool?: TtsPoolConfig;
  clusterH3: ClusterH3Config;
  generation: {
    aspectRatio: '9:16' | '16:9' | '3:4' | '4:3' | '1:1';
    resolution: string;
    segmentDurationSec: number;
    /** Dynamically snap clip durations to H3 grid (5.17s / 6.58s / 8.0s) & compute tight editorial trims (default true). */
    dynamicClipDuration?: boolean;
    /** Apply subtle J-Cut / micro audio pre-lap across fast intra-scene cuts (default true). */
    enableJCutOverlap?: boolean;
    targetTotalDurationSec?: number;
    audioMode: 'stereo' | 'none';
    tailSelectionMode: 'last' | 'ai-assisted';
    crossSceneTransitionSec?: number;
    /** Single fallback background music track. */
    bgmPath?: string;
    /** Directory containing mood-categorized BGM files (hook/development/climax/cliffhanger/flashback) and optional sfx/. */
    bgmDir?: string;
    /** Explicit mood -> audio file path map for dynamic scene-by-scene scoring. */
    bgmMoodMap?: Partial<Record<BgmMoodKey, string>>;
    bgmVolume?: number;
    /** Add subtle cinematic hook/cliffhanger low-end dramatic stingers (default false). */
    enableDramaticStingers?: boolean;
    fadeInSec?: number;
    fadeOutSec?: number;
    normalizeLoudness?: boolean;
    exportSubtitles?: boolean;
    burnSubtitles?: boolean;
    /** Burn sleek top-safe-zone opening show/episode title badge when burning subtitles (default true). */
    burnEpisodeTitleBadge?: boolean;
    /** Max CJK chars per vertical subtitle line before punctuation-aware wrapping (default 13). */
    subtitleMaxCharsPerLine?: number;
    /** Synthesize timed per-line TTS dialogue stems aligned to H3 speech windows in Stage 7 (default false). */
    postDubWithTts?: boolean;
    rerunSegments?: string[];
    /** Per-segment surgical retake overrides populated by retakePlanner. */
    segmentRetakeOverrides?: Record<string, SegmentRetakeOverride>;
    smokeSingleSegment?: boolean;
  };
}

export interface ShowBiblePlan {
  version: 1;
  showTitle: string;
  directorCategory: string;
  directorStyleId: string;
  directorStyleName: string;
  directorStyleSummary: string;
  visualStyle: string;
  styleId: string;
  defaultWorkflow: Workflow;
  defaultPace: Pace;
  aspectRatio: string;
  resolution: string;
  segmentDurationSec: number;
  audioMode: 'stereo' | 'none';
  globalVisualBible: string;
  wardrobeAndColorAnchors: string;
  globalCameraGrammar: string;
  globalLightingMood: string;
  episodeBridgeNote: string;
  rationale: string;
}

export interface CharacterCostumeStatePlan {
  stateKey: string;
  label: string;
  outfit: string;
  cardVariant?: ImageVariant;
}

export interface CharacterDossierPatch {
  characterId: string;
  name: string;
  gender?: string;
  apparentAge?: string;
  height?: string;
  race?: string;
  appearance?: string;
  outfit?: string;
  signatureProps?: string;
  personality?: string;
  motionHabits?: string;
  anchor?: string;
  negativeContinuity?: string;
  voiceProfile?: CharacterVoiceProfile;
  cardVariants: ImageVariant[];
  costumeStates?: CharacterCostumeStatePlan[];
}

export interface LocationCardPatch {
  locationId: string;
  name: string;
  description?: string;
  timeWeather?: string;
  lighting?: string;
  palette?: string;
  fixedProps?: string;
  anchor?: string;
  cardVariants: ImageVariant[];
}

export interface PropCardPatch {
  propId: string;
  name: string;
  category?: string;
  material?: string;
  appearance?: string;
  effect?: string;
  stateRules?: string;
  cardVariants: ImageVariant[];
}

export interface EntityCardPlan {
  version: 1;
  characters: CharacterDossierPatch[];
  locations: LocationCardPatch[];
  props: PropCardPatch[];
  rationale: string;
}

export interface SegmentDirectionSpec {
  episodeNumber: number;
  segmentId: string;
  segmentIndex: number;
  sceneCutGroupId: string;
  isSceneOpening: boolean;
  workflow: Workflow;
  pace: Pace;
  shotMode: ShotMode;
  shotCount?: number;
  cameraTerms: string[];
  lightingTerms: string[];
  extraRequirement: string;
  taskMode: 'ref2va' | 'keyframe';
  generateFirstFrame: boolean;
  generateLastFrame: boolean;
  chainFromPreviousTail: boolean;
  focusCharacterNames: string[];
  /** Key narrative props active in this segment, bound to reference slots when prop cards exist. */
  focusPropNames?: string[];
  characterCostumeStates?: Record<string, string>;
  focusLocationName?: string;
  needsLocationPlate?: boolean;
  timelineTag?: 'present' | 'flashback';
  eyelineHint?: 'left-of-lens' | 'right-of-lens' | 'direct-center';
  dramaticFunction?: 'hook' | 'development' | 'climax' | 'cliffhanger';
  /** Dynamic H3 generation duration (5.17s / 5.88s / 6.58s / 7.29s / 8.0s) tailored to dialogue & action density. */
  recommendedDurationSec?: number;
  /** Editorial out-point trim in seconds for crisp reaction/hook pacing when not tail-chained into next clip. */
  editorialTrimOutSec?: number;
  /** J-Cut audio pre-lap in seconds across intra-scene hard cuts. */
  audioPreLapSec?: number;
  /** Deterministic intra-scene camera setup key for A -> B -> A reverse-shot angle reuse. */
  cameraSetupKey?: string;
  directorNote: string;
}

export interface EpisodeDirectionPlan {
  version: 1;
  episodeNumber: number;
  chapterId: string;
  sequencePlanId: string;
  segments: SegmentDirectionSpec[];
}

export interface GeneratedClipRecord {
  episodeNumber: number;
  chapterId: string;
  sequencePlanId: string;
  segmentId: string;
  segmentIndex: number;
  storyboardId: string;
  sceneCutGroupId: string;
  taskMode: 'ref2va' | 'keyframe';
  promptLanguage: 'en' | 'zh';
  promptText: string;
  referenceAssetIds: string[];
  audioReferenceAssetIds?: string[];
  usedTailFrameAssetId?: string;
  tailSelectionSource?: 'ai' | 'last-frame';
  seedUsed?: number;
  retakeRound?: number;
  editorialTrimOutSec?: number;
  videoAssetId: string;
  relativePath: string;
  absolutePath: string;
  checksum: string;
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
  wallTimeMs: number;
  gpuId?: number;
}

export interface ApiUsageEntry {
  timestamp: string;
  stage: string;
  role: 'director' | 'worker' | 'vision' | 'image' | 'tts' | 'video';
  model: string;
  label: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  meta?: Record<string, unknown>;
}

export interface RunManifest {
  runId: string;
  createdAt: string;
  updatedAt: string;
  completedStages: StageName[];
  currentStage?: StageName;
  projectId?: string;
  inheritedFromRunDir?: string;
  taskBoardPath?: string;
  retakeRound?: number;
  exitWorldState?: EpisodeWorldState;
  episodes: Array<{
    episodeNumber: number;
    episodeTitle: string;
    chapterId: string;
    sequencePlanId?: string;
    annotatedDurationSec?: number;
    speechFloorDurationSec?: number;
    adaptedFromProse?: boolean;
  }>;
  showBible?: ShowBiblePlan;
  entityCardPlan?: EntityCardPlan;
  directionPlans: Record<number, EpisodeDirectionPlan>;
  clips: GeneratedClipRecord[];
  deliverables?: {
    episodes: Array<{
      episodeNumber: number;
      path: string;
      srtPath?: string;
      assPath?: string;
      subtitledPath?: string;
      loudnessNormalized?: boolean;
      moodScored?: boolean;
      postDubbed?: boolean;
      durationSec: number;
      width: number;
      height: number;
      hasAudio: boolean;
    }>;
    combinedPath?: string;
    combinedDurationSec?: number;
    worldStatePath?: string;
    retakePlanPath?: string;
    reportPath?: string;
    taskBoardReportPath?: string;
    contactSheetPaths?: string[];
  };
}
