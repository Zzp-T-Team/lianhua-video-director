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
import { matchesSegmentSelector, type ProducerTaskBoardManager } from '../director/producerTaskBoard';
import type { PipelineProjectStore } from '../runtime/projectStore';
import {
  filterCharactersToBoundReferences,
  lockStaticCharacterCoreDna,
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
    const unconfirmedHint = speaker && new RegExp(`${speaker}[^\n]{0,16}(?:画外|待确认)`, 'u').test(content);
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

export const stripPhantomSceneDisclaimers = (prompt: string): string =>
  prompt
    .replace(/对应输入第\s*\d+\s*张场景参考[，,]?\s*/gu, '')
    .replace(/corresponding to input scene reference(?:\s+image)?\s+\d+[.,]?\s*/giu, '')
    .replace(/[^。\n]*输入第\s*\d+(?:\s*[、,，]\s*\d+)*\s*张为其他场景参考[^。\n]*[。]?\s*/gu, '')
    .replace(/[^.\n]*(?:The remaining|Input(?:\s+scene)?\s+(?:images|references)\s+\d+(?:,\s*\d+)*(?:,?\s+and\s+\d+)?)[^.\n]*(?:not used|inactive)[^.\n]*\.?\s*/giu, '')
    .replace(/[^。\n]*本次(?:没有指定|未指定)[^\n]*映射[。]?\s*/gu, '')
    .replace(/[^.\n]*No (?:first-frame|last-frame|separate Picture)[^\n]*(?:specified|mapped)[^\n]*\.?\s*/giu, '')
    .replace(/\bwithout prescribing (?:his|her|their) orientation or pose\b/giu, 'preserving the authored orientation and pose')
    .replace(/\bwithout carrying over the reference pose or gaze toward the camera\b/giu, 'preserving only the referenced identity and outfit')
    .replace(/\band serving as neither first nor last frames\b/giu, 'serving solely as visual identity references')
    .replace(/\bdoes not override (?:his|her|their) ([^.\n]+?)\./giu, 'yields to $1.')
    .replace(/\bdoes not override it\./giu, 'yields to this shot’s held prop continuity.')
    .replace(/\bdo not carry over the reference ([^.\n]+?)\./giu, 'preserve this shot’s authored $1.')
    .replace(/\bdoes not appear in the image and produces no visible lip movement\./giu, 'is heard strictly as an off-screen inner-monologue voice while the visual frame holds the environment.')
    .replace(/\bno one appears\b/giu, 'the unmanned space holds steady')
    .replace(/\bno inserted shots\b/giu, 'one continuous uninterrupted take')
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
    .trim();

/**
 * Deterministically merge fragmented `From X to Y seconds` micro-beats when an 8s prompt
 * exceeds `maxWindows` (default 3), preventing sped-up jitter on MiniMax H3 with 0 extra LLM calls.
 */
export const coalesceExcessiveH3TimeWindows = (prompt: string, maxWindows = 3): string => {
  const lineRe = /^(\s*)From\s+(\d+(?:\.\d+)?)\s+to\s+(\d+(?:\.\d+)?)\s+seconds(\s+of\s+this\s+clip)?,\s*(.+)$/iu;
  const lines = prompt.split(/\r?\n/u);
  type WinEntry = { lineIdx: number; indent: string; start: number; end: number; clipSuffix: string; body: string };
  const wins: WinEntry[] = [];

  lines.forEach((line, idx) => {
    const m = line.match(lineRe);
    if (m) {
      wins.push({
        lineIdx: idx,
        indent: m[1] || '',
        start: Number(m[2]),
        end: Number(m[3]),
        clipSuffix: m[4] ?? ' of this clip',
        body: m[5].trim(),
      });
    }
  });

  if (wins.length <= maxWindows) return prompt;

  const merged = [...wins];
  const removedIndices = new Set<number>();

  while (merged.length > maxWindows) {
    let bestPair = -1;
    let bestSpan = Infinity;
    for (let i = 0; i < merged.length - 1; i++) {
      const onlyBlankBetween = lines
        .slice(merged[i].lineIdx + 1, merged[i + 1].lineIdx)
        .every((l) => !l.trim());
      if (!onlyBlankBetween) continue;
      // Do not merge two separate dialogue <d> lines together if another non-dialogue pair can be merged first
      const bothHaveDialogue = merged[i].body.includes('<d>') && merged[i + 1].body.includes('<d>');
      const span = (merged[i + 1].end - merged[i].start) + (bothHaveDialogue ? 100 : 0);
      if (span < bestSpan) {
        bestSpan = span;
        bestPair = i;
      }
    }
    if (bestPair < 0) break;
    const left = merged[bestPair];
    const right = merged[bestPair + 1];
    const cleanLeft = left.body.replace(/[.。;；]+$/u, '');
    left.end = right.end;
    left.body = `${cleanLeft}; ${right.body}`;
    for (let k = left.lineIdx + 1; k <= right.lineIdx; k++) {
      removedIndices.add(k);
    }
    merged.splice(bestPair + 1, 1);
  }

  const replacementByLine = new Map(
    merged.map((w) => [
      w.lineIdx,
      `${w.indent}From ${w.start.toFixed(2)} to ${w.end.toFixed(2)} seconds${w.clipSuffix}, ${w.body}`,
    ]),
  );

  return lines
    .map((line, idx) => (replacementByLine.has(idx) ? replacementByLine.get(idx)! : line))
    .filter((_, idx) => !removedIndices.has(idx))
    .join('\n');
};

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
  taskBoard?: ProducerTaskBoardManager;
  mockMode?: boolean;
}): Promise<Stage4Output> => {
  const { config, state, manifest, store, router, showBible, taskBoard, mockMode } = input;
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

    // Group segments by sceneCutGroupId: different scene groups have independent prompt handoffs
    // (isSceneOpening=true at group start) and execute concurrently via TextPoolRouter's semaphore!
    const sceneGroups = new Map<string, Array<{ seg: (typeof segmentsToRun)[number]; spec: SegmentDirectionSpec }>>();
    for (let i = 0; i < segmentsToRun.length; i++) {
      const seg = segmentsToRun[i];
      const spec = epDirection.segments.find((s) => s.segmentId === seg.id) || epDirection.segments[i];
      if (!spec) continue;
      const grpKey = spec.sceneCutGroupId || `ep${epMeta.episodeNumber}_scene_${i}`;
      const list = sceneGroups.get(grpKey) || [];
      list.push({ seg, spec });
      sceneGroups.set(grpKey, list);
    }

    await Promise.all(
      [...sceneGroups.values()].map(async (groupChain) => {
        for (const { seg, spec } of groupChain) {

      const stem = `ep${String(epMeta.episodeNumber).padStart(2, '0')}_seg${String(seg.index).padStart(2, '0')}`;
      const forceRerun = matchesSegmentSelector(config.generation.rerunSegments, {
        episodeNumber: epMeta.episodeNumber,
        segmentIndex: seg.index,
        segmentId: seg.id,
      });

      const existingBoard = seg.storyboardId
        ? project.storyboards.find((b) => b.id === seg.storyboardId)
        : undefined;
      const targetLangReady =
        config.clusterH3.promptLanguage === 'en'
          ? Boolean(existingBoard?.officialPromptEn?.trim())
          : Boolean(existingBoard?.officialPromptZh?.trim());

      if (!forceRerun && existingBoard && targetLangReady && seg.status === 'ready') {
        store.writeTextArtifact(
          path.join('deliverables', 'prompts', `${stem}.zh.txt`),
          existingBoard.officialPromptZh || existingBoard.finalPrompt,
        );
        if (existingBoard.officialPromptEn) {
          store.writeTextArtifact(path.join('deliverables', 'prompts', `${stem}.en.txt`), existingBoard.officialPromptEn);
        }
        taskBoard?.upsertTask({
          taskId: `stage4:${stem}`,
          stage: 'stage4_prompts',
          assignedAgent: 'h3_prompt_writer',
          title: `复用已就绪 H3 提示词 ${stem} (${seg.title})`,
          dependsOn: [`stage3:ep${epMeta.episodeNumber}`],
          episodeNumber: epMeta.episodeNumber,
          segmentId: seg.id,
          segmentIndex: seg.index,
          sceneCutGroupId: spec.sceneCutGroupId,
        });
        taskBoard?.markStatus(`stage4:${stem}`, 'skipped', { outputSummary: '复用缓存 H3 提示词' });
        storyboardIds.push(existingBoard.id);
        continue;
      }

      const authorSegmentTask = async (): Promise<Storyboard> => {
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

        const focusNameSet = new Set(spec.focusCharacterNames.map((n) => n.trim()).filter(Boolean));
        const speakingNameSet = new Set(
          (seg.semanticSource?.dialogues || [])
            .filter((d) => {
              const mode = (d as { deliveryMode?: string }).deliveryMode;
              const speaker = (d.speaker || '').trim();
              if (mode === 'inner-voice' || mode === 'voiceover') return false;
              if (speaker && new RegExp(`${speaker}[^\n]{0,16}(?:画外|待确认)`, 'u').test(segmentStory)) return false;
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

        // Enforce `<Subject N> ⊆ bound reference assets` & lock static `core_dna`
        const boundScoped = filterCharactersToBoundReferences({
          scopedCharacters: filteredScoped.length ? filteredScoped : rawScopedCharacters,
          spec,
          boundAssets: rawRefAssets,
        });
        const scopedCharacters = boundScoped.map((c) => {
          const active = resolveCharacterCostumeForSegment({
            project,
            character: c,
            spec,
            entityCardPlan: manifest.entityCardPlan,
          });
          return lockStaticCharacterCoreDna(c, active.outfit);
        });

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
          ? '本段为单镜 i2va 一镜到底（shotCount=1，禁止段内切 [Shot 2]），全段合并为 2–3 个清晰连续时间段（严格 ≤3 拍 From...to）；焦点人物完整居于中央 70% 上半部安全区'
          : '本段严格单镜到底（shotCount=1），全段动作严格凝练为 2–3 个 From...to 时间节拍（严格 ≤3 拍）；subject_definitions 只写静态五官、明确左右发缝、体型与当前着装，动作全部放入 detailed_description';
        const effectiveSegDuration = config.generation.dynamicClipDuration !== false && spec.recommendedDurationSec ? spec.recommendedDurationSec : seg.durationSec;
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
            durationSec: effectiveSegDuration,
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
          durationSec: effectiveSegDuration,
          shotMode: spec.shotMode,
          shotCount: spec.shotCount || 1,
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
          durationSec: effectiveSegDuration,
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
          durationSec: effectiveSegDuration,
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

        if (mockMode) {
          const zhPrompt = buildMockH3Prompt(effectiveSegDuration, segmentStory, 'zh', segmentRefs.length, spec.taskMode);
          const enPrompt = buildMockH3Prompt(effectiveSegDuration, segmentStory, 'en', segmentRefs.length, spec.taskMode);
          return {
            ...draftBoard,
            officialPromptZh: zhPrompt,
            officialPromptEn: enPrompt,
            officialPromptEnSource: zhPrompt,
            updatedAt: Date.now(),
          };
        }

        const authored = await generateSingleSegmentPrompt({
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

        if (authored.officialPromptZh) {
          authored.officialPromptZh = stripPhantomSceneDisclaimers(
            sanitizeVisualStyleForVideo(authored.officialPromptZh),
          );
        }
        if (authored.officialPromptEn) {
          authored.officialPromptEn = coalesceExcessiveH3TimeWindows(
            dedupeVoiceIdentityLines(
              enrichBoilerplateSummary(
                stripPhantomSceneDisclaimers(
                  sanitizeVisualStyleForVideo(authored.officialPromptEn),
                ),
              ),
            ),
            3,
          );
        }
        return authored;
      };

      const finalBoard = taskBoard
        ? await taskBoard.runTask(
            {
              taskId: `stage4:${stem}`,
              stage: 'stage4_prompts',
              assignedAgent: 'h3_prompt_writer',
              title: `编撰 H3 视听提示词 ${stem} (${seg.title}, ${spec.taskMode})`,
              dependsOn: [`stage3:ep${epMeta.episodeNumber}`],
              episodeNumber: epMeta.episodeNumber,
              segmentId: seg.id,
              segmentIndex: seg.index,
              sceneCutGroupId: spec.sceneCutGroupId,
            },
            async () => {
              const b = await authorSegmentTask();
              return {
                result: b,
                summary: `${spec.taskMode} (${(b.officialPromptEn || b.officialPromptZh || '').length} chars)`,
                artifacts: [`deliverables/prompts/${stem}.en.txt`, `deliverables/prompts/${stem}.zh.txt`],
              };
            },
          )
        : await authorSegmentTask();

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

      store.writeTextArtifact(path.join('deliverables', 'prompts', `${stem}.zh.txt`), finalBoard.officialPromptZh || finalBoard.finalPrompt);
      if (finalBoard.officialPromptEn) {
        store.writeTextArtifact(path.join('deliverables', 'prompts', `${stem}.en.txt`), finalBoard.officialPromptEn);
      }
      store.saveState(state);
        }
      }),
    );
  };

  await Promise.all(manifest.episodes.map((epMeta) => runEpisode(epMeta)));

  store.writeJsonArtifact('04_prompt_diagnostics.json', diagnostics);
  store.markStageCompleted(manifest, 'stage4_prompts', state);
  return { storyboardIds, diagnostics };
};
