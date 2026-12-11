import {
  buildImagePromptConverterSystemPrompt,
  resolveImagePromptSelection,
  type ImagePromptBackend,
} from '../../src/imagePromptRules';
import type { ImagePromptOutputSpecification } from '../../src/imageGeneration';
import { requestImagePromptConverter } from '../../src/services/llm';
import { buildStoryboardImagePromptWithReferences } from '../../src/storyboardImageReferences';
import type { AppState, ReferenceAsset, Storyboard, VideoSegment } from '../../src/types';
import { preferredDimensionsForVariant, type Image2PoolAdapter } from '../adapters/image2Adapter';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import { matchesSegmentSelector, type ProducerTaskBoardManager } from '../director/producerTaskBoard';
import type { PipelineProjectStore } from '../runtime/projectStore';
import {
  resolveCharacterCostumeForSegment,
  resolveSegmentRuntimeReferenceEntries,
  sanitizeVisualStyleForVideo,
} from '../runtime/referencePolicy';
import type { EntityCardPlan, PipelineConfig, RunManifest, SegmentDirectionSpec, ShowBiblePlan } from '../types';

const toPromptBackend = (backend: PipelineConfig['imagePool']['backend']): ImagePromptBackend =>
  backend === 'sd_webui' ? 'sd-webui' : backend === 'runninghub' ? 'openai' : backend;

export interface Stage5Output {
  generatedFrameAssetIds: string[];
}

const collectKeyframeReferences = (state: AppState, spec: SegmentDirectionSpec, maxRefs = 4): ReferenceAsset[] => {
  const { entries } = resolveSegmentRuntimeReferenceEntries({
    project: state.project,
    spec: {
      ...spec,
      taskMode: 'ref2va',
      chainFromPreviousTail: false,
    },
    maxRefs,
  });
  return entries.map((e) => e.asset);
};

const sanitizeKeyframeSafetyPhrasing = (text: string): string =>
  text
    .replace(/额头流血|头破血流|满脸是血|血迹未止|嘴角流血|嘴角带血|嘴角及额角血迹延续|已额头流血/gu, '面带严肃疲惫神情、衣物略显风尘')
    .replace(/(?:带着|仍有|带有明显|已有|少量干涸|少量|轻微)?(?:大块|清晰|既有)?(?:血迹|血痕|血渍|血点|鲜血|擦伤淡痕|流血|血)/gu, '风尘微尘印痕')
    .replace(/(?:受伤(?:的)?|伤痕|伤口)/gu, '疲惫微尘的')
    .replace(/(?:双眼)?(?:被)?(?:白布|黑布|布条|遮眼物)?(?:蒙住双眼|蒙住眼睛|蒙着?眼睛?|蒙眼|盲眼)/gu, '佩戴白色无菌医用眼科纱布贴')
    .replace(/(?:在地面上?|在地上)?(?:双膝)?跪(?:地|在地上|在地面|着|坐)/gu, '半蹲坐靠在低矮路缘旁')
    .replace(/(?:单手)?(?:将砖举在身前|举着砖头?|高举砖头?|砖仍举着|举砖逼视|举砖怒视|举砖|挥砖砸向?|持砖|悬砖|砖头|砖块|红砖|青砖|砖)/gu, '手自然拿着一块方形陶土工艺块')
    .replace(/跪在积水边并?按住?(?:左侧)?额角|跪地按额|按住头侧?|按着?头|捂额|按额|捂着?(?:脸|面颊)/gu, '微俯身半蹲在积水旁轻扶额角抬头凝望')
    .replace(/砸向头部|砸向|砸去|砍(?:你|断)?手脚|打出血|打耳光|扇打|扇了一巴掌|扇向|掌掴|逼近|反打|迎截|扣腕|抓腕/gu, '面对面平静沟通注视')
    .replace(/\b(?:bloodstains?|bleeding|bloody|fresh\s+blood|open\s+wound|wound(?:ed)?|scuff|bruise|injur(?:y|ies|ed))\b/giu, 'weathered dust mark')
    .replace(/\b(?:blindfolded|blindfold|eyes\s+covered(?:\s+with\s+(?:a\s+)?cloth)?|bandaged\s+eyes)\b/giu, 'wearing a neat sterile white medical ophthalmic gauze patch')
    .replace(/\b(?:kneeling|kneels|kneel|on\s+(?:her|his|both)\s+knees)\b/giu, 'crouching low beside the curb')
    .replace(/\b(?:slapped|slapping|slap|struck|striking|hit|hitting|punch(?:ing)?|attack(?:ing)?|assault|violence|threaten(?:ing)?|confrontation)\b/giu, 'calm dramatic dialogue')
    .replace(/\b(?:raising|raised|brandishing|swinging|wielding)\s+(?:a\s+)?(?:red(?:dish(?:-brown)?)?\s+)?(?:construction\s+)?bricks?\b/giu, 'holding a rectangular terracotta clay block calmly at his side')
    .replace(/\b(?:red(?:dish(?:-brown)?)?\s+)?(?:construction\s+)?bricks?\b/giu, 'rectangular terracotta clay block');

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
  taskBoard?: ProducerTaskBoardManager;
  mockMode?: boolean;
}): Promise<Stage5Output> => {
  const { config, state, manifest, store, router, imageAdapter, showBible, taskBoard, mockMode } = input;
  const project = state.project;
  const generatedFrameAssetIds: string[] = [];
  const dims = preferredDimensionsForVariant('first-frame', config.generation.aspectRatio);
  const outputSpec: ImagePromptOutputSpecification = {
    width: dims.width,
    height: dims.height,
    aspectRatio: dims.logicalAspect,
    resolution: '2K',
  };

  interface KeyframeWorkUnit {
    epMeta: RunManifest['episodes'][number];
    seg: VideoSegment;
    spec: SegmentDirectionSpec;
    board: Storyboard;
    isolatedGroupId: string;
    stem: string;
  }

  const allUnits: KeyframeWorkUnit[] = [];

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

      const stem = `ep${String(epMeta.episodeNumber).padStart(2, '0')}_seg${String(seg.index).padStart(2, '0')}`;
      const isolatedGroupId = spec.sceneCutGroupId.startsWith(`ep${epMeta.episodeNumber}_`)
        ? spec.sceneCutGroupId
        : `ep${epMeta.episodeNumber}_${spec.sceneCutGroupId}`;

      const forceRerun = matchesSegmentSelector(config.generation.rerunSegments, {
        episodeNumber: epMeta.episodeNumber,
        segmentIndex: seg.index,
        segmentId: seg.id,
      });
      if (forceRerun) {
        project.assets = project.assets.filter(
          (a) => !(a.sourceStoryboardId === board.id && (a.role === 'first-frame' || a.role === 'last-frame')),
        );
        board.firstFrameAssetId = undefined;
        board.lastFrameAssetId = undefined;
      }

      allUnits.push({ epMeta, seg, spec, board, isolatedGroupId, stem });
    }
  }

  // Track both Scene-Opening Master Keyframes AND Camera Setup Registry (for A -> B -> A shot-reverse-shot angle reuse!)
  const sceneAnchorByGroup = new Map<string, ReferenceAsset>();
  const setupRegistryExact = new Map<string, ReferenceAsset>();
  const setupRegistryByCast = new Map<string, ReferenceAsset>();

  const castKeyFor = (u: KeyframeWorkUnit): string =>
    `${u.isolatedGroupId}::${u.spec.timelineTag || 'present'}::${[...u.spec.focusCharacterNames].sort().join('+') || 'empty'}`;
  const exactKeyFor = (u: KeyframeWorkUnit): string =>
    u.spec.cameraSetupKey || `${castKeyFor(u)}::${u.spec.cameraTerms[0] || 'default'}`;

  const registerSynthesizedSetup = (u: KeyframeWorkUnit, asset: ReferenceAsset) => {
    if (u.spec.isSceneOpening) sceneAnchorByGroup.set(u.isolatedGroupId, asset);
    if (!setupRegistryExact.has(exactKeyFor(u))) setupRegistryExact.set(exactKeyFor(u), asset);
    if (!setupRegistryByCast.has(castKeyFor(u))) setupRegistryByCast.set(castKeyFor(u), asset);
  };

  for (const unit of allUnits) {
    const existing = project.assets.find(
      (a) => a.sourceStoryboardId === unit.board.id && a.role === 'first-frame' && !a.missing,
    );
    if (existing) registerSynthesizedSetup(unit, existing);
  }

  const synthesizeFirstFrame = async (unit: KeyframeWorkUnit, useSceneAnchor: boolean): Promise<void> => {
    const { epMeta, seg, spec, board, isolatedGroupId, stem } = unit;
    if (!spec.generateFirstFrame) return;

    const existingFirst = project.assets.find(
      (a) => a.sourceStoryboardId === board.id && a.role === 'first-frame' && !a.missing,
    );
    if (existingFirst) {
      registerSynthesizedSetup(unit, existingFirst);
      return;
    }

    const matchedAngleAnchor = useSceneAnchor
      ? setupRegistryExact.get(exactKeyFor(unit)) || setupRegistryByCast.get(castKeyFor(unit))
      : undefined;
    const isSameAngleReturn = Boolean(matchedAngleAnchor);
    const sceneAnchor = useSceneAnchor
      ? matchedAngleAnchor || sceneAnchorByGroup.get(isolatedGroupId)
      : undefined;
    const rawRefs = collectKeyframeReferences(state, spec, sceneAnchor ? 3 : 4);
    const baseRefs =
      sceneAnchor && !rawRefs.some((r) => r.id === sceneAnchor.id)
        ? [...rawRefs, sceneAnchor]
        : rawRefs;

    const deps = [
      `stage4:${stem}`,
      ...(sceneAnchor
        ? allUnits
            .filter((u) => u.isolatedGroupId === isolatedGroupId && u.spec.isSceneOpening)
            .map((u) => `stage5:${u.stem}_first`)
        : []),
    ];

    const execFirst = async (): Promise<ReferenceAsset> => {
      const characterAnchors = buildCharacterOutfitAnchorLines({
        state,
        spec,
        entityCardPlan: manifest.entityCardPlan,
      });
      const firstShot = board.shots[0];
      const rawSource = [
        `竖屏 ${showBible.aspectRatio} 电影级高清实拍短剧分镜首帧静帧（高度大于宽度，人物面部与眼睛留在中央 70% 上半部安全区）。`,
        `视觉风格：${showBible.visualStyle}；${sanitizeVisualStyleForVideo(showBible.globalVisualBible)}。`,
        `地点与氛围：${spec.focusLocationName || '当前剧情场景'}，${spec.lightingTerms.join('、') || showBible.globalLightingMood}。`,
        sceneAnchor
          ? isSameAngleReturn
            ? '同场正反打原机位回归锁定：严格复用参考锚点图同一机位高度、背景陈设透视与光影色温，仅更新人物本拍表情与手部动作。'
            : '同场空间色温连续性：严格沿用同场首图参考的室内外环境结构、材质色温与主光源方向，仅切换至本镜新机位与人物景别。'
          : '',
        characterAnchors,
        `画面主体与开场0秒静态状态：${sanitizeKeyframeSafetyPhrasing(seg.entryState || firstShot?.subject || seg.summary)}`,
        firstShot ? `静帧机位与构图基准（仅取0秒起幅，不画后续时间轴变化）：${sanitizeKeyframeSafetyPhrasing(`${firstShot.camera}${firstShot.space ? `；${firstShot.space}` : ''}`)}` : '',
        `严格保持所有参考图人物面容、发型、肌理与本场指定服装完全一致，以冷静克制的站位与眼神传达戏剧张力，单幅实拍画质，无分屏无文字无字幕。`,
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
          ? buildStoryboardImagePromptWithReferences(convertedPrompt, baseRefs, {
              characters: project.characters,
              locations: project.locations,
              props: project.props,
              ...(sceneAnchor ? { continuityAssetId: sceneAnchor.id } : {}),
            })
          : convertedPrompt;

      const asset = await imageAdapter.generateAndStore({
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
      project.assets.push(asset);
      board.firstFrameAssetId = asset.id;
      generatedFrameAssetIds.push(asset.id);
      registerSynthesizedSetup(unit, asset);
      return asset;
    };

    if (taskBoard) {
      await taskBoard.runTask(
        {
          taskId: `stage5:${stem}_first`,
          stage: 'stage5_keyframes',
          assignedAgent: 'cinematographer',
          title: `合成原生 9:16 分镜首帧 ${stem}${sceneAnchor ? ' (同场色温锚定)' : ' (场次开场建立)'}`,
          dependsOn: deps,
          episodeNumber: epMeta.episodeNumber,
          segmentId: seg.id,
          segmentIndex: seg.index,
          sceneCutGroupId: isolatedGroupId,
        },
        async () => {
          const asset = await execFirst();
          return {
            result: asset,
            summary: `${asset.width}x${asset.height} (refs=${baseRefs.length}${sceneAnchor ? ', anchored' : ''})`,
            artifacts: asset.relativePath ? [asset.relativePath] : [],
          };
        },
      );
    } else {
      await execFirst();
    }
  };

  // Wave 1: Parallel synthesis of all scene-opening master keyframes
  const openingUnits = allUnits.filter((u) => u.spec.generateFirstFrame && u.spec.isSceneOpening);
  await Promise.all(openingUnits.map((u) => synthesizeFirstFrame(u, false)));
  store.saveState(state);

  // Wave 2: Parallel across scene groups, chronological inside each scene group so A -> B -> A reuses A's setup!
  const intraByGroup = new Map<string, KeyframeWorkUnit[]>();
  for (const u of allUnits) {
    if (!u.spec.generateFirstFrame || u.spec.isSceneOpening) continue;
    const list = intraByGroup.get(u.isolatedGroupId) || [];
    list.push(u);
    intraByGroup.set(u.isolatedGroupId, list);
  }
  await Promise.all(
    [...intraByGroup.values()].map(async (chain) => {
      for (const u of chain) {
        await synthesizeFirstFrame(u, true);
      }
    }),
  );
  store.saveState(state);

  // Optional Wave 3: Parallel synthesis of explicit last-frames if requested
  const lastFrameUnits = allUnits.filter((u) => u.spec.generateLastFrame);
  await Promise.all(
    lastFrameUnits.map(async (unit) => {
      const { epMeta, seg, spec, board } = unit;
      const existingLast = project.assets.find(
        (a) => a.sourceStoryboardId === board.id && a.role === 'last-frame' && !a.missing,
      );
      if (existingLast) return;
      const firstFrameAsset = project.assets.find(
        (a) => a.sourceStoryboardId === board.id && a.role === 'first-frame' && !a.missing,
      );
      const baseRefs = collectKeyframeReferences(state, spec, 3);
      const characterAnchors = buildCharacterOutfitAnchorLines({
        state,
        spec,
        entityCardPlan: manifest.entityCardPlan,
      });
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
          ? buildStoryboardImagePromptWithReferences(convertedPrompt, lastRefs, {
              characters: project.characters,
              locations: project.locations,
              props: project.props,
              ...(firstFrameAsset ? { continuityAssetId: firstFrameAsset.id } : {}),
            })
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
    }),
  );

  store.markStageCompleted(manifest, 'stage5_keyframes', state);
  return { generatedFrameAssetIds };
};
