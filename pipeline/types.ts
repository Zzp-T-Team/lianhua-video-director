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

export interface EpisodeScript {
  bookId: string;
  bookTitle: string;
  artifactId?: string;
  episodeNumber: number;
  episodeTitle: string;
  rawText: string;
  summaryText?: string;
  annotatedDurationSec?: number;
}

export interface ScriptSourceConfig {
  mode: 'local_file' | 'sqlite_ssh' | 'http';
  /** Local JSON or Markdown file path (for local_file mode). */
  localPath?: string;
  /** SSH host alias holding screenwriter-workbench DB (for sqlite_ssh mode, e.g. 'apiproxynew'). */
  sshHost?: string;
  /** Path to SQLite DB on the remote host. */
  sqlitePath?: string;
  /** Base URL for HTTP API mode (e.g. 'https://bianju.webaiproxy.top'). */
  baseUrl?: string;
  authToken?: string;
  bookId: string;
  artifactId?: string;
  episodes: number[];
}

export type ClusterH3BackendMode = 'local_cli' | 'http_gateway' | 'comfyui' | 'mock';

export interface ClusterH3Config {
  mode: ClusterH3BackendMode;
  /** Primary H3 generation mode: 'ref2va' (6-field multi-ref), 'keyframe' (3-field i2va/fl2va 8-step), or 'auto' (i2va on framed cuts + ref2va only on multi-ref entrances). */
  preferredTaskMode: 'ref2va' | 'keyframe' | 'auto';
  /** Max reference images passed per ref2va clip (MiniMax H3 works cleanly with 3-5). */
  maxReferenceImages: number;
  /** Default clip duration in seconds (H3 uses 24fps 17n+5 grid: 5.17s, 5.88s, 6.58s, 7.29s, 8.0s). */
  defaultDurationSec: number;
  /** Aspect ratio (e.g. '9:16' for vertical short drama). */
  aspectRatio: '21:9' | '16:9' | '4:3' | '1:1' | '3:4' | '9:16' | '9:21';
  /** Megapixel target for inference_minimax_h3.py (0.5 -> ~544x960 for 9:16). */
  megapixels: number;
  /** Prompt language submitted to local MiniMax H3 ('en' or 'zh'). */
  promptLanguage: 'en' | 'zh';
  /** Concurrent GPU workers (scene chains running in parallel). */
  maxConcurrency: number;
  /** Local CLI settings on nus-h200 (/home/zitong/Minimax-H3-Turbo). */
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
    upscale1080p?: {
      enabled: boolean;
      scriptPath?: string;
      modelPath: string;
      denoiseStrength?: number;
      batchSize?: number;
      crf?: number;
    };
  };
  /** HTTP gateway settings (compatible with MiniMax H3 v2 or scripts/cluster/h3_local_gateway.py). */
  httpGateway?: {
    baseUrl: string;
    apiKey?: string;
    model?: string;
    resolution?: string;
    pollIntervalMs?: number;
  };
  /** ComfyUI multi-endpoint settings. */
  comfyui?: {
    endpoints: string[];
    workflowJsonPath: string;
    apiKey?: string;
  };
}

export interface PipelineConfig {
  runId: string;
  runDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  scriptSource: ScriptSourceConfig;
  textPool: {
    director: TextApiConfig;
    worker: TextApiConfig;
    vision?: TextApiConfig;
    maxConcurrency?: number;
  };
  imagePool: ImageApiConfig & {
    maxConcurrency?: number;
  };
  clusterH3: ClusterH3Config;
  generation: {
    aspectRatio: '9:16' | '16:9' | '3:4' | '4:3' | '1:1';
    resolution: string;
    segmentDurationSec: number;
    targetTotalDurationSec?: number;
    audioMode: 'stereo' | 'none';
    tailSelectionMode: 'last' | 'ai-assisted';
    crossSceneTransitionSec?: number;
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
  /** Segments sharing the same sceneCutGroupId are tail-chained sequentially; different groups can run in parallel. */
  sceneCutGroupId: string;
  isSceneOpening: boolean;
  workflow: Workflow;
  pace: Pace;
  shotMode: ShotMode;
  shotCount?: number;
  cameraTerms: string[];
  lightingTerms: string[];
  extraRequirement: string;
  /** Video generation reference strategy for this segment. */
  taskMode: 'ref2va' | 'keyframe';
  generateFirstFrame: boolean;
  generateLastFrame: boolean;
  chainFromPreviousTail: boolean;
  /** Character names/IDs that must be prioritized in reference slots. */
  focusCharacterNames: string[];
  /** Optional mapping of character name -> costume stateKey defined in EntityCardPlan. */
  characterCostumeStates?: Record<string, string>;
  focusLocationName?: string;
  /** Whether the empty scene/location reference plate should be fed alongside tail/characters. */
  needsLocationPlate?: boolean;
  /** Distinguish flashback/memory shots from present timeline so lighting & framing diverge cleanly. */
  timelineTag?: 'present' | 'flashback';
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
  usedTailFrameAssetId?: string;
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
  role: 'director' | 'worker' | 'vision' | 'image' | 'video';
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
  episodes: Array<{
    episodeNumber: number;
    episodeTitle: string;
    chapterId: string;
    sequencePlanId?: string;
    annotatedDurationSec?: number;
  }>;
  showBible?: ShowBiblePlan;
  entityCardPlan?: EntityCardPlan;
  directionPlans: Record<number, EpisodeDirectionPlan>;
  clips: GeneratedClipRecord[];
  deliverables?: {
    episodes: Array<{
      episodeNumber: number;
      path: string;
      durationSec: number;
      width: number;
      height: number;
      hasAudio: boolean;
    }>;
    combinedPath?: string;
    combinedDurationSec?: number;
    reportPath?: string;
    contactSheetPaths?: string[];
  };
}
