import { cameraTermOptions, lightingTermOptions } from '../../src/directorPresets';
import type { Character, Location, Pace, Prop, ShotMode, VideoSequencePlan, Workflow } from '../../src/types';
import { snapDurationToH3Grid } from '../adapters/clusterH3Adapter';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import { detectSegmentPropNames } from '../runtime/referencePolicy';
import { formatWorldStateContinuityBrief } from '../runtime/worldState';
import type {
  ClusterH3Config,
  EntityCardPlan,
  EpisodeDirectionPlan,
  EpisodeWorldState,
  SegmentDirectionSpec,
  ShowBiblePlan,
} from '../types';

const CAMERA_SET = new Set(cameraTermOptions);
const LIGHTING_SET = new Set(lightingTermOptions);

const validPace = (v: unknown, fallback: Pace): Pace =>
  v === 'slow' || v === 'standard' || v === 'tight' || v === 'fast' ? v : fallback;

const validWorkflow = (v: unknown, fallback: Workflow): Workflow =>
  v === 'drama' || v === 'action' ? v : fallback;

/**
 * Estimate natural speech + physical beat duration for a single segment so punchy 1-line reactions
 * snap to crisp 5.17s/5.88s/6.58s H3 clips (with tight editorial trim) instead of padding 8s of dead air.
 */
export const estimateSegmentNaturalDuration = (input: {
  segContent: string;
  dialogueCount: number;
  spokenChars: number;
  baseDurationSec: number;
  dramaticFunction: SegmentDirectionSpec['dramaticFunction'];
}): { recommendedDurationSec: number; naturalPeakSec: number } => {
  const { segContent, dialogueCount, spokenChars, baseDurationSec, dramaticFunction } = input;
  let effectiveChars = spokenChars;
  let effectiveLines = dialogueCount;
  if (effectiveChars === 0) {
    const matches = [
      ...segContent.matchAll(/(?:^|\n)\s*(?:\*\*[^*\n]{1,24}\*\*|[^\s:：△▲#*-]{1,10}(?:[（(][^)）\n]{1,16}[)）])?)\s*[:：]\s*([^\n]+)/gu),
    ];
    effectiveLines = matches.length;
    effectiveChars = matches.reduce(
      (s, m) => s + m[1].replace(/[（(][^)）]*[)）]/gu, '').replace(/\s+/gu, '').length,
      0,
    );
  }
  const actionTriangles = [...segContent.matchAll(/(?:^|\n)\s*[△▲][^\n]+/gu)].length;
  const speechNeedSec = effectiveChars > 0 ? effectiveChars / 3.4 + effectiveLines * 0.55 : 0;
  const actionNeedSec = Math.max(1.8, actionTriangles * 1.9);
  const rawNeedSec =
    effectiveChars > 0
      ? speechNeedSec + Math.min(2.4, actionTriangles * 1.1) + 0.65
      : Math.max(3.6, actionNeedSec + 1.2);

  const bonus = dramaticFunction === 'cliffhanger' ? 0.6 : dramaticFunction === 'hook' ? 0.2 : 0;
  const naturalPeakSec = Number(Math.min(baseDurationSec, Math.max(3.2, rawNeedSec + bonus)).toFixed(2));
  const clampedTarget = Math.min(baseDurationSec, Math.max(5.17, naturalPeakSec + 0.35));
  const recommendedDurationSec = Math.min(baseDurationSec, snapDurationToH3Grid(clampedTarget));
  return { recommendedDurationSec, naturalPeakSec };
};

export const validateAndNormalizeEpisodeDirection = (
  raw: Record<string, unknown>,
  input: {
    episodeNumber: number;
    chapterId: string;
    plan: VideoSequencePlan;
    showBible: ShowBiblePlan;
    clusterH3: ClusterH3Config;
    characters: Character[];
    locations: Location[];
    props?: Prop[];
    entityCardPlan?: EntityCardPlan;
    initialWorldState?: EpisodeWorldState;
    dynamicClipDuration?: boolean;
    enableJCutOverlap?: boolean;
  },
): EpisodeDirectionPlan => {
  const {
    episodeNumber,
    chapterId,
    plan,
    showBible,
    clusterH3,
    characters,
    locations,
    props = [],
    entityCardPlan,
    initialWorldState,
    dynamicClipDuration = true,
    enableJCutOverlap = true,
  } = input;

  const rawByIndex = new Map<number, Record<string, unknown>>();
  const rawById = new Map<string, Record<string, unknown>>();

  const costumeMapByName = new Map<string, Set<string>>();
  for (const patch of entityCardPlan?.characters || []) {
    if (patch.costumeStates?.length) {
      costumeMapByName.set(patch.name, new Set(patch.costumeStates.map((cs) => cs.stateKey)));
    }
  }

  for (const item of Array.isArray(raw.segments) ? raw.segments : []) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.segmentId === 'string') rawById.set(rec.segmentId, rec);
    if (typeof rec.segmentIndex === 'number') rawByIndex.set(rec.segmentIndex, rec);
  }

  const charNames = new Set(characters.map((c) => c.name));
  const locNames = new Set(locations.map((l) => l.name));
  const propNames = new Set(props.map((p) => p.name));

  // Seed default cross-episode costume continuity from previous episode's exit WorldState
  const crossEpSeedCostumes: Record<string, string> = {};
  if (initialWorldState?.characters) {
    for (const snap of Object.values(initialWorldState.characters)) {
      if (snap.costumeStateKey && charNames.has(snap.characterName)) {
        const validStates = costumeMapByName.get(snap.characterName);
        if (!validStates || validStates.has(snap.costumeStateKey)) {
          crossEpSeedCostumes[snap.characterName] = snap.costumeStateKey;
        }
      }
    }
  }

  let prevGroupId = '';
  let prevPrimaryCamera = '';
  let sameCameraStreak = 0;
  let prevLightingTerms: string[] = [];
  let prevTimelineTag: 'present' | 'flashback' = 'present';
  let prevLeadSpeaker = '';
  let prevEyeline: 'left-of-lens' | 'right-of-lens' = 'right-of-lens';
  const activeCostumeLedger = new Map<string, Record<string, string>>();

  const MOTIVATED_LIGHTING_SHIFT_RE = /火|烛|灯|闪|雷|日落|日出|天亮|天黑|熄灭|变暗|金光|发光|光芒|爆发|月光|月色|霓虹|萤火|熄/u;
  const CAMERA_CONTRAST_POOL = ['微距特写', '跟拍镜头', '低角度仰拍', '高角度俯拍', '移动镜头', '推镜头'] as const;
  const HIGH_RISK_REF2VA_CUE_RE = /(?:手机|屏幕|页面|转账|确认|礼品袋|砖头?|散落|积水|打|扇|拦|抓|跪|趴|回到现在|闪回|分钟前)/u;
  const totalSegs = plan.segments.length;

  const segments: SegmentDirectionSpec[] = plan.segments.map((seg, idx) => {
    const rec = rawById.get(seg.id) || rawByIndex.get(seg.index) || {};
    const rawGroup =
      typeof rec.sceneCutGroupId === 'string' && rec.sceneCutGroupId.trim()
        ? rec.sceneCutGroupId.trim()
        : `ep${episodeNumber}_scene1`;
    const sceneCutGroupId = `ep${episodeNumber}_${rawGroup.replace(/^ep\d+_/i, '')}`;
    const sameScene = idx > 0 && sceneCutGroupId === prevGroupId;
    const isSceneOpening = !sameScene || rec.isSceneOpening === true;
    prevGroupId = sceneCutGroupId;

    let cameraTerms = Array.isArray(rec.cameraTerms)
      ? rec.cameraTerms.filter((t): t is string => typeof t === 'string' && CAMERA_SET.has(t)).slice(0, 3)
      : [];
    const primaryCamera = cameraTerms[0] || '';
    if (sameScene && primaryCamera && primaryCamera === prevPrimaryCamera) {
      sameCameraStreak += 1;
    } else {
      sameCameraStreak = 1;
    }
    if (sameScene && sameCameraStreak >= 3) {
      const replacement = CAMERA_CONTRAST_POOL.find(
        (candidate) => candidate !== primaryCamera && CAMERA_SET.has(candidate),
      );
      if (replacement) {
        cameraTerms = [replacement, ...cameraTerms.slice(1)];
      }
      sameCameraStreak = 1;
    }
    prevPrimaryCamera = cameraTerms[0] || '';

    let lightingTerms = Array.isArray(rec.lightingTerms)
      ? rec.lightingTerms.filter((t): t is string => typeof t === 'string' && LIGHTING_SET.has(t)).slice(0, 2)
      : [];

    const segStoryCue = `${seg.title || ''} ${seg.summary || ''} ${seg.content || ''} ${typeof rec.directorNote === 'string' ? rec.directorNote : ''}`;
    const rawTimelineTag = typeof rec.timelineTag === 'string' ? rec.timelineTag.trim().toLowerCase() : '';
    const timelineTag: 'present' | 'flashback' =
      rawTimelineTag === 'flashback' || /(?:闪回|回忆|\d+\s*(?:分钟|小时|天|年)前|flashback)/iu.test(segStoryCue)
        ? 'flashback'
        : 'present';
    const timelineChanged = idx > 0 && timelineTag !== prevTimelineTag;
    prevTimelineTag = timelineTag;

    const maxRefCap = Number.isFinite(clusterH3.maxReferenceImages) && clusterH3.maxReferenceImages > 0
      ? clusterH3.maxReferenceImages
      : 4;
    const focusCharacterNames = Array.isArray(rec.focusCharacterNames)
      ? rec.focusCharacterNames
          .filter((n): n is string => typeof n === 'string' && charNames.has(n))
          .slice(0, Math.max(1, Math.min(3, maxRefCap - 1)))
      : [];

    // Core Prop Binding: combine LLM explicit focusPropNames + deterministic script prop mention scan
    const llmProps = Array.isArray(rec.focusPropNames)
      ? rec.focusPropNames.filter((n): n is string => typeof n === 'string' && propNames.has(n))
      : [];
    const scannedProps = detectSegmentPropNames(props, segStoryCue);
    const focusPropNames = [...new Set([...llmProps, ...scannedProps])].slice(0, 2);

    const requiresPixelLock =
      isSceneOpening
      || timelineChanged
      || focusCharacterNames.length >= 2
      || focusPropNames.length > 0
      || HIGH_RISK_REF2VA_CUE_RE.test(segStoryCue);

    const chainFromPreviousTail = !isSceneOpening && !requiresPixelLock && rec.chainFromPreviousTail !== false;
    const taskMode: 'ref2va' | 'keyframe' =
      clusterH3.preferredTaskMode === 'keyframe'
        ? rec.taskMode === 'ref2va' && chainFromPreviousTail && !requiresPixelLock
          ? 'ref2va'
          : 'keyframe'
        : clusterH3.preferredTaskMode === 'auto'
          ? rec.taskMode === 'ref2va' && chainFromPreviousTail
            ? 'ref2va'
            : 'keyframe'
          : rec.taskMode === 'keyframe'
            ? 'keyframe'
            : 'ref2va';
    const generateFirstFrame =
      isSceneOpening || !chainFromPreviousTail
        ? requiresPixelLock || taskMode === 'keyframe'
          ? true
          : rec.generateFirstFrame !== false
        : false;

    const shotMode: ShotMode = 'exact';
    const shotCount = 1;

    if (!isSceneOpening && chainFromPreviousTail && prevLightingTerms.length && !MOTIVATED_LIGHTING_SHIFT_RE.test(segStoryCue)) {
      lightingTerms = [...prevLightingTerms];
    }
    if (lightingTerms.length) {
      prevLightingTerms = [...lightingTerms];
    } else if (!sameScene) {
      prevLightingTerms = [];
    }
    const generateLastFrame = rec.generateLastFrame === true && taskMode === 'keyframe';

    const focusLocationName =
      typeof rec.focusLocationName === 'string' && locNames.has(rec.focusLocationName)
        ? rec.focusLocationName
        : idx === 0 && timelineTag === 'present' && initialWorldState?.lastLocationName && locNames.has(initialWorldState.lastLocationName)
          ? initialWorldState.lastLocationName
          : undefined;

    // Costume Continuity Ledger resolution (with cross-episode WorldState seeding for present-timeline opening!)
    const ledgerKey = `${sceneCutGroupId}::${timelineTag}`;
    if (!activeCostumeLedger.has(ledgerKey) && timelineTag === 'present' && Object.keys(crossEpSeedCostumes).length > 0) {
      const sameContinuingLoc =
        !focusLocationName
        || !initialWorldState?.lastLocationName
        || focusLocationName === initialWorldState.lastLocationName;
      if (idx === 0 && sameContinuingLoc) {
        activeCostumeLedger.set(ledgerKey, { ...crossEpSeedCostumes });
      }
    }

    const inheritedCostumes = { ...(activeCostumeLedger.get(ledgerKey) || {}) };
    const characterCostumeStates: Record<string, string> = {};
    if (rec.characterCostumeStates && typeof rec.characterCostumeStates === 'object' && !Array.isArray(rec.characterCostumeStates)) {
      for (const [k, v] of Object.entries(rec.characterCostumeStates as Record<string, unknown>)) {
        if (typeof v !== 'string' || !charNames.has(k)) continue;
        const validStates = costumeMapByName.get(k);
        if (!validStates || validStates.has(v)) {
          characterCostumeStates[k] = v;
          inheritedCostumes[k] = v;
        }
      }
    }
    for (const focusName of focusCharacterNames) {
      if (!characterCostumeStates[focusName] && inheritedCostumes[focusName]) {
        characterCostumeStates[focusName] = inheritedCostumes[focusName];
      }
    }
    activeCostumeLedger.set(ledgerKey, inheritedCostumes);

    // 180-degree dialogue axis eyeline hint
    let eyelineHint: SegmentDirectionSpec['eyelineHint'];
    const currentLead = focusCharacterNames.length === 1 ? focusCharacterNames[0] : '';
    if (sameScene && currentLead && prevLeadSpeaker && currentLead !== prevLeadSpeaker) {
      prevEyeline = prevEyeline === 'left-of-lens' ? 'right-of-lens' : 'left-of-lens';
      eyelineHint = prevEyeline;
    } else if (currentLead) {
      if (!sameScene) prevEyeline = 'left-of-lens';
      eyelineHint = prevEyeline;
    }
    prevLeadSpeaker = currentLead;

    const dramaticFunction: SegmentDirectionSpec['dramaticFunction'] =
      idx === 0
        ? 'hook'
        : totalSegs > 1 && idx === totalSegs - 1
          ? 'cliffhanger'
          : idx === Math.max(1, totalSegs - 2)
            ? 'climax'
            : 'development';

    const needsLocationPlate =
      isSceneOpening || !chainFromPreviousTail
        ? true
        : typeof rec.needsLocationPlate === 'boolean'
          ? rec.needsLocationPlate
          : false;

    // Dynamic H3 Clip Duration & Editorial Trim estimation
    const semDialogues = seg.semanticSource?.dialogues || [];
    const semSpokenChars = semDialogues.reduce((s, d) => s + (d.text?.trim().length || 0), 0);
    const { recommendedDurationSec, naturalPeakSec } = estimateSegmentNaturalDuration({
      segContent: seg.content || seg.summary || '',
      dialogueCount: semDialogues.length,
      spokenChars: semSpokenChars,
      baseDurationSec: seg.durationSec || showBible.segmentDurationSec || 8,
      dramaticFunction,
    });

    // Deterministic A -> B -> A Camera Setup Key for Stage 5 angle reuse
    const sortedCast = [...focusCharacterNames].sort().join('+') || 'empty';
    const cameraSetupKey = `${sceneCutGroupId}::${timelineTag}::${sortedCast}::${cameraTerms[0] || 'default'}`;

    // J-Cut subtle audio pre-lap across fast intra-scene non-chained reverse cuts
    const audioPreLapSec =
      enableJCutOverlap && sameScene && !chainFromPreviousTail && semDialogues.length > 0
        ? 0.16
        : undefined;

    const baseExtraRequirement =
      typeof rec.extraRequirement === 'string' && rec.extraRequirement.trim()
        ? rec.extraRequirement.trim()
        : `${showBible.aspectRatio} 竖屏安全构图，人物面部完整居于中央 70% 上半部，突出情绪与清晰动作因果。`;
    const flashbackTagCue =
      timelineTag === 'flashback' && !/闪回|怀旧|暖调|flashback|warm/iu.test(baseExtraRequirement)
        ? ' 闪回时空标记：柔和怀旧暖琥珀侧逆光与微广角居中构图，与现实冷峻写实段形成清晰视觉区分。'
        : '';
    const arcCue =
      dramaticFunction === 'hook' && !/钩子|开场前3秒/u.test(baseExtraRequirement)
        ? ' 黄金开场钩子：起幅第0秒直接呈现高张力核心视觉焦点与人物眼神冲突。'
        : dramaticFunction === 'cliffhanger' && !/悬念|定格|收束/u.test(baseExtraRequirement)
          ? ' 集尾悬念收束：动作在末拍稳健定格，留出清晰表情张力与余韵。'
          : '';
    const eyelineCue =
      sameScene && eyelineHint && focusCharacterNames.length === 1
        ? eyelineHint === 'left-of-lens'
          ? ' 对话轴线保持：人物视线自然微偏镜头左侧与对戏角色呼应。'
          : ' 对话轴线保持：人物视线自然微偏镜头右侧与对戏角色呼应。'
        : '';

    return {
      episodeNumber,
      segmentId: seg.id,
      segmentIndex: seg.index,
      sceneCutGroupId,
      isSceneOpening,
      workflow: validWorkflow(rec.workflow, showBible.defaultWorkflow),
      pace: validPace(rec.pace, showBible.defaultPace),
      shotMode,
      shotCount,
      cameraTerms,
      lightingTerms,
      extraRequirement: `${baseExtraRequirement}${flashbackTagCue}${arcCue}${eyelineCue}`.trim(),
      taskMode,
      generateFirstFrame,
      generateLastFrame,
      chainFromPreviousTail,
      focusCharacterNames,
      ...(focusPropNames.length > 0 ? { focusPropNames } : {}),
      ...(Object.keys(characterCostumeStates).length > 0 ? { characterCostumeStates } : {}),
      focusLocationName,
      needsLocationPlate,
      timelineTag,
      ...(eyelineHint ? { eyelineHint } : {}),
      dramaticFunction,
      ...(dynamicClipDuration ? { recommendedDurationSec } : {}),
      ...(dynamicClipDuration && naturalPeakSec + 0.45 < recommendedDurationSec
        ? { editorialTrimOutSec: Number(Math.max(3.2, naturalPeakSec + 0.25).toFixed(2)) }
        : {}),
      ...(audioPreLapSec ? { audioPreLapSec } : {}),
      cameraSetupKey,
      directorNote: typeof rec.directorNote === 'string' ? rec.directorNote.trim() : '',
    };
  });

  // Safety invariant: NEVER apply editorialTrimOutSec if the NEXT segment tail-chains from this segment's exact last frame!
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i + 1].chainFromPreviousTail) {
      delete segments[i].editorialTrimOutSec;
    }
  }

  return {
    version: 1,
    episodeNumber,
    chapterId,
    sequencePlanId: plan.id,
    segments,
  };
};

export const directEpisodeSegmentsWithDirector = async (input: {
  router: TextPoolRouter;
  episodeNumber: number;
  episodeTitle: string;
  chapterId: string;
  plan: VideoSequencePlan;
  showBible: ShowBiblePlan;
  clusterH3: ClusterH3Config;
  characters: Character[];
  locations: Location[];
  props?: Prop[];
  entityCardPlan?: EntityCardPlan;
  initialWorldState?: EpisodeWorldState;
  dynamicClipDuration?: boolean;
  enableJCutOverlap?: boolean;
}): Promise<EpisodeDirectionPlan> => {
  const {
    router,
    episodeNumber,
    episodeTitle,
    chapterId,
    plan,
    showBible,
    clusterH3,
    characters,
    locations,
    props = [],
    entityCardPlan,
    initialWorldState,
    dynamicClipDuration,
    enableJCutOverlap,
  } = input;

  const costumeCatalog = (entityCardPlan?.characters || [])
    .filter((c) => c.costumeStates && c.costumeStates.length > 0)
    .map((c) => ({
      name: c.name,
      costumeStates: c.costumeStates!.map((cs) => ({ stateKey: cs.stateKey, label: cs.label, outfit: cs.outfit })),
    }));
  const worldStateBrief = formatWorldStateContinuityBrief(initialWorldState);

  const systemPrompt = [
    '你是资深短剧执行导演，负责逐段编排竖屏短剧的景别、运镜、光影、180度对话轴线、核心道具特写以及每一段交付给 MiniMax H3 的视频参考图策略。',
    '核心调度规则：',
    '1. 场景切分分组（sceneCutGroupId）：同一物理地点且时间连续的相邻分段共用同一个 sceneCutGroupId（如 "scene1"、"scene2"），系统将自动抽取上段视频真实末帧衔接下段；只有真正发生地点/时间硬切时才开新组（isSceneOpening: true），新组首段会由 image2 生成开场首帧，且不同场景组可并行加速！',
    '2. 运镜与光影词表：cameraTerms 只能从给定的 21 个合法词中选 1 个（最多 2 个不冲突词）。同一场景内严禁连续 3 段以上重复使用同一种运镜；lightingTerms 只能从给定的 17 个合法词中选 1–2 个，同场景串联段保持同一光影锚点。',
    '3. MiniMax H3 竖屏构图防裁切与 i2va 首帧锁定策略（极其关键）：',
    '   - 严禁把多个角色横向一字排开挤在 9:16 窄框两侧，严禁过肩镜头用巨大肩背挡住前景半屏！所有对话冲突优先采用竖屏原生“单人正面/四分之三居中特写正反打”或“前后纵深错位双人中景”（人物面部与双眼始终居于中央 70% 宽度的上半部）。',
    '   - 只要画面切换新角色特写、正反打反视角、展示关键道具、或新人物加入对话，直接设为 `chainFromPreviousTail: false, generateFirstFrame: true, taskMode: "keyframe"`，由 image2 先生成原生 9:16 清晰定机首帧再交给 8 步 `i2va` 像素级锁定第 0 帧演绎！仅当同机位单人连续平静动作时，才设 `chainFromPreviousTail: true, generateFirstFrame: false`。',
    '   - characterCostumeStates 与 focusPropNames：若角色有多套服装 stateKey，必须填入当前穿戴的正确 stateKey；若本段出现了 availableProps 中的关键道具，填入 focusPropNames 以绑定道具设定卡。',
    worldStateBrief || '',
    '4. 短剧黄金钩子与单拍预算：第 1 段起幅直击冲突焦点（黄金 3 秒钩子），最后 1 段末尾稳健定格留出悬念；每段只调度 1 个清晰主物理动作（≤3 拍），只写正向执行句。',
    '只输出严格合法的 JSON：{"segments": [...]}。',
  ]
    .filter(Boolean)
    .join('\n');

  const userPayload = {
    episodeNumber,
    episodeTitle,
    ...(initialWorldState ? { previousEpisodeExitWorldState: initialWorldState } : {}),
    showBible: {
      directorStyleName: showBible.directorStyleName,
      visualStyle: showBible.visualStyle,
      aspectRatio: showBible.aspectRatio,
      segmentDurationSec: showBible.segmentDurationSec,
      globalCameraGrammar: showBible.globalCameraGrammar,
      globalLightingMood: showBible.globalLightingMood,
    },
    clusterH3Policy: {
      preferredTaskMode: clusterH3.preferredTaskMode,
      maxReferenceImages: clusterH3.maxReferenceImages,
    },
    allowedCameraTerms: cameraTermOptions,
    allowedLightingTerms: lightingTermOptions,
    availableCharacters: characters.map((c) => c.name),
    availableCharacterCostumes: costumeCatalog,
    availableLocations: locations.map((l) => l.name),
    availableProps: props.map((p) => p.name),
    segments: plan.segments.map((seg) => ({
      segmentId: seg.id,
      segmentIndex: seg.index,
      title: seg.title,
      durationSec: seg.durationSec,
      summary: seg.summary,
      entryState: seg.entryState,
      exitState: seg.exitState,
      transitionHint: seg.transitionHint,
      sourceText: seg.content.slice(0, 700),
    })),
    outputSchema: {
      segments: [
        {
          segmentId: 'string',
          segmentIndex: 'number',
          sceneCutGroupId: 'string (e.g. scene1, scene2)',
          isSceneOpening: 'boolean',
          workflow: "'drama' | 'action'",
          pace: "'slow' | 'standard' | 'tight' | 'fast'",
          shotMode: "'exact'",
          shotCount: 'number 1',
          cameraTerms: 'string[] (1 from allowedCameraTerms)',
          lightingTerms: 'string[] (1-2 from allowedLightingTerms)',
          extraRequirement: 'string',
          taskMode: "'ref2va' | 'keyframe'",
          generateFirstFrame: 'boolean',
          generateLastFrame: 'boolean',
          chainFromPreviousTail: 'boolean',
          focusCharacterNames: 'string[]',
          focusPropNames: 'string[] (optional names from availableProps)',
          characterCostumeStates: 'Record<string, string>',
          focusLocationName: 'string',
          needsLocationPlate: 'boolean',
          timelineTag: "'present' | 'flashback'",
          directorNote: 'string',
        },
      ],
    },
  };

  const raw = await router.requestJson<Record<string, unknown>>(
    'director',
    'stage3_segment',
    `directEpisode:ep${episodeNumber}`,
    systemPrompt,
    JSON.stringify(userPayload, null, 2),
    ['segments'],
  );

  return validateAndNormalizeEpisodeDirection(raw, {
    episodeNumber,
    chapterId,
    plan,
    showBible,
    clusterH3,
    characters,
    locations,
    props,
    entityCardPlan,
    initialWorldState,
    dynamicClipDuration,
    enableJCutOverlap,
  });
};
