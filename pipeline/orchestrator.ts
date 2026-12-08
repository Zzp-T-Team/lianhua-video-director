import fs from 'node:fs';
import path from 'node:path';
import { installStreamingChatFetchShim } from './runtime/streamingFetchShim';
import { ClusterH3Adapter } from './adapters/clusterH3Adapter';
import { Image2PoolAdapter, type MockImageHandler } from './adapters/image2Adapter';
import { TextPoolRouter, type MockTextHandler } from './adapters/textPoolRouter';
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
  const state = store.loadOrCreateState(resumeFrom);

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

  const resumeIdx = resumeFrom ? ORDERED_STAGES.indexOf(resumeFrom) : -1;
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
      log(`=== Stage 0: Ingesting episodes [${config.scriptSource.episodes.join(', ')}] ===`);
      const out = await runStage0Ingest({ config, state, manifest, store });
      cachedEpisodes = out.episodes;
      log(`Stage 0 done: ${out.episodes.map((e) => `Ep${e.episodeNumber}(${e.annotatedDurationSec ?? '?'}s)`).join(', ')}`);
    }

    if (shouldRun('stage1_analyze')) {
      log(`=== Stage 1: Story Analysis (${config.textPool.worker.model}) + ShowBible (${config.textPool.director.model}) ===`);
      const out = await runStage1Analyze({
        config,
        state,
        manifest,
        store,
        router,
        episodes: loadCachedEpisodes(),
        mockMode,
      });
      log(`Stage 1 done: ShowBible=${out.showBible.directorStyleName} / ${out.showBible.visualStyle} (${state.project.characters.length} chars, ${state.project.locations.length} locs)`);
    }

    if (shouldRun('stage2_assets')) {
      if (!manifest.showBible) throw new Error('Stage 2 requires manifest.showBible from Stage 1');
      log(`=== Stage 2: Entity Card Design (${config.textPool.director.model}) + Reference Generation (${config.imagePool.model}) ===`);
      const out = await runStage2Assets({
        config,
        state,
        manifest,
        store,
        router,
        imageAdapter,
        showBible: manifest.showBible,
        mockMode,
      });
      log(`Stage 2 done: generated ${out.generatedAssets.length} reference card asset(s)`);
    }

    if (shouldRun('stage3_segment')) {
      if (!manifest.showBible) throw new Error('Stage 3 requires manifest.showBible from Stage 1');
      log(`=== Stage 3: Semantic Segmentation (${config.textPool.worker.model}) + Per-Segment Micro-Direction (${config.textPool.director.model}) ===`);
      const out = await runStage3Segment({
        config,
        state,
        manifest,
        store,
        router,
        showBible: manifest.showBible,
        mockMode,
      });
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
        mockMode,
      });
      log(`Stage 4 done: authored ${out.storyboardIds.length} H3 segment storyboard(s)`);
    }

    if (shouldRun('stage5_keyframes')) {
      if (!manifest.showBible) throw new Error('Stage 5 requires manifest.showBible from Stage 1');
      log(`=== Stage 5: Scene-Opening Keyframe Generation (${config.imagePool.model}) ===`);
      const out = await runStage5Keyframes({
        config,
        state,
        manifest,
        store,
        router,
        imageAdapter,
        showBible: manifest.showBible,
        mockMode,
      });
      log(`Stage 5 done: generated ${out.generatedFrameAssetIds.length} keyframe image(s)`);
    }

    if (shouldRun('stage6_videos')) {
      log(`=== Stage 6: Cluster MiniMax H3 Video Generation (${config.clusterH3.mode} / ${config.clusterH3.preferredTaskMode}) ===`);
      const out = await runStage6Videos({
        config,
        state,
        manifest,
        store,
        desktopHandle,
        h3Adapter,
      });
      log(`Stage 6 done: generated ${out.clips.length} video clip(s)`);
    }

    if (shouldRun('stage7_assemble')) {
      log(`=== Stage 7: FFmpeg Episode Assembly & Delivery Audit ===`);
      const out = await runStage7Assemble({
        config,
        state,
        manifest,
        store,
        desktopHandle,
      });
      log(`Stage 7 done: combined=${out.deliverables.combinedPath} (${(out.deliverables.combinedDurationSec || 0).toFixed(2)}s), report=${out.deliverables.reportPath}`);
    }

    return manifest;
  } finally {
    desktopHandle.dispose();
  }
};
