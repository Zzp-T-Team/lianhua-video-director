import path from 'node:path';
import {
  buildGlobalLock,
  buildPromptPlan,
  buildShots,
  cleanVideoPrompt,
  renderFinalPrompt,
  type VideoPromptRenderParams,
} from '../../src/promptEngine';
import { requestShotRecommendation } from '../../src/services/llm';
import { semanticSegmentSourceContext, semanticSegmentStoryContent } from '../../src/semanticSequencePlan';
import { buildSequencePromptHandoff } from '../../src/sequencePromptHandoff';
import { generateSingleSegmentPrompt } from '../../src/singleSegmentPrompt';
import { createId, defaultConverterPresets, defaultRuleSets } from '../../src/storage';
import { buildVideoCreativeDirection } from '../../src/videoCreativeDirection';
import { buildVideoSceneContext } from '../../src/videoSceneContext';
import { findVisualStyleDefinition } from '../../src/visualStyles';
import { checkStoryboardContinuity } from '../../src/continuity';
import { getH3PromptProtocolIssue } from '../../src/h3PromptProtocol';
import type { AppState, ReferenceAsset, Scene, Storyboard, StylePreset } from '../../src/types';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import type { PipelineProjectStore } from '../runtime/projectStore';
import {
  resolveCharacterCostumeForSegment,
  resolveSegmentRuntimeReferenceEntries,
  sanitizeVisualStyleForVideo,
  selectSegmentCharacters,
  shouldIncludeLocationPlate,
} from '../runtime/referencePolicy';
import type { PipelineConfig, RunManifest, SegmentDirectionSpec, ShowBiblePlan } from '../types';

export interface Stage4Output {
  storyboardIds: string[];
  diagnostics: Array<{ segmentId: string; h3Issue?: string; continuityIssues: number }>;
}

const resolveStylePreset = (showBible: ShowBiblePlan): StylePreset => {
  const def = findVisualStyleDefinition(showBible.visualStyle);
  return {
    id: def?.stylePresetId || showBible.styleId,
    name: def?.name || showBible.visualStyle,
    category: def?.category || '写实',
    visual: sanitizeVisualStyleForVideo(def?.preset.visual || showBible.globalVisualBible),
    camera: def?.preset.camera || showBible.globalCameraGrammar,
    lighting: def?.preset.lighting || showBible.globalLightingMood,
    sound: def?.preset.sound || '清晰人声对白与自然环境音效',
    updatedAt: Date.now(),
  };
};

const isOffscreenUnconfirmedCall = (text: string, line?: string): boolean =>
  /画外|待确认|unconfirmed|off[- ]?screen/iu.test(`${text} ${line || ''}`);

const extractSemanticCharacterNames = (seg: {
  content?: string;
  semanticSource?: {
    events?: ReadonlyArray<{ causality?: { actor?: string; target?: string } }>;
    dialogues?: ReadonlyArray<{ speaker?: string; deliveryMode?: string; text?: string }>;
  };
}): string[] => {
  const out: string[] = [];
  const push = (name?: string) => {
    const clean = name?.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  for (const ev of seg.semanticSource?.events || []) {
    push(ev.causality?.actor);
    push(ev.causality?.target);
  }
  const content = seg.content || '';
  for (const dlg of seg.semanticSource?.dialogues || []) {
    const speaker = (dlg.speaker || '').trim();
    if (dlg.deliveryMode === 'inner-voice' || dlg.deliveryMode === 'voiceover') continue;
    const unconfirmedHint = speaker && new RegExp(`${speaker}[^\\n]{0,16}(?:画外|待确认)`, 'u').test(content);
    if (unconfirmedHint || isOffscreenUnconfirmedCall(dlg.text || '', speaker)) continue;
    push(speaker);
  }
  return out;
};

const selectSegmentReferenceAssetIds = (
  state: AppState,
  spec: SegmentDirectionSpec,
  maxRefs: number,
  extraCharacterNames: readonly string[] = [],
): string[] => {
  const { entries } = resolveSegmentRuntimeReferenceEntries({
    project: state.project,
    spec,
    extraCharacterNames,
    maxRefs: Math.max(1, maxRefs - 1),
  });
  return entries.map((e) => e.asset.id);
};

const stripPhantomSceneDisclaimers = (prompt: string): string =>
  prompt
    .replace(/对应输入第\s*\d+\s*张场景参考[，,]?\s*/gu, '')
    .replace(/corresponding to input scene reference(?:\s+image)?\s+\d+[.,]?\s*/giu, '')
    .replace(/[^。\n]*输入第\s*\d+(?:\s*[、,，]\s*\d+)*\s*张为其他场景参考[^。\n]*[。]?\s*/gu, '')
    .replace(/[^.\n]*(?:The remaining|Input(?:\s+scene)?\s+(?:images|references)\s+\d+(?:,\s*\d+)*(?:,?\s+and\s+\d+)?)[^.\n]*(?:not used|inactive)[^.\n]*\.?\s*/giu, '')
    .replace(/[^。\n]*本次(?:没有指定|未指定)[^\n]*映射[。]?\s*/gu, '')
    .replace(/[^.\n]*No (?:first-frame|last-frame|separate Picture)[^\n]*(?:specified|mapped)[^\n]*\.?\s*/giu, '')
    // Rewrite residual constraint-negation clauses into positive MiniMax H3 phrasing
    .replace(/\bwithout prescribing (?:his|her|their) orientation or pose\b/giu, 'preserving the authored orientation and pose')
    .replace(/\bwithout carrying over the reference pose or gaze toward the camera\b/giu, 'preserving only the referenced identity and outfit')
    .replace(/\band serving as neither first nor last frames\b/giu, 'serving solely as visual identity references')
    .replace(/\bdoes not override (?:his|her|their) ([^.\n]+?)\./giu, 'yields to $1.')
    .replace(/\bdoes not override it\./giu, 'yields to this shot’s held prop continuity.')
    .replace(/\bdo not carry over the reference ([^.\n]+?)\./giu, 'preserve this shot’s authored $1.')
    .replace(/\bdoes not appear in the image and produces no visible lip movement\./giu, 'is heard strictly as an off-screen inner-monologue voice while the visual frame holds the environment.')
    .replace(/\bwith no (?:[a-z]+\s+)?impact sound\b/giu, 'quietly as motion halts')
    .replace(/\bwith no wounds or blood\b/giu, 'with clean unblemished skin')
    .replace(/\bno wounds or blood\b/giu, 'clean unblemished skin')
    .replace(/\bno blood on (?:his|her|their) ([^.,;\n]+)/giu, 'clean unblemished $1')
    .replace(/\bwithout making speaking mouth movements\b/giu, 'keeping lips calmly closed')
    .replace(/\bwithout (?:visually tracking or )?vocalizing\b/giu, 'remaining silent')
    .replace(/\bwithout changing (?:his|her|their) ([^.,;\n]+)/giu, 'maintaining $1')
    .replace(/\bNeither reference image determines (?:the )?([^.\n]+)\./giu, (_, rest: string) => {
      const cleaned = rest.trim();
      const cap = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
      return `${cap} follow only the authored staging in this shot.`;
    })
    .replace(/\brather than the frontal orientation\b|\bnot the frontal orientation\b/giu, 'preserving the authored rear silhouette')
    .replace(/,?\s*only identifiable portions of (?:these two|them|him|her) (?:remain visible|appear)(?: (?:to the side )?in the background| at the side of the frame)?/giu, ' cleanly visible in the background depth')
    .replace(/,?\s*(?:his|her|their) shoulder and back occupying the foreground edge/giu, '')
    .replace(/\bPortions of (?:the )?[^.\n]+? remain at the frame edges[^.\n]*\./giu, '')
    .replace(/[^.\n]*\bremain(?:s)? off-screen(?:\s+throughout the shot)?[^.\n]*\./giu, '')
    .replace(/\bAll\s+(?:two|three|four|other)\s+remain\s+off-screen[^.\n]*\./giu, '')
    .replace(/\b(?:Two|Both)\s+white(?:\s+medical)?\s+ophthalmic\s+gauze\s+patches\s+cover\s+both\s+eyes\b/giu, 'A single sterile white medical ophthalmic gauze patch covers her right eye, leaving her left eye cleanly uncovered')
    .replace(/\bWhite\s+medical\s+gauze\s+patches\s+cover\s+both\s+eyes\b/giu, 'A single sterile white medical ophthalmic gauze patch covers her right eye, leaving her left eye cleanly uncovered')
    .replace(/\bblindfolded\b/giu, 'wearing a single white ophthalmic gauze patch over her right eye')
    .replace(/\bDo not lay in looping footsteps[^.\n]*\./giu, 'Keep quiet ambient air between distinct footsteps.')
    .replace(/电话另一端待定声源/gu, 'Unconfirmed off-screen adult caller')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim();

const dedupeVoiceIdentityLines = (prompt: string): string => {
  const seen = new Set<string>();
  return prompt
    .split(/\r?\n/u)
    .filter((line) => {
      const m = line.trim().match(/^(?:Voice identity:\s*|声音身份[:：]\s*)(.+?)(?:\s*\(S\d+\))?(?:[,，。.:\s]|$)/iu);
      if (!m) return true;
      const key = m[1].trim().toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join('\n');
};

const enrichBoilerplateSummary = (prompt: string): string => {
  const placeholder = '[reference generation] The authored scene unfolds in the following shots.';
  if (!prompt.includes(placeholder)) return prompt;
  const firstAction = prompt.match(/From\s+\d+(?:\.\d+)?\s+to\s+\d+(?:\.\d+)?\s+seconds\s+of\s+this\s+clip,\s*([^\n]+)/iu)?.[1]?.trim();
  if (!firstAction || firstAction.length < 15) return prompt;
  let concise = firstAction.split(/(?<=[.!?])\s+/u).slice(0, 2).join(' ');
  if (concise.length > 220) {
    concise = concise.slice(0, 220).replace(/\s+\S*$/u, '').replace(/[,;:\s]+$/u, '') + '.';
  }
  return prompt.replace(placeholder, `[reference generation] ${concise}`);
};

const buildMockH3Prompt = (
  durationSec: number,
  storyText: string,
  language: 'zh' | 'en',
  refCount: number,
  taskMode: 'ref2va' | 'keyframe' = 'ref2va',
): string => {
  const excerpt = storyText.replace(/\s+/gu, ' ').slice(0, 120);
  if (refCount > 0 && taskMode === 'ref2va') {
    if (language === 'en') {
      return [
        'subject_definitions:',
        '<Subject 1> is the lead character visually referenced from <Picture 1>, preserving face, hair, and outfit.',
        '',
        'summary:',
        `[reference generation] In a continuous ${durationSec.toFixed(2)}-second vertical 9:16 short-drama clip, <Subject 1> plays out the dramatic beat.`,
        '',
        'retention_analysis:',
        '<Subject 1>: fully_preserved - retain face, hair, clothing, and proportions across the clip.',
        '',
        'detailed_description:',
        `[Shot 1] Photorealistic vertical 9:16 short drama. The camera pushes in with small amplitude at slow speed toward <Subject 1>, preserving their expression and stance as the beat unfolds (${excerpt}).`,
        '',
        'overall_soundscape:',
        'Clear indoor dialogue room tone with subtle clothing rustle and footsteps.',
        '',
        'non_diegetic_music:',
        'N/A',
      ].join('\n');
    }
    return [
      'subject_definitions:',
      '<Subject 1> 是主要人物，视觉外观参考 <Picture 1>，保持面容、发型与服饰一致。',
      '',
      'summary:',
      `[reference generation] 一段 ${durationSec.toFixed(2)} 秒竖屏 9:16 短剧镜头，<Subject 1> 完成当前剧情动作与情绪推进。`,
      '',
      'retention_analysis:',
      '<Subject 1>: fully_preserved - 全程保持人物面部、发型与服饰一致。',
      '',
      'detailed_description:',
      `[Shot 1] 竖屏 9:16 写实短剧画面。摄影机以小幅度缓慢推近 <Subject 1>，保持人物站位、朝向与服饰一致，自然推进剧情（${excerpt}）。`,
      '',
      'overall_soundscape:',
      '清晰室内人声环境与轻柔衣物、脚步声。',
      '',
      'non_diegetic_music:',
      'N/A',
    ].join('\n');
  }
  return [
    'integrated_multimodal_description:',
    language === 'en'
      ? `[Shot 1] Vertical 9:16 photorealistic short drama. The camera pushes in with small amplitude at slow speed while the scene unfolds cleanly (${excerpt}).`
      : `[Shot 1] 竖屏 9:16 写实短剧画面。摄影机以小幅度缓慢推近，自然呈现当前剧情动作（${excerpt}）。`,
    '',
    'overall_soundscape:',
    language === 'en' ? 'Natural indoor room tone and crisp footsteps.' : '自然室内环境声与轻柔脚步声。',
    '',
    'non_diegetic_music:',
    'N/A',
  ].join('\n');
};

export const runStage4Prompts = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  router: TextPoolRouter;
  showBible: ShowBiblePlan;
  mockMode?: boolean;
}): Promise<Stage4Output> => {
  const { config, state, manifest, store, router, showBible, mockMode } = input;
  const project = state.project;
  const stylePreset = resolveStylePreset(showBible);
  const styleDef = findVisualStyleDefinition(showBible.visualStyle);
  const ruleSet = defaultRuleSets[0];
  const converter = defaultConverterPresets[0];
  const storyboardIds: string[] = [];
  const diagnostics: Stage4Output['diagnostics'] = [];

  const runEpisode = async (epMeta: RunManifest['episodes'][number]): Promise<void> => {
    const plan = project.sequencePlans.find((p) => p.id === epMeta.sequencePlanId);
    const epDirection = manifest.directionPlans[epMeta.episodeNumber];
    if (!plan || !epDirection) return;

    const chapterScenes = project.scenes.filter((s) => s.chapterId === epMeta.chapterId);
    const segmentsToRun = config.generation.smokeSingleSegment
      ? plan.segments.slice(0, 1)
      : plan.segments;

    for (let i = 0; i < segmentsToRun.length; i++) {
      const seg = segmentsToRun[i];
      const spec = epDirection.segments.find((s) => s.segmentId === seg.id) || epDirection.segments[i];
      if (!spec) continue;

      const existingBoard = seg.storyboardId
        ? project.storyboards.find((b) => b.id === seg.storyboardId)
        : undefined;
      const targetLangReady =
        config.clusterH3.promptLanguage === 'en'
          ? Boolean(existingBoard?.officialPromptEn?.trim())
          : Boolean(existingBoard?.officialPromptZh?.trim());
      if (existingBoard && targetLangReady && seg.status === 'ready') {
        const stem = `ep${String(epMeta.episodeNumber).padStart(2, '0')}_seg${String(seg.index).padStart(2, '0')}`;
        store.writeTextArtifact(
          path.join('deliverables', 'prompts', `${stem}.zh.txt`),
          existingBoard.officialPromptZh || existingBoard.finalPrompt,
        );
        if (existingBoard.officialPromptEn) {
          store.writeTextArtifact(path.join('deliverables', 'prompts', `${stem}.en.txt`), existingBoard.officialPromptEn);
        }
        storyboardIds.push(existingBoard.id);
        continue;
      }

      const isKeyframeI2va = spec.taskMode === 'keyframe';
      const extraSemNames = extractSemanticCharacterNames(seg);
      const rawSegmentRefs = selectSegmentReferenceAssetIds(state, spec, config.clusterH3.maxReferenceImages, extraSemNames);
      const rawRefAssets = project.assets.filter((a) => rawSegmentRefs.includes(a.id));
      const boundaryPlaceholderAsset: ReferenceAsset | undefined = isKeyframeI2va
        ? {
            id: `pending_first_${seg.id}`,
            name: `ep${epMeta.episodeNumber}_seg${seg.index}_${spec.chainFromPreviousTail ? 'prev_tail' : 'first'}`,
            type: 'first-frame',
            role: 'first-frame',
            referenceRole: 'first-frame',
            source: 'generated',
            mediaType: 'image',
            mimeType: 'image/png',
            url: '',
            width: 1024,
            height: 1824,
            visualAnchor: spec.chainFromPreviousTail
              ? '上一镜真实末帧延续开场首帧（像素锁定第 0 帧）'
              : '本段原生竖屏 9:16 电影级开场首帧（像素锁定第 0 帧）',
            tags: ['pending-first-frame'],
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }
        : undefined;
      const segmentRefs = isKeyframeI2va ? [] : rawSegmentRefs;
      const refAssets = isKeyframeI2va ? [boundaryPlaceholderAsset!] : rawRefAssets;
      const segmentStory = semanticSegmentStoryContent(seg);

      // Scope characters cleanly to active segment participants + costume states
      // so absent cast or peripheral bystanders never clutter the narrow 9:16 frame edges.
      const focusNameSet = new Set(spec.focusCharacterNames.map((n) => n.trim()).filter(Boolean));
      const speakingNameSet = new Set(
        (seg.semanticSource?.dialogues || [])
          .filter((d) => {
            const mode = (d as { deliveryMode?: string }).deliveryMode;
            const speaker = (d.speaker || '').trim();
            if (mode === 'inner-voice' || mode === 'voiceover') return false;
            if (speaker && new RegExp(`${speaker}[^\\n]{0,16}(?:画外|待确认)`, 'u').test(segmentStory)) return false;
            return !isOffscreenUnconfirmedCall(d.text || '', speaker);
          })
          .map((d) => (d.speaker || '').trim())
          .filter(Boolean),
      );
      const rawScopedCharacters = selectSegmentCharacters({
        characters: project.characters,
        spec,
        refAssets: rawRefAssets,
        semanticSource: seg.semanticSource,
        segmentStory,
      });
      const filteredScoped =
        isKeyframeI2va && focusNameSet.size > 0
          ? rawScopedCharacters.filter((c) => {
              const aliases = [c.name, c.baseName || '', ...(c.aliases || [])].map((n) => n.trim());
              return aliases.some((n) => focusNameSet.has(n) || speakingNameSet.has(n));
            })
          : rawScopedCharacters;
      const scopedCharacters = (filteredScoped.length ? filteredScoped : rawScopedCharacters).map((c) => {
        const active = resolveCharacterCostumeForSegment({
          project,
          character: c,
          spec,
          entityCardPlan: manifest.entityCardPlan,
        });
        return active.stateKey ? { ...c, outfit: active.outfit } : c;
      });

      // Scope sceneContext ONLY to the segment's active location & selected references
      // so the prompt writer never invents phantom "Input images 3, 5, 6" slots.
      const includeLocPlate = shouldIncludeLocationPlate(spec);
      const focusLocObj = spec.focusLocationName
        ? project.locations.find((l) => l.name === spec.focusLocationName)
        : undefined;
      const scopedLocations = focusLocObj ? [focusLocObj] : [];
      const sceneContext = buildVideoSceneContext({
        locations: includeLocPlate ? scopedLocations : [],
        assets: refAssets,
        selectedAssetIds: segmentRefs,
        chapterId: epMeta.chapterId,
      });

      const segCreativeDirection = buildVideoCreativeDirection({
        directorStyle: {
          id: showBible.directorStyleId,
          name: showBible.directorStyleName,
          summary: showBible.directorStyleSummary,
        },
        visualStyle: {
          name: showBible.visualStyle,
          prompt: sanitizeVisualStyleForVideo(styleDef?.promptAnchor || showBible.globalVisualBible),
        },
        stylePreset,
        cameraTerms: spec.cameraTerms,
        lightingTerms: spec.lightingTerms,
        extraRequirement: [showBible.globalCameraGrammar, spec.extraRequirement, spec.directorNote]
          .filter(Boolean)
          .join('\n'),
      });

      const semanticCtx = semanticSegmentSourceContext(plan, seg, sceneContext);
      const handoffResult = !spec.isSceneOpening
        ? buildSequencePromptHandoff(project, plan.id, seg.id, 'h3', 'when-available')
        : undefined;
      const sequenceHandoff = handoffResult?.context;

      const now = Date.now();
      const baseScene = chapterScenes[0];
      const syntheticScene: Scene = {
        id: baseScene?.id || createId('scene'),
        chapterId: epMeta.chapterId,
        title: seg.title,
        summary: seg.summary,
        content: segmentStory,
        characterIds: scopedCharacters
          .filter((c) => spec.focusCharacterNames.includes(c.name))
          .map((c) => c.id),
        locationId: focusLocObj?.id || baseScene?.locationId || project.locations[0]?.id || '',
        locationIds: focusLocObj ? [focusLocObj.id] : [],
        propIds: baseScene?.propIds || [],
        storyboardIds: baseScene?.storyboardIds || [],
        createdAt: baseScene?.createdAt || now,
        updatedAt: now,
      };

      const timelineCue =
        spec.timelineTag === 'flashback'
          ? '闪回时空：柔和怀旧暖琥珀侧逆光与略广角居中构图，清晰区隔于现实冷峻写实线'
          : '';
      const v4HygieneCue = isKeyframeI2va
        ? '本段为单镜 i2va 一镜到底（shotCount=1，禁止段内切 [Shot 2]），全段合并为 2–3 个清晰连续时间段（严格 ≤3 拍 From...to，不拆 0.5 秒以下的呼吸、停顿或衣物摩擦微区间）；只描写本帧实际可见人物及其可见部位的伤妆/道具（禁止写任何画外未入画人物位置或「remain off-screen」）；如涉及6岁儿童起身需写明成年与儿童相对身高比例（约成人腰胸高度）；所有对白仅做口语发音与自然嘴型，画面保持无字幕无浮字；焦点人物完整居于中央 70% 上半部安全区'
        : '本段严格单镜到底（shotCount=1），全段动作严格凝练为 2–3 个 From...to 时间节拍（严格 ≤3 拍，禁止拆分 4 拍以上微碎片）；subject_definitions 只写静态五官、明确左右发缝（例如 60/40 on her own left）、体型与当前着装，动作全部放入 detailed_description；只描写画内实际出镜人物，保持画面无字幕无浮字';
      const cameraText = spec.cameraTerms.join('、') || showBible.globalCameraGrammar;
      const lightingText = spec.lightingTerms.join('、') || showBible.globalLightingMood;
      const extraText = sanitizeVisualStyleForVideo(
        [showBible.globalVisualBible, spec.extraRequirement, timelineCue, v4HygieneCue].filter(Boolean).join('；'),
      );

      let aiPlan: Awaited<ReturnType<typeof requestShotRecommendation>> | undefined;
      if (!mockMode) {
        const started = Date.now();
        aiPlan = await requestShotRecommendation(router.configFor('worker'), {
          ...segCreativeDirection,
          durationSec: seg.durationSec,
          workflow: spec.workflow,
          pace: spec.pace,
          story: segmentStory,
          pacing: {
            pace: spec.pace,
            directorCategory: showBible.directorCategory,
            directorStyle: showBible.directorStyleName,
            directorStyleSummary: showBible.directorStyleSummary,
            extraRequirement: extraText,
          },
          requiredShotCount: spec.shotMode === 'exact' ? spec.shotCount : undefined,
          sceneContext,
          sequenceSegmentContext: semanticCtx as unknown as Record<string, unknown>,
          sceneStaging: seg.semanticSource?.sceneStaging,
          characterContinuity: scopedCharacters.map((c) => ({
            name: c.name,
            aliases: c.aliases,
            baseName: c.baseName,
            formLabel: c.formLabel,
            variantOf: c.variantOf,
            transformationType: c.transformationType,
            gender: c.gender,
            race: c.race,
            morphology: c.morphology,
            bodyPlan: c.bodyPlan,
            appearance: c.appearance,
            outfit: c.outfit,
            anchor: c.anchor,
          })),
        });
        store.appendUsage({
          timestamp: new Date().toISOString(),
          stage: 'stage4_prompts',
          role: 'worker',
          model: router.configFor('worker').model,
          label: `shotPlan:ep${epMeta.episodeNumber}:seg${seg.index}`,
          durationMs: Date.now() - started,
          ok: true,
          meta: { shots: aiPlan.shots.length },
        });
      }

      const shots = buildShots({
        scene: syntheticScene,
        characters: scopedCharacters,
        locations: includeLocPlate && focusLocObj ? [focusLocObj] : [],
        props: project.props,
        assets: refAssets,
        workflow: spec.workflow,
        durationSec: seg.durationSec,
        shotMode: spec.shotMode,
        shotCount: spec.shotCount || 3,
        pace: spec.pace,
        camera: cameraText,
        lighting: lightingText,
        style: stylePreset,
        extra: extraText,
        aiPlan,
      });

      const globalLock = buildGlobalLock(
        syntheticScene,
        scopedCharacters,
        includeLocPlate && focusLocObj ? [focusLocObj] : [],
        project.props,
        refAssets,
      );

      const renderParams: VideoPromptRenderParams = {
        durationSec: seg.durationSec,
        aspectRatio: showBible.aspectRatio,
        resolution: showBible.resolution,
        audioMode: showBible.audioMode,
        workflow: spec.workflow,
        inputMode: 'text_reference',
        scene: syntheticScene,
        globalLock,
        shots,
        assets: refAssets,
        style: stylePreset,
        ruleSet,
        converter,
        extra: extraText,
        directorStyleName: showBible.directorStyleName,
        directorStyleSummary: showBible.directorStyleSummary,
        cameraTerms: spec.cameraTerms,
        lightingTerms: spec.lightingTerms,
        visualStyle: sanitizeVisualStyleForVideo(showBible.visualStyle),
        characters: scopedCharacters,
        locations: includeLocPlate && focusLocObj ? [focusLocObj] : [],
        props: project.props,
      };

      const promptPlan = buildPromptPlan(renderParams);
      const canonicalDraftPrompt = renderFinalPrompt(renderParams);

      const draftBoard: Storyboard = {
        id: existingBoard?.id || createId(`board_ep${epMeta.episodeNumber}_s${seg.index}`),
        chapterId: epMeta.chapterId,
        sceneId: syntheticScene.id,
        sourceStoryTitle: `第${epMeta.episodeNumber}集-第${seg.index}段：${seg.title}`,
        sourceStoryContent: segmentStory,
        workflow: spec.workflow,
        inputMode: 'text_reference',
        durationSec: seg.durationSec,
        durationPreset: seg.durationSec === 5 ? '5s' : seg.durationSec === 10 ? '10s' : seg.durationSec === 15 ? '15s' : 'custom',
        shotMode: spec.shotMode,
        shotCount: spec.shotCount,
        aspectRatio: showBible.aspectRatio,
        resolution: showBible.resolution,
        pace: spec.pace,
        stylePresetId: stylePreset.id,
        ruleSetId: ruleSet.id,
        converterPresetId: converter.id,
        visualStyle: showBible.visualStyle,
        directorStyleId: showBible.directorStyleId,
        directorStyleName: showBible.directorStyleName,
        directorStyleSummary: showBible.directorStyleSummary,
        cameraTerms: spec.cameraTerms,
        lightingTerms: spec.lightingTerms,
        extraRequirement: extraText,
        creativeDirection: segCreativeDirection,
        audioMode: showBible.audioMode,
        globalLock,
        shots,
        finalPrompt: canonicalDraftPrompt,
        promptPlan,
        globalReferenceAssetIds: segmentRefs,
        sequencePlanId: plan.id,
        segmentId: seg.id,
        segmentIndex: seg.index,
        createdAt: existingBoard?.createdAt || now,
        updatedAt: now,
      };

      let finalBoard: Storyboard;
      if (mockMode) {
        const zhPrompt = buildMockH3Prompt(seg.durationSec, segmentStory, 'zh', segmentRefs.length, spec.taskMode);
        const enPrompt = buildMockH3Prompt(seg.durationSec, segmentStory, 'en', segmentRefs.length, spec.taskMode);
        finalBoard = {
          ...draftBoard,
          officialPromptZh: zhPrompt,
          officialPromptEn: enPrompt,
          officialPromptEnSource: zhPrompt,
          updatedAt: Date.now(),
        };
      } else {
        finalBoard = await generateSingleSegmentPrompt({
          board: draftBoard,
          targetPromptFormat: 'h3',
          context: {
            characters: scopedCharacters,
            locations: includeLocPlate ? scopedLocations : [],
            props: project.props,
            assets: refAssets,
            sceneContent: segmentStory,
          },
          converter,
          ruleSet,
          sourceStoryContent: segmentStory,
          purpose: 'initial',
          sequenceHandoff,
          sequenceSegmentContext: semanticCtx,
          sceneContext,
          hasImageInputs: segmentRefs.length > 0 || spec.generateFirstFrame || spec.chainFromPreviousTail,
          reviewWithAi: true,
          request: async (sys, usr, stage, transport) => {
            return router.requestText(
              'worker',
              'stage4_prompts',
              `h3:ep${epMeta.episodeNumber}:seg${seg.index}:${stage}`,
              sys,
              usr,
              {
                jsonObject: transport?.jsonObject,
              },
            );
          },
          clean: cleanVideoPrompt,
        });
        if (finalBoard.officialPromptZh) {
          finalBoard.officialPromptZh = stripPhantomSceneDisclaimers(
            sanitizeVisualStyleForVideo(finalBoard.officialPromptZh),
          );
        }
        if (finalBoard.officialPromptEn) {
          finalBoard.officialPromptEn = dedupeVoiceIdentityLines(
            enrichBoilerplateSummary(
              stripPhantomSceneDisclaimers(
                sanitizeVisualStyleForVideo(finalBoard.officialPromptEn),
              ),
            ),
          );
        }
      }

      project.storyboards = [
        ...project.storyboards.filter((b) => b.id !== finalBoard.id),
        finalBoard,
      ];
      seg.storyboardId = finalBoard.id;
      seg.status = 'ready';
      storyboardIds.push(finalBoard.id);

      const h3Text =
        config.clusterH3.promptLanguage === 'en'
          ? finalBoard.officialPromptEn || finalBoard.officialPromptZh || finalBoard.finalPrompt
          : finalBoard.officialPromptZh || finalBoard.finalPrompt;
      const h3Issue = getH3PromptProtocolIssue(h3Text) || undefined;
      const continuity = checkStoryboardContinuity(finalBoard, project);
      diagnostics.push({
        segmentId: seg.id,
        h3Issue,
        continuityIssues: continuity.issues.length,
      });

      const stem = `ep${String(epMeta.episodeNumber).padStart(2, '0')}_seg${String(seg.index).padStart(2, '0')}`;
      store.writeTextArtifact(path.join('deliverables', 'prompts', `${stem}.zh.txt`), finalBoard.officialPromptZh || finalBoard.finalPrompt);
      if (finalBoard.officialPromptEn) {
        store.writeTextArtifact(path.join('deliverables', 'prompts', `${stem}.en.txt`), finalBoard.officialPromptEn);
      }
      store.saveState(state);
    }
  };

  await Promise.all(manifest.episodes.map((epMeta) => runEpisode(epMeta)));

  store.writeJsonArtifact('04_prompt_diagnostics.json', diagnostics);
  store.markStageCompleted(manifest, 'stage4_prompts', state);
  return { storyboardIds, diagnostics };
};
