import path from 'node:path';
import { createId } from '../../src/storage';
import { extractVideoTailFrameSelection } from '../../src/videoFrameSelection';
import { prepareVideoAudioDraft } from '../../src/videoAudioReferences';
import { prepareVideoH3ReferenceDraft } from '../../src/videoH3ReferenceBinding';
import type { AppState, ReferenceAsset, Storyboard, VideoSegment } from '../../src/types';
import type { VideoGenerationDraft, VideoImageReference } from '../../src/videoGenerationTypes';
import type { WorkbenchExtractedFrame } from '../../src/videoWorkbenchTypes';
import type { ClusterH3Adapter } from '../adapters/clusterH3Adapter';
import { matchesSegmentSelector, type ProducerTaskBoardManager } from '../director/producerTaskBoard';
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
  forceRerun: boolean;
}

/**
 * Deterministically bind `<Audio 1..3>` voice timbre anchors into 3-field `integrated_multimodal_description`
 * H3 prompts right after `[Shot 1]`, keeping the 3-field schema 100% pure while locking cross-clip speaker voices
 * on `keyframe` (i2va) clips!
 */
export const injectThreeFieldH3AudioTimbreAnchors = (input: {
  prompt: string;
  audioReferences: ReadonlyArray<{ slotIndex: number; target: { kind: string; characterId?: string } }>;
  characters: ReadonlyArray<{ id: string; name: string }>;
  language: 'en' | 'zh';
}): string => {
  const { prompt, audioReferences, characters, language } = input;
  if (!audioReferences.length) return prompt;
  if (!/^(?:integrated_multimodal_description|融合多模态描述)\s*[:：]/mu.test(prompt.trim())) {
    return prompt;
  }
  if (/<Audio\s+\d+>/u.test(prompt)) return prompt;

  const mappings = audioReferences.map((ref) => {
    const slotTag = `<Audio ${ref.slotIndex + 1}>`;
    if (ref.target.kind === 'character' && ref.target.characterId) {
      const ch = characters.find((c) => c.id === ref.target.characterId);
      const label = ch?.name || 'the speaker';
      return language === 'en'
        ? `${slotTag} anchors ${label}'s speaking voice timbre`
        : `${slotTag} 锚定 ${label} 的说话音色`;
    }
    return language === 'en'
      ? `${slotTag} anchors narrator voice timbre`
      : `${slotTag} 锚定旁白音色`;
  });

  const note =
    language === 'en'
      ? `Voice timbre continuity: ${mappings.join('; ')}, preserving the authored dialogue lines and lip-sync timing.`
      : `人声音色锚定：${mappings.join('；')}，保持本镜既有台词与口型时序。`;

  if (/\[Shot\s+1\]/u.test(prompt)) {
    return prompt.replace(/(\[Shot\s+1\][ \t]*)/u, `$1${note} `);
  }
  return prompt.replace(/^((?:integrated_multimodal_description|融合多模态描述)\s*[:：]\s*)/mu, `$1${note}\n`);
};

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
  taskBoard?: ProducerTaskBoardManager;
  mockMode?: boolean;
}): Promise<Stage6Output> => {
  const { config, state, manifest, store, desktopHandle, h3Adapter, taskBoard, mockMode } = input;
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

    const poisonedChains = new Set<string>();

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const spec = epDirection.segments.find((s) => s.segmentId === seg.id) || epDirection.segments[i];
      const board = seg.storyboardId ? project.storyboards.find((b) => b.id === seg.storyboardId) : undefined;
      if (!spec || !board) continue;

      const isolatedGroupId = spec.sceneCutGroupId.startsWith(`ep${epMeta.episodeNumber}_`)
        ? spec.sceneCutGroupId
        : `ep${epMeta.episodeNumber}_${spec.sceneCutGroupId}`;

      const explicitRerun = matchesSegmentSelector(config.generation.rerunSegments, {
        episodeNumber: epMeta.episodeNumber,
        segmentIndex: seg.index,
        segmentId: seg.id,
      });
      const chainInvalidated = spec.chainFromPreviousTail && poisonedChains.has(isolatedGroupId);
      const forceRerun = explicitRerun || chainInvalidated;
      if (forceRerun) poisonedChains.add(isolatedGroupId);

      workItems.push({
        sceneCutGroupId: isolatedGroupId,
        orderIndex: globalOrder,
        item: {
          episodeNumber: epMeta.episodeNumber,
          chapterId: epMeta.chapterId,
          sequencePlanId: plan.id,
          segment: seg,
          spec: { ...spec, sceneCutGroupId: isolatedGroupId },
          board,
          globalOrder,
          forceRerun,
        },
      });
      globalOrder += 1;
    }
  }

  const existingClipsBySegment = new Map(manifest.clips.map((c) => [c.segmentId, c]));
  const gpuIds = config.clusterH3.localCli?.gpuIds?.length ? config.clusterH3.localCli.gpuIds : [0];
  const seedBase = config.clusterH3.localCli?.seedBase ?? 42;

  const clips = await runSceneChains<SegmentVideoWorkItem, GeneratedClipRecord>({
    tasks: workItems,
    gpuIds,
    maxConcurrency: config.clusterH3.maxConcurrency,
    execute: async (item, { gpuId, previousResult }) => {
      const clipKey = `ep${String(item.episodeNumber).padStart(2, '0')}_seg${String(item.segment.index).padStart(2, '0')}`;
      const taskId = `stage6:${clipKey}`;
      const prevClipKey = previousResult
        ? `ep${String(previousResult.episodeNumber).padStart(2, '0')}_seg${String(previousResult.segmentIndex).padStart(2, '0')}`
        : undefined;
      const deps = [
        `stage4:${clipKey}`,
        ...(item.spec.generateFirstFrame ? [`stage5:${clipKey}_first`] : []),
        ...(item.spec.chainFromPreviousTail && prevClipKey ? [`stage6:${prevClipKey}`] : []),
      ];

      const existing = !item.forceRerun ? existingClipsBySegment.get(item.segment.id) : undefined;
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
          taskBoard?.upsertTask({
            taskId,
            stage: 'stage6_videos',
            assignedAgent: 'cinematographer',
            title: `复用已校验视频片段 ${clipKey}`,
            dependsOn: deps,
            episodeNumber: item.episodeNumber,
            segmentId: item.segment.id,
            segmentIndex: item.segment.index,
            sceneCutGroupId: item.spec.sceneCutGroupId,
          });
          taskBoard?.markStatus(taskId, 'skipped', {
            outputSummary: `复用已校验 MP4 (${existing.durationSec.toFixed(2)}s, ${existing.width}x${existing.height})`,
          });
          return existing;
        } catch {
          // Regenerate if missing or checksum failed
        }
      }

      const executeClipTask = async (): Promise<GeneratedClipRecord> => {
        let previousTailAsset: ReferenceAsset | undefined;
        let tailSelectionSource: 'ai' | 'last-frame' | undefined;

        if (item.spec.chainFromPreviousTail && previousResult) {
          let frame: WorkbenchExtractedFrame | undefined;
          const useAiTail =
            !mockMode
            && config.generation.tailSelectionMode === 'ai-assisted'
            && Boolean(config.textPool.vision?.enabled && config.textPool.vision.apiKey);

          if (useAiTail && config.textPool.vision) {
            const nextPrompt =
              config.clusterH3.promptLanguage === 'en'
                ? item.board.officialPromptEn || item.board.finalPrompt
                : item.board.officialPromptZh || item.board.finalPrompt;
            const aiTail = await extractVideoTailFrameSelection({
              desktop: desktopHandle.desktop,
              jobId: `tail_ai_${clipKey}_${Date.now()}`,
              projectId: project.id,
              source: {
                assetId: previousResult.videoAssetId,
                relativePath: previousResult.relativePath,
                expectedChecksum: previousResult.checksum,
              },
              config: config.textPool.vision,
              previousPrompt: previousResult.promptText,
              nextPrompt,
            });
            frame = aiTail.frame;
            tailSelectionSource = aiTail.selection.source;
          } else {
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
            frame = extracted.frames[0];
            tailSelectionSource = 'last-frame';
          }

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
            project.assets.push(previousTailAsset);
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

        const rawDraft: VideoGenerationDraft = {
          name: clipKey,
          prompt: basePrompt,
          backend: 'api',
          parameters: {
            duration: config.generation.dynamicClipDuration !== false && item.spec.recommendedDurationSec ? item.spec.recommendedDurationSec : item.segment.durationSec,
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

        const hasMultiRefs = assets.some((a) => a.role !== 'first-frame' && a.role !== 'last-frame');
        const effectiveTaskMode: 'ref2va' | 'keyframe' =
          item.spec.taskMode === 'ref2va' && hasMultiRefs ? 'ref2va' : 'keyframe';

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
          if (!/\b(?:over[- ]the[- ]shoulder|beside\s+(?:[\w'’]+\s+){0,2}shoulder|behind\s+(?:[\w'’]+\s+){0,2}shoulder)\b|肩后|肩背|过肩/iu.test(basePrompt)) {
            finalPrompt = finalPrompt
              .replace(/\s*The shoulder and the back of the head in the foreground remain part of that same body\.\s*The camera stays behind that shoulder\./giu, '')
              .replace(/\s*前景的肩、后脑和背属于这个人已经坐着或站着的那一个身体，摄影机留在这个肩后。/gu, '');
          }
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

        // Bind character voice anchors (<Audio 1..3>) for characters who actually speak audible <d> dialogue in this clip
        const audioPrepared = prepareVideoAudioDraft(
          project,
          { ...rawDraft, prompt: finalPrompt },
          {
            enabled: true,
            provider: 'minimax_h3',
            model: 'MiniMax-H3',
            endpoint: '',
            statusEndpointTemplate: '',
            apiKey: '',
            authHeader: 'Authorization',
            authScheme: 'Bearer',
            taskIdPath: 'task_id',
            statusPath: 'task.status',
            resultUrlPath: 'task.content.url',
          },
        );
        finalPrompt = injectThreeFieldH3AudioTimbreAnchors({
          prompt: audioPrepared.prompt,
          audioReferences: audioPrepared.audioReferences || [],
          characters: project.characters,
          language: lang,
        });
        const resolvedAudioRefs = (audioPrepared.audioReferences || [])
          .map((ar) => {
            const audioAsset = project.assets.find((a) => a.id === ar.assetId && !a.missing && a.relativePath);
            if (!audioAsset || !audioAsset.relativePath) return undefined;
            return {
              assetId: audioAsset.id,
              slotIndex: ar.slotIndex,
              absolutePath: path.join(desktopHandle.assetRoot, ...audioAsset.relativePath.split('/')),
            };
          })
          .filter((x): x is { assetId: string; slotIndex: number; absolutePath: string } => Boolean(x));

        store.writeTextArtifact(
          path.join('deliverables', 'prompts', `${clipKey}.h3_bound.${lang}.txt`),
          finalPrompt,
        );

        const retakeOverride = config.generation.segmentRetakeOverrides?.[clipKey];
        const effectiveSeed = seedBase + item.globalOrder + (retakeOverride?.seedOffset || 0);
        const targetClipDuration =
          config.generation.dynamicClipDuration !== false && item.spec.recommendedDurationSec
            ? item.spec.recommendedDurationSec
            : item.segment.durationSec;

        const clipResult = await h3Adapter.generateClip({
          clipKey,
          taskMode: effectiveTaskMode,
          prompt: finalPrompt,
          durationSec: targetClipDuration,
          aspectRatio: config.clusterH3.aspectRatio,
          megapixels: config.clusterH3.megapixels,
          seed: effectiveSeed,
          referenceImages: assets.map((entry) => ({
            assetId: entry.asset.id,
            role: entry.role,
            absolutePath: path.join(desktopHandle.assetRoot, ...entry.asset.relativePath!.split('/')),
          })),
          ...(resolvedAudioRefs.length > 0 ? { referenceAudios: resolvedAudioRefs } : {}),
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
          ...(resolvedAudioRefs.length > 0 ? { audioReferenceAssetIds: resolvedAudioRefs.map((a) => a.assetId) } : {}),
          usedTailFrameAssetId: previousTailAsset?.id,
          seedUsed: effectiveSeed,
          ...(retakeOverride ? { retakeRound: retakeOverride.round } : {}),
          ...(item.spec.editorialTrimOutSec ? { editorialTrimOutSec: item.spec.editorialTrimOutSec } : {}),
          ...(tailSelectionSource ? { tailSelectionSource } : {}),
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

        manifest.clips = [
          ...manifest.clips.filter((c) => c.segmentId !== record.segmentId),
          record,
        ].sort((a, b) => (a.episodeNumber - b.episodeNumber) || (a.segmentIndex - b.segmentIndex));
        store.saveManifest(manifest);
        store.saveState(state);
        return record;
      };

      if (taskBoard) {
        return await taskBoard.runTask(
          {
            taskId,
            stage: 'stage6_videos',
            assignedAgent: 'cinematographer',
            title: `生成 H3 动态视频片段 ${clipKey} (${item.spec.sceneCutGroupId})`,
            dependsOn: deps,
            episodeNumber: item.episodeNumber,
            segmentId: item.segment.id,
            segmentIndex: item.segment.index,
            sceneCutGroupId: item.spec.sceneCutGroupId,
          },
          async () => {
            const rec = await executeClipTask();
            return {
              result: rec,
              summary: `${rec.taskMode}, ${rec.durationSec.toFixed(2)}s, ${rec.width}x${rec.height}, refs=${rec.referenceAssetIds.length}${rec.usedTailFrameAssetId ? ' (tail-chained)' : ''}`,
              artifacts: [rec.relativePath],
            };
          },
        );
      }
      return await executeClipTask();
    },
  });

  manifest.clips = clips.sort((a, b) => (a.episodeNumber - b.episodeNumber) || (a.segmentIndex - b.segmentIndex));
  store.markStageCompleted(manifest, 'stage6_videos', state);
  return { clips: manifest.clips };
};
