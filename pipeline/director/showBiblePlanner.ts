import { directorStyleCategories, directorStylePresets, resolveDirectorStylePreset } from '../../src/directorStyles';
import { findVisualStyleDefinition, visualStyleDefinitions } from '../../src/visualStyles';
import type { Character, Location, Pace, Prop, Workflow } from '../../src/types';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import { sanitizeVisualStyleForVideo } from '../runtime/referencePolicy';
import type { EpisodeScript, PipelineConfig, ShowBiblePlan } from '../types';

const validPace = (value: unknown, fallback: Pace): Pace =>
  value === 'slow' || value === 'standard' || value === 'tight' || value === 'fast' ? value : fallback;

const validWorkflow = (value: unknown, fallback: Workflow): Workflow =>
  value === 'drama' || value === 'action' ? value : fallback;

export const validateAndNormalizeShowBible = (
  raw: Record<string, unknown>,
  fallback: {
    showTitle: string;
    aspectRatio: string;
    resolution: string;
    segmentDurationSec: number;
    audioMode: 'stereo' | 'none';
  },
): ShowBiblePlan => {
  const requestedDirectorId = typeof raw.directorStyleId === 'string' ? raw.directorStyleId.trim() : '';
  const requestedDirectorName = typeof raw.directorStyleName === 'string' ? raw.directorStyleName.trim() : '';
  const resolvedDirector =
    resolveDirectorStylePreset(requestedDirectorId || requestedDirectorName)
    || directorStylePresets.find((p) => p.id === 'standard_cinema')
    || directorStylePresets[0];

  const requestedVisual = typeof raw.visualStyle === 'string' ? raw.visualStyle.trim() : '';
  const resolvedVisual =
    findVisualStyleDefinition(requestedVisual)
    || findVisualStyleDefinition(fallback.aspectRatio === '9:16' ? 'short_drama' : 'cinematic_realism')
    || visualStyleDefinitions[0];

  const rawCategory = typeof raw.directorCategory === 'string' ? raw.directorCategory.trim() : '';
  const directorCategory = (directorStyleCategories as readonly string[]).includes(rawCategory)
    ? rawCategory
    : resolvedDirector.category || '全部';

  return {
    version: 1,
    showTitle: (typeof raw.showTitle === 'string' && raw.showTitle.trim()) || fallback.showTitle,
    directorCategory,
    directorStyleId: resolvedDirector.id,
    directorStyleName: resolvedDirector.name,
    directorStyleSummary:
      (typeof raw.directorStyleSummary === 'string' && raw.directorStyleSummary.trim())
      || resolvedDirector.summary,
    visualStyle: resolvedVisual.name,
    styleId: resolvedVisual.stylePresetId,
    defaultWorkflow: validWorkflow(raw.defaultWorkflow, 'drama'),
    defaultPace: validPace(raw.defaultPace, fallback.aspectRatio === '9:16' ? 'tight' : 'standard'),
    aspectRatio: fallback.aspectRatio,
    resolution: fallback.resolution,
    segmentDurationSec: fallback.segmentDurationSec,
    audioMode: fallback.audioMode,
    globalVisualBible: sanitizeVisualStyleForVideo(
      (typeof raw.globalVisualBible === 'string' && raw.globalVisualBible.trim())
      || `${resolvedVisual.promptAnchor}；${resolvedDirector.summary}`,
    ),
    wardrobeAndColorAnchors:
      (typeof raw.wardrobeAndColorAnchors === 'string' && raw.wardrobeAndColorAnchors.trim())
      || '保持全两集人物服饰、发型、主色调与材质高度一致，避免跨镜换装或风格漂移。',
    globalCameraGrammar:
      (typeof raw.globalCameraGrammar === 'string' && raw.globalCameraGrammar.trim())
      || (fallback.aspectRatio === '9:16'
        ? '竖屏 9:16 纵深电影短剧构图：人物面部与视线居中偏上落在中央 70% 安全区，按前中后纵深或正反打切换调度，严禁横屏三列全景、大镜面多人分身反射及越空墙大摇镜。'
        : '16:9 电影感叙事构图：每镜单一清晰主运镜，保证空间轴线连续。'),
    globalLightingMood:
      (typeof raw.globalLightingMood === 'string' && raw.globalLightingMood.trim())
      || resolvedVisual.preset.lighting,
    episodeBridgeNote:
      (typeof raw.episodeBridgeNote === 'string' && raw.episodeBridgeNote.trim())
      || '两集共享同一人物造型、光影调性与空间逻辑，保持连续剧观感。',
    rationale: (typeof raw.rationale === 'string' && raw.rationale.trim()) || '基于剧本题材与竖屏短剧节奏自动定调。',
  };
};

export const planShowBibleWithDirector = async (input: {
  router: TextPoolRouter;
  config: PipelineConfig;
  episodes: EpisodeScript[];
  characters: Character[];
  locations: Location[];
  props: Prop[];
}): Promise<ShowBiblePlan> => {
  const { router, config, episodes, characters, locations, props } = input;
  const showTitle = episodes[0]?.bookTitle || '未命名短剧';

  const directorCatalog = directorStylePresets.map((p) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    summary: p.summary,
  }));
  const visualCatalog = visualStyleDefinitions.map((v) => ({
    id: v.id,
    name: v.name,
    category: v.category,
    anchor: v.promptAnchor,
  }));

  const systemPrompt = [
    '你是资深短剧总导演（Showrunner）与视觉总监，正在操控「莲华视频导演台」的全局导演控制块，为接下来交给 MiniMax H3 本地视频模型生成的两集连贯短剧制定全局制作圣经（ShowBible）。',
    '你必须严格从提供的 directorStylePresets 和 visualStyleDefinitions 词表中选择最匹配剧本题材的风格 ID/名称，不要编造不存在的 ID。',
    `本项目强制画幅为 ${config.generation.aspectRatio}（${config.generation.aspectRatio === '9:16' ? '竖屏短剧，讲究强情绪面部近景、纵深前后景站位、高辨识度服化道与紧凑强钩子节奏' : '横屏叙事'}），单段时长锁定为 ${config.generation.segmentDurationSec} 秒，视频模型为 MiniMax H3（支持多参考图主体锁定与自然动作运镜）。`,
    '画面清晰度与材质硬规则（必须遵守）：除非剧本本身是 2D 动画/绘本风格，否则 globalVisualBible 必须使用纯正向写实词规定“高清实拍电影摄影质感、毛孔与织物纹理锐利清楚、阴影通透、空间景深清晰可辨”，只写正面摄影纹理词，不在句中写出任何否定词或易致糊化的画风/雾气名词。',
    '竖屏 9:16 防裁剪与镜像硬规则（必须遵守）：',
    '- 所有场景和调度必须按“前后纵深（前景肩背 ↔ 中景主角 ↔ 后景光源）”或“正反打分切”设计，严禁把三个地标或人物左右平铺成横屏全景（防止 9:16 硬裁切掉边缘人物半张脸）。',
    '- 涉及镜子窥视时，严禁在同一镜里同时画“前景真人 + 背景大镜子 + 镜中第二个分身”，必须拆成正反打特写或单独镜框特写。',
    '只输出严格合法的 JSON 对象，不要 markdown 代码块以外的多余文字。',
  ].join('\n');

  const userPayload = {
    showTitle,
    aspectRatio: config.generation.aspectRatio,
    segmentDurationSec: config.generation.segmentDurationSec,
    audioMode: config.generation.audioMode,
    episodes: episodes.map((ep) => ({
      episodeNumber: ep.episodeNumber,
      episodeTitle: ep.episodeTitle,
      annotatedDurationSec: ep.annotatedDurationSec,
      summary: ep.summaryText || '',
      excerpt: ep.rawText.slice(0, 2600),
    })),
    entities: {
      characters: characters.map((c) => ({ id: c.id, name: c.name, gender: c.gender, appearance: c.appearance, outfit: c.outfit })),
      locations: locations.map((l) => ({ id: l.id, name: l.name, description: l.description, lighting: l.lighting })),
      props: props.map((p) => ({ id: p.id, name: p.name, appearance: p.appearance })),
    },
    availableDirectorStyleCategories: directorStyleCategories,
    availableDirectorStylePresets: directorCatalog,
    availableVisualStyleDefinitions: visualCatalog,
    requiredOutputSchema: {
      showTitle: 'string',
      directorCategory: 'string (from availableDirectorStyleCategories)',
      directorStyleId: 'string (exact id from availableDirectorStylePresets)',
      directorStyleSummary: 'string (concise Chinese director style execution notes)',
      visualStyle: 'string (exact name or id from availableVisualStyleDefinitions)',
      defaultWorkflow: "'drama' | 'action'",
      defaultPace: "'slow' | 'standard' | 'tight' | 'fast'",
      globalVisualBible: 'string (unified photography, lens, texture, color grading guide for both episodes)',
      wardrobeAndColorAnchors: 'string (character palette contrast & continuity lock across both episodes)',
      globalCameraGrammar: 'string (vertical 9:16 framing, eyeline, OTS and H3-friendly single-move camera principles)',
      globalLightingMood: 'string (lighting consistency guide)',
      episodeBridgeNote: 'string (how episode 1 and episode 2 stay visually and emotionally connected)',
      rationale: 'string',
    },
  };

  const raw = await router.requestJson<Record<string, unknown>>(
    'director',
    'stage1_analyze',
    'planShowBible',
    systemPrompt,
    JSON.stringify(userPayload, null, 2),
    ['directorStyleId', 'visualStyle', 'globalVisualBible'],
  );

  return validateAndNormalizeShowBible(raw, {
    showTitle,
    aspectRatio: config.generation.aspectRatio,
    resolution: config.generation.resolution,
    segmentDurationSec: config.generation.segmentDurationSec,
    audioMode: config.generation.audioMode,
  });
};
