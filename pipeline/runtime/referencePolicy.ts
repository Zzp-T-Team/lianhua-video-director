import type { Character, Project, ReferenceAsset } from '../../src/types';
import type { EntityCardPlan, SegmentDirectionSpec } from '../types';

export type ResolvedRefRole = 'first-frame' | 'last-frame' | 'character' | 'scene' | 'prop' | 'general';

export interface SelectedReferenceEntry {
  asset: ReferenceAsset;
  role: ResolvedRefRole;
}

/**
 * Strip painterly / diffused-fog descriptors when driving live-action or crisp
 * digital short-drama prompts on MiniMax H3 4-step Turbo (which smears fog/oil textures).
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
 * so absent leads (e.g. an offscreen king) never leak into another guard's actions.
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
  const { characters, spec, refAssets, semanticSource, segmentStory = '' } = input;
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

  if (matched.length) return matched;
  return [];
};

/**
 * Resolve costume-specific outfit text and character reference asset for a segment.
 * Always keeps sourceEntityId pointing at the underlying Character so H3 identity binding stays unbroken.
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
 * Prioritizes: exact costumeState tag -> crisp single-figure portrait/full-body -> five-view sheet.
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
 * Determine whether the segment needs the empty scene/location plate fed to H3.
 * Scene openings need it to establish spatial architecture; tight/close-up tail-chained
 * continuations already inherit room pixels & lighting from <Picture 1> (previous tail frame).
 */
export const shouldIncludeLocationPlate = (spec: SegmentDirectionSpec): boolean => {
  if (!spec.focusLocationName) return false;
  if (spec.isSceneOpening || !spec.chainFromPreviousTail) return true;
  return spec.needsLocationPlate === true;
};

/**
 * Build the ordered list of reference assets fed to MiniMax H3 for one segment.
 * Shared deterministically between Stage 4 (prompt authoring) and Stage 6 (video inference).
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

  // Slot 1 (<Picture 1>): Real tail frame (when chaining inside a scene) or opening first-frame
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

  // Pre-resolve optional Scene Plate so scene openings never drop location framing when 3+ chars appear.
  let locAsset: ReferenceAsset | undefined;
  if (shouldIncludeLocationPlate(spec) && spec.focusLocationName) {
    const loc = project.locations.find((l) => l.name === spec.focusLocationName);
    if (loc) {
      locAsset = loc.assetIds
        .map((id) => project.assets.find((a) => a.id === id))
        .find((a): a is ReferenceAsset => Boolean(a && !a.missing));
    }
  }
  const reserveSceneSlot = Boolean(locAsset && entries.length + 1 <= maxRefs);
  const charCap = reserveSceneSlot ? Math.max(entries.length, maxRefs - 1) : maxRefs;

  // Slots 2..N-1: Focus character reference cards + active on-screen speaker/actor fallbacks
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

  // Reserved Scene Slot: attached cleanly after active cast
  if (locAsset) {
    pushUnique(locAsset, 'scene');
  }

  return { entries, previousTailIndex };
};
