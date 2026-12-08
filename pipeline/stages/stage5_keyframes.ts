import {
  buildImagePromptConverterSystemPrompt,
  resolveImagePromptSelection,
  type ImagePromptBackend,
} from '../../src/imagePromptRules';
import type { ImagePromptOutputSpecification } from '../../src/imageGeneration';

const toPromptBackend = (backend: PipelineConfig['imagePool']['backend']): ImagePromptBackend =>
  backend === 'sd_webui' ? 'sd-webui' : backend === 'runninghub' ? 'openai' : backend;
import { requestImagePromptConverter } from '../../src/services/llm';
import { buildStoryboardImagePromptWithReferences } from '../../src/storyboardImageReferences';
import type { AppState, ReferenceAsset } from '../../src/types';
import { preferredDimensionsForVariant, type Image2PoolAdapter } from '../adapters/image2Adapter';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import type { PipelineProjectStore } from '../runtime/projectStore';
import {
  resolveCharacterCostumeForSegment,
  resolveSegmentRuntimeReferenceEntries,
  sanitizeVisualStyleForVideo,
} from '../runtime/referencePolicy';
import type { EntityCardPlan, PipelineConfig, RunManifest, SegmentDirectionSpec, ShowBiblePlan } from '../types';

export interface Stage5Output {
  generatedFrameAssetIds: string[];
}

const collectKeyframeReferences = (state: AppState, spec: SegmentDirectionSpec): ReferenceAsset[] => {
  const { entries } = resolveSegmentRuntimeReferenceEntries({
    project: state.project,
    // Always include cast cards & location plate when synthesizing opening keyframes
    // even when the downstream Stage 6 taskMode is i2va ('keyframe').
    spec: {
      ...spec,
      taskMode: 'ref2va',
      chainFromPreviousTail: false,
    },
    maxRefs: 4,
  });
  return entries.map((e) => e.asset);
};

const sanitizeKeyframeSafetyPhrasing = (text: string): string =>
  text
    .replace(/额头流血|头破血流|满脸是血|血迹未止|嘴角流血|嘴角带血|嘴角及额角血迹延续|已额头流血|脸侧血妆/gu, '面带严肃疲惫神情')
    .replace(/(?:带着|仍有|带有明显|已有|少量干涸|少量|轻微)?(?:大块|清晰|既有)?(?:血迹|血痕|血渍|血点|鲜血|擦伤淡痕|流血|血妆|血)/gu, '疲惫神情')
    .replace(/(?:受伤(?:的)?|伤痕|伤口)/gu, '略显疲惫的')
    .replace(/(?:双眼)?(?:被)?(?:白布|黑布|布条|遮眼物)?(?:蒙住双眼|蒙住眼睛|蒙着?眼睛?|蒙眼|盲眼)/gu, '佩戴白色无菌医用眼科纱布贴')
    .replace(/(?:在地面上?|在地上)?(?:双膝)?跪(?:地|在地上|在地面|着|坐)/gu, '半蹲坐靠在低矮路缘旁')
    .replace(/(?:单手)?(?:将砖举在身前|举着砖头?|高举砖头?|砖仍举着|举砖逼视|举砖怒视|举砖|挥砖砸向?|持砖|悬砖|砖头|砖块|红砖|青砖|砖)/gu, '单手平静拿着一块素面平整无任何图案的暗红褐色矩形陶土方材')
    .replace(/跪在积水边并?按住?(?:左侧)?额角|跪地按额|按住头侧?|按着?头|捂额|按额|捂着?(?:脸|面颊)/gu, '微俯身半蹲在积水旁轻扶额角抬头凝望')
    .replace(/砸向头部|砸向|砸去|砍(?:你|断)?手脚|打出血|打耳光|扇打|扇了一巴掌|扇向|掌掴|逼近|反打|迎截|扣腕|抓腕|对峙/gu, '面对面平静沟通注视')
    .replace(/\b(?:bloodstains?|bleeding|bloody|fresh\s+blood|open\s+wound|wound(?:ed)?|scuff|scratches?|bruises?|injur(?:y|ies|ed)|smudge)\b/giu, 'tired expression')
    .replace(/\b(?:blindfolded|blindfold|eyes\s+covered(?:\s+with\s+(?:a\s+)?cloth)?|bandaged\s+eyes)\b/giu, 'wearing a neat sterile white medical ophthalmic gauze patch')
    .replace(/\b(?:kneeling|kneels|kneel|on\s+(?:her|his|both)\s+knees)\b/giu, 'crouching low beside the curb')
    .replace(/\b(?:slapped|slapping|slap|struck|striking|hit|hitting|punch(?:ing)?|attack(?:ing)?|assault|violence|threaten(?:ing)?|confrontation|confronting|aggressive|hostile|defensively)\b/giu, 'calm dramatic dialogue')
    .replace(/\b(?:raising|raised|brandishing|swinging|wielding)\s+(?:a\s+)?(?:red(?:dish(?:-brown)?)?\s+)?(?:construction\s+|clay\s+)?bricks?(?:\s+prop)?\b/giu, 'calmly holding a plain flat smooth dark-reddish rectangular clay block with zero patterns')
    .replace(/\b(?:red(?:dish(?:-brown)?)?\s+)?(?:construction\s+|clay\s+)?bricks?(?:\s+prop)?\b/giu, 'plain flat smooth dark-reddish rectangular clay block with zero patterns');

const buildCharacterOutfitAnchorLines = (input: {
  state: AppState;
  spec: SegmentDirectionSpec;
  entityCardPlan?: EntityCardPlan;
}): string => {
  const { state, spec, entityCardPlan } = input;
  const project = state.project;
  const lines: string[] = [];
  for (const name of spec.focusCharacterNames) {
    const ch = project.characters.find((c) => c.name === name);
    if (!ch) continue;
    const active = resolveCharacterCostumeForSegment({
      project,
      character: ch,
      spec,
      entityCardPlan,
    });
    lines.push(
      `出镜角色「${ch.name}」强制外观与衣着锁定（即使在本帧处于背身/前景肩背也要严格遵守）：外貌=${sanitizeKeyframeSafetyPhrasing(ch.appearance)}；当前衣着=${sanitizeKeyframeSafetyPhrasing(active.outfit)}。`,
    );
  }
  return lines.join('\n');
};

export const runStage5Keyframes = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  router: TextPoolRouter;
  imageAdapter: Image2PoolAdapter;
  showBible: ShowBiblePlan;
  mockMode?: boolean;
}): Promise<Stage5Output> => {
  const { config, state, manifest, store, router, imageAdapter, showBible, mockMode } = input;
  const project = state.project;
  const generatedFrameAssetIds: string[] = [];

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
      if (!spec) continue;
      const board = seg.storyboardId ? project.storyboards.find((b) => b.id === seg.storyboardId) : undefined;
      if (!board) continue;

      const baseRefs = collectKeyframeReferences(state, spec);
      const dims = preferredDimensionsForVariant('first-frame', config.generation.aspectRatio);
      const outputSpec: ImagePromptOutputSpecification = {
        width: dims.width,
        height: dims.height,
        aspectRatio: dims.logicalAspect,
        resolution: '2K',
      };
      const characterAnchors = buildCharacterOutfitAnchorLines({
        state,
        spec,
        entityCardPlan: manifest.entityCardPlan,
      });

      let firstFrameAsset = project.assets.find(
        (a) => a.sourceStoryboardId === board.id && a.role === 'first-frame' && !a.missing,
      );

      if (spec.generateFirstFrame && !firstFrameAsset) {
        const firstShot = board.shots[0];
        const rawSource = [
          `竖屏 ${showBible.aspectRatio} 电影级高清实拍短剧分镜首帧静帧（高度大于宽度，人物面部与眼睛留在中央 70% 上半部安全区）。`,
          `视觉风格：${showBible.visualStyle}；${sanitizeVisualStyleForVideo(showBible.globalVisualBible)}。`,
          `地点与氛围：${spec.focusLocationName || '当前剧情场景'}，${spec.lightingTerms.join('、') || showBible.globalLightingMood}。`,
          characterAnchors,
          `画面主体与开场0秒静态状态：${sanitizeKeyframeSafetyPhrasing(seg.entryState || firstShot?.subject || seg.summary)}`,
          firstShot ? `静帧机位与构图基准（仅取0秒起幅，不画后续时间轴变化）：${sanitizeKeyframeSafetyPhrasing(`${firstShot.camera}${firstShot.space ? `；${firstShot.space}` : ''}`)}` : '',
          `严格保持所有参考图人物面容、发型、肌理与本场指定服装完全一致，以冷静克制的站位与眼神传达戏剧张力（避免血腥伤口特写与高举凶器击打动作），单幅实拍画质，无分屏无文字无字幕。`,
        ]
          .filter(Boolean)
          .join('\n');

        let convertedPrompt = rawSource;
        if (!mockMode) {
          const selection = resolveImagePromptSelection({
            backend: toPromptBackend(config.imagePool.backend),
            model: config.imagePool.model,
            assetKind: 'storyboard',
            imageVariant: 'first-frame',
          });
          const rules = buildImagePromptConverterSystemPrompt(selection, '', 'first-frame', outputSpec)
            + '\n【静帧安全规范】输出静帧英文提示词时，严禁出现 blood/wound/injury/blindfold/blindfolded/kneel/kneeling/slap/strike/weapon/brick 等敏感词；眼部护理统一写成 neat sterile white medical ophthalmic gauze patch，人物低姿统一写成 crouching or seated beside the curb，道具写成 rectangular terracotta block held calmly at side，保持合家欢戏剧眼神张力。';
          convertedPrompt = await requestImagePromptConverter(
            router.configFor('worker'),
            'storyboard',
            rawSource,
            selection.ruleSet.format,
            rules,
            '',
            'first-frame',
          );
        }
        convertedPrompt = sanitizeKeyframeSafetyPhrasing(sanitizeVisualStyleForVideo(convertedPrompt));

        const promptWithRefs =
          baseRefs.length > 0
            ? buildStoryboardImagePromptWithReferences(convertedPrompt, baseRefs, project)
            : convertedPrompt;

        firstFrameAsset = await imageAdapter.generateAndStore({
          stage: 'stage5_keyframes',
          label: `firstFrame:ep${epMeta.episodeNumber}:seg${seg.index}`,
          name: `ep${epMeta.episodeNumber}_seg${seg.index}_first`,
          prompt: promptWithRefs,
          assetType: 'first-frame',
          assetRole: 'first-frame',
          referenceRole: 'first-frame',
          variant: 'first-frame',
          aspectRatio: config.generation.aspectRatio,
          chapterId: epMeta.chapterId,
          storyboardId: board.id,
          referenceAssets: baseRefs,
        });
        project.assets.push(firstFrameAsset);
        board.firstFrameAssetId = firstFrameAsset.id;
        generatedFrameAssetIds.push(firstFrameAsset.id);
        store.saveState(state);
      }

      const existingLast = project.assets.find(
        (a) => a.sourceStoryboardId === board.id && a.role === 'last-frame' && !a.missing,
      );
      if (spec.generateLastFrame && !existingLast) {
        const lastShot = board.shots[board.shots.length - 1];
        const rawSource = [
          `竖屏 ${showBible.aspectRatio} 电影级高清实拍短剧分镜尾帧静帧。`,
          `视觉风格：${showBible.visualStyle}；${sanitizeVisualStyleForVideo(showBible.globalVisualBible)}。`,
          characterAnchors,
          `本段结束时刻状态：${seg.exitState || lastShot?.action || seg.summary}`,
          `首帧参考提供同一场面光影与人物连续性，本尾帧呈现该段结束时的最终站位、表情与构图，单幅无分屏无文字无字幕。`,
        ].join('\n');

        let convertedPrompt = rawSource;
        if (!mockMode) {
          const selection = resolveImagePromptSelection({
            backend: toPromptBackend(config.imagePool.backend),
            model: config.imagePool.model,
            assetKind: 'storyboard',
            imageVariant: 'last-frame',
          });
          const rules = buildImagePromptConverterSystemPrompt(selection, '', 'last-frame', outputSpec);
          convertedPrompt = await requestImagePromptConverter(
            router.configFor('worker'),
            'storyboard',
            rawSource,
            selection.ruleSet.format,
            rules,
            '',
            'last-frame',
          );
        }
        convertedPrompt = sanitizeVisualStyleForVideo(convertedPrompt);

        const lastRefs = firstFrameAsset ? [firstFrameAsset, ...baseRefs].slice(0, 4) : baseRefs;
        const promptWithRefs =
          lastRefs.length > 0
            ? buildStoryboardImagePromptWithReferences(convertedPrompt, lastRefs, project)
            : convertedPrompt;

        const lastFrameAsset = await imageAdapter.generateAndStore({
          stage: 'stage5_keyframes',
          label: `lastFrame:ep${epMeta.episodeNumber}:seg${seg.index}`,
          name: `ep${epMeta.episodeNumber}_seg${seg.index}_last`,
          prompt: promptWithRefs,
          assetType: 'last-frame',
          assetRole: 'last-frame',
          referenceRole: 'last-frame',
          variant: 'last-frame',
          aspectRatio: config.generation.aspectRatio,
          chapterId: epMeta.chapterId,
          storyboardId: board.id,
          referenceAssets: lastRefs,
        });
        project.assets.push(lastFrameAsset);
        board.lastFrameAssetId = lastFrameAsset.id;
        generatedFrameAssetIds.push(lastFrameAsset.id);
        store.saveState(state);
      }
    }
  }

  store.markStageCompleted(manifest, 'stage5_keyframes', state);
  return { generatedFrameAssetIds };
};
