import path from 'node:path';
import { createId } from '../../src/storage';
import { prepareVideoH3ReferenceDraft } from '../../src/videoH3ReferenceBinding';
import type { AppState, ReferenceAsset, Storyboard, VideoSegment } from '../../src/types';
import type { VideoGenerationDraft, VideoImageReference } from '../../src/videoGenerationTypes';
import type { ClusterH3Adapter } from '../adapters/clusterH3Adapter';
import type { NodeLinuxVideoDesktopHandle } from '../runtime/nodeVideoDesktop';
import type { PipelineProjectStore } from '../runtime/projectStore';
import { resolveSegmentRuntimeReferenceEntries } from '../runtime/referencePolicy';
import { runSceneChains, type ScheduledSegmentTask } from '../runtime/sceneScheduler';
import type {
  GeneratedClipRecord,
  PipelineConfig,
  RunManifest,
  SegmentDirectionSpec,
} from '../types';

export interface Stage6Output {
  clips: GeneratedClipRecord[];
}

interface SegmentVideoWorkItem {
  episodeNumber: number;
  chapterId: string;
  sequencePlanId: string;
  segment: VideoSegment;
  spec: SegmentDirectionSpec;
  board: Storyboard;
  globalOrder: number;
}

const buildOrderedReferences = (input: {
  state: AppState;
  board: Storyboard;
  spec: SegmentDirectionSpec;
  previousTailAsset?: ReferenceAsset;
  maxRefs: number;
}): {
  videoRefs: VideoImageReference[];
  assets: Array<{
    asset: ReferenceAsset;
    role: 'first-frame' | 'last-frame' | 'character' | 'scene' | 'prop' | 'general';
  }>;
  previousTailIndex?: number;
} => {
  const { state, board, spec, previousTailAsset, maxRefs } = input;
  const project = state.project;
  const firstFrameAsset = project.assets.find(
    (a) => a.sourceStoryboardId === board.id && a.role === 'first-frame' && !a.missing,
  );
  const lastFrameAsset =
    spec.taskMode === 'keyframe'
      ? project.assets.find((a) => a.sourceStoryboardId === board.id && a.role === 'last-frame' && !a.missing)
      : undefined;

  const { entries, previousTailIndex } = resolveSegmentRuntimeReferenceEntries({
    project,
    spec,
    firstFrameAsset,
    lastFrameAsset,
    previousTailAsset,
    maxRefs,
  });

  const videoRefs: VideoImageReference[] = entries.map((entry, idx) => ({
    assetId: entry.asset.id,
    role: entry.role,
    slotIndex: idx,
    ...(entry.role === 'character' && entry.asset.sourceEntityId ? { characterIds: [entry.asset.sourceEntityId] } : {}),
  }));

  return { videoRefs, assets: entries, previousTailIndex };
};

export const runStage6Videos = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  desktopHandle: NodeLinuxVideoDesktopHandle;
  h3Adapter: ClusterH3Adapter;
}): Promise<Stage6Output> => {
  const { config, state, manifest, store, desktopHandle, h3Adapter } = input;
  const project = state.project;

  const workItems: ScheduledSegmentTask<SegmentVideoWorkItem>[] = [];
  let globalOrder = 0;

  for (const epMeta of manifest.episodes) {
    const plan = project.sequencePlans.find((p) => p.id === epMeta.sequencePlanId);
    const epDirection = manifest.directionPlans[epMeta.episodeNumber];
    if (!plan || !epDirection) continue;

    const segments = config.generation.smokeSingleSegment
      ? plan.segments.slice(0, 1)
      : plan.segments;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const spec = epDirection.segments.find((s) => s.segmentId === seg.id) || epDirection.segments[i];
      const board = seg.storyboardId ? project.storyboards.find((b) => b.id === seg.storyboardId) : undefined;
      if (!spec || !board) continue;

      workItems.push({
        sceneCutGroupId: spec.sceneCutGroupId,
        orderIndex: globalOrder,
        item: {
          episodeNumber: epMeta.episodeNumber,
          chapterId: epMeta.chapterId,
          sequencePlanId: plan.id,
          segment: seg,
          spec,
          board,
          globalOrder,
        },
      });
      globalOrder += 1;
    }
  }

  const existingClipsBySegment = new Map(manifest.clips.map((c) => [c.segmentId, c]));
  const gpuIds = config.clusterH3.localCli?.gpuIds?.length ? config.clusterH3.localCli.gpuIds : [1];
  const seedBase = config.clusterH3.localCli?.seedBase ?? 42;

  const clips = await runSceneChains<SegmentVideoWorkItem, GeneratedClipRecord>({
    tasks: workItems,
    gpuIds,
    maxConcurrency: config.clusterH3.maxConcurrency,
    execute: async (item, { gpuId, previousResult }) => {
      const clipKey = `ep${String(item.episodeNumber).padStart(2, '0')}_seg${String(item.segment.index).padStart(2, '0')}`;

      // Resume safety: reuse already-generated verified clip on disk
      const existing = existingClipsBySegment.get(item.segment.id);
      if (existing && existing.relativePath) {
        try {
          await desktopHandle.probeMedia(
            {
              assetId: existing.videoAssetId,
              relativePath: existing.relativePath,
              expectedChecksum: existing.checksum,
            },
            'video',
          );
          return existing;
        } catch {
          // Fall through to regenerate if file is missing or corrupted
        }
      }

      // Extract real tail frame from previous segment inside the same scene chain
      let previousTailAsset: ReferenceAsset | undefined;
      if (item.spec.chainFromPreviousTail && previousResult) {
        const extracted = await desktopHandle.desktop.extractWorkbenchFrames!({
          jobId: `tail_${clipKey}_${Date.now()}`,
          projectId: project.id,
          source: {
            assetId: previousResult.videoAssetId,
            relativePath: previousResult.relativePath,
            expectedChecksum: previousResult.checksum,
          },
          mode: 'last',
          fileName: `${clipKey}_prev_tail.png`,
        });
        const frame = extracted.frames[0];
        if (frame) {
          const now = Date.now();
          previousTailAsset = {
            id: createId(`tail_${clipKey}`),
            name: `${clipKey}_prev_tail.png`,
            type: 'first-frame',
            role: 'first-frame',
            referenceRole: 'first-frame',
            source: 'generated',
            mediaType: 'image',
            mimeType: frame.mimeType || 'image/png',
            relativePath: frame.relativePath,
            fileName: frame.fileName,
            checksum: frame.checksum,
            sizeBytes: frame.sizeBytes,
            url: frame.url,
            width: frame.width,
            height: frame.height,
            imageVariant: 'first-frame',
            sourceStoryboardId: item.board.id,
            tags: ['extracted-tail-frame', `chapter:${item.chapterId}`],
            createdAt: now,
            updatedAt: now,
          };
          if (previousTailAsset) project.assets.push(previousTailAsset);
        }
      }

      const maxRefs = item.spec.taskMode === 'keyframe' ? 2 : config.clusterH3.maxReferenceImages;
      const { videoRefs, assets, previousTailIndex } = buildOrderedReferences({
        state,
        board: item.board,
        spec: item.spec,
        previousTailAsset,
        maxRefs,
      });

      const lang = config.clusterH3.promptLanguage;
      const basePrompt =
        lang === 'en'
          ? item.board.officialPromptEn || item.board.officialPromptZh || item.board.finalPrompt
          : item.board.officialPromptZh || item.board.finalPrompt;

      // Deterministic local H3 <Picture 1..N> binding & tail-frame opening continuation (0 LLM calls!)
      const rawDraft: VideoGenerationDraft = {
        name: clipKey,
        prompt: basePrompt,
        backend: 'api',
        parameters: {
          duration: item.segment.durationSec,
          ratio: config.clusterH3.aspectRatio,
          resolution: config.generation.resolution,
        },
        source: {
          chapterId: item.chapterId,
          storyboardId: item.board.id,
          sequencePlanId: item.sequencePlanId,
          segmentId: item.segment.id,
          segmentIndex: item.segment.index,
          language: lang,
          promptFormat: 'h3',
        },
        references: videoRefs,
      };

      // Actual effective task mode: if we have character/scene refs -> ref2va; else keyframe (8-step i2va/fl2va)
      const hasMultiRefs = assets.some((a) => a.role !== 'first-frame' && a.role !== 'last-frame');
      const effectiveTaskMode: 'ref2va' | 'keyframe' =
        item.spec.taskMode === 'ref2va' && hasMultiRefs ? 'ref2va' : 'keyframe';

      // When running 8-step i2va/fl2va with an already authored 3-section integrated_multimodal_description,
      // preserve it cleanly instead of letting prepareVideoH3ReferenceDraft inject Ref2VA shoulder/OTS boilerplate.
      const isCleanIntegratedPrompt =
        effectiveTaskMode === 'keyframe'
        && /^(?:integrated_multimodal_description|融合多模态描述)\s*[:：]/mu.test(basePrompt.trim());

      let finalPrompt = basePrompt;
      if (!isCleanIntegratedPrompt) {
        const prepared = prepareVideoH3ReferenceDraft(project, rawDraft, {
          backend: 'api',
          previousTailIndex,
          api: {
            provider: 'minimax_h3',
            model: 'MiniMax-H3',
          },
        });
        finalPrompt = prepared.draft.prompt;
        // Strip legacy foreground-shoulder OTS boilerplate unless the shot actually calls for over-the-shoulder framing.
        if (!/\b(?:over[- ]the[- ]shoulder|beside\s+(?:[\w'’]+\s+){0,2}shoulder|behind\s+(?:[\w'’]+\s+){0,2}shoulder)\b|肩后|肩背|过肩/iu.test(basePrompt)) {
          finalPrompt = finalPrompt
            .replace(/\s*The shoulder and the back of the head in the foreground remain part of that same body\.\s*The camera stays behind that shoulder\./giu, '')
            .replace(/\s*前景的肩、后脑和背属于这个人已经坐着或站着的那一个身体，摄影机留在这个肩后。/gu, '');
        }
        // Repair truncated ref-image noun phrases & convert residual negation boilerplate into positive MiniMax H3 phrasing.
        finalPrompt = finalPrompt
          .replace(/\bCharacter\s{2,}establishes\b/gu, 'The confirmed character identity establishes')
          .replace(/\.\s{2,}applies throughout\b/gu, '. Visual identity continuity applies throughout')
          .replace(/\bEach named person in this shot has one body\.\s*/gu, 'Each named person in this shot remains one distinct body. ')
          .replace(/\bSeveral pictures of one person,[\s\S]*?and do not add another body\./gu, 'Several pictures or angles of a single bound person supply only visual appearance while preserving the authored body count in the frame.')
          .replace(/\bA front identity image locks[^.\n]*?\.\s*/gu, '')
          .replace(/\bIt does not place that front face on the back of the head\./gu, 'Facial features remain aligned with the character’s actual facing direction.')
          .replace(/\bdoes not override\b/giu, 'yields to')
          .replace(/\bdo not carry over\b/giu, 'yield to')
          .replace(/\bdoes not add\b/giu, 'preserves silence without')
          .replace(/\bdo not add\b/giu, 'keep quiet without');
      }

      store.writeTextArtifact(
        path.join('deliverables', 'prompts', `${clipKey}.h3_bound.${lang}.txt`),
        finalPrompt,
      );

      const clipResult = await h3Adapter.generateClip({
        clipKey,
        taskMode: effectiveTaskMode,
        prompt: finalPrompt,
        durationSec: item.segment.durationSec,
        aspectRatio: config.clusterH3.aspectRatio,
        megapixels: config.clusterH3.megapixels,
        seed: seedBase + item.globalOrder,
        referenceImages: assets.map((entry) => ({
          assetId: entry.asset.id,
          role: entry.role,
          absolutePath: path.join(desktopHandle.assetRoot, ...entry.asset.relativePath!.split('/')),
        })),
        gpuId,
      });

      project.assets.push(clipResult.videoAsset);

      const record: GeneratedClipRecord = {
        episodeNumber: item.episodeNumber,
        chapterId: item.chapterId,
        sequencePlanId: item.sequencePlanId,
        segmentId: item.segment.id,
        segmentIndex: item.segment.index,
        storyboardId: item.board.id,
        sceneCutGroupId: item.spec.sceneCutGroupId,
        taskMode: effectiveTaskMode,
        promptLanguage: lang,
        promptText: finalPrompt,
        referenceAssetIds: assets.map((a) => a.asset.id),
        usedTailFrameAssetId: previousTailAsset?.id,
        videoAssetId: clipResult.videoAsset.id,
        relativePath: clipResult.relativePath,
        absolutePath: clipResult.absolutePath,
        checksum: clipResult.checksum,
        durationSec: clipResult.durationSec,
        width: clipResult.width,
        height: clipResult.height,
        hasAudio: clipResult.hasAudio,
        wallTimeMs: clipResult.wallTimeMs,
        gpuId: clipResult.gpuId,
      };

      // Persist immediately after each finished clip for crash/resume safety
      manifest.clips = [
        ...manifest.clips.filter((c) => c.segmentId !== record.segmentId),
        record,
      ].sort((a, b) => (a.episodeNumber - b.episodeNumber) || (a.segmentIndex - b.segmentIndex));
      store.saveManifest(manifest);
      store.saveState(state);
      return record;
    },
  });

  manifest.clips = clips.sort((a, b) => (a.episodeNumber - b.episodeNumber) || (a.segmentIndex - b.segmentIndex));
  store.markStageCompleted(manifest, 'stage6_videos', state);
  return { clips: manifest.clips };
};
