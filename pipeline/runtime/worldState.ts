import fs from 'node:fs';
import path from 'node:path';
import type { Character, Project, Prop, VideoSequencePlan } from '../../src/types';
import type {
  CharacterWorldStateSnapshot,
  EntityCardPlan,
  EpisodeDirectionPlan,
  EpisodeWorldState,
} from '../types';

export const WORLD_STATE_ARTIFACT_NAME = '03_world_state_handoff.json';

/**
 * Compute deterministic exit WorldState at the end of an episode so subsequent episodes
 * (in the same run or across `--inherit-from` multi-batch runs) seamlessly inherit
 * active character costumes, locations, timeline mode, and held props on cliffhanger continuations.
 */
export const computeEpisodeExitWorldState = (input: {
  previousWorldState?: EpisodeWorldState;
  episodeNumber: number;
  episodeTitle: string;
  plan: VideoSequencePlan;
  directionPlan: EpisodeDirectionPlan;
  project: Pick<Project, 'characters' | 'props'>;
  entityCardPlan?: EntityCardPlan;
}): EpisodeWorldState => {
  const { previousWorldState, episodeNumber, episodeTitle, plan, directionPlan, project, entityCardPlan } = input;
  const characters: Record<string, CharacterWorldStateSnapshot> = {
    ...(previousWorldState?.characters || {}),
  };

  const resolveOutfitText = (charObj: Character | undefined, costumeKey?: string): string | undefined => {
    if (!charObj) return undefined;
    if (costumeKey) {
      const patch = entityCardPlan?.characters.find(
        (c) => c.characterId === charObj.id || c.name === charObj.name,
      );
      const found = patch?.costumeStates?.find((cs) => cs.stateKey === costumeKey);
      if (found) return found.outfit;
    }
    return charObj.outfit || undefined;
  };

  let lastLocationName = previousWorldState?.lastLocationName;
  let lastTimelineTag: 'present' | 'flashback' = 'present';
  let lastExitState = previousWorldState?.lastExitState;

  for (const spec of directionPlan.segments) {
    const seg = plan.segments.find((s) => s.id === spec.segmentId);
    const timeline = spec.timelineTag || 'present';
    if (timeline === 'present' && spec.focusLocationName) {
      lastLocationName = spec.focusLocationName;
    }
    lastTimelineTag = timeline;
    if (seg?.exitState) {
      lastExitState = seg.exitState;
    }

    // Do not let flashback memory shots overwrite present-day character wardrobe/prop state
    if (timeline === 'flashback') continue;

    const activeProps = spec.focusPropNames || [];
    for (const charName of spec.focusCharacterNames) {
      const charObj = project.characters.find((c) => c.name === charName);
      const prevSnap = characters[charName];
      const costumeKey = spec.characterCostumeStates?.[charName] || prevSnap?.costumeStateKey;
      const heldSet = new Set<string>([...(prevSnap?.heldProps || [])]);
      for (const pName of activeProps) {
        if (seg?.content?.includes(charName) && seg.content.includes(pName)) {
          heldSet.add(pName);
        } else if (spec.focusCharacterNames.length === 1) {
          heldSet.add(pName);
        }
      }
      characters[charName] = {
        characterName: charName,
        ...(costumeKey ? { costumeStateKey: costumeKey } : {}),
        outfit: resolveOutfitText(charObj, costumeKey) || prevSnap?.outfit,
        lastLocationName: spec.focusLocationName || prevSnap?.lastLocationName || lastLocationName,
        heldProps: [...heldSet].slice(0, 4),
        lastSeenEpisode: episodeNumber,
        lastSeenSegmentIndex: spec.segmentIndex,
      };
    }
  }

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    lastEpisodeNumber: episodeNumber,
    lastEpisodeTitle: episodeTitle,
    ...(lastLocationName ? { lastLocationName } : {}),
    lastTimelineTag,
    ...(lastExitState ? { lastExitState } : {}),
    characters,
  };
};

export const readWorldStateIfExists = (runDir: string): EpisodeWorldState | undefined => {
  const candidates = [
    path.join(path.resolve(runDir), WORLD_STATE_ARTIFACT_NAME),
    path.join(path.resolve(runDir), 'deliverables', 'episode_exit_world_state.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        return JSON.parse(fs.readFileSync(p, 'utf8')) as EpisodeWorldState;
      } catch {
        // ignore malformed file
      }
    }
  }
  return undefined;
};

export const formatWorldStateContinuityBrief = (ws?: EpisodeWorldState): string => {
  if (!ws) return '';
  const charSummaries = Object.values(ws.characters)
    .map((c) => {
      const parts = [
        c.costumeStateKey ? `服装状态=${c.costumeStateKey}` : '',
        c.lastLocationName ? `位置=${c.lastLocationName}` : '',
        c.heldProps.length ? `持物=${c.heldProps.join('、')}` : '',
      ].filter(Boolean);
      return parts.length ? `${c.characterName}(${parts.join('，')})` : '';
    })
    .filter(Boolean);
  if (!charSummaries.length && !ws.lastExitState) return '';
  return [
    `【承接第${ws.lastEpisodeNumber}集结尾动态连戏状态】`,
    ws.lastLocationName ? `上集收束地点：${ws.lastLocationName}；` : '',
    ws.lastExitState ? `上集收束画面：${ws.lastExitState}；` : '',
    charSummaries.length ? `角色延续状态：${charSummaries.join('；')}。若本集开场紧接同一时空，必须严格继承上述 characterCostumeStates 与持物状态！` : '',
  ]
    .filter(Boolean)
    .join('');
};
