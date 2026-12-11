import fs from 'node:fs';
import path from 'node:path';
import { installStreamingChatFetchShim } from './runtime/streamingFetchShim';
import { ClusterH3Adapter } from './adapters/clusterH3Adapter';
import { Image2PoolAdapter, type MockImageHandler } from './adapters/image2Adapter';
import { TextPoolRouter, type MockTextHandler } from './adapters/textPoolRouter';
import { ProducerTaskBoardManager } from './director/producerTaskBoard';
import { applySurgicalRetakePlanToDirection, buildSurgicalRetakePlan, type SurgicalRetakePlan } from './director/retakePlanner';
import { createNodeLinuxVideoDesktop } from './runtime/nodeVideoDesktop';
import { PipelineProjectStore } from './runtime/projectStore';
import { runStage0Ingest } from './stages/stage0_ingest';
import { runStage1Analyze } from './stages/stage1_analyze';
import { runStage2Assets } from './stages/stage2_assets';
import { runStage3Segment } from './stages/stage3_segment';
import { runStage4Prompts } from './stages/stage4_prompts';
import { runStage5Keyframes } from './stages/stage5_keyframes';
import { runStage6Videos } from './stages/stage6_videos';
import { runStage7Assemble } from './stages/stage7_assemble';
import {
  ORDERED_STAGES,
  type EpisodeScript,
  type PipelineConfig,
  type RunManifest,
  type StageName,
} from './types';

export interface RunPipelineOptions {
  config: PipelineConfig;
  resumeFrom?: StageName;
  stopAfter?: StageName;
  mockTextHandler?: MockTextHandler;
  mockImageHandler?: MockImageHandler;
  mockMode?: boolean;
  onLog?: (message: string) => void;
}

export const runEndToEndPipeline = async (options: RunPipelineOptions): Promise<RunManifest> => {
  if (!options.mockMode) installStreamingChatFetchShim();
  const { config, resumeFrom, stopAfter, mockTextHandler, mockImageHandler, mockMode } = options;
  const log = options.onLog || ((msg: string) => console.log(`[${new Date().toISOString()}] ${msg}`));

  const store = new PipelineProjectStore(config.runDir);
  const manifest = store.loadOrCreateManifest(config.runId);
  const hasSelectiveRerun = Boolean(config.generation.rerunSegments && config.generation.rerunSegments.length > 0);
  const effectiveResumeFrom: StageName | undefined =
    resumeFrom || (hasSelectiveRerun && manifest.completedStages.includes('stage3_segment') ? 'stage4_prompts' : undefined);
  const state = store.loadOrCreateState(hasSelectiveRerun ? undefined : effectiveResumeFrom);

  const taskBoard = new ProducerTaskBoardManager(config);
  manifest.taskBoardPath = taskBoard.filePath;
  store.saveManifest(manifest);

  const desktopHandle = createNodeLinuxVideoDesktop({
    assetRoot: store.assetRoot,
    checkpointDir: store.checkpointDir,
    tempRoot: store.tempRoot,
    ffmpegPath: config.ffmpegPath,
    ffprobePath: config.ffprobePath,
  });

  const router = new TextPoolRouter({
    director: config.textPool.director,
    worker: config.textPool.worker,
    vision: config.textPool.vision,
    maxConcurrency: config.textPool.maxConcurrency,
    store,
    mockHandler: mockTextHandler,
  });

  const imageAdapter = new Image2PoolAdapter({
    config: config.imagePool,
    desktopHandle,
    store,
    maxConcurrency: config.imagePool.maxConcurrency,
    mockHandler: mockImageHandler,
  });

  const h3Adapter = new ClusterH3Adapter({
    config: config.clusterH3,
    desktopHandle,
    store,
  });

  const resumeIdx = effectiveResumeFrom ? ORDERED_STAGES.indexOf(effectiveResumeFrom) : -1;
  const stopIdx = stopAfter ? ORDERED_STAGES.indexOf(stopAfter) : ORDERED_STAGES.length - 1;

  const shouldRun = (stage: StageName): boolean => {
    const idx = ORDERED_STAGES.indexOf(stage);
    if (idx > stopIdx) return false;
    if (resumeIdx >= 0) return idx >= resumeIdx;
    return !manifest.completedStages.includes(stage);
  };

  let cachedEpisodes: EpisodeScript[] = [];
  const loadCachedEpisodes = (): EpisodeScript[] => {
    if (cachedEpisodes.length) return cachedEpisodes;
    const file = path.join(store.scriptsDir, 'episodes.json');
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { episodes?: EpisodeScript[] };
      cachedEpisodes = parsed.episodes || [];
    }
    return cachedEpisodes;
  };

  try {
    if (shouldRun('stage0_ingest')) {
      log(`=== Stage 0: Script Ingestion & Showrunner Prose Adaptation ===`);
      const out = await taskBoard.runTask(
        {
          taskId: 'stage0:ingest_scripts',
          stage: 'stage0_ingest',
          assignedAgent: 'producer_orchestrator',
          title: '接入原始剧本并按需分配总编审改编为标准分场拍摄本',
        },
        async () => {
          const res = await runStage0Ingest({ config, state, manifest, store, router, taskBoard, mockMode });
          return {
            result: res,
            summary: res.episodes.map((e) => `Ep${e.episodeNumber}(${e.annotatedDurationSec ?? '?'}s${e.adaptedFromProse ? ',已改编' : ''})`).join(', '),
            artifacts: ['00_source_scripts/episodes.json'],
          };
        },
      );
      cachedEpisodes = out.episodes;
      log(`Stage 0 done: ${out.episodes.map((e) => `Ep${e.episodeNumber}(${e.annotatedDurationSec ?? '?'}s)`).join(', ')}`);
    }

    if (shouldRun('stage1_analyze')) {
      log(`=== Stage 1: Story Analysis (${config.textPool.worker.model}) + ShowBible (${config.textPool.director.model}) ===`);
      const out = await taskBoard.runTask(
        {
          taskId: 'stage1:story_bible',
          stage: 'stage1_analyze',
          assignedAgent: 'showrunner_writer',
          title: '全集角色/场景/道具提取、跨集身份消解与全局视觉圣经 ShowBible 制定',
          dependsOn: ['stage0:ingest_scripts'],
        },
        async () => {
          const res = await runStage1Analyze({
            config,
            state,
            manifest,
            store,
            router,
            episodes: loadCachedEpisodes(),
            mockMode,
          });
          return {
            result: res,
            summary: `${res.showBible.directorStyleName} / ${res.showBible.visualStyle} (${state.project.characters.length} 角色, ${state.project.locations.length} 场景)`,
            artifacts: ['01_show_bible.json'],
          };
        },
      );
      log(`Stage 1 done: ShowBible=${out.showBible.directorStyleName} / ${out.showBible.visualStyle} (${state.project.characters.length} chars, ${state.project.locations.length} locs)`);
    }

    if (shouldRun('stage2_assets')) {
      if (!manifest.showBible) throw new Error('Stage 2 requires manifest.showBible from Stage 1');
      log(`=== Stage 2: Entity Card Design (${config.textPool.director.model}) + Reference Generation (${config.imagePool.model}) ===`);
      const out = await taskBoard.runTask(
        {
          taskId: 'stage2:entity_assets',
          stage: 'stage2_assets',
          assignedAgent: 'casting_art_director',
          title: '角色定妆卡、跨场换装卡 (costumeStates) 与竖屏净空场景底图设计生成',
          dependsOn: ['stage1:story_bible'],
        },
        async () => {
          const res = await runStage2Assets({
            config,
            state,
            manifest,
            store,
            router,
            imageAdapter,
            desktopHandle,
            showBible: manifest.showBible!,
            taskBoard,
            mockMode,
          });
          return {
            result: res,
            summary: `产出 ${res.generatedAssets.length} 张参考设定图资产`,
            artifacts: ['02_entity_card_plan.json'],
          };
        },
      );
      log(`Stage 2 done: generated ${out.generatedAssets.length} reference card asset(s)`);
    }

    if (shouldRun('stage3_segment')) {
      if (!manifest.showBible) throw new Error('Stage 3 requires manifest.showBible from Stage 1');
      log(`=== Stage 3: Semantic Segmentation (${config.textPool.worker.model}) + Micro-Direction (${config.textPool.director.model}) ===`);
      const out = await taskBoard.runTask(
        {
          taskId: 'stage3:episode_segmentation',
          stage: 'stage3_segment',
          assignedAgent: 'micro_director',
          title: '逐集 8s 语义拆段、黄金钩子编排、180度对话轴线与同场服装连续性调度',
          dependsOn: ['stage2:entity_assets'],
        },
        async () => {
          const res = await runStage3Segment({
            config,
            state,
            manifest,
            store,
            router,
            showBible: manifest.showBible!,
            mockMode,
          });
          for (const epNum of Object.keys(res.plansByEpisode).map(Number)) {
            taskBoard.upsertTask({
              taskId: `stage3:ep${epNum}`,
              stage: 'stage3_segment',
              assignedAgent: 'micro_director',
              title: `第 ${epNum} 集分镜拆段与微导演调度 (${res.plansByEpisode[epNum].segments.length} 段)`,
              dependsOn: ['stage2:entity_assets'],
              episodeNumber: epNum,
            });
            taskBoard.markStatus(`stage3:ep${epNum}`, 'completed', {
              outputSummary: `${res.plansByEpisode[epNum].segments.length} 段 (${res.plansByEpisode[epNum].totalDurationSec}s)`,
              artifacts: [`03_direction_ep${String(epNum).padStart(2, '0')}.json`],
            });
          }
          const totalSegs = Object.values(res.plansByEpisode).reduce((acc, p) => acc + p.segments.length, 0);
          return {
            result: res,
            summary: `共规划 ${totalSegs} 个连续分镜段`,
          };
        },
      );
      const totalSegs = Object.values(out.plansByEpisode).reduce((acc, p) => acc + p.segments.length, 0);
      log(`Stage 3 done: ${totalSegs} total segment(s) across ${Object.keys(out.plansByEpisode).length} episode(s)`);
    }

    if (shouldRun('stage4_prompts')) {
      if (!manifest.showBible) throw new Error('Stage 4 requires manifest.showBible from Stage 1');
      log(`=== Stage 4: Shot Planning & Official MiniMax H3 Prompts (${config.textPool.worker.model}) ===`);
      const out = await runStage4Prompts({
        config,
        state,
        manifest,
        store,
        router,
        showBible: manifest.showBible,
        taskBoard,
        mockMode,
      });
      log(`Stage 4 done: authored ${out.storyboardIds.length} H3 segment storyboard(s)`);
    }

    if (shouldRun('stage5_keyframes')) {
      if (!manifest.showBible) throw new Error('Stage 5 requires manifest.showBible from Stage 1');
      log(`=== Stage 5: Scene-Opening & Cut Keyframe Generation (${config.imagePool.model}) ===`);
      const out = await runStage5Keyframes({
        config,
        state,
        manifest,
        store,
        router,
        imageAdapter,
        showBible: manifest.showBible,
        taskBoard,
        mockMode,
      });
      log(`Stage 5 done: generated ${out.generatedFrameAssetIds.length} keyframe image(s)`);
    }

    if (shouldRun('stage6_videos')) {
      log(`=== Stage 6: MiniMax H3 Video Generation (${config.clusterH3.mode} / ${config.clusterH3.preferredTaskMode}) ===`);
      const out = await runStage6Videos({
        config,
        state,
        manifest,
        store,
        desktopHandle,
        h3Adapter,
        taskBoard,
        mockMode,
      });
      log(`Stage 6 done: generated ${out.clips.length} video clip(s)`);
    }

    if (shouldRun('stage7_assemble')) {
      log(`=== Stage 7: FFmpeg Episode Assembly, BGM Ducking, Subtitles & Audit ===`);
      const out = await runStage7Assemble({
        config,
        state,
        manifest,
        store,
        desktopHandle,
        taskBoard,
        mockMode,
      });
      log(`Stage 7 done: combined=${out.deliverables.combinedPath} (${(out.deliverables.combinedDurationSec || 0).toFixed(2)}s), report=${out.deliverables.reportPath}`);
    }

    return manifest;
  } finally {
    desktopHandle.dispose();
  }
};

/**
 * Closed-Loop Producer Surgical Retake Orchestrator:
 * Reads Council findings (`council_minutes.json` / `discussants_bundle.json`) and deterministic
 * telemetry audit, plans bounded per-segment prescriptions (upgrading unstable Ref2VA shots to
 * 9:16 First-Frame Pixel-Lock `keyframe`, rotating seeds, tightening beats), and regenerates only
 * affected segments + re-assembles the final episode deliverables.
 */
export const runSurgicalRetake = async (options: {
  config: PipelineConfig;
  maxPerEpisode?: number;
  includeP2?: boolean;
  dryRun?: boolean;
  mockTextHandler?: MockTextHandler;
  mockImageHandler?: MockImageHandler;
  mockMode?: boolean;
  onLog?: (message: string) => void;
}): Promise<{ retakePlan: SurgicalRetakePlan; manifest: RunManifest }> => {
  const { config, maxPerEpisode = 3, includeP2 = false, dryRun = false, mockTextHandler, mockImageHandler, mockMode } = options;
  const log = options.onLog || ((msg: string) => console.log(`[${new Date().toISOString()}] ${msg}`));
  const store = new PipelineProjectStore(config.runDir);
  const manifest = store.loadOrCreateManifest(config.runId);

  const retakePlan = buildSurgicalRetakePlan({
    runDir: config.runDir,
    manifest,
    maxPerEpisode,
    includeP2,
    requireAudio: config.generation.audioMode !== 'none',
  });
  const retakePlanPath = store.writeJsonArtifact(
    path.join('deliverables', `retake_plan_round${retakePlan.round}.json`),
    retakePlan,
  );

  if (!retakePlan.selectedSegmentKeys.length || dryRun) {
    log(
      dryRun
        ? `Surgical retake dry-run planned ${retakePlan.selectedSegmentKeys.length} segment(s): [${retakePlan.selectedSegmentKeys.join(', ')}]`
        : 'Surgical retake audit clean: 0 segments require regeneration.',
    );
    return { retakePlan, manifest };
  }

  manifest.retakeRound = retakePlan.round;
  applySurgicalRetakePlanToDirection(manifest.directionPlans, retakePlan);
  if (manifest.deliverables) {
    manifest.deliverables.retakePlanPath = retakePlanPath;
  }
  store.saveManifest(manifest);

  const taskBoard = new ProducerTaskBoardManager(config);
  taskBoard.upsertTask({
    taskId: `retake:round${retakePlan.round}`,
    stage: 'stage4_prompts',
    assignedAgent: 'producer_orchestrator',
    title: `总制片闭环精确补拍派单 Round ${retakePlan.round} (${retakePlan.selectedSegmentKeys.join(', ')})`,
  });
  taskBoard.markStatus(`retake:round${retakePlan.round}`, 'completed', {
    outputSummary: `派发 ${retakePlan.selectedSegmentKeys.length} 段定向补拍处方`,
    artifacts: [retakePlanPath],
  });

  const nextConfig: PipelineConfig = {
    ...config,
    generation: {
      ...config.generation,
      rerunSegments: retakePlan.selectedSegmentKeys,
      segmentRetakeOverrides: {
        ...(config.generation.segmentRetakeOverrides || {}),
        ...retakePlan.overrides,
      },
    },
  };

  log(`=== Executing Surgical Retake Round ${retakePlan.round} on [${retakePlan.selectedSegmentKeys.join(', ')}] ===`);
  const updatedManifest = await runEndToEndPipeline({
    config: nextConfig,
    mockTextHandler,
    mockImageHandler,
    mockMode,
    onLog: log,
  });
  return { retakePlan, manifest: updatedManifest };
};
