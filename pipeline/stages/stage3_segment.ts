import { directorSettingsFingerprint } from '../../src/directorPresets';
import {
  materializeSemanticSequencePlan,
  type SemanticSequencePlanningInput,
} from '../../src/semanticSequencePlan';
import {
  SemanticSequenceSelfAssessmentError,
  requestSemanticSequencePlan,
} from '../../src/services/semanticSequencePlanner';
import { defaultConverterPresets, defaultRuleSets } from '../../src/storage';
import { buildVideoCreativeDirection } from '../../src/videoCreativeDirection';
import { buildVideoSceneContext } from '../../src/videoSceneContext';
import { findVisualStyleDefinition } from '../../src/visualStyles';
import type { AppState, VideoSequencePlan } from '../../src/types';
import { computeSpeechFirstDurationFloorSec } from '../adapters/scriptSource';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import { directEpisodeSegmentsWithDirector } from '../director/segmentMicroDirector';
import type { PipelineProjectStore } from '../runtime/projectStore';
import {
  computeEpisodeExitWorldState,
  readWorldStateIfExists,
  WORLD_STATE_ARTIFACT_NAME,
} from '../runtime/worldState';
import type {
  EpisodeDirectionPlan,
  EpisodeWorldState,
  PipelineConfig,
  RunManifest,
  ShowBiblePlan,
} from '../types';

export interface Stage3Output {
  plansByEpisode: Record<number, VideoSequencePlan>;
  directionPlans: Record<number, EpisodeDirectionPlan>;
  exitWorldState?: EpisodeWorldState;
}

const buildMockSemanticPlan = (input: SemanticSequencePlanningInput, planId: string): VideoSequencePlan => {
  const paragraphs = input.story
    .split(/\n{2,}/u)
    .map((p) => p.trim())
    .filter(Boolean);
  const segCount = Math.max(2, Math.min(3, paragraphs.length || 2));
  const segments = Array.from({ length: segCount }, (_, i) => {
    const chunk = paragraphs[i] || input.story.slice(i * 120, (i + 1) * 120) || input.story.slice(0, 120);
    const excerpt = chunk.slice(0, Math.min(60, chunk.length));
    return {
      title: `第${i + 1}段`,
      summary: chunk.slice(0, 80),
      content: chunk,
      narrativePurpose: i === 0 ? '建立冲突开场' : '推进戏剧对抗',
      entryState: i === 0 ? '开场人物就位，气氛紧绷。' : `承接第${i}段末状态继续推进。`,
      exitState: `第${i + 1}段动作完成并形成情绪停顿。`,
      transitionHint: i + 1 < segCount ? '同场连贯衔接下一段' : '本集结束收束',
      boundaryReason: '按戏剧动作与对白自然节点切分',
      continuityPack: `主体：${(input.characterContinuity || []).slice(0, 2).map((c) => c.name).join('、') || '主角'}；地点：${input.sceneContext?.locations?.[0]?.name || '室内主场景'}；保持180度对话轴线`,
      semanticSource: {
        sourceEvidence: [{ text: excerpt }],
        events: [
          {
            id: `ev_${i + 1}_1`,
            description: chunk.slice(0, 80),
            phase: 'complete',
          },
        ],
        dialogues: [],
      },
    };
  });
  return materializeSemanticSequencePlan(
    input,
    {
      segmentCount: segments.length,
      reason: 'Mock semantic sequence plan for automated verification',
      fitStatus: 'balanced',
      segments,
    },
    { planId },
  );
};

export const runStage3Segment = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  router: TextPoolRouter;
  showBible: ShowBiblePlan;
  mockMode?: boolean;
}): Promise<Stage3Output> => {
  const { config, state, manifest, store, router, showBible, mockMode } = input;
  const project = state.project;
  const ruleSetId = defaultRuleSets[0].id;
  const converterId = defaultConverterPresets[0].id;
  const styleDef = findVisualStyleDefinition(showBible.visualStyle);

  const creativeDirection = buildVideoCreativeDirection({
    directorStyle: {
      id: showBible.directorStyleId,
      name: showBible.directorStyleName,
      summary: showBible.directorStyleSummary,
    },
    visualStyle: {
      name: showBible.visualStyle,
      prompt: styleDef?.promptAnchor || showBible.globalVisualBible,
    },
    stylePreset: styleDef
      ? {
          id: styleDef.stylePresetId,
          name: styleDef.name,
          visual: styleDef.preset.visual,
          camera: styleDef.preset.camera,
          lighting: styleDef.preset.lighting,
          sound: styleDef.preset.sound,
        }
      : undefined,
    cameraTerms: [],
    lightingTerms: [],
    extraRequirement: `${showBible.globalVisualBible}\n${showBible.globalCameraGrammar}`,
  });

  const fingerprint = directorSettingsFingerprint({
    directorWorkflow: showBible.defaultWorkflow,
    directorInputMode: 'text_reference',
    shotMode: 'auto',
    shotCount: 3,
    pace: showBible.defaultPace,
    aspectRatio: showBible.aspectRatio,
    resolution: showBible.resolution,
    audioMode: showBible.audioMode,
    styleId: showBible.styleId,
    ruleSetId,
    converterId,
    directorStyleId: showBible.directorStyleId,
    directorCategory: showBible.directorCategory,
    directorStyleName: showBible.directorStyleName,
    directorStyleSummary: showBible.directorStyleSummary,
    cameraTerms: [],
    lightingTerms: [],
    visualStyle: showBible.visualStyle,
    extraRequirement: showBible.globalVisualBible,
    selectedAssetIds: project.assets.map((a) => a.id),
    textApi: router.configFor('worker'),
  });

  const plansByEpisode: Record<number, VideoSequencePlan> = {};
  const directionPlans: Record<number, EpisodeDirectionPlan> = {};

  const segDur = config.generation.segmentDurationSec;
  const totalTarget = config.generation.targetTotalDurationSec;
  const targetForEpisode = (epMeta: RunManifest['episodes'][number], speechFloorSec: number): number | undefined => {
    if (epMeta.annotatedDurationSec && epMeta.annotatedDurationSec > 0) {
      const annotated = Math.max(segDur, Math.round(epMeta.annotatedDurationSec / segDur) * segDur);
      return Math.max(annotated, speechFloorSec);
    }
    if (totalTarget && manifest.episodes.length > 0) {
      const requested = Math.max(segDur, Math.round(totalTarget / manifest.episodes.length / segDur) * segDur);
      return Math.max(requested, speechFloorSec);
    }
    return speechFloorSec > segDur ? speechFloorSec : undefined;
  };

  // Phase 1: Parallel Semantic Sequence Segmentation across all episodes
  const segmentedEpisodes = await Promise.all(
    manifest.episodes.map(async (epMeta) => {
      const doc = project.sourceDocuments.find((d) => d.id === epMeta.chapterId);
      if (!doc) return undefined;
      const chapterScenes = project.scenes.filter((s) => s.chapterId === doc.id);
      const sceneContext = buildVideoSceneContext({
        locations: project.locations,
        assets: project.assets,
        chapterId: doc.id,
      });

      const speechFloorSec = computeSpeechFirstDurationFloorSec(doc.content, segDur);
      epMeta.speechFloorDurationSec = speechFloorSec;
      const perEpisodeTarget = targetForEpisode(epMeta, speechFloorSec);
      const durationMode = perEpisodeTarget ? 'fixed' : 'ai-estimated';
      const planId = epMeta.sequencePlanId || `semantic_ep${epMeta.episodeNumber}_${Date.now()}`;

      const planningInput: SemanticSequencePlanningInput = {
        title: doc.name,
        story: doc.content,
        segmentDurationSec: segDur,
        durationMode,
        ...(durationMode === 'fixed' ? { requestedTotalDurationSec: perEpisodeTarget } : {}),
        directorSettingsFingerprint: fingerprint,
        creativeDirection,
        pacing: {
          pace: showBible.defaultPace,
          directorCategory: showBible.directorCategory,
          directorStyle: showBible.directorStyleName,
          directorStyleSummary: showBible.directorStyleSummary,
          extraRequirement: `${showBible.globalCameraGrammar}\n【MiniMax H3 单段物理承载上限】每段只承载 1–2 个连续物理动作与对应对白，禁止在同一段内塞入换衣+照镜+长距离移动+多人争执。\n【时间线与场次硬边界】绝对禁止把「闪回/几十分钟前」的结尾节拍与「回到现在」的现实节拍合并在同一段内；遇「第N场」或「回到现在/闪回」时空切换必须切断并独立成段。`,
        },
        characterContinuity: project.characters.map((c) => ({
          id: c.id,
          name: c.name,
          aliases: c.aliases,
          baseCharacterId: c.baseCharacterId,
          baseName: c.baseName,
          formLabel: c.formLabel,
          variantOf: c.variantOf,
          transformationType: c.transformationType,
          gender: c.gender,
          apparentAge: c.apparentAge,
          actualAge: c.actualAge,
          voiceProfile: c.voiceProfile,
          height: c.height,
          race: c.race,
          morphology: c.morphology,
          bodyPlan: c.bodyPlan,
          appearance: c.appearance,
          outfit: c.outfit,
          signatureProps: c.signatureProps,
          personality: c.personality,
          motionHabits: c.motionHabits,
          anchor: c.anchor,
          negativeContinuity: c.negativeContinuity,
        })),
        sceneContext,
        sourceSceneIds: chapterScenes.map((s) => s.id),
        shotMode: 'auto',
      };

      let plan: VideoSequencePlan;
      if (mockMode) {
        plan = buildMockSemanticPlan(planningInput, planId);
      } else {
        const started = Date.now();
        try {
          plan = await requestSemanticSequencePlan(router.configFor('worker'), planningInput, undefined, { planId });
        } catch (error) {
          if (error instanceof SemanticSequenceSelfAssessmentError && planningInput.durationMode === 'fixed') {
            plan = await requestSemanticSequencePlan(
              router.configFor('worker'),
              { ...planningInput, durationMode: 'ai-estimated', requestedTotalDurationSec: undefined },
              undefined,
              { planId },
            );
          } else {
            throw error;
          }
        }
        store.appendUsage({
          timestamp: new Date().toISOString(),
          stage: 'stage3_segment',
          role: 'worker',
          model: router.configFor('worker').model,
          label: `semanticSequencePlan:ep${epMeta.episodeNumber}`,
          durationMs: Date.now() - started,
          ok: true,
          meta: { segments: plan.segments.length, totalDurationSec: plan.totalDurationSec, fitStatus: plan.fitStatus },
        });
      }

      plan.chapterId = doc.id;
      epMeta.sequencePlanId = plan.id;
      return { epMeta, doc, plan };
    }),
  );

  // Phase 2: Micro-Direction with rolling Cross-Episode WorldState propagation (Ep1 exit -> Ep2 entry)
  let rollingWorldState: EpisodeWorldState | undefined =
    manifest.exitWorldState || readWorldStateIfExists(config.runDir);

  for (const item of segmentedEpisodes) {
    if (!item) continue;
    const { epMeta, doc, plan } = item;
    project.sequencePlans = [
      ...project.sequencePlans.filter((p) => p.id !== plan.id && p.chapterId !== doc.id),
      plan,
    ];
    plansByEpisode[epMeta.episodeNumber] = plan;

    const epDirection = await directEpisodeSegmentsWithDirector({
      router,
      episodeNumber: epMeta.episodeNumber,
      episodeTitle: doc.name,
      chapterId: doc.id,
      plan,
      showBible,
      clusterH3: config.clusterH3,
      characters: project.characters,
      locations: project.locations,
      props: project.props,
      entityCardPlan: manifest.entityCardPlan,
      initialWorldState: rollingWorldState,
      dynamicClipDuration: config.generation.dynamicClipDuration !== false,
      enableJCutOverlap: config.generation.enableJCutOverlap !== false,
    });
    directionPlans[epMeta.episodeNumber] = epDirection;
    manifest.directionPlans[epMeta.episodeNumber] = epDirection;
    store.writeJsonArtifact(`03_direction_ep${String(epMeta.episodeNumber).padStart(2, '0')}.json`, epDirection);

    rollingWorldState = computeEpisodeExitWorldState({
      previousWorldState: rollingWorldState,
      episodeNumber: epMeta.episodeNumber,
      episodeTitle: doc.name,
      plan,
      directionPlan: epDirection,
      project,
      entityCardPlan: manifest.entityCardPlan,
    });
  }

  if (rollingWorldState) {
    manifest.exitWorldState = rollingWorldState;
    store.writeJsonArtifact(WORLD_STATE_ARTIFACT_NAME, rollingWorldState);
  }

  store.markStageCompleted(manifest, 'stage3_segment', state);
  return { plansByEpisode, directionPlans, exitWorldState: rollingWorldState };
};
