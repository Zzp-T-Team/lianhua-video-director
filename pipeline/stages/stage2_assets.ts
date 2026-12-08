import { markDossierAiFields } from '../../src/characterDossierPolicy';
import type { ImagePromptOutputSpecification } from '../../src/imageGeneration';
import { buildImagePrompt } from '../../src/promptEngine';
import {
  buildImagePromptConverterSystemPrompt,
  resolveImagePromptSelection,
  type ImagePromptBackend,
} from '../../src/imagePromptRules';

const toPromptBackend = (backend: PipelineConfig['imagePool']['backend']): ImagePromptBackend =>
  backend === 'sd_webui' ? 'sd-webui' : backend === 'runninghub' ? 'openai' : backend;
import { requestImagePromptConverter } from '../../src/services/llm';
import type { AppState, Character, ImageVariant, Location, Prop, ReferenceAsset } from '../../src/types';
import { preferredDimensionsForVariant, type Image2PoolAdapter } from '../adapters/image2Adapter';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import { designEntityCardsWithDirector } from '../director/entityCardDesigner';
import type { PipelineProjectStore } from '../runtime/projectStore';
import { sanitizeVisualStyleForVideo } from '../runtime/referencePolicy';
import type { EntityCardPlan, PipelineConfig, RunManifest, ShowBiblePlan } from '../types';

export interface Stage2Output {
  entityCardPlan: EntityCardPlan;
  generatedAssets: ReferenceAsset[];
}

const cleanStyle = (showBible: ShowBiblePlan): string =>
  sanitizeVisualStyleForVideo(`${showBible.visualStyle}（${showBible.globalVisualBible}）`);

const sanitizeCardPromptText = (text: string): string =>
  text
    .replace(/眼部(?:始终)?由?[^，。；\n]*?(?:布罩|眼罩)[^，。；\n]*/gu, '仅右眼佩戴干净的白色无菌医用眼科单眼纱布贴（左眼完整露在外面）')
    .replace(/(?:米白双层棉布|棉布|布制)?眼罩[^。；\n]*?打结/gu, '右眼单眼白色无菌医用眼科护眼纱布贴')
    .replace(/扁布带绕至后脑[^，。；\n]*/gu, '医用无纺布贴边固定于右眼框周')
    .replace(/蒙(?:着)?眼|布罩/gu, '右眼佩戴白色无菌医用眼科单眼纱布贴（左眼露在外面）');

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

const enforceVerticalPromptPrefix = (prompt: string, aspectRatio: string, kind: 'character' | 'character-sheet' | 'location' | 'prop', variant: ImageVariant): string => {
  if (aspectRatio !== '9:16' || variant === 'five-view' || variant === 'turnaround' || variant === 'three-view') {
    return prompt;
  }
  if (kind === 'location') {
    return `竖屏9:16垂直纵深构图（高度明显大于宽度，按前景、中景、远景沿竖向纵深排布，严禁16:9横屏全景）：${prompt}`;
  }
  if (kind === 'character' && (variant === 'full-body' || variant === 'half-body')) {
    return `竖屏9:16高清单人摄影定妆照（居中完整全身直立构图，面部五官与服饰纹理锐利清楚，无多格分屏）：${prompt}`;
  }
  return prompt;
};

const convertEntityImagePrompt = async (input: {
  router: TextPoolRouter;
  config: PipelineConfig;
  kind: 'character' | 'character-sheet' | 'location' | 'prop';
  sourcePrompt: string;
  variant: ImageVariant;
  mockMode?: boolean;
}): Promise<string> => {
  if (input.mockMode) return input.sourcePrompt;
  const aspectRatio = input.config.generation.aspectRatio;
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
  return enforceVerticalPromptPrefix(cleaned, aspectRatio, input.kind, input.variant);
};

export const runStage2Assets = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  router: TextPoolRouter;
  imageAdapter: Image2PoolAdapter;
  showBible: ShowBiblePlan;
  mockMode?: boolean;
}): Promise<Stage2Output> => {
  const { config, state, manifest, store, router, imageAdapter, showBible, mockMode } = input;
  const project = state.project;

  // 1. 6.2sol Art Director enriches dossiers and chooses exact card variants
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

  // 3. Generate missing character/location/prop reference cards via image2
  const generatedAssets: ReferenceAsset[] = [];

  const hasExistingAsset = (entityAssetIds: string[], variant: ImageVariant): boolean =>
    entityAssetIds.some((aid) => {
      const a = project.assets.find((item) => item.id === aid);
      return Boolean(a && a.imageVariant === variant && !a.missing);
    });

  // Characters (base variants + per-costume-state portrait/full-body cards)
  const hasExistingCostumeAsset = (entityAssetIds: string[], stateKey: string): boolean =>
    entityAssetIds.some((aid) => {
      const a = project.assets.find((item) => item.id === aid);
      return Boolean(a && !a.missing && a.tags?.includes(`costume:${stateKey}`));
    });

  for (const patch of entityCardPlan.characters) {
    const character = project.characters.find((c) => c.id === patch.characterId);
    if (!character) continue;

    for (const cs of patch.costumeStates || []) {
      if (hasExistingCostumeAsset(character.assetIds, cs.stateKey)) continue;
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
      });
      asset.referenceEntityBinding = { kind: 'character', entityId: character.id };
      asset.tags = [...new Set([...(asset.tags || []), `costume:${cs.stateKey}`, cs.label])];
      project.assets.push(asset);
      character.assetIds = [...new Set([...character.assetIds, asset.id])];
      generatedAssets.push(asset);
      store.saveState(state);
    }

    for (const variant of patch.cardVariants) {
      if (hasExistingAsset(character.assetIds, variant)) continue;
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
      });
      asset.referenceEntityBinding = { kind: 'character', entityId: character.id };
      project.assets.push(asset);
      character.assetIds = [...new Set([...character.assetIds, asset.id])];
      generatedAssets.push(asset);
      store.saveState(state);
    }
  }

  // Locations (strictly unmanned empty set, outputSpecification passed explicitly for 9:16 depth plates)
  for (const patch of entityCardPlan.locations) {
    const location = project.locations.find((l) => l.id === patch.locationId);
    if (!location || !patch.cardVariants.length) continue;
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
      project.assets.push(asset);
      location.assetIds = [...new Set([...location.assetIds, asset.id])];
      generatedAssets.push(asset);
      store.saveState(state);
    }
  }

  // Key Props
  for (const patch of entityCardPlan.props) {
    const prop = project.props.find((p) => p.id === patch.propId);
    if (!prop || !patch.cardVariants.length) continue;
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
      project.assets.push(asset);
      prop.assetIds = [...new Set([...prop.assetIds, asset.id])];
      generatedAssets.push(asset);
      store.saveState(state);
    }
  }

  store.markStageCompleted(manifest, 'stage2_assets', state);
  return { entityCardPlan, generatedAssets };
};
