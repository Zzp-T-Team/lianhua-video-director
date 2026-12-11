import {
  buildChapterEntityCatalog,
  reconcileChapterEntities,
  resolveChapterAnalysisEntities,
} from '../../src/chapterEntities';
import { requestStoryAnalysis } from '../../src/services/llm';
import { createId } from '../../src/storage';
import { sourceContentHash } from '../../src/sourceContentHash';
import type {
  AppState,
  Character,
  Location,
  Prop,
  Scene,
  StoryAnalysisCharacter,
  StoryAnalysisLocation,
  StoryAnalysisProp,
} from '../../src/types';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import { resolveEntityConflictsWithDirector } from '../director/entityConflictResolver';
import { planShowBibleWithDirector } from '../director/showBiblePlanner';
import type { PipelineProjectStore } from '../runtime/projectStore';
import type { EpisodeScript, PipelineConfig, RunManifest, ShowBiblePlan } from '../types';

export interface Stage1Output {
  showBible: ShowBiblePlan;
}

const asCharObj = (item: string | StoryAnalysisCharacter): StoryAnalysisCharacter =>
  typeof item === 'string' ? { name: item } : item;

const asLocObj = (item: string | StoryAnalysisLocation): StoryAnalysisLocation =>
  typeof item === 'string' ? { name: item } : item;

const asPropObj = (item: string | StoryAnalysisProp): StoryAnalysisProp =>
  typeof item === 'string' ? { name: item } : item;

const entityName = (item: string | { name?: string }): string =>
  typeof item === 'string' ? item.trim() : (item.name || '').trim();

const SCRIPT_META_LABELS = new Set([
  '旁白', '画外', '画外音', '内心', '字幕', '注释', '说明', '备注', '场景', '时间', '地点', '人物', '出场人物',
]);

/**
 * Deterministically extract named cast from explicit script headers (`出场人物：...`)
 * and dialogue speaker tags (`**名字（情绪）**：...`) so an upstream LLM never silently drops leads.
 */
export const extractExplicitScriptCastNames = (story: string): string[] => {
  const names: string[] = [];
  const pushClean = (raw: string) => {
    const cleaned = raw
      .replace(/[（(][^)）\n]*[)）]/gu, '')
      .replace(/^[【\[]|[】\]]$/gu, '')
      .trim();
    if (!cleaned || cleaned.length > 8 || SCRIPT_META_LABELS.has(cleaned)) return;
    if (/^第\d+[场集幕]/u.test(cleaned) || /^\d+$/u.test(cleaned)) return;
    if (!names.includes(cleaned)) names.push(cleaned);
  };

  for (const m of story.matchAll(/(?:^|\n)\s*(?:出场人物|主要人物|登场人物)[:：]\s*([^\n]+)/gu)) {
    for (const part of m[1].split(/[、，,;/|]+/u)) {
      pushClean(part);
    }
  }
  for (const m of story.matchAll(/(?:^|\n)\s*\*\*([^\n*]{1,20}?)\*\*\s*[:：]/gu)) {
    pushClean(m[1]);
  }
  return names;
};

const COLLECTIVE_GROUP_ALIASES = new Set([
  '老两口', '夫妇', '夫妻', '父母', '爸妈', '爹娘', '母女', '父子', '父女',
  '一家人', '众人', '大家', '他们', '她们', '两人', '二人', '三人', '她', '他', '我', '你',
]);

/**
 * Scrub shared collective aliases (e.g. "老两口") and cross-character colliding aliases
 * so reconcileChapterEntities never accidentally merges two distinct cast members (e.g. 陆建国 + 周秀兰).
 */
export const dedupeCrossCharacterAliases = <T extends { name: string; aliases?: string[] }>(records: T[]): T[] => {
  const aliasOwners = new Map<string, Set<string>>();
  for (const r of records) {
    const owner = r.name.trim();
    for (const raw of r.aliases || []) {
      const clean = raw.trim();
      if (!clean || clean === owner) continue;
      if (!aliasOwners.has(clean)) aliasOwners.set(clean, new Set());
      aliasOwners.get(clean)!.add(owner);
    }
  }
  const primaryNames = new Set(records.map((r) => r.name.trim()).filter(Boolean));
  return records.map((r) => {
    const owner = r.name.trim();
    const cleaned = (r.aliases || []).filter((raw) => {
      const a = raw.trim();
      if (!a || a === owner) return false;
      if (COLLECTIVE_GROUP_ALIASES.has(a)) return false;
      if (primaryNames.has(a)) return false;
      const owners = aliasOwners.get(a);
      return !owners || owners.size <= 1;
    });
    return { ...r, aliases: cleaned };
  });
};

const buildFallbackStoryAnalysis = (chapterName: string, story: string) => ({
  characters: [
    {
      name: '主角',
      gender: '女',
      apparentAge: '25岁左右',
      height: '165cm',
      race: '人类',
      appearance: '黑长发，五官清秀，眼神坚定',
      outfit: '现代都市简约浅色外套与长裤',
      signatureProps: '智能手机',
      personality: '冷静果断',
      motionHabits: '说话时直视对方',
      anchor: '现代短剧女主角，黑长发与浅色外套',
      negativeContinuity: '避免中途换装或发型突变',
    },
  ],
  locations: [
    {
      name: `${chapterName}主场景`,
      description: '现代室内空间，整洁明亮，适合竖屏近景人物对话',
      timeWeather: '白天晴朗',
      lighting: '自然侧光搭配柔和室内补光',
      palette: '暖中性色与低饱和深灰对比',
      fixedProps: '门窗、桌椅、柔和背景装饰',
      anchor: '现代都市室内主场景',
    },
  ],
  props: [],
  scenes: [
    {
      title: `${chapterName}核心场`,
      summary: story.slice(0, 120),
      content: story.slice(0, 400),
      characters: ['主角'],
      location: `${chapterName}主场景`,
      props: [],
    },
  ],
});

export const runStage1Analyze = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  router: TextPoolRouter;
  episodes: EpisodeScript[];
  mockMode?: boolean;
}): Promise<Stage1Output> => {
  const { config, state, manifest, store, router, episodes, mockMode } = input;
  const project = state.project;

  // Phase 1: Parallel LLM story extraction across all episodes (bounded by TextPoolRouter concurrency)
  const initialCatalog = buildChapterEntityCatalog(project);
  const analyzedEpisodes = await Promise.all(
    manifest.episodes.map(async (epMeta) => {
      const doc = project.sourceDocuments.find((d) => d.id === epMeta.chapterId);
      if (!doc) return undefined;
      const started = Date.now();
      let rawAnalysis: Awaited<ReturnType<typeof requestStoryAnalysis>>;
      if (mockMode) {
        rawAnalysis = buildFallbackStoryAnalysis(doc.name, doc.content) as unknown as Awaited<
          ReturnType<typeof requestStoryAnalysis>
        >;
      } else {
        rawAnalysis = await requestStoryAnalysis(
          router.configFor('worker'),
          doc.content,
          undefined,
          {
            entityCatalog: initialCatalog,
            chapterId: doc.id,
          },
        );
        store.appendUsage({
          timestamp: new Date().toISOString(),
          stage: 'stage1_analyze',
          role: 'worker',
          model: router.configFor('worker').model,
          label: `storyAnalysis:ep${epMeta.episodeNumber}`,
          durationMs: Date.now() - started,
          ok: true,
          meta: {
            characters: (rawAnalysis.characters || []).length,
            locations: (rawAnalysis.locations || []).length,
            props: (rawAnalysis.props || []).length,
            scenes: (rawAnalysis.scenes || []).length,
          },
        });
      }
      return { epMeta, doc, rawAnalysis };
    }),
  );

  // Phase 2: Deterministic sequential entity reconciliation across episodes in chronological order
  for (const entry of analyzedEpisodes) {
    if (!entry) continue;
    const { epMeta, doc, rawAnalysis } = entry;

    const resolved = resolveChapterAnalysisEntities(rawAnalysis, project);
    const resolutions = resolved.conflicts.length
      ? await resolveEntityConflictsWithDirector({
          router,
          conflicts: resolved.conflicts,
          project,
          episodeTitle: doc.name,
        })
      : [];

    const resolutionMap = new Map(resolutions.map((r) => [r.key, r]));

    const incomingChars: Character[] = (resolved.analysis.characters || [])
      .map(asCharObj)
      .filter((c) => Boolean(c.name?.trim()))
      .map((c) => {
        const name = c.name!.trim();
        const res = resolutionMap.get(`character:${name}`);
        return {
          id: res?.action === 'existing' && res.targetId ? res.targetId : createId('char'),
          existingEntityId: res?.action === 'existing' ? res.targetId : c.existingEntityId,
          baseCharacterId: res?.action === 'variant' ? res.targetId : c.baseCharacterId,
          name,
          aliases: c.aliases || [],
          baseName: c.baseName,
          formLabel: c.formLabel,
          variantOf: c.variantOf,
          transformationType: c.transformationType,
          gender: c.gender || '',
          apparentAge: c.apparentAge || '',
          actualAge: c.actualAge,
          height: c.height,
          race: c.race || '人类',
          morphology: c.morphology,
          bodyPlan: c.bodyPlan,
          appearance: c.appearance || '',
          outfit: c.outfit || '',
          signatureProps: c.signatureProps || '',
          personality: c.personality || '',
          motionHabits: c.motionHabits || '',
          anchor: c.anchor || '',
          negativeContinuity: c.negativeContinuity || '',
          assetIds: [],
          sourceChapterIds: [doc.id],
        } as Character;
      });

    // Guarantee every explicitly listed script cast member or dialogue speaker survives as an independent character.
    // Scrub shared collective/colliding aliases (e.g. "老两口") before reconcileChapterEntities merges two people.
    const explicitCastNames = extractExplicitScriptCastNames(doc.content);
    const explicitCastSet = new Set(explicitCastNames);
    for (const c of [...project.characters, ...incomingChars]) {
      if (Array.isArray(c.aliases) && c.aliases.length > 0) {
        c.aliases = c.aliases.filter((a) => {
          const clean = a.trim();
          return clean && (!explicitCastSet.has(clean) || clean === c.name.trim());
        });
      }
    }
    const knownPrimaryNames = new Set<string>();
    for (const c of [...project.characters, ...incomingChars]) {
      for (const tok of [c.name, c.baseName || '']) {
        const clean = tok.trim();
        if (clean) knownPrimaryNames.add(clean);
      }
    }
    for (const scriptCastName of explicitCastNames) {
      if (knownPrimaryNames.has(scriptCastName)) continue;
      knownPrimaryNames.add(scriptCastName);
      incomingChars.push({
        id: createId('char'),
        name: scriptCastName,
        aliases: [],
        gender: '',
        apparentAge: '',
        race: '人类',
        appearance: `原剧本具名出场人物「${scriptCastName}」，待 Stage 2 美术总监按剧情补全详细外貌、发型与服饰。`,
        outfit: '',
        signatureProps: '',
        personality: '',
        motionHabits: '',
        anchor: `原剧本具名人物「${scriptCastName}」`,
        negativeContinuity: '',
        assetIds: [],
        sourceChapterIds: [doc.id],
      } as Character);
    }
    const scrubbedIncomingChars = dedupeCrossCharacterAliases(incomingChars);
    incomingChars.splice(0, incomingChars.length, ...scrubbedIncomingChars);
    project.characters = dedupeCrossCharacterAliases(project.characters);

    const incomingLocs: Location[] = (resolved.analysis.locations || [])
      .map(asLocObj)
      .filter((l) => Boolean(l.name?.trim()))
      .map((l) => {
        const name = l.name!.trim();
        const res = resolutionMap.get(`location:${name}`);
        return {
          id: res?.action === 'existing' && res.targetId ? res.targetId : createId('loc'),
          existingEntityId: res?.action === 'existing' ? res.targetId : l.existingEntityId,
          name,
          aliases: l.aliases || [],
          description: l.description || '',
          timeWeather: l.timeWeather || '',
          lighting: l.lighting || '',
          palette: l.palette || '',
          fixedProps: l.fixedProps || '',
          anchor: l.anchor || '',
          assetIds: [],
          sourceChapterIds: [doc.id],
        } as Location;
      });

    const incomingProps: Prop[] = (resolved.analysis.props || [])
      .map(asPropObj)
      .filter((p) => Boolean(p.name?.trim()))
      .map((p) => {
        const name = p.name!.trim();
        const res = resolutionMap.get(`prop:${name}`);
        return {
          id: res?.action === 'existing' && res.targetId ? res.targetId : createId('prop'),
          existingEntityId: res?.action === 'existing' ? res.targetId : p.existingEntityId,
          name,
          aliases: p.aliases || [],
          category: p.category || '',
          material: p.material || '',
          appearance: p.appearance || '',
          effect: p.effect || '',
          stateRules: p.stateRules || '',
          assetIds: [],
          sourceChapterIds: [doc.id],
        } as Prop;
      });

    project.characters = reconcileChapterEntities(project.characters, incomingChars, {
      kind: 'character',
      chapterId: doc.id,
    }).records;
    project.locations = reconcileChapterEntities(project.locations, incomingLocs, {
      kind: 'location',
      chapterId: doc.id,
    }).records;
    project.props = reconcileChapterEntities(project.props, incomingProps, {
      kind: 'prop',
      chapterId: doc.id,
    }).records;

    const charByName = new Map(project.characters.map((c) => [c.name, c.id]));
    const locByName = new Map(project.locations.map((l) => [l.name, l.id]));
    const propByName = new Map(project.props.map((p) => [p.name, p.id]));
    const hash = sourceContentHash(doc.content);
    const now = Date.now();

    const newScenes: Scene[] = (resolved.analysis.scenes || []).map((sc, idx) => {
      const locationName = sc.location ? entityName(sc.location) : '';
      const locationId = locByName.get(locationName) || project.locations[0]?.id || '';
      const characterIds = (sc.characters || [])
        .map((n) => charByName.get(entityName(n)))
        .filter((id): id is string => Boolean(id));
      const propIds = (sc.props || [])
        .map((n) => propByName.get(entityName(n)))
        .filter((id): id is string => Boolean(id));
      return {
        id: createId(`scene_ep${epMeta.episodeNumber}_${idx + 1}`),
        chapterId: doc.id,
        title: sc.title || `第${epMeta.episodeNumber}集-场${idx + 1}`,
        summary: sc.summary || '',
        content: sc.content || sc.summary || doc.content.slice(0, 500),
        sourceDocumentId: doc.id,
        sourceContentHash: hash,
        characterIds,
        locationId,
        locationIds: locationId ? [locationId] : [],
        propIds,
        storyboardIds: [],
        createdAt: now,
        updatedAt: now,
      };
    });

    project.scenes = [
      ...project.scenes.filter((s) => s.chapterId !== doc.id),
      ...newScenes,
    ];
  }

  const showBible =
    manifest.showBible && manifest.inheritedFromRunDir && !config.replanShowBible
      ? manifest.showBible
      : await planShowBibleWithDirector({
          router,
          config,
          episodes,
          characters: project.characters,
          locations: project.locations,
          props: project.props,
        });

  manifest.showBible = showBible;
  store.writeJsonArtifact('01_show_bible.json', showBible);
  store.markStageCompleted(manifest, 'stage1_analyze', state);
  return { showBible };
};
