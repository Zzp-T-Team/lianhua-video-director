import fs from 'node:fs';
import path from 'node:path';
import { markDossierAiFields } from '../../src/characterDossierPolicy';
import { readGeneratedImageDimensions } from '../../src/imageDimensions';
import type { ImagePromptOutputSpecification } from '../../src/imageGeneration';
import { buildImagePrompt } from '../../src/promptEngine';
import {
  buildImagePromptConverterSystemPrompt,
  resolveImagePromptSelection,
  type ImagePromptBackend,
} from '../../src/imagePromptRules';
import { requestImagePromptConverter } from '../../src/services/llm';
import { createId } from '../../src/storage';
import type { AppState, Character, ImageVariant, Location, Prop, ReferenceAsset } from '../../src/types';
import { preferredDimensionsForVariant, type Image2PoolAdapter } from '../adapters/image2Adapter';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import {
  attachCharacterVoiceAsset,
  discoverPrecastFiles,
  ingestOrSynthesizeCharacterVoice,
  selectDistinctTtsVoiceForCharacter,
} from '../adapters/voiceCastingAdapter';
import { designEntityCardsWithDirector } from '../director/entityCardDesigner';
import type { ProducerTaskBoardManager } from '../director/producerTaskBoard';
import type { NodeLinuxVideoDesktopHandle } from '../runtime/nodeVideoDesktop';
import type { PipelineProjectStore } from '../runtime/projectStore';
import { sanitizeVisualStyleForVideo } from '../runtime/referencePolicy';
import type { EntityCardPlan, PipelineConfig, RunManifest, ShowBiblePlan } from '../types';

const toPromptBackend = (backend: PipelineConfig['imagePool']['backend']): ImagePromptBackend =>
  backend === 'sd_webui' ? 'sd-webui' : backend === 'runninghub' ? 'openai' : backend;

export interface Stage2Output {
  entityCardPlan: EntityCardPlan;
  generatedAssets: ReferenceAsset[];
}

const cleanStyle = (showBible: ShowBiblePlan): string =>
  sanitizeVisualStyleForVideo(`${showBible.visualStyle}（${showBible.globalVisualBible}）`);

const sanitizeCardPromptText = (text: string): string =>
  text
    .replace(/眼部(?:始终)?由?[^，。；\n]*?(?:布罩|眼罩)[^，。；\n]*/gu, '眼部佩戴干净的白色医用眼科纱布贴')
    .replace(/(?:米白双层棉布|棉布|布制)?眼罩[^。；\n]*?打结/gu, '白色无菌医用眼科护眼纱布贴')
    .replace(/扁布带绕至后脑[^，。；\n]*/gu, '医用无纺布贴边固定')
    .replace(/蒙(?:着)?眼|布罩/gu, '佩戴白色医用眼科纱布贴');

const characterToPromptFields = (c: Character, showBible: ShowBiblePlan, outfitOverride?: string): Record<string, string> => ({
  name: c.name,
  gender: c.gender,
  apparentAge: c.apparentAge,
  height: c.height || '',
  race: c.race || '人类',
  appearance: sanitizeCardPromptText(c.appearance),
  outfit: sanitizeCardPromptText(outfitOverride || c.outfit),
  signatureProps: sanitizeCardPromptText(c.signatureProps),
  personality: c.personality,
  motionHabits: c.motionHabits,
  anchor: sanitizeCardPromptText(c.anchor),
  negativeContinuity: '',
  visualStyle: cleanStyle(showBible),
  style: cleanStyle(showBible),
});

const locationToPromptFields = (l: Location, showBible: ShowBiblePlan): Record<string, string> => ({
  name: l.name,
  description: l.description,
  timeWeather: l.timeWeather,
  lighting: l.lighting || showBible.globalLightingMood,
  palette: l.palette,
  fixedProps: l.fixedProps,
  anchor: l.anchor,
  visualStyle: cleanStyle(showBible),
  style: cleanStyle(showBible),
});

const propToPromptFields = (p: Prop, showBible: ShowBiblePlan): Record<string, string> => ({
  name: p.name,
  category: p.category,
  material: p.material,
  appearance: p.appearance,
  effect: p.effect,
  stateRules: p.stateRules,
  visualStyle: cleanStyle(showBible),
  style: cleanStyle(showBible),
});

const outputSpecForVariant = (variant: ImageVariant, aspectRatio: string): ImagePromptOutputSpecification => {
  const dims = preferredDimensionsForVariant(variant, aspectRatio);
  return {
    width: dims.width,
    height: dims.height,
    aspectRatio: dims.logicalAspect,
    resolution: '2K',
  };
};

const enforceVerticalPromptPrefix = (
  prompt: string,
  aspectRatio: string,
  kind: 'character' | 'character-sheet' | 'location' | 'prop',
  variant: ImageVariant,
  faceLockedFromReference = false,
): string => {
  const faceLockCue = faceLockedFromReference
    ? '【换装不换脸强制锁定】严格继承参考图1同一演员的五官骨相、脸型、肤色、年龄感与发型发缝，仅将服装更换为以下本场造型：'
    : '';
  if (aspectRatio !== '9:16' || variant === 'five-view' || variant === 'turnaround' || variant === 'three-view') {
    return `${faceLockCue}${prompt}`;
  }
  if (kind === 'location') {
    return `竖屏9:16垂直纵深构图（高度明显大于宽度，按前景、中景、远景沿竖向纵深排布，严禁16:9横屏全景）：${prompt}`;
  }
  if (kind === 'character' && (variant === 'full-body' || variant === 'half-body')) {
    return `竖屏9:16高清单人摄影定妆照（居中完整全身直立构图，面部五官与服饰纹理锐利清楚，无多格分屏）：${faceLockCue}${prompt}`;
  }
  return `${faceLockCue}${prompt}`;
};

const convertEntityImagePrompt = async (input: {
  router: TextPoolRouter;
  config: PipelineConfig;
  kind: 'character' | 'character-sheet' | 'location' | 'prop';
  sourcePrompt: string;
  variant: ImageVariant;
  faceLockedFromReference?: boolean;
  mockMode?: boolean;
}): Promise<string> => {
  const aspectRatio = input.config.generation.aspectRatio;
  if (input.mockMode) {
    return enforceVerticalPromptPrefix(
      input.sourcePrompt,
      aspectRatio,
      input.kind,
      input.variant,
      input.faceLockedFromReference,
    );
  }
  const outputSpec = outputSpecForVariant(input.variant, aspectRatio);
  const selection = resolveImagePromptSelection({
    backend: toPromptBackend(input.config.imagePool.backend),
    model: input.config.imagePool.model,
    assetKind: input.kind,
    imageVariant: input.variant,
  });
  let rules = buildImagePromptConverterSystemPrompt(selection, '', input.variant, outputSpec);
  if (aspectRatio === '9:16' && input.kind === 'location') {
    rules += '\n【强制9:16竖屏空间构图】本画面用于 9:16 竖屏短剧背景资产！必须用“竖屏9:16、纵深透视（前景地面→中景家具→远景建筑光源）”改写机位与构图，禁止输出“横幅/广角左右摊开”构图，确保返回高度大于宽度的竖屏图像。';
  }
  const converted = await requestImagePromptConverter(
    input.router.configFor('worker'),
    input.kind,
    input.sourcePrompt,
    selection.ruleSet.format,
    rules,
    '',
    input.variant,
  );
  const cleaned = sanitizeVisualStyleForVideo(sanitizeCardPromptText(converted.trim() || input.sourcePrompt));
  return enforceVerticalPromptPrefix(cleaned, aspectRatio, input.kind, input.variant, input.faceLockedFromReference);
};

const ingestPrecastImageFile = (input: {
  filePath: string;
  name: string;
  entityId: string;
  entityKind: 'character' | 'location';
  variant: ImageVariant;
  desktopHandle: NodeLinuxVideoDesktopHandle;
}): ReferenceAsset => {
  const bytes = fs.readFileSync(input.filePath);
  const ext = path.extname(input.filePath).toLowerCase();
  const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  const stored = input.desktopHandle.storeBufferAsManagedImage({
    bytes,
    mimeType,
    fileName: `${input.name}-${input.variant}${ext || '.png'}`,
    folder: 'image',
  });
  const dims = readGeneratedImageDimensions(`data:${mimeType};base64,${bytes.toString('base64')}`);
  const now = Date.now();
  return {
    id: createId(`precast_${input.entityKind}`),
    name: input.name,
    type: input.entityKind === 'character' ? 'character' : 'location',
    role: input.entityKind === 'character' ? 'character' : 'scene',
    referenceRole: input.entityKind === 'character' ? 'character' : 'scene',
    source: 'upload',
    mediaType: 'image',
    mimeType,
    relativePath: stored.relativePath,
    fileName: stored.fileName,
    checksum: stored.checksum,
    sizeBytes: stored.sizeBytes,
    url: stored.url,
    width: dims?.width || 1024,
    height: dims?.height || 1824,
    imageVariant: input.variant,
    sourceEntityId: input.entityId,
    sourceEntityKind: input.entityKind,
    referenceEntityBinding: { kind: input.entityKind, entityId: input.entityId },
    tags: ['precast-asset', input.variant],
    createdAt: now,
    updatedAt: now,
  };
};

export const runStage2Assets = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  router: TextPoolRouter;
  imageAdapter: Image2PoolAdapter;
  desktopHandle?: NodeLinuxVideoDesktopHandle;
  showBible: ShowBiblePlan;
  taskBoard?: ProducerTaskBoardManager;
  mockMode?: boolean;
}): Promise<Stage2Output> => {
  const { config, state, manifest, store, router, imageAdapter, desktopHandle, showBible, taskBoard, mockMode } = input;
  const project = state.project;

  // 1. Art Director enriches dossiers and chooses exact card variants & costumeStates
  const entityCardPlan = await designEntityCardsWithDirector({
    router,
    showBible,
    characters: project.characters,
    locations: project.locations,
    props: project.props,
    scenes: project.scenes,
  });

  // 2. Apply patches to project entities and lock fields
  for (const patch of entityCardPlan.characters) {
    const idx = project.characters.findIndex((c) => c.id === patch.characterId);
    if (idx < 0) continue;
    const prev = project.characters[idx];
    const updatedFields: Partial<Character> = {
      ...(patch.gender ? { gender: patch.gender } : {}),
      ...(patch.apparentAge ? { apparentAge: patch.apparentAge } : {}),
      ...(patch.height ? { height: patch.height } : {}),
      ...(patch.race ? { race: patch.race } : {}),
      ...(patch.appearance ? { appearance: patch.appearance } : {}),
      ...(patch.outfit ? { outfit: patch.outfit } : {}),
      ...(patch.signatureProps ? { signatureProps: patch.signatureProps } : {}),
      ...(patch.personality ? { personality: patch.personality } : {}),
      ...(patch.motionHabits ? { motionHabits: patch.motionHabits } : {}),
      ...(patch.anchor ? { anchor: patch.anchor } : {}),
      ...(patch.negativeContinuity ? { negativeContinuity: patch.negativeContinuity } : {}),
    };
    const filledKeys = Object.keys(updatedFields);
    project.characters[idx] = {
      ...prev,
      ...updatedFields,
      voiceProfile: patch.voiceProfile || prev.voiceProfile,
      dossier: markDossierAiFields(prev.dossier, filledKeys, 'custom'),
    };
  }

  for (const patch of entityCardPlan.locations) {
    const idx = project.locations.findIndex((l) => l.id === patch.locationId);
    if (idx < 0) continue;
    const prev = project.locations[idx];
    project.locations[idx] = {
      ...prev,
      description: patch.description || prev.description,
      timeWeather: patch.timeWeather || prev.timeWeather,
      lighting: patch.lighting || prev.lighting,
      palette: patch.palette || prev.palette,
      fixedProps: patch.fixedProps || prev.fixedProps,
      anchor: patch.anchor || prev.anchor,
      visualStyle: showBible.visualStyle,
    };
  }

  for (const patch of entityCardPlan.props) {
    const idx = project.props.findIndex((p) => p.id === patch.propId);
    if (idx < 0) continue;
    const prev = project.props[idx];
    project.props[idx] = {
      ...prev,
      category: patch.category || prev.category,
      material: patch.material || prev.material,
      appearance: patch.appearance || prev.appearance,
      effect: patch.effect || prev.effect,
      stateRules: patch.stateRules || prev.stateRules,
    };
  }

  manifest.entityCardPlan = entityCardPlan;
  store.writeJsonArtifact('02_entity_card_plan.json', entityCardPlan);

  const precast = discoverPrecastFiles(config.precastAssets);
  const generatedAssets: ReferenceAsset[] = [];

  const registerAsset = (asset: ReferenceAsset, ownerIds?: string[]) => {
    if (!project.assets.some((a) => a.id === asset.id)) {
      project.assets.push(asset);
    }
    if (ownerIds && !ownerIds.includes(asset.id)) {
      ownerIds.push(asset.id);
    }
    generatedAssets.push(asset);
  };

  const hasExistingAsset = (entityAssetIds: string[], variant: ImageVariant): ReferenceAsset | undefined =>
    entityAssetIds
      .map((aid) => project.assets.find((item) => item.id === aid))
      .find((a): a is ReferenceAsset => Boolean(a && a.imageVariant === variant && !a.missing));

  const hasExistingCostumeAsset = (entityAssetIds: string[], stateKey: string): ReferenceAsset | undefined =>
    entityAssetIds
      .map((aid) => project.assets.find((item) => item.id === aid))
      .find((a): a is ReferenceAsset => Boolean(a && !a.missing && a.tags?.includes(`costume:${stateKey}`)));

  // 3A. Parallel Character Casting + Face-Locked Multi-Costume Generation
  const runCharacterTask = async (patch: EntityCardPlan['characters'][number]): Promise<void> => {
    const character = project.characters.find((c) => c.id === patch.characterId);
    if (!character) return;
    if (!patch.cardVariants.length && !(patch.costumeStates && patch.costumeStates.length)) return;

    const executeChar = async (): Promise<ReferenceAsset[]> => {
      const charAssets: ReferenceAsset[] = [];

      // Check existing or precast primary identity card first
      let primaryIdentityAsset: ReferenceAsset | undefined = character.assetIds
        .map((id) => project.assets.find((a) => a.id === id))
        .find((a): a is ReferenceAsset => Boolean(a && a.role === 'character' && !a.missing));

      const precastImg = precast.characterImages.get(character.name);
      if (!primaryIdentityAsset && precastImg && desktopHandle) {
        const imported = ingestPrecastImageFile({
          filePath: precastImg,
          name: `${character.name}-precast`,
          entityId: character.id,
          entityKind: 'character',
          variant: 'full-body',
          desktopHandle,
        });
        registerAsset(imported, character.assetIds);
        primaryIdentityAsset = imported;
        charAssets.push(imported);
      }

      // Step 1: Establish primary face/body anchor card BEFORE any multi-costume variants
      const costumeList = [...(patch.costumeStates || [])];
      const baseVariants = [...patch.cardVariants];

      if (!primaryIdentityAsset) {
        if (baseVariants.length > 0) {
          const firstVariant = baseVariants.shift()!;
          const existing = hasExistingAsset(character.assetIds, firstVariant);
          if (existing) {
            primaryIdentityAsset = existing;
          } else {
            const outputSpec = outputSpecForVariant(firstVariant, config.generation.aspectRatio);
            const sourcePrompt = buildImagePrompt(
              'character',
              characterToPromptFields(character, showBible),
              firstVariant,
              undefined,
              outputSpec,
            );
            const isSheet = firstVariant === 'five-view' || firstVariant === 'turnaround';
            const finalPrompt = await convertEntityImagePrompt({
              router,
              config,
              kind: isSheet ? 'character-sheet' : 'character',
              sourcePrompt,
              variant: firstVariant,
              mockMode,
            });
            const asset = await imageAdapter.generateAndStore({
              stage: 'stage2_assets',
              label: `char:${character.name}:${firstVariant}`,
              name: `${character.name}-${firstVariant}`,
              prompt: finalPrompt,
              assetType: 'character',
              assetRole: 'character',
              referenceRole: 'character',
              variant: firstVariant,
              aspectRatio: config.generation.aspectRatio,
              entityId: character.id,
              entityName: character.name,
              entityKind: 'character',
            });
            asset.referenceEntityBinding = { kind: 'character', entityId: character.id };
            registerAsset(asset, character.assetIds);
            primaryIdentityAsset = asset;
            charAssets.push(asset);
          }
        } else if (costumeList.length > 0) {
          const firstCs = costumeList.shift()!;
          const existingCs = hasExistingCostumeAsset(character.assetIds, firstCs.stateKey);
          if (existingCs) {
            primaryIdentityAsset = existingCs;
          } else {
            const variant: ImageVariant = firstCs.cardVariant || 'full-body';
            const outputSpec = outputSpecForVariant(variant, config.generation.aspectRatio);
            const sourcePrompt = buildImagePrompt(
              'character',
              characterToPromptFields(character, showBible, firstCs.outfit),
              variant,
              undefined,
              outputSpec,
            );
            const finalPrompt = await convertEntityImagePrompt({
              router,
              config,
              kind: variant === 'five-view' || variant === 'turnaround' ? 'character-sheet' : 'character',
              sourcePrompt,
              variant,
              mockMode,
            });
            const asset = await imageAdapter.generateAndStore({
              stage: 'stage2_assets',
              label: `char:${character.name}:costume:${firstCs.stateKey}`,
              name: `${character.name}-${firstCs.stateKey}-${variant}`,
              prompt: finalPrompt,
              assetType: 'character',
              assetRole: 'character',
              referenceRole: 'character',
              variant,
              aspectRatio: config.generation.aspectRatio,
              entityId: character.id,
              entityName: character.name,
              entityKind: 'character',
            });
            asset.referenceEntityBinding = { kind: 'character', entityId: character.id };
            asset.tags = [...new Set([...(asset.tags || []), `costume:${firstCs.stateKey}`, firstCs.label])];
            registerAsset(asset, character.assetIds);
            primaryIdentityAsset = asset;
            charAssets.push(asset);
          }
        }
      }

      // Step 2: Generate all remaining costumeStates & secondary variants IN PARALLEL, face-locked to primaryIdentityAsset!
      await Promise.all([
        ...costumeList.map(async (cs) => {
          if (hasExistingCostumeAsset(character.assetIds, cs.stateKey)) return;
          const variant: ImageVariant = cs.cardVariant || 'full-body';
          const outputSpec = outputSpecForVariant(variant, config.generation.aspectRatio);
          const sourcePrompt = buildImagePrompt(
            'character',
            characterToPromptFields(character, showBible, cs.outfit),
            variant,
            undefined,
            outputSpec,
          );
          const finalPrompt = await convertEntityImagePrompt({
            router,
            config,
            kind: variant === 'five-view' || variant === 'turnaround' ? 'character-sheet' : 'character',
            sourcePrompt,
            variant,
            faceLockedFromReference: Boolean(primaryIdentityAsset),
            mockMode,
          });
          const asset = await imageAdapter.generateAndStore({
            stage: 'stage2_assets',
            label: `char:${character.name}:costume:${cs.stateKey}`,
            name: `${character.name}-${cs.stateKey}-${variant}`,
            prompt: finalPrompt,
            assetType: 'character',
            assetRole: 'character',
            referenceRole: 'character',
            variant,
            aspectRatio: config.generation.aspectRatio,
            entityId: character.id,
            entityName: character.name,
            entityKind: 'character',
            referenceAssets: primaryIdentityAsset ? [primaryIdentityAsset] : undefined,
          });
          asset.referenceEntityBinding = { kind: 'character', entityId: character.id };
          asset.tags = [...new Set([...(asset.tags || []), `costume:${cs.stateKey}`, cs.label, ...(primaryIdentityAsset ? ['face-locked-costume'] : [])])];
          registerAsset(asset, character.assetIds);
          charAssets.push(asset);
        }),
        ...baseVariants.map(async (variant) => {
          if (hasExistingAsset(character.assetIds, variant)) return;
          const outputSpec = outputSpecForVariant(variant, config.generation.aspectRatio);
          const sourcePrompt = buildImagePrompt(
            'character',
            characterToPromptFields(character, showBible),
            variant,
            undefined,
            outputSpec,
          );
          const isSheet = variant === 'five-view' || variant === 'turnaround';
          const finalPrompt = await convertEntityImagePrompt({
            router,
            config,
            kind: isSheet ? 'character-sheet' : 'character',
            sourcePrompt,
            variant,
            faceLockedFromReference: Boolean(primaryIdentityAsset),
            mockMode,
          });
          const asset = await imageAdapter.generateAndStore({
            stage: 'stage2_assets',
            label: `char:${character.name}:${variant}`,
            name: `${character.name}-${variant}`,
            prompt: finalPrompt,
            assetType: 'character',
            assetRole: 'character',
            referenceRole: 'character',
            variant,
            aspectRatio: config.generation.aspectRatio,
            entityId: character.id,
            entityName: character.name,
            entityKind: 'character',
            referenceAssets: primaryIdentityAsset ? [primaryIdentityAsset] : undefined,
          });
          asset.referenceEntityBinding = { kind: 'character', entityId: character.id };
          registerAsset(asset, character.assetIds);
          charAssets.push(asset);
        }),
      ]);

      return charAssets;
    };

    if (taskBoard) {
      await taskBoard.runTask(
        {
          taskId: `stage2:char:${character.name}`,
          stage: 'stage2_assets',
          assignedAgent: 'casting_art_director',
          title: `生成角色定妆与锁脸换装卡「${character.name}」`,
          dependsOn: ['stage1:story_bible'],
        },
        async () => {
          const produced = await executeChar();
          return {
            result: produced,
            summary: produced.length ? `新增 ${produced.length} 张角色卡` : '复用已有角色卡',
            artifacts: produced.map((a) => a.relativePath || a.name),
          };
        },
      );
    } else {
      await executeChar();
    }
  };

  // 3B. Parallel Location Plates
  const runLocationTask = async (patch: EntityCardPlan['locations'][number]): Promise<void> => {
    const location = project.locations.find((l) => l.id === patch.locationId);
    if (!location || !patch.cardVariants.length) return;

    const executeLoc = async (): Promise<ReferenceAsset[]> => {
      const locAssets: ReferenceAsset[] = [];
      const precastLoc = precast.locationImages.get(location.name);
      if (precastLoc && desktopHandle && location.assetIds.length === 0) {
        const imported = ingestPrecastImageFile({
          filePath: precastLoc,
          name: `${location.name}-precast`,
          entityId: location.id,
          entityKind: 'location',
          variant: 'landscape',
          desktopHandle,
        });
        registerAsset(imported, location.assetIds);
        locAssets.push(imported);
        return locAssets;
      }

      for (const variant of patch.cardVariants) {
        if (hasExistingAsset(location.assetIds, variant)) continue;
        const outputSpec = outputSpecForVariant(variant, config.generation.aspectRatio);
        const sourcePrompt = buildImagePrompt(
          'location',
          locationToPromptFields(location, showBible),
          variant,
          undefined,
          outputSpec,
        );
        const finalPrompt = await convertEntityImagePrompt({
          router,
          config,
          kind: 'location',
          sourcePrompt,
          variant,
          mockMode,
        });
        const asset = await imageAdapter.generateAndStore({
          stage: 'stage2_assets',
          label: `loc:${location.name}:${variant}`,
          name: `${location.name}-${variant}`,
          prompt: finalPrompt,
          assetType: 'location',
          assetRole: 'scene',
          referenceRole: 'scene',
          variant,
          aspectRatio: config.generation.aspectRatio,
          entityId: location.id,
          entityName: location.name,
          entityKind: 'location',
        });
        asset.referenceEntityBinding = { kind: 'location', entityId: location.id };
        registerAsset(asset, location.assetIds);
        locAssets.push(asset);
      }
      return locAssets;
    };

    if (taskBoard) {
      await taskBoard.runTask(
        {
          taskId: `stage2:loc:${location.name}`,
          stage: 'stage2_assets',
          assignedAgent: 'casting_art_director',
          title: `生成竖屏净空场景底图「${location.name}」`,
          dependsOn: ['stage1:story_bible'],
        },
        async () => {
          const produced = await executeLoc();
          return {
            result: produced,
            summary: produced.length ? `新增 ${produced.length} 张场景空镜` : '复用已有场景空镜',
            artifacts: produced.map((a) => a.relativePath || a.name),
          };
        },
      );
    } else {
      await executeLoc();
    }
  };

  // 3C. Parallel Prop Cards
  const runPropTask = async (patch: EntityCardPlan['props'][number]): Promise<void> => {
    const prop = project.props.find((p) => p.id === patch.propId);
    if (!prop || !patch.cardVariants.length) return;

    const executeProp = async (): Promise<ReferenceAsset[]> => {
      const propAssets: ReferenceAsset[] = [];
      for (const variant of patch.cardVariants) {
        if (hasExistingAsset(prop.assetIds, variant)) continue;
        const outputSpec = outputSpecForVariant(variant, config.generation.aspectRatio);
        const sourcePrompt = buildImagePrompt(
          'prop',
          propToPromptFields(prop, showBible),
          variant,
          undefined,
          outputSpec,
        );
        const finalPrompt = await convertEntityImagePrompt({
          router,
          config,
          kind: 'prop',
          sourcePrompt,
          variant,
          mockMode,
        });
        const asset = await imageAdapter.generateAndStore({
          stage: 'stage2_assets',
          label: `prop:${prop.name}:${variant}`,
          name: `${prop.name}-${variant}`,
          prompt: finalPrompt,
          assetType: 'prop',
          assetRole: 'prop',
          referenceRole: 'prop',
          variant,
          aspectRatio: config.generation.aspectRatio,
          entityId: prop.id,
          entityName: prop.name,
          entityKind: 'prop',
        });
        asset.referenceEntityBinding = { kind: 'prop', entityId: prop.id };
        registerAsset(asset, prop.assetIds);
        propAssets.push(asset);
      }
      return propAssets;
    };

    if (taskBoard) {
      await taskBoard.runTask(
        {
          taskId: `stage2:prop:${prop.name}`,
          stage: 'stage2_assets',
          assignedAgent: 'casting_art_director',
          title: `生成核心道具设定卡「${prop.name}」`,
          dependsOn: ['stage1:story_bible'],
        },
        async () => {
          const produced = await executeProp();
          return {
            result: produced,
            summary: produced.length ? `新增 ${produced.length} 张道具卡` : '复用已有道具卡',
          };
        },
      );
    } else {
      await executeProp();
    }
  };

  // 3D. Voice Casting & Audio Anchor Synthesis (voice_sound_director)
  const usedVoices = new Set<string>();
  const voiceTasks: Array<() => Promise<void>> = [];
  if (desktopHandle) {
    for (const patch of entityCardPlan.characters) {
      const character = project.characters.find((c) => c.id === patch.characterId);
      if (!character) continue;
      if (!patch.cardVariants.length && !(patch.costumeStates && patch.costumeStates.length)) continue;
      const precastVoice = precast.characterVoices.get(character.name);
      if (!precastVoice && !config.ttsPool?.enabled) continue;
      const existingVoiceId = character.voiceProfile?.referenceAssetId || project.voicePresets?.characters[character.id]?.assetId;
      if (existingVoiceId && project.assets.some((a) => a.id === existingVoiceId && !a.missing)) continue;

      const assignedVoiceId = selectDistinctTtsVoiceForCharacter(
        character,
        usedVoices,
        config.ttsPool?.voiceCatalog,
      );

      voiceTasks.push(async () => {
        const execVoice = async () => {
          const voiceAsset = await ingestOrSynthesizeCharacterVoice({
            character,
            precastAudioPath: precastVoice,
            ttsConfig: config.ttsPool,
            assignedVoiceId,
            desktopHandle,
            store,
            config,
            mockMode,
          });
          if (voiceAsset) {
            attachCharacterVoiceAsset(
              project,
              character,
              voiceAsset,
              character.voiceProfile?.timbre ? `音色锚点：${character.voiceProfile.timbre}` : undefined,
            );
            generatedAssets.push(voiceAsset);
          }
          return voiceAsset;
        };

        if (taskBoard) {
          await taskBoard.runTask(
            {
              taskId: `stage2:voice:${character.name}`,
              stage: 'stage2_assets',
              assignedAgent: 'voice_sound_director',
              title: `锚定角色专属声纹样本「${character.name}」(${precastVoice ? '预置干声' : assignedVoiceId})`,
              dependsOn: ['stage1:story_bible'],
            },
            async () => {
              const v = await execVoice();
              return {
                result: v,
                summary: v ? `${v.name} (${v.sizeBytes || 0} B)` : '未启用声纹合成',
                artifacts: v?.relativePath ? [v.relativePath] : [],
              };
            },
          );
        } else {
          await execVoice();
        }
      });
    }
  }

  // Execute all character, location, prop, and voice asset pipelines concurrently (bounded by pool semaphores)
  await Promise.all([
    ...entityCardPlan.characters.map((p) => runCharacterTask(p)),
    ...entityCardPlan.locations.map((p) => runLocationTask(p)),
    ...entityCardPlan.props.map((p) => runPropTask(p)),
    ...voiceTasks.map((fn) => fn()),
  ]);

  store.markStageCompleted(manifest, 'stage2_assets', state);
  return { entityCardPlan, generatedAssets };
};
