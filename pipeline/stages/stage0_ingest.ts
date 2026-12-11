import path from 'node:path';
import type { AppState, SourceDocument } from '../../src/types';
import { createId } from '../../src/storage';
import { sourceContentHash } from '../../src/sourceContentHash';
import { fetchEpisodesFromSource } from '../adapters/scriptSource';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import { adaptProseToShortDramaScript, isFormattedShortDramaScript } from '../director/scriptAdapterAgent';
import type { ProducerTaskBoardManager } from '../director/producerTaskBoard';
import { inheritProductionBibleFromPreviousRun } from '../runtime/bibleInheritance';
import type { PipelineProjectStore } from '../runtime/projectStore';
import type { EpisodeScript, PipelineConfig, RunManifest } from '../types';

export interface Stage0Output {
  episodes: EpisodeScript[];
}

export const runStage0Ingest = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  router?: TextPoolRouter;
  taskBoard?: ProducerTaskBoardManager;
  mockMode?: boolean;
}): Promise<Stage0Output> => {
  const { config, state, manifest, store, router, taskBoard, mockMode } = input;

  // Inherit ShowBible, cast face/costume cards, voice anchors & sets from an earlier episode batch if configured
  if (config.inheritFromRunDir && !manifest.inheritedFromRunDir) {
    inheritProductionBibleFromPreviousRun({
      previousRunDir: config.inheritFromRunDir,
      state,
      manifest,
      store,
      replanShowBible: config.replanShowBible,
    });
  }

  const rawEpisodes = await fetchEpisodesFromSource(config.scriptSource);
  if (!rawEpisodes.length) {
    throw new Error('Stage 0 failed: no episodes returned by script source');
  }

  const adaptMode = config.scriptSource.autoAdaptProse || 'auto';
  const episodes: EpisodeScript[] = [];

  for (const ep of rawEpisodes) {
    const needsAdaptation =
      Boolean(router)
      && (adaptMode === 'always' || (adaptMode === 'auto' && !isFormattedShortDramaScript(ep.rawText)));

    if (needsAdaptation && router) {
      store.writeTextArtifact(
        path.join('00_source_scripts', `ep${String(ep.episodeNumber).padStart(2, '0')}.original.txt`),
        ep.rawText,
      );
      const runAdapt = () =>
        adaptProseToShortDramaScript({
          router,
          episode: ep,
          segmentDurationSec: config.generation.segmentDurationSec,
          targetDurationSec: config.generation.targetTotalDurationSec
            ? Math.round(config.generation.targetTotalDurationSec / rawEpisodes.length)
            : undefined,
          mockMode,
        });
      const adapted = taskBoard
        ? await taskBoard.runTask(
            {
              taskId: `stage0:adapt_ep${ep.episodeNumber}`,
              stage: 'stage0_ingest',
              assignedAgent: 'showrunner_writer',
              title: `将第 ${ep.episodeNumber} 集小说/大纲改编为标准竖屏短剧拍摄剧本`,
              episodeNumber: ep.episodeNumber,
            },
            async () => {
              const res = await runAdapt();
              return {
                result: res,
                summary: `改编完成 (${res.annotatedDurationSec}s, ${res.rawText.length} 字)`,
                artifacts: [`00_source_scripts/ep${String(ep.episodeNumber).padStart(2, '0')}.md`],
              };
            },
          )
        : await runAdapt();
      episodes.push(adapted);
    } else {
      episodes.push(ep);
    }
  }

  const bookTitle = episodes[0].bookTitle || config.scriptSource.bookId || '短剧项目';
  const now = Date.now();
  state.project.name = `${bookTitle}（第${episodes.map((e) => e.episodeNumber).join('、')}集）`;
  state.project.description = `无头端到端竖屏短剧自动生成项目 · 来源 ${episodes[0].bookId}`;
  state.project.updatedAt = now;

  const existingDocsByEp = new Map<number, SourceDocument>();
  for (const epMeta of manifest.episodes) {
    const existing = state.project.sourceDocuments.find((d) => d.id === epMeta.chapterId);
    if (existing) existingDocsByEp.set(epMeta.episodeNumber, existing);
  }

  const sourceDocuments: SourceDocument[] = [];
  const manifestEpisodes: RunManifest['episodes'] = [];

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    const existing = existingDocsByEp.get(ep.episodeNumber);
    const chapterId = existing?.id || createId(`chapter_ep${ep.episodeNumber}`);
    const doc: SourceDocument = {
      id: chapterId,
      order: i + 1,
      name: ep.episodeTitle || `第${ep.episodeNumber}集`,
      content: ep.rawText,
      contentHash: sourceContentHash(ep.rawText),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    sourceDocuments.push(doc);
    manifestEpisodes.push({
      episodeNumber: ep.episodeNumber,
      episodeTitle: doc.name,
      chapterId,
      sequencePlanId: manifest.episodes.find((m) => m.episodeNumber === ep.episodeNumber)?.sequencePlanId,
      annotatedDurationSec: ep.annotatedDurationSec,
      ...(ep.adaptedFromProse ? { adaptedFromProse: true } : {}),
    });

    store.writeTextArtifact(
      path.join('00_source_scripts', `ep${String(ep.episodeNumber).padStart(2, '0')}.md`),
      ep.rawText,
    );
  }

  store.writeJsonArtifact(path.join('00_source_scripts', 'episodes.json'), {
    bookId: episodes[0].bookId,
    bookTitle,
    artifactId: episodes[0].artifactId,
    episodes,
  });

  if (!manifest.completedStages.includes('stage1_analyze')) {
    if (!manifest.inheritedFromRunDir) {
      state.project.characters = [];
      state.project.locations = [];
      state.project.props = [];
      state.project.assets = [];
    }
    state.project.scenes = [];
    state.project.storyboards = [];
    state.project.sequencePlans = [];
  }

  state.project.sourceDocuments = sourceDocuments;
  state.project.activeChapterId = sourceDocuments[0]?.id;
  manifest.projectId = state.project.id;
  manifest.episodes = manifestEpisodes;

  state.settings.textApi = { ...config.textPool.worker, apiKey: '' };
  state.settings.visionApi = { ...(config.textPool.vision || config.textPool.director), apiKey: '' };
  state.settings.imageApi = { ...config.imagePool, apiKey: '' };

  store.markStageCompleted(manifest, 'stage0_ingest', state);
  return { episodes };
};
