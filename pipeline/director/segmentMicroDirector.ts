import { cameraTermOptions, lightingTermOptions } from '../../src/directorPresets';
import type { Character, Location, Pace, ShotMode, VideoSequencePlan, Workflow } from '../../src/types';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import type {
  ClusterH3Config,
  EntityCardPlan,
  EpisodeDirectionPlan,
  SegmentDirectionSpec,
  ShowBiblePlan,
} from '../types';

const CAMERA_SET = new Set(cameraTermOptions);
const LIGHTING_SET = new Set(lightingTermOptions);

const validPace = (v: unknown, fallback: Pace): Pace =>
  v === 'slow' || v === 'standard' || v === 'tight' || v === 'fast' ? v : fallback;

const validWorkflow = (v: unknown, fallback: Workflow): Workflow =>
  v === 'drama' || v === 'action' ? v : fallback;

const validShotMode = (v: unknown): ShotMode => (v === 'exact' ? 'exact' : 'auto');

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
    entityCardPlan?: EntityCardPlan;
  },
): EpisodeDirectionPlan => {
  const { episodeNumber, chapterId, plan, showBible, clusterH3, characters, locations, entityCardPlan } = input;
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

  let prevGroupId = '';
  let prevPrimaryCamera = '';
  let sameCameraStreak = 0;
  let prevLightingTerms: string[] = [];
  let prevTimelineTag: 'present' | 'flashback' = 'present';
  let tailChainStreak = 0;
  const MOTIVATED_LIGHTING_SHIFT_RE = /火|烛|灯|闪|雷|日落|日出|天亮|天黑|熄灭|变暗|金光|发光|光芒|爆发|月光|月色|霓虹|萤火|熄/u;
  const CAMERA_CONTRAST_POOL = ['微距特写', '跟拍镜头', '低角度仰拍', '高角度俯拍', '移动镜头', '推镜头'] as const;
  const HIGH_RISK_REF2VA_CUE_RE = /(?:手机|屏幕|页面|转账|确认|礼品袋|砖头?|散落|积水|打|扇|拦|抓|跪|趴|回到现在|闪回|分钟前)/u;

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

    const rawShotMode = validShotMode(rec.shotMode);
    const rawShotCount =
      rawShotMode === 'exact' && typeof rec.shotCount === 'number' && Number.isFinite(rec.shotCount)
        ? Math.max(1, Math.min(6, Math.round(rec.shotCount)))
        : undefined;

    const segStoryCue = `${seg.title || ''} ${seg.summary || ''} ${seg.content || ''} ${typeof rec.directorNote === 'string' ? rec.directorNote : ''}`;
    const rawTimelineTag = typeof rec.timelineTag === 'string' ? rec.timelineTag.trim().toLowerCase() : '';
    const timelineTag: 'present' | 'flashback' =
      rawTimelineTag === 'flashback' || /(?:闪回|回忆|\d+\s*(?:分钟|小时|天|年)前|flashback)/iu.test(segStoryCue)
        ? 'flashback'
        : 'present';
    const timelineChanged = idx > 0 && timelineTag !== prevTimelineTag;
    prevTimelineTag = timelineTag;

    const preliminaryFocusCount = Array.isArray(rec.focusCharacterNames)
      ? rec.focusCharacterNames.filter((n): n is string => typeof n === 'string' && charNames.has(n)).length
      : 0;
    const requiresPixelLock =
      isSceneOpening
      || timelineChanged
      || preliminaryFocusCount >= 2
      || HIGH_RISK_REF2VA_CUE_RE.test(segStoryCue);

    // Scene opening, timeline switch, multi-actor staging, or close prop/UI interaction uses a fresh 9:16
    // keyframe + 8-step i2va pixel lock so ref2va cannot drift subjects off-frame or hallucinate floating UI.
    // Cap continuous tail-frame chaining at 2 consecutive hops to prevent drift accumulation.
    const canChainTail = !isSceneOpening && !requiresPixelLock && rec.chainFromPreviousTail !== false && tailChainStreak < 2;
    const chainFromPreviousTail = canChainTail;
    tailChainStreak = chainFromPreviousTail ? tailChainStreak + 1 : 0;
    const taskMode: 'ref2va' | 'keyframe' =
      clusterH3.preferredTaskMode === 'keyframe'
        ? 'keyframe'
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

    // Lock every 8s clip (both i2va and ref2va) to a single continuous shot to avoid intra-clip jump-cut distortion.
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

    const focusCharacterNames = Array.isArray(rec.focusCharacterNames)
      ? rec.focusCharacterNames
          .filter((n): n is string => typeof n === 'string' && charNames.has(n))
          .slice(0, Math.max(1, Math.min(3, clusterH3.maxReferenceImages - 1)))
      : [];
    const focusLocationName =
      typeof rec.focusLocationName === 'string' && locNames.has(rec.focusLocationName)
        ? rec.focusLocationName
        : undefined;

    const characterCostumeStates: Record<string, string> = {};
    if (rec.characterCostumeStates && typeof rec.characterCostumeStates === 'object' && !Array.isArray(rec.characterCostumeStates)) {
      for (const [k, v] of Object.entries(rec.characterCostumeStates as Record<string, unknown>)) {
        if (typeof v !== 'string' || !charNames.has(k)) continue;
        const validStates = costumeMapByName.get(k);
        if (!validStates || validStates.has(v)) {
          characterCostumeStates[k] = v;
        }
      }
    }

    const needsLocationPlate =
      isSceneOpening || !chainFromPreviousTail
        ? true
        : typeof rec.needsLocationPlate === 'boolean'
          ? rec.needsLocationPlate
          : false;

    const baseExtraRequirement =
      typeof rec.extraRequirement === 'string' && rec.extraRequirement.trim()
        ? rec.extraRequirement.trim()
        : `${showBible.aspectRatio} 竖屏安全构图，人物面部完整居于中央 70% 上半部，突出情绪与清晰动作因果。`;
    const flashbackTagCue =
      timelineTag === 'flashback' && !/闪回|怀旧|暖调|flashback|warm/iu.test(baseExtraRequirement)
        ? ' 闪回时空标记：柔和怀旧暖琥珀侧逆光与微广角居中构图，与现实冷峻写实段形成清晰视觉区分。'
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
      extraRequirement: `${baseExtraRequirement}${flashbackTagCue}`.trim(),
      taskMode,
      generateFirstFrame,
      generateLastFrame,
      chainFromPreviousTail,
      focusCharacterNames,
      ...(Object.keys(characterCostumeStates).length > 0 ? { characterCostumeStates } : {}),
      focusLocationName,
      needsLocationPlate,
      timelineTag,
      directorNote: typeof rec.directorNote === 'string' ? rec.directorNote.trim() : '',
    };
  });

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
  entityCardPlan?: EntityCardPlan;
}): Promise<EpisodeDirectionPlan> => {
  const { router, episodeNumber, episodeTitle, chapterId, plan, showBible, clusterH3, characters, locations, entityCardPlan } = input;

  const costumeCatalog = (entityCardPlan?.characters || [])
    .filter((c) => c.costumeStates && c.costumeStates.length > 0)
    .map((c) => ({
      name: c.name,
      costumeStates: c.costumeStates!.map((cs) => ({ stateKey: cs.stateKey, label: cs.label, outfit: cs.outfit })),
    }));

  const systemPrompt = [
    '你是资深短剧执行导演，负责逐段操控「莲华提示词导演台」的四项核心控制块（节奏与分镜、画面与规则、导演与视觉、运镜与要求），以及每一段交付给本地 MiniMax H3 的视频参考图策略。',
    '核心调度规则：',
    '1. 场景切分分组（sceneCutGroupId）：同一物理地点且时间连续的相邻分段共用同一个 sceneCutGroupId（如 "scene1"、"scene2"），系统将自动抽取上段视频真实末帧无缝衔接下段；只有真正发生地点/时间硬切时才开新组（isSceneOpening: true），新组首段会由 image2 生成开场首帧，且不同场景组可在集群 GPU 上并行加速！',
    '2. 运镜与光影词表：cameraTerms 只能从给定的 21 个合法词中选 1 个（最多 2 个不冲突词）。同一场景内严禁连续 3 段以上重复使用同一种运镜（避免连片“缓慢推镜”单调，按钩子开场、对峙跟拍、道具/微距特写、反应定机、高低角度俯仰交叉调度）；lightingTerms 只能从给定的 17 个合法词中选 1–2 个，同场景串联段保持同一光影锚点，只有剧本明确触发开关灯/火光/异象时才换光。',
    '3. MiniMax H3 竖屏构图防裁切与 i2va 首帧锁定策略（极其关键，决定画质与不穿帮！）：',
    '   - 严禁把多个角色横向一字排开挤在 9:16 窄框两侧（会像横屏硬裁剪一样切掉半张脸），严禁过肩镜头用巨大肩背挡住前景半屏！所有对话冲突必须优先采用竖屏原生“单人正面/四分之三居中特写正反打”或“前后纵深错位双人中景”（人物面部与双眼始终居于中央 70% 宽度的上半部）。',
    '   - **机位切换与首帧锁定（generateFirstFrame / taskMode）**：只要画面切换新角色特写、正反打反视角、或之前未居中入画的新人物加入对话，不要硬拉同一长镜头横摇，直接设为 `chainFromPreviousTail: false, generateFirstFrame: true, taskMode: "keyframe"`，由 image2 先生成原生 9:16 清晰定机首帧再交给 8 步 `i2va` 像素级锁定第 0 帧演绎！仅当同机位连续动作（且在场角色已在前一帧清晰居中出现）时，才设 `chainFromPreviousTail: true, generateFirstFrame: false`。',
    '   - **needsLocationPlate 规则**：仅在场景开场段（isSceneOpening=true）设为 true；同场景续接特写/对话段设为 false，避免宽空镜把人物强行推回广角裁边。',
    '   - **characterCostumeStates 规则**：若 availableCharacterCostumes 里列出了某角色的多个服装状态 stateKey，必须在本段明确填入该角色当前穿戴的正确 stateKey（如夜戏血衣 vs 日戏睡裙），绝不可跨场选错衣服卡！',
    '4. 竖屏 9:16 防裁切与防穿帮导演规则（强制遵守）：',
    '   - 所有人物面部和双眼必须完整落在画面中央 70% 宽度的上半部安全区，绝不把人物推到极左/极右画框边缘只剩半张脸。',
    '   - 禁止横屏三列摊开构图；对话反打优先采用“轻前景/四分之三正反打分切”（前景遮挡不超过画框边角 15%，绝不用宽肩背挡住说话人半张脸；shotCount 锁定 1 或 2）。单人特写/近景反打优先聚焦 1–2 个在场人物；仅大场面多人对抗段最多放 3 个有卡核心人物，避免无参考图路人乱入。',
    '   - 若某段属于“闪回/几十分钟前/回忆时空”，必须在 timelineTag 标记 "flashback"，并用柔和怀旧暖色调/略广角倾斜机位与现实线形成清晰视听区隔。',
    '   - 严禁“大跨度空墙横摇/绕机”（镜头运动过程中始终保持至少一位主角在画面中），严禁让同一镜头同时出现真人与大镜子中的第二个全身倒影（镜面线索一律拆成窄框壁挂镜特写与人物正面反应特写正反打，不使用落地全身大镜）。',
    '   - 每个 8 秒段只调度 1 个清晰主物理动作（全段 From...to 动作时间节拍严格控制在 2–3 拍以内，禁止拆成 4 拍以上零碎微动作；同步声响直接写在同一动作拍内），人物双脚必须实踩地面，高窗/远景建筑保持在人物后景纵深外；只写正向执行句，不写禁止句。若场内出现有对白或特写戏份的临时配角，尽量将其独立命名且不要与已建档人物共用核心后缀以免主体混淆。对无出场人物的纯空镜（focusCharacterNames 为空），directorNote 与 extraRequirement 只写正面建筑、光线与空气质感，绝不写入任何缺席角色名或否定词以免扩散模型反向幻觉。',
    '只输出严格合法的 JSON：{"segments": [...]}。',
  ].join('\n');

  const userPayload = {
    episodeNumber,
    episodeTitle,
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
          shotCount: 'number 1 or 2',
          cameraTerms: 'string[] (1 from allowedCameraTerms)',
          lightingTerms: 'string[] (1-2 from allowedLightingTerms)',
          extraRequirement: 'string (concise positive vertical center-safe framing & single clear acting beat)',
          taskMode: "'ref2va' | 'keyframe'",
          generateFirstFrame: 'boolean (true on scene opening)',
          generateLastFrame: 'boolean (usually false)',
          chainFromPreviousTail: 'boolean (true for continuing segments inside the same scene)',
          focusCharacterNames: 'string[] (names from availableCharacters, prefer 1-2 on tight shots, max 3 on ensemble beats)',
          characterCostumeStates: 'Record<string, string> (optional map of characterName -> stateKey from availableCharacterCostumes)',
          focusLocationName: 'string (optional name from availableLocations)',
          needsLocationPlate: 'boolean (true on scene opening, false on tight close-up/OTS continuation)',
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
    entityCardPlan,
  });
};
