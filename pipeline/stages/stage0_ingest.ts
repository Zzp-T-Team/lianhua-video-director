import path from 'node:path';
import type { AppState, SourceDocument } from '../../src/types';
import { createId } from '../../src/storage';
import { sourceContentHash } from '../../src/sourceContentHash';
import { fetchEpisodesFromSource } from '../adapters/scriptSource';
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
}): Promise<Stage0Output> => {
  const { config, state, manifest, store } = input;
  const episodes = await fetchEpisodesFromSource(config.scriptSource);
  if (!episodes.length) {
    throw new Error('Stage 0 failed: no episodes returned by script source');
  }

  const bookTitle = episodes[0].bookTitle || config.scriptSource.bookId || '短剧项目';
  const now = Date.now();
  state.project.name = `${bookTitle}（第${episodes.map((e) => e.episodeNumber).join('、')}集）`;
  state.project.description = `端到端竖屏短剧自动生成项目 · 来源 ${episodes[0].bookId} (${episodes[0].artifactId || 'script'})`;
  state.project.updatedAt = now;

  // Populate shared Project.sourceDocuments (one SourceDocument per episode)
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
    });

    // Save immutable raw episode snapshot for reproducibility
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

  // Clear pre-populated demo template entities (e.g. "李云", "山城客栈") on fresh ingest before Stage 1 runs.
  if (!manifest.completedStages.includes('stage1_analyze')) {
    state.project.characters = [];
    state.project.locations = [];
    state.project.props = [];
    state.project.scenes = [];
    state.project.storyboards = [];
    state.project.sequencePlans = [];
    state.project.assets = [];
  }

  state.project.sourceDocuments = sourceDocuments;
  state.project.activeChapterId = sourceDocuments[0]?.id;
  manifest.projectId = state.project.id;
  manifest.episodes = manifestEpisodes;

  // Sync API configs into project settings (redacted on disk later only for credentials)
  state.settings.textApi = { ...config.textPool.worker, apiKey: '' };
  state.settings.visionApi = { ...(config.textPool.vision || config.textPool.director), apiKey: '' };
  state.settings.imageApi = { ...config.imagePool, apiKey: '' };

  store.markStageCompleted(manifest, 'stage0_ingest', state);
  return { episodes };
};
