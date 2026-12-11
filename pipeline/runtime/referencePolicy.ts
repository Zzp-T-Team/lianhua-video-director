import type { Character, Project, ReferenceAsset } from '../../src/types';
import type { EntityCardPlan, SegmentDirectionSpec } from '../types';

export type ResolvedRefRole = 'first-frame' | 'last-frame' | 'character' | 'scene' | 'prop' | 'general';

export interface SelectedReferenceEntry {
  asset: ReferenceAsset;
  role: ResolvedRefRole;
}

/**
 * Strip painterly / diffused-fog descriptors when driving live-action or crisp
 * digital short-drama prompts on MiniMax H3 Turbo.
 */
export const sanitizeVisualStyleForVideo = (text: string): string =>
  text
    .replace(/[，,]?\s*不使用[^，。；,.]*(?:油画|雾气|薄雾|涂抹|模糊)[^，。；,.]*/gu, '')
    .replace(/古老油画般表面|油画般(?:的)?(?:写实)?表面(?:质感)?|油画(?:质感|肌理|笔触)/gu, '锐利电影实拍高清质感')
    .replace(/aged oil[- ]painting surface texture|oil[- ]painting texture/giu, 'crisp live-action cinema photographic sharpness')
    .replace(/雾气层次|薄雾层次|空气薄雾/gu, '通透空气层次')
    .replace(/layered mist|foggy haze/giu, 'clear atmospheric depth')
    .replace(/^[,，、\s]+/u, '')
    .trim();

/**
 * Scope project characters strictly to those relevant to the current segment
 * so absent leads never leak into another actor's actions.
 */
export const selectSegmentCharacters = (input: {
  characters: readonly Character[];
  spec: SegmentDirectionSpec;
  refAssets: readonly ReferenceAsset[];
  semanticSource?: {
    events?: ReadonlyArray<{ causality?: { actor?: string; target?: string; actorCharacterId?: string; targetCharacterId?: string } }>;
    dialogues?: ReadonlyArray<{ speaker?: string; speakerCharacterId?: string }>;
  };
  segmentStory?: string;
}): Character[] => {
  const { characters, spec, refAssets, semanticSource } = input;
  const focusNames = new Set(spec.focusCharacterNames.map((n) => n.trim()).filter(Boolean));
  const refCharIds = new Set(refAssets.map((a) => a.sourceEntityId).filter((id): id is string => Boolean(id)));
  const semCharIds = new Set<string>();
  const semNames = new Set<string>();

  for (const ev of semanticSource?.events || []) {
    if (ev.causality?.actorCharacterId) semCharIds.add(ev.causality.actorCharacterId);
    if (ev.causality?.targetCharacterId) semCharIds.add(ev.causality.targetCharacterId);
    if (ev.causality?.actor) semNames.add(ev.causality.actor.trim());
    if (ev.causality?.target) semNames.add(ev.causality.target.trim());
  }
  for (const dlg of semanticSource?.dialogues || []) {
    if (dlg.speakerCharacterId) semCharIds.add(dlg.speakerCharacterId);
    if (dlg.speaker) semNames.add(dlg.speaker.trim());
  }

  const matched = characters.filter((c) => {
    const names = [c.name, c.baseName || '', ...(c.aliases || [])].map((n) => n.trim()).filter(Boolean);
    if (refCharIds.has(c.id) || semCharIds.has(c.id)) return true;
    return names.some((n) => focusNames.has(n) || semNames.has(n));
  });

  return matched.length ? matched : [];
};

/**
 * Enforce `<Subject N> ⊆ bound reference cards (+ tail-carried leads, <= 3)` in Ref2VA mode
 * so unreferenced background extras never occupy `<Subject>` definitions and shift `<Picture>` indices.
 */
export const filterCharactersToBoundReferences = (input: {
  scopedCharacters: readonly Character[];
  spec: SegmentDirectionSpec;
  boundAssets: readonly ReferenceAsset[];
}): Character[] => {
  const { scopedCharacters, spec, boundAssets } = input;
  if (!scopedCharacters.length) return [];
  if (spec.taskMode === 'keyframe') {
    return scopedCharacters.slice(0, 3);
  }
  const boundEntityIds = new Set(
    boundAssets
      .filter((a) => a.role === 'character' && a.sourceEntityId)
      .map((a) => a.sourceEntityId!),
  );
  const focusSet = new Set(spec.focusCharacterNames.map((n) => n.trim()).filter(Boolean));
  const strictlyBound = scopedCharacters.filter((c) => boundEntityIds.has(c.id));

  if (spec.chainFromPreviousTail) {
    const tailCarried = scopedCharacters.filter((c) => {
      if (boundEntityIds.has(c.id)) return false;
      const names = [c.name, c.baseName || '', ...(c.aliases || [])].map((n) => n.trim());
      return names.some((n) => focusSet.has(n));
    });
    const combined = [...strictlyBound, ...tailCarried];
    return (combined.length > 0 ? combined : scopedCharacters.slice(0, 2)).slice(0, 3);
  }

  return (strictlyBound.length > 0 ? strictlyBound : scopedCharacters.slice(0, 2)).slice(0, 3);
};

/**
 * Lock character dossier to static visual `core_dna` (face, hair parting, build, active outfit)
 * by clearing dynamic `motionHabits` and `negativeContinuity` before Stage 4 prompt rendering.
 */
export const lockStaticCharacterCoreDna = (character: Character, activeOutfit: string): Character => ({
  ...character,
  outfit: activeOutfit,
  motionHabits: '',
  negativeContinuity: '',
});

/**
 * Resolve costume-specific outfit text for a segment.
 */
export const resolveCharacterCostumeForSegment = (input: {
  project: Project;
  character: Character;
  spec: SegmentDirectionSpec;
  entityCardPlan?: EntityCardPlan;
}): { stateKey?: string; label?: string; outfit: string } => {
  const { character, spec, entityCardPlan } = input;
  const requestedKey = spec.characterCostumeStates?.[character.name];
  const patch = entityCardPlan?.characters.find(
    (c) => c.characterId === character.id || c.name === character.name,
  );
  if (requestedKey && patch?.costumeStates?.length) {
    const matched = patch.costumeStates.find((cs) => cs.stateKey === requestedKey);
    if (matched) {
      return {
        stateKey: matched.stateKey,
        label: matched.label,
        outfit: matched.outfit,
      };
    }
  }
  return {
    outfit: character.outfit,
  };
};

/**
 * Select the sharpest character reference asset for video Ref2VA or image keyframes.
 */
export const selectCharacterReferenceAsset = (input: {
  project: Project;
  character: Character;
  costumeStateKey?: string;
}): ReferenceAsset | undefined => {
  const { project, character, costumeStateKey } = input;
  const assets = character.assetIds
    .map((id) => project.assets.find((a) => a.id === id))
    .filter((a): a is ReferenceAsset => Boolean(a && !a.missing));
  if (!assets.length) return undefined;

  const rankSingleFigure = (pool: ReferenceAsset[]): ReferenceAsset | undefined =>
    pool.find((a) => a.imageVariant === 'full-body')
    || pool.find((a) => a.imageVariant === 'half-body')
    || pool.find((a) => a.imageVariant === 'portrait')
    || pool.find((a) => a.imageVariant === 'five-view')
    || pool[0];

  if (costumeStateKey) {
    const costumeMatches = assets.filter((a) => a.tags?.includes(`costume:${costumeStateKey}`));
    const matched = rankSingleFigure(costumeMatches);
    if (matched) return matched;
  }

  return rankSingleFigure(assets);
};

/**
 * Deterministically match named project Props mentioned in segment text or semantic events.
 */
export const detectSegmentPropNames = (
  props: ReadonlyArray<{ name: string; aliases?: string[] }>,
  text: string,
): string[] => {
  if (!props.length || !text.trim()) return [];
  const hits: string[] = [];
  for (const p of props) {
    const tokens = [p.name, ...(p.aliases || [])].map((t) => t.trim()).filter((t) => t.length >= 2);
    if (tokens.some((tok) => text.includes(tok))) {
      hits.push(p.name);
    }
  }
  return hits.slice(0, 2);
};

export const shouldIncludeLocationPlate = (spec: SegmentDirectionSpec): boolean => {
  if (!spec.focusLocationName) return false;
  if (spec.isSceneOpening || !spec.chainFromPreviousTail) return true;
  return spec.needsLocationPlate === true;
};

/**
 * Build the ordered list of reference assets fed to MiniMax H3 for one segment.
 */
export const resolveSegmentRuntimeReferenceEntries = (input: {
  project: Project;
  spec: SegmentDirectionSpec;
  firstFrameAsset?: ReferenceAsset;
  lastFrameAsset?: ReferenceAsset;
  previousTailAsset?: ReferenceAsset;
  extraCharacterNames?: readonly string[];
  maxRefs: number;
}): {
  entries: SelectedReferenceEntry[];
  previousTailIndex?: number;
} => {
  const { project, spec, firstFrameAsset, lastFrameAsset, previousTailAsset, extraCharacterNames = [], maxRefs } = input;
  const entries: SelectedReferenceEntry[] = [];
  let previousTailIndex: number | undefined;

  const pushUnique = (asset: ReferenceAsset | undefined, role: ResolvedRefRole, cap = maxRefs): boolean => {
    if (!asset || asset.missing) return false;
    if (entries.length >= cap) return false;
    if (entries.some((e) => e.asset.id === asset.id)) return false;
    entries.push({ asset, role });
    return true;
  };

  if (spec.chainFromPreviousTail && previousTailAsset) {
    if (pushUnique(previousTailAsset, 'first-frame')) {
      previousTailIndex = 0;
    }
  } else if (firstFrameAsset) {
    pushUnique(firstFrameAsset, 'first-frame');
  }

  if (spec.taskMode === 'keyframe') {
    if (lastFrameAsset) pushUnique(lastFrameAsset, 'last-frame');
    return { entries, previousTailIndex };
  }

  let locAsset: ReferenceAsset | undefined;
  if (shouldIncludeLocationPlate(spec) && spec.focusLocationName) {
    const loc = project.locations.find((l) => l.name === spec.focusLocationName);
    if (loc) {
      locAsset = loc.assetIds
        .map((id) => project.assets.find((a) => a.id === id))
        .find((a): a is ReferenceAsset => Boolean(a && !a.missing));
    }
  }
  // Pre-resolve optional Core Prop Card (from Stage 2 project.props) when featured in this segment
  let propAsset: ReferenceAsset | undefined;
  for (const propName of spec.focusPropNames || []) {
    const prop = project.props?.find(
      (p) => p.name === propName || (p.aliases || []).includes(propName),
    );
    if (!prop) continue;
    const found = prop.assetIds
      .map((id) => project.assets.find((a) => a.id === id))
      .find((a): a is ReferenceAsset => Boolean(a && !a.missing));
    if (found) {
      propAsset = found;
      break;
    }
  }

  const reserveSceneSlot = Boolean(locAsset && entries.length + 1 <= maxRefs);
  const reservePropSlot = Boolean(propAsset && entries.length + (reserveSceneSlot ? 2 : 1) <= maxRefs);
  const reservedTailSlots = (reserveSceneSlot ? 1 : 0) + (reservePropSlot ? 1 : 0);
  const charCap = reservedTailSlots > 0 ? Math.max(entries.length, maxRefs - reservedTailSlots) : maxRefs;

  const orderedCharNames = [
    ...spec.focusCharacterNames,
    ...extraCharacterNames.filter((n) => !spec.focusCharacterNames.includes(n)),
  ];
  for (const name of orderedCharNames) {
    if (entries.length >= charCap) break;
    const ch = project.characters.find(
      (c) => c.name === name || c.baseName === name || (c.aliases || []).includes(name),
    );
    if (!ch) continue;
    const costumeKey = spec.characterCostumeStates?.[ch.name] || spec.characterCostumeStates?.[name];
    const best = selectCharacterReferenceAsset({
      project,
      character: ch,
      costumeStateKey: costumeKey,
    });
    pushUnique(best, 'character', charCap);
  }

  if (propAsset) {
    pushUnique(propAsset, 'prop');
  }
  if (locAsset) {
    pushUnique(locAsset, 'scene');
  }

  return { entries, previousTailIndex };
};
