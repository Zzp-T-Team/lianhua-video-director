import type { ChapterEntityConflict, ChapterEntityKind } from '../../src/chapterEntities';
import type { Project } from '../../src/types';
import type { TextPoolRouter } from '../adapters/textPoolRouter';

export interface DirectorEntityResolution {
  key: string;
  kind: ChapterEntityKind;
  name: string;
  action: 'existing' | 'variant' | 'new';
  targetId?: string;
}

/**
 * Resolve cross-episode entity naming/alias conflicts automatically using 6.2sol
 * instead of blocking on a desktop modal dialog.
 */
export const resolveEntityConflictsWithDirector = async (input: {
  router: TextPoolRouter;
  conflicts: ChapterEntityConflict[];
  project: Project;
  episodeTitle: string;
}): Promise<DirectorEntityResolution[]> => {
  const { router, conflicts, project, episodeTitle } = input;
  if (!conflicts.length) return [];

  const lookupCandidate = (kind: ChapterEntityKind, id: string): { id: string; name: string; summary: string } => {
    if (kind === 'character') {
      const c = project.characters.find((x) => x.id === id);
      return { id, name: c?.name || id, summary: [c?.gender, c?.appearance, c?.outfit].filter(Boolean).join('；') };
    }
    if (kind === 'location') {
      const l = project.locations.find((x) => x.id === id);
      return { id, name: l?.name || id, summary: l?.description || '' };
    }
    const p = project.props.find((x) => x.id === id);
    return { id, name: p?.name || id, summary: p?.appearance || '' };
  };

  const systemPrompt = [
    '你是短剧资料总控，正在将新一集解析出的人物/场景/道具与项目已有资料库合并。',
    '对于每个冲突项，判断它是：',
    '- "existing": 与候选已有实体完全是同一人/同一地点/同一道具（提供 targetId）；',
    '- "variant": 仅限人物，属于同一角色的不同形态/服装/变身阶段（提供 targetId）；',
    '- "new": 确实是全新的独立实体。',
    '优先避免把同一角色拆成两个重复人物卡，也避免把不同人错误合并。只输出 JSON：{"resolutions": [...]}。',
  ].join('\n');

  const userPayload = {
    episodeTitle,
    conflicts: conflicts.map((c) => ({
      key: `${c.kind}:${c.name}`,
      kind: c.kind,
      incomingName: c.name,
      reason: c.reason,
      candidates: c.candidateIds.map((id) => lookupCandidate(c.kind, id)),
    })),
    outputSchema: {
      resolutions: [
        {
          key: 'string (must match conflict.key)',
          action: "'existing' | 'variant' | 'new'",
          targetId: 'string (required when action is existing or variant)',
        },
      ],
    },
  };

  const raw = await router.requestJson<{ resolutions?: unknown[] }>(
    'director',
    'stage1_analyze',
    `resolveConflicts:${episodeTitle}`,
    systemPrompt,
    JSON.stringify(userPayload, null, 2),
    ['resolutions'],
  );

  const map = new Map<string, DirectorEntityResolution>();
  for (const item of Array.isArray(raw.resolutions) ? raw.resolutions : []) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const key = typeof rec.key === 'string' ? rec.key : '';
    const conflict = conflicts.find((c) => `${c.kind}:${c.name}` === key);
    if (!conflict) continue;
    const action = rec.action === 'existing' || rec.action === 'variant' || rec.action === 'new' ? rec.action : 'existing';
    const targetId = typeof rec.targetId === 'string' ? rec.targetId : conflict.candidateIds[0];
    if ((action === 'existing' || action === 'variant') && targetId && conflict.candidateIds.includes(targetId)) {
      map.set(key, {
        key,
        kind: conflict.kind,
        name: conflict.name,
        action: conflict.kind !== 'character' && action === 'variant' ? 'existing' : action,
        targetId,
      });
    } else {
      map.set(key, { key, kind: conflict.kind, name: conflict.name, action: 'new' });
    }
  }

  return conflicts.map((conflict) => {
    const key = `${conflict.kind}:${conflict.name}`;
    return (
      map.get(key) || {
        key,
        kind: conflict.kind,
        name: conflict.name,
        action: conflict.candidateIds[0] ? 'existing' : 'new',
        targetId: conflict.candidateIds[0],
      }
    );
  });
};
