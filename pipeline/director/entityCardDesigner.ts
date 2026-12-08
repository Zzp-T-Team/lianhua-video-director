import { normalizeCharacterVoiceProfile } from '../../src/characterVoiceProfile';
import type { Character, ImageVariant, Location, Prop, Scene } from '../../src/types';
import type { TextPoolRouter } from '../adapters/textPoolRouter';
import type { CharacterCostumeStatePlan, EntityCardPlan, ShowBiblePlan } from '../types';

const ALLOWED_CHAR_VARIANTS = new Set<ImageVariant>(['five-view', 'portrait', 'half-body', 'full-body']);
const ALLOWED_LOC_VARIANTS = new Set<ImageVariant>(['landscape', 'snapshot']);
const ALLOWED_PROP_VARIANTS = new Set<ImageVariant>(['close-up', 'three-view']);

const cleanStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const normalizeCostumeStates = (raw: unknown): CharacterCostumeStatePlan[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const out: CharacterCostumeStatePlan[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawKey = cleanStr(rec.stateKey);
    const label = cleanStr(rec.label);
    const outfit = cleanStr(rec.outfit);
    if (!rawKey || !outfit) continue;
    const stateKey = rawKey.replace(/[^a-zA-Z0-9_-]+/g, '_').toLowerCase();
    if (!stateKey || seen.has(stateKey)) continue;
    seen.add(stateKey);
    const variant =
      typeof rec.cardVariant === 'string' && ALLOWED_CHAR_VARIANTS.has(rec.cardVariant as ImageVariant)
        ? (rec.cardVariant as ImageVariant)
        : 'full-body';
    out.push({
      stateKey,
      label: label || rawKey,
      outfit,
      cardVariant: variant,
    });
  }
  return out.length > 0 ? out.slice(0, 3) : undefined;
};

const CROWD_ENTITY_NAME_RE = /^(?:众|多名|数名|几名|两名|三名|四名|一群|诸|众位)/u;

export const validateAndNormalizeEntityCardPlan = (
  raw: Record<string, unknown>,
  entities: { characters: Character[]; locations: Location[]; props: Prop[]; scenes: Scene[]; aspectRatio?: string },
): EntityCardPlan => {
  const charSceneCount = new Map<string, number>();
  for (const scene of entities.scenes) {
    for (const cid of scene.characterIds || []) {
      charSceneCount.set(cid, (charSceneCount.get(cid) || 0) + 1);
    }
  }

  const rawChars = new Map<string, Record<string, unknown>>();
  for (const item of Array.isArray(raw.characters) ? raw.characters : []) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const id = cleanStr(rec.characterId) || cleanStr(rec.id);
      const name = cleanStr(rec.name);
      if (id) rawChars.set(id, rec);
      if (name) rawChars.set(`name:${name}`, rec);
    }
  }

  const isVertical =
    entities.aspectRatio === '9:16' ||
    entities.aspectRatio === '3:4' ||
    entities.aspectRatio === '9:21';

  const characters = entities.characters.map((c) => {
    const patch = rawChars.get(c.id) || rawChars.get(`name:${c.name}`) || {};
    const requestedVariants = Array.isArray(patch.cardVariants)
      ? patch.cardVariants.filter(
          (v): v is ImageVariant =>
            typeof v === 'string' &&
            ALLOWED_CHAR_VARIANTS.has(v as ImageVariant) &&
            !(isVertical && v === 'five-view'),
        )
      : [];
    const costumeStates = normalizeCostumeStates(patch.costumeStates);
    const isCrowdEntity = CROWD_ENTITY_NAME_RE.test(c.name.trim()) || /们$/u.test(c.name.trim());
    // Prefer single-figure full-body portrait so Ref2VA gets full-resolution facial features instead of shrunken multi-panel thumbnails.
    // Skip generating single-person cards for plural crowd entities (e.g. "众修士", "两名孩童").
    // In vertical drama mode, keep character cards single-frame vertical ('full-body'/'portrait') to prevent horizontal multi-panel aspect violations.
    const cardVariants: ImageVariant[] = isCrowdEntity
      ? []
      : costumeStates?.length
        ? requestedVariants.filter((v) => v !== 'full-body').slice(0, 1)
        : requestedVariants.length > 0
          ? requestedVariants.slice(0, 2)
          : ['full-body'];
    return {
      characterId: c.id,
      name: c.name,
      gender: cleanStr(patch.gender),
      apparentAge: cleanStr(patch.apparentAge),
      height: cleanStr(patch.height),
      race: cleanStr(patch.race),
      appearance: cleanStr(patch.appearance),
      outfit: cleanStr(patch.outfit),
      signatureProps: cleanStr(patch.signatureProps),
      personality: cleanStr(patch.personality),
      motionHabits: cleanStr(patch.motionHabits),
      anchor: cleanStr(patch.anchor),
      negativeContinuity: cleanStr(patch.negativeContinuity),
      voiceProfile: normalizeCharacterVoiceProfile(patch.voiceProfile) || c.voiceProfile,
      cardVariants,
      ...(costumeStates ? { costumeStates } : {}),
    };
  });

  const rawLocs = new Map<string, Record<string, unknown>>();
  for (const item of Array.isArray(raw.locations) ? raw.locations : []) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const id = cleanStr(rec.locationId) || cleanStr(rec.id);
      const name = cleanStr(rec.name);
      if (id) rawLocs.set(id, rec);
      if (name) rawLocs.set(`name:${name}`, rec);
    }
  }

  const locations = entities.locations.map((l) => {
    const patch = rawLocs.get(l.id) || rawLocs.get(`name:${l.name}`) || {};
    const requestedVariants = Array.isArray(patch.cardVariants)
      ? patch.cardVariants.filter((v): v is ImageVariant => typeof v === 'string' && ALLOWED_LOC_VARIANTS.has(v as ImageVariant))
      : [];
    return {
      locationId: l.id,
      name: l.name,
      description: cleanStr(patch.description),
      timeWeather: cleanStr(patch.timeWeather),
      lighting: cleanStr(patch.lighting),
      palette: cleanStr(patch.palette),
      fixedProps: cleanStr(patch.fixedProps),
      anchor: cleanStr(patch.anchor),
      cardVariants: (requestedVariants.length > 0 ? requestedVariants.slice(0, 1) : ['landscape']) as ImageVariant[],
    };
  });

  const rawProps = new Map<string, Record<string, unknown>>();
  for (const item of Array.isArray(raw.props) ? raw.props : []) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const id = cleanStr(rec.propId) || cleanStr(rec.id);
      const name = cleanStr(rec.name);
      if (id) rawProps.set(id, rec);
      if (name) rawProps.set(`name:${name}`, rec);
    }
  }

  const props = entities.props.map((p) => {
    const patch = rawProps.get(p.id) || rawProps.get(`name:${p.name}`) || {};
    const requestedVariants = Array.isArray(patch.cardVariants)
      ? patch.cardVariants.filter((v): v is ImageVariant => typeof v === 'string' && ALLOWED_PROP_VARIANTS.has(v as ImageVariant))
      : [];
    return {
      propId: p.id,
      name: p.name,
      category: cleanStr(patch.category),
      material: cleanStr(patch.material),
      appearance: cleanStr(patch.appearance),
      effect: cleanStr(patch.effect),
      stateRules: cleanStr(patch.stateRules),
      cardVariants: requestedVariants.slice(0, 1),
    };
  });

  return {
    version: 1,
    characters,
    locations,
    props,
    rationale: cleanStr(raw.rationale) || '已按视觉圣经补全人物、场景与道具视觉设定卡并规划出图变体。',
  };
};

export const designEntityCardsWithDirector = async (input: {
  router: TextPoolRouter;
  showBible: ShowBiblePlan;
  characters: Character[];
  locations: Location[];
  props: Prop[];
  scenes: Scene[];
}): Promise<EntityCardPlan> => {
  const { router, showBible, characters, locations, props, scenes } = input;

  const isVertical = showBible.aspectRatio === '9:16' || showBible.aspectRatio === '3:4';

  const systemPrompt = [
    '你是短剧美术总监与选角造型指导，负责为「莲华图像工作台」完善人物卡、场景空镜卡与关键道具卡，并决定每个实体要生成的参考图变体，供后续 image2 生图与 MiniMax H3 Ref2VA 主体锁定使用。',
    '核心要求：',
    isVertical
      ? '1. 人物卡与清晰度优先（竖屏强制单人卡）：必须写出高辨识度、可拍摄的具体外貌（精确五官年龄、发型及明确左右分缝、身高体态）、具体服饰（材质、颜色、剪裁）以及清晰的 voiceProfile。竖屏 9:16 主力参考固定使用清晰单人竖屏全身卡 ["full-body"]，禁止为任何角色生成横屏 "five-view" 多视图以免画幅冲突与缩略图人脸糊化；所有有对白或正面戏份的具名人物与关键长辈/店老板均须保留独立清晰人设。'
      : '1. 人物卡与清晰度优先：必须写出高辨识度、可拍摄的具体外貌（精确五官年龄、发型及分缝、身高体态）、具体服饰（材质、颜色、剪裁）以及清晰的 voiceProfile。单人主力参考优先用清晰全身卡 ["full-body"]。',
    '2. 跨场/跨集换装状态（costumeStates，关键！）：若某核心角色在不同场次有截然不同的着装（例如「夜间血衣背心+白衣」vs「次日深灰吊带睡裙」），必须显式拆出 costumeStates（每套给出 ascii stateKey、中文 label、完整 outfit 与 cardVariant:"full-body"），由系统为每套服装单独出图；绝不允许靠单张日装图配文字“不要用日装”去硬撑夜戏！',
    isVertical
      ? '3. 场景空镜卡（强制 9:16 竖屏纵深构图与可复用干净底图）：所有核心场景固定选 ["landscape"]（即无人空镜资产），description 必须按竖屏 9:16“前景地面/桌面 → 中景核心陈设 → 远景建筑门窗与主光源”的纵深透视撰写；只保留固定建筑、路灯、台阶、地面材质与常设家具，严禁把一次性剧情小道具（礼品袋、散落食物、跌落铜钱、碎碗、临时手机等）提前画死在可复用场景空镜中，亦不放置易引发重影的落地大镜子。'
      : '3. 场景卡：每个核心场景选 ["landscape"]（严格无人空镜，只写固定建筑、陈设、色调与光影，不提前画死一次性移动小道具），严禁在场景描述中写人物。',
    '4. 道具卡：只为推动剧情的核心道具选 ["close-up"]，普通背景小物件 cardVariants 留空 []。',
    '5. 严禁写油画肌理、雾气朦胧等涂抹词汇；确保实拍高清材质纹理。',
    '6. 未成年/儿童与伤病角色合规描写：儿童或未成年角色严禁使用“布罩蒙眼、布带绕后脑打结、捆绑、裸露”等易被误判的措辞，盲眼或眼伤统一改写为“佩戴白色无菌医用眼科纱布贴”或“佩戴深色圆框护目镜”，服饰保持干净合家欢日常穿搭，人物定妆卡聚焦五官与服装基准，不在底卡提示词里堆砌血迹暴力描写。',
    '只输出严格合法的 JSON 对象。',
  ].join('\n');

  const userPayload = {
    showBible,
    characters: characters.map((c) => ({
      characterId: c.id,
      name: c.name,
      gender: c.gender,
      apparentAge: c.apparentAge,
      height: c.height,
      race: c.race,
      appearance: c.appearance,
      outfit: c.outfit,
      signatureProps: c.signatureProps,
      personality: c.personality,
      motionHabits: c.motionHabits,
      anchor: c.anchor,
    })),
    locations: locations.map((l) => ({
      locationId: l.id,
      name: l.name,
      description: l.description,
      timeWeather: l.timeWeather,
      lighting: l.lighting,
      palette: l.palette,
      fixedProps: l.fixedProps,
    })),
    props: props.map((p) => ({
      propId: p.id,
      name: p.name,
      category: p.category,
      material: p.material,
      appearance: p.appearance,
    })),
    sceneSummary: scenes.map((s) => ({
      title: s.title,
      locationId: s.locationId,
      characterIds: s.characterIds,
      summary: s.summary,
    })),
    outputSchema: {
      characters: [
        {
          characterId: 'string',
          name: 'string',
          gender: 'string',
          apparentAge: 'string',
          height: 'string',
          race: 'string',
          appearance: 'string (concrete face, hair, skin, build)',
          outfit: 'string (concrete color, fabric, cut, shoes)',
          signatureProps: 'string',
          personality: 'string',
          motionHabits: 'string',
          anchor: 'string (1-line visual consistency anchor)',
          negativeContinuity: 'string (avoid drift traits)',
          voiceProfile: {
            version: 1,
            perceivedAge: 'string',
            timbre: 'string',
            language: 'Chinese',
            style: 'string',
            source: 'story',
          },
          cardVariants: "Array<'full-body' | 'five-view' | 'portrait'> (use [] if costumeStates covers all outfits)",
          costumeStates: [
            {
              stateKey: 'optional ascii key e.g. night_bloodied or day_nightdress (only when outfit changes cleanly across scenes)',
              label: 'string',
              outfit: 'complete outfit description for this scene state',
              cardVariant: "'full-body'",
            },
          ],
        },
      ],
      locations: [
        {
          locationId: 'string',
          name: 'string',
          description: 'string (unmanned environment architecture & layout)',
          timeWeather: 'string',
          lighting: 'string',
          palette: 'string',
          fixedProps: 'string',
          anchor: 'string',
          cardVariants: "Array<'landscape'>",
        },
      ],
      props: [
        {
          propId: 'string',
          name: 'string',
          category: 'string',
          material: 'string',
          appearance: 'string',
          stateRules: 'string',
          cardVariants: "Array<'close-up' | 'three-view'>",
        },
      ],
      rationale: 'string',
    },
  };

  const raw = await router.requestJson<Record<string, unknown>>(
    'director',
    'stage2_assets',
    'designEntityCards',
    systemPrompt,
    JSON.stringify(userPayload, null, 2),
    ['characters', 'locations'],
  );

  return validateAndNormalizeEntityCardPlan(raw, {
    characters,
    locations,
    props,
    scenes,
    aspectRatio: showBible.aspectRatio,
  });
};
