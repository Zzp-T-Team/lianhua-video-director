import assert from 'node:assert/strict';
import { cameraTermOptions, lightingTermOptions } from '../../src/directorPresets';
import { validateAndNormalizeShowBible } from '../director/showBiblePlanner';
import { validateAndNormalizeEntityCardPlan } from '../director/entityCardDesigner';
import { validateAndNormalizeEpisodeDirection } from '../director/segmentMicroDirector';
import { parseScreenwriterMarkdown } from '../adapters/scriptSource';
import { snapDurationToH3Grid } from '../adapters/clusterH3Adapter';
import {
  resolveSegmentRuntimeReferenceEntries,
  sanitizeVisualStyleForVideo,
  selectSegmentCharacters,
  shouldIncludeLocationPlate,
} from '../runtime/referencePolicy';
import { readH3DeliveryEnvelope } from '../../src/h3IdentityBindings';
import { renderPromptTranslationDocument, type PromptTranslationDocument } from '../../src/promptTranslationDocument';
import { auditPipelineRun, conveneMultiModelCouncil, POOL_DISCUSSANT_MEMBERS, assertPoolAllowedModel } from '../research/multiModelCouncil';
import { dedupeCrossCharacterAliases, extractExplicitScriptCastNames } from '../stages/stage1_analyze';
import { renderH3PerformancePlan } from '../../src/h3PerformancePlan';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Character, Location, Project, ReferenceAsset, VideoSequencePlan } from '../../src/types';

// 1. H3 24fps 17n+5 frame-grid snapping
assert.equal(snapDurationToH3Grid(5), Number((124 / 24).toFixed(6)));
assert.equal(snapDurationToH3Grid(8), 8); // 192 = 17*11 + 5 exact!
assert.equal(snapDurationToH3Grid(10), Number((243 / 24).toFixed(6)));

// 2. ShowBible normalization snaps invalid/unknown presets safely to Lianhua built-ins
const bible = validateAndNormalizeShowBible(
  {
    showTitle: '测试竖屏短剧',
    directorStyleId: 'wong_kar_wai',
    visualStyle: 'short_drama',
    defaultWorkflow: 'drama',
    defaultPace: 'tight',
    globalVisualBible: '竖屏高对比都市短剧电影感',
  },
  {
    showTitle: '测试竖屏短剧',
    aspectRatio: '9:16',
    resolution: '768P',
    segmentDurationSec: 8,
    audioMode: 'stereo',
  },
);
assert.equal(bible.directorStyleId, 'wong_kar_wai');
assert.equal(bible.visualStyle, '短剧质感');
assert.equal(bible.aspectRatio, '9:16');
assert.equal(bible.segmentDurationSec, 8);

// 3. EntityCardPlan validation & voiceProfile normalization
const chars: Character[] = [
  {
    id: 'c1', name: '许洛薇', gender: '女', apparentAge: '25岁', race: '人类',
    appearance: '', outfit: '', signatureProps: '', personality: '', motionHabits: '',
    anchor: '', negativeContinuity: '', assetIds: [],
  },
];
const locs: Location[] = [
  {
    id: 'l1', name: '婚礼大厅', description: '', timeWeather: '', lighting: '',
    palette: '', fixedProps: '', anchor: '', assetIds: [],
  },
];
const cardPlan = validateAndNormalizeEntityCardPlan(
  {
    characters: [{
      characterId: 'c1',
      name: '许洛薇',
      appearance: '黑长卷发，鹅蛋脸，泪光泛红',
      outfit: '白色抹胸婚纱',
      voiceProfile: { version: 1, perceivedAge: '25岁女性', timbre: '清亮坚定', language: 'Chinese', source: 'story' },
      cardVariants: ['five-view', 'invalid-variant'],
    }],
    locations: [{ locationId: 'l1', name: '婚礼大厅', description: '豪华酒店宴会厅', cardVariants: ['landscape'] }],
    props: [],
  },
  { characters: chars, locations: locs, props: [], scenes: [] },
);
assert.deepEqual(cardPlan.characters[0].cardVariants, ['five-view']);
assert.equal(cardPlan.characters[0].voiceProfile?.timbre, '清亮坚定');
assert.deepEqual(cardPlan.locations[0].cardVariants, ['landscape']);

// 4. Episode micro-direction enforces Lianhua 21 camera / 17 lighting vocab + tail-chaining rules
const fakePlan: VideoSequencePlan = {
  id: 'plan1', title: '第1集', sourceStoryTitle: '第1集', sourceStoryContent: '测试',
  durationMode: 'ai-estimated', fitStatus: 'balanced',
  totalDurationSec: 16, segmentDurationSec: 8, segmentationMode: 'natural',
  segments: [
    {
      id: 'seg1', index: 1, title: '开场', globalStartSec: 0, globalEndSec: 8, durationSec: 8,
      sourceSceneIds: [], sourceBeatIds: [], content: '开场对峙', summary: '开场', narrativePurpose: '建立冲突',
      entryState: '站立', exitState: '抬头', transitionHint: '继续', boundaryReason: '自然',
      continuityPack: '主体：许洛薇；地点：婚礼大厅',
      status: 'planned',
    },
    {
      id: 'seg2', index: 2, title: '反击', globalStartSec: 8, globalEndSec: 16, durationSec: 8,
      sourceSceneIds: [], sourceBeatIds: [], content: '反击台词', summary: '反击', narrativePurpose: '情绪推进',
      entryState: '抬头', exitState: '转身离开', transitionHint: '切场', boundaryReason: '自然',
      continuityPack: '主体：许洛薇；地点：婚礼大厅',
      status: 'planned',
    },
  ],
  createdAt: Date.now(), updatedAt: Date.now(),
};
const epDir = validateAndNormalizeEpisodeDirection(
  {
    segments: [
      {
        segmentId: 'seg1', segmentIndex: 1, sceneCutGroupId: 'scene1', isSceneOpening: true,
        cameraTerms: [cameraTermOptions[0], '不存在的运镜'],
        lightingTerms: [lightingTermOptions[0], '假光影'],
        focusCharacterNames: ['许洛薇', '不存在的人'],
        focusLocationName: '婚礼大厅',
      },
      {
        segmentId: 'seg2', segmentIndex: 2, sceneCutGroupId: 'scene1', isSceneOpening: false,
        cameraTerms: [cameraTermOptions[5]],
        lightingTerms: [lightingTermOptions[1]],
        focusCharacterNames: ['许洛薇'],
        focusLocationName: '婚礼大厅',
      },
    ],
  },
  {
    episodeNumber: 1,
    chapterId: 'ch1',
    plan: fakePlan,
    showBible: bible,
    clusterH3: {
      mode: 'mock', preferredTaskMode: 'ref2va', maxReferenceImages: 4,
      defaultDurationSec: 8, aspectRatio: '9:16', megapixels: 0.5, promptLanguage: 'en', maxConcurrency: 1,
    },
    characters: chars,
    locations: locs,
  },
);
assert.deepEqual(epDir.segments[0].cameraTerms, [cameraTermOptions[0]]);
assert.deepEqual(epDir.segments[0].lightingTerms, [lightingTermOptions[0]]);
assert.equal(epDir.segments[0].generateFirstFrame, true);
assert.equal(epDir.segments[0].chainFromPreviousTail, false);
assert.equal(epDir.segments[1].generateFirstFrame, false);
assert.equal(epDir.segments[1].chainFromPreviousTail, true);

// 5. Screenwriter markdown parser
const sampleMd = `
# 测试短剧

## 二 逐集概述
### 第4集 决裂
概述内容4
### 第5集 反杀
概述内容5

## 三 逐集正式剧本
### 第4集 决裂
**第1场｜00:00—01:02**
△女主摔下合同。
### 第5集 反杀
**第1场｜00:00—00:58**
△女主冷笑转身。
`;
const eps = parseScreenwriterMarkdown({
  bookId: 'b1', bookTitle: '测试短剧', markdown: sampleMd, episodes: [4, 5],
});
assert.equal(eps.length, 2);
assert.equal(eps[0].annotatedDurationSec, 62);
assert.equal(eps[1].annotatedDurationSec, 58);

// 6. Sanitizer, costume-state routing, and needsLocationPlate gating
assert.equal(
  sanitizeVisualStyleForVideo('精细明暗画法、雾气层次和古老油画般表面'),
  '精细明暗画法、通透空气层次和锐利电影实拍高清质感',
);

const cardWithCostumes = validateAndNormalizeEntityCardPlan(
  {
    characters: [{
      characterId: 'c1',
      name: '许洛薇',
      cardVariants: ['full-body'],
      costumeStates: [
        { stateKey: 'night_bloodied', label: '夜戏血衣', outfit: '沾血灰背心', cardVariant: 'full-body' },
        { stateKey: 'day_dress', label: '日装长裙', outfit: '深灰睡裙', cardVariant: 'full-body' },
      ],
    }],
    locations: [{ locationId: 'l1', name: '婚礼大厅', cardVariants: ['landscape'] }],
    props: [],
  },
  { characters: chars, locations: locs, props: [], scenes: [] },
);
assert.equal(cardWithCostumes.characters[0].costumeStates?.length, 2);

const assetNight: ReferenceAsset = {
  id: 'a_night', name: '夜衣', type: 'character', role: 'character', referenceRole: 'character',
  source: 'generated', mediaType: 'image', relativePath: 'image/night.png', imageVariant: 'full-body',
  sourceEntityId: 'c1', tags: ['costume:night_bloodied'], createdAt: 1, updatedAt: 1,
};
const assetDay: ReferenceAsset = {
  id: 'a_day', name: '日衣', type: 'character', role: 'character', referenceRole: 'character',
  source: 'generated', mediaType: 'image', relativePath: 'image/day.png', imageVariant: 'full-body',
  sourceEntityId: 'c1', tags: ['costume:day_dress'], createdAt: 1, updatedAt: 1,
};
const assetLoc: ReferenceAsset = {
  id: 'a_loc', name: '厅景', type: 'location', role: 'scene', referenceRole: 'scene',
  source: 'generated', mediaType: 'image', relativePath: 'image/loc.png', imageVariant: 'landscape',
  sourceEntityId: 'l1', tags: [], createdAt: 1, updatedAt: 1,
};
const assetTail: ReferenceAsset = {
  id: 'a_tail', name: '尾帧', type: 'first-frame', role: 'first-frame', referenceRole: 'first-frame',
  source: 'generated', mediaType: 'image', relativePath: 'image/tail.png', imageVariant: 'first-frame',
  tags: ['extracted-tail-frame'], createdAt: 1, updatedAt: 1,
};

const mockProject = {
  characters: [{ ...chars[0], assetIds: ['a_night', 'a_day'] }],
  locations: [{ ...locs[0], assetIds: ['a_loc'] }],
  assets: [assetNight, assetDay, assetLoc, assetTail],
} as unknown as Project;

const openingSpec = {
  ...epDir.segments[0],
  characterCostumeStates: { 许洛薇: 'night_bloodied' },
  needsLocationPlate: true,
};
assert.equal(shouldIncludeLocationPlate(openingSpec), true);
const openRefs = resolveSegmentRuntimeReferenceEntries({
  project: mockProject,
  spec: openingSpec,
  maxRefs: 4,
});
assert.deepEqual(openRefs.entries.map((e) => e.asset.id), ['a_night', 'a_loc']);

const closeContSpec = {
  ...epDir.segments[1],
  characterCostumeStates: { 许洛薇: 'day_dress' },
  needsLocationPlate: false,
};
assert.equal(shouldIncludeLocationPlate(closeContSpec), false);
const contRefs = resolveSegmentRuntimeReferenceEntries({
  project: mockProject,
  spec: closeContSpec,
  previousTailAsset: assetTail,
  maxRefs: 4,
});
assert.deepEqual(contRefs.entries.map((e) => e.asset.id), ['a_tail', 'a_day']);

// 7. Regression tests for nested/malformed H3 envelope unwrap, loose translation JSON, and segment character scoping
assert.throws(
  () => readH3DeliveryEnvelope('{"h3Prompt":"subject_definitions:\\n[Shot 1] text","identityBindings":{"version":1,"characters":[]}},"sceneCast":[]}', { acceptAiAuthoredContent: true }),
  /完整JSON/,
);
const unwrappedNested = readH3DeliveryEnvelope(JSON.stringify({
  h3Prompt: JSON.stringify({
    h3Prompt: 'subject_definitions:\n<Subject 1> is 莉迪娅\n\ndetailed_description:\n[Shot 1]\n动作\n\noverall_soundscape:\n安静\n\nnon_diegetic_music:\nN/A',
  }),
}), { acceptAiAuthoredContent: true });
assert.equal(unwrappedNested.h3Prompt.startsWith('subject_definitions:'), true);

const testDoc = {
  version: 1,
  sourcePrompt: '中文动作',
  characters: [],
  atoms: [{ kind: 'slot', id: 'slot-1', sourceStart: 0, sourceEnd: 4, sourceText: '中文动作', before: '', after: '', groupId: 'g1', groupSourceText: '中文动作', protectedText: [] }],
  slots: [{ kind: 'slot', id: 'slot-1', sourceStart: 0, sourceEnd: 4, sourceText: '中文动作', before: '', after: '', groupId: 'g1', groupSourceText: '中文动作', protectedText: [] }],
  groups: [],
  utterances: [],
  events: [],
  identityAnchors: [],
  eventAnchors: [],
} as unknown as PromptTranslationDocument;
const renderedLoose = renderPromptTranslationDocument(testDoc, 'Result:\n{"translations":[{"slotId":"slot-1","translation":"English action."}]}');
assert.equal(renderedLoose.prompt, 'English action.');

assert.equal(
  sanitizeVisualStyleForVideo('自然景深，不使用油画表面、锐利电影实拍高清质感。'),
  '自然景深。',
);

const scopedChars = selectSegmentCharacters({
  characters: [
    ...chars,
    { ...chars[0], id: 'c_king', name: '索伦', baseName: '索伦', aliases: [] },
    { ...chars[0], id: 'c_guard', name: '兜帽龙卫（未具名）', baseName: '兜帽龙卫（未具名）', aliases: [] },
  ],
  spec: { ...epDir.segments[1], focusCharacterNames: ['许洛薇', '兜帽龙卫（未具名）'] },
  refAssets: [],
  segmentStory: '兜帽龙卫弯腰靠近许洛薇。',
});
assert.deepEqual(scopedChars.map((c) => c.name), ['许洛薇', '兜帽龙卫（未具名）']);

const emptyShotChars = selectSegmentCharacters({
  characters: [
    ...chars,
    { ...chars[0], id: 'c_king', name: '索伦', baseName: '索伦', aliases: [] },
  ],
  spec: { ...epDir.segments[0], focusCharacterNames: [] },
  refAssets: [],
  segmentStory: '清晨城堡正面尖塔台阶空镜，没有索伦出现。',
});
assert.deepEqual(emptyShotChars, []);

// 8. Multi-Model Critic Council audit + mock synthesis verification
const tmpCouncilRun = fs.mkdtempSync(path.join(os.tmpdir(), 'lianhua-council-'));
fs.mkdirSync(path.join(tmpCouncilRun, 'deliverables', 'prompts'), { recursive: true });
fs.writeFileSync(path.join(tmpCouncilRun, 'manifest.json'), JSON.stringify({
  runId: 'mock-council-test', createdAt: '2026-12-04T00:00:00Z', updatedAt: '2026-12-04T00:00:00Z',
  completedStages: ['stage7_assemble'], episodes: [{ episodeNumber: 1, episodeTitle: 'Ep1', chapterId: 'c1' }],
  directionPlans: {}, clips: [{ durationSec: 8, width: 672, height: 1216 }],
}));
fs.writeFileSync(path.join(tmpCouncilRun, 'deliverables', 'prompts', 'ep01_seg01.en.txt'),
  'subject_definitions:\n<Subject 1> is Heroine: slender.\ndetailed_description:\n[Shot 1]\nFrom 0.00 to 2.00 seconds of this clip, action.\nFrom 2.00 to 4.00 seconds of this clip, action.\noverall_soundscape:\nQuiet.\nnon_diegetic_music:\nN/A');
const councilAudit = auditPipelineRun(tmpCouncilRun);
assert.equal(councilAudit.clipCount, 1);
assert.equal(councilAudit.promptMetrics[0].leftoverCjk, 0);
assert.throws(() => assertPoolAllowedModel('claude-opus-5-5-high'), /Quota policy violation/);
assert.throws(() => assertPoolAllowedModel('gemini-neon'), /Quota policy violation/);
assert.doesNotThrow(() => assertPoolAllowedModel('gpt-6.2-sol'));
assert.doesNotThrow(() => assertPoolAllowedModel('deepseek-v4.1-flash'));
assert.doesNotThrow(() => assertPoolAllowedModel('glm-5.3-flash'));

const poolModelsCalled: string[] = [];
const mockCouncilRes = await conveneMultiModelCouncil({
  runDir: tmpCouncilRun,
  config: {
    runId: 'mock-council-test',
    runDir: tmpCouncilRun,
    scriptSource: { mode: 'local_file', bookId: 'b', episodes: [1] },
    textPool: {
      director: { enabled: true, provider: 'openai_compatible', baseUrl: 'http://x', apiKey: 'k', model: 'gpt-6.2-sol', temperature: 0.3, maxTokens: 4096, vision: true },
      worker: { enabled: true, provider: 'openai_compatible', baseUrl: 'http://x', apiKey: 'k', model: 'gpt-6.1-sol', temperature: 0.3, maxTokens: 4096, vision: false },
    },
    imagePool: { enabled: true, backend: 'openai', imageProtocol: 'openai-compatible', baseUrl: 'http://x', apiKey: 'k', model: 'gpt-image-2', workflowJson: '', comfyuiPathMode: 'preset', comfyuiPromptPath: '/prompt', comfyuiWorkflows: [], activeComfyuiWorkflowId: null },
    clusterH3: {
      mode: 'mock', preferredTaskMode: 'ref2va', maxReferenceImages: 4,
      defaultDurationSec: 8, aspectRatio: '9:16', megapixels: 0.8, promptLanguage: 'en', maxConcurrency: 1,
    },
    generation: { aspectRatio: '9:16', resolution: '768P', segmentDurationSec: 8, audioMode: 'stereo', targetTotalDurationSec: 64, tailSelectionMode: 'ai-assisted' },
  },
  requestFn: async ({ model }) => {
    assertPoolAllowedModel(model);
    poolModelsCalled.push(model);
    return JSON.stringify({
      scores: { visualSharpness: 8.5, verticalFraming: 9, continuity: 8, storyFidelity: 8.5, promptHygiene: 9 },
      strengths: ['Sharp 9:16'],
      defects: [],
      rawSummary: `${model} pool critique`,
    });
  },
  deputyDecisionFn: async ({ bundle }) => ({
    model: 'Gemini Neon',
    quotaSource: 'antigravity_account_quota',
    scores: { visualSharpness: 8.5, verticalFraming: 9, continuity: 8, storyFidelity: 8.5, promptHygiene: 9 },
    keyObservations: [`Reviewed ${bundle.memberCritiques.length} pool discussants`],
    recommendedPriorities: [],
    agreementsWithPool: ['Sharp 9:16'],
    challengesToPool: [],
    summary: 'Deputy Neon verification ok',
  }),
  primaryDecisionFn: async ({ deputyReview }) => ({
    model: 'Claude 5.5 Opus (High)',
    quotaSource: 'antigravity_account_quota',
    overallScores: { visualSharpness: 8.5, verticalFraming: 9, continuity: 8, storyFidelity: 8.5, promptHygiene: 9, average: 8.6 },
    executiveSummary: `Primary Opus decision aligned with ${deputyReview.model}`,
    consensusFindings: [],
    deputyAlignmentNotes: ['Aligned'],
    disagreementsOrNuances: [],
    nextLoopActions: ['Keep iterating'],
  }),
});
assert.deepEqual(poolModelsCalled, POOL_DISCUSSANT_MEMBERS.map((m) => m.model));
assert.equal(mockCouncilRes.minutes.deputyReview.model, 'Gemini Neon');
assert.equal(mockCouncilRes.minutes.deputyReview.quotaSource, 'antigravity_account_quota');
assert.equal(mockCouncilRes.minutes.synthesis.model, 'Claude 5.5 Opus (High)');
assert.equal(mockCouncilRes.minutes.synthesis.quotaSource, 'antigravity_account_quota');
assert.equal(mockCouncilRes.minutes.synthesis.overallScores.average, 8.6);
assert.equal(fs.existsSync(mockCouncilRes.reportPath), true);
fs.rmSync(tmpCouncilRun, { recursive: true, force: true });

// 9. V3 ResearchLoop checks: camera-streak alternation, chained lighting continuity, and empty sound suppression
const streakPlan: VideoSequencePlan = {
  ...fakePlan,
  segments: [
    { ...fakePlan.segments[0], id: 's1', index: 1, content: '对话1' },
    { ...fakePlan.segments[1], id: 's2', index: 2, content: '对话2' },
    { ...fakePlan.segments[1], id: 's3', index: 3, content: '对峙特写3' },
    { ...fakePlan.segments[1], id: 's4', index: 4, content: '他突然点亮烛台，金光照亮脸庞' },
  ],
};
const v3Dir = validateAndNormalizeEpisodeDirection(
  {
    segments: [
      { segmentId: 's1', segmentIndex: 1, sceneCutGroupId: 'scene1', isSceneOpening: true, cameraTerms: ['缓慢推镜'], lightingTerms: ['阴天柔光'] },
      { segmentId: 's2', segmentIndex: 2, sceneCutGroupId: 'scene1', isSceneOpening: false, cameraTerms: ['缓慢推镜'], lightingTerms: ['伦勃朗光'] },
      { segmentId: 's3', segmentIndex: 3, sceneCutGroupId: 'scene1', isSceneOpening: false, cameraTerms: ['缓慢推镜'], lightingTerms: ['伦勃朗光'] },
      { segmentId: 's4', segmentIndex: 4, sceneCutGroupId: 'scene1', isSceneOpening: false, cameraTerms: ['低角度仰拍'], lightingTerms: ['伦勃朗光'] },
    ],
  },
  {
    episodeNumber: 1, chapterId: 'ch1', plan: streakPlan, showBible: bible,
    clusterH3: { mode: 'mock', preferredTaskMode: 'ref2va', maxReferenceImages: 4, defaultDurationSec: 8, aspectRatio: '9:16', megapixels: 0.8, promptLanguage: 'en', maxConcurrency: 1 },
    characters: chars, locations: locs,
  },
);
assert.notEqual(v3Dir.segments[2].cameraTerms[0], '缓慢推镜');
assert.deepEqual(v3Dir.segments[1].lightingTerms, ['阴天柔光']);
assert.deepEqual(v3Dir.segments[3].lightingTerms, ['伦勃朗光']);

const renderedCleanSound = renderH3PerformancePlan({
  plan: {
    version: 1,
    timeBase: 'clip',
    overallSoundscape: 'Quiet.',
    nonDiegeticMusic: 'N/A',
    characters: [{ characterId: 'c1', name: '许洛薇', visualDescription: '', presence: 'offscreen' }],
    shots: [{
      shotIndex: 1,
      startSec: 0,
      visualDescription: 'Empty hall.',
      events: [
        { eventId: 'e1', kind: 'visual', startSec: 0, endSec: 2, description: 'Wind sweeps across the stones.', soundDescription: 'None' },
        { eventId: 'e2', kind: 'speech', dialogueId: 'd1', speakerCharacterIds: ['c1'], channel: 'inner-voice', text: '走。', language: 'Chinese', startSec: 2, endSec: 4 },
        { eventId: 'e3', kind: 'speech', dialogueId: 'd2', speakerCharacterIds: ['c1'], channel: 'inner-voice', text: '快走。', language: 'Chinese', startSec: 4, endSec: 6 },
      ],
    }],
  },
  characters: [{ characterId: 'c1', name: '许洛薇', referenceAnchor: 'Voice identity: 许洛薇' }],
  language: 'en',
  audioMode: 'stereo',
  mode: 'full-reference',
});
assert.equal(renderedCleanSound.prompt.includes('None.'), false);
assert.equal((renderedCleanSound.prompt.match(/Voice identity:\s*许洛薇/gu) || []).length, 1);

// 10. V4 cross-genre director & reference scheduling upgrades
const v4VerticalCards = validateAndNormalizeEntityCardPlan(
  {
    characters: [
      { characterId: 'c1', name: '陈长生', cardVariants: ['five-view', 'full-body'] },
    ],
    locations: [],
    props: [],
  },
  { characters: [chars[0]], locations: [], props: [], scenes: [], aspectRatio: '9:16' },
);
assert.deepEqual(v4VerticalCards.characters[0]?.cardVariants, ['full-body']);

const extraChar = { ...chars[0], id: 'c_zxl', name: '周秀兰', baseName: '周秀兰', aliases: [], assetIds: ['a_zxl'] };
const thirdChar = { ...chars[0], id: 'c_nn', name: '糯糯', baseName: '糯糯', aliases: [], assetIds: ['a_nn'] };
const v4OpenWithReservedScene = resolveSegmentRuntimeReferenceEntries({
  project: {
    ...mockProject,
    characters: [...mockProject.characters, extraChar, thirdChar],
    assets: [
      ...mockProject.assets,
      { id: 'a_zxl', kind: 'image', name: '周秀兰-full-body', url: '/tmp/zxl.png', width: 941, height: 1672, sourceEntityId: 'c_zxl', referenceRole: 'character' } as any,
      { id: 'a_nn', kind: 'image', name: '糯糯-full-body', url: '/tmp/nn.png', width: 941, height: 1672, sourceEntityId: 'c_nn', referenceRole: 'character' } as any,
    ],
  },
  spec: {
    ...openingSpec,
    focusCharacterNames: ['许洛薇', '周秀兰', '糯糯'],
  },
  extraCharacterNames: [],
  maxRefs: 3,
});
assert.deepEqual(v4OpenWithReservedScene.entries.map((e) => e.asset.id), ['a_night', 'a_zxl', 'a_loc']);

const v4FlashbackDir = validateAndNormalizeEpisodeDirection(
  {
    segments: [
      {
        segmentId: 'seg6',
        sceneCutGroupId: 'flash1',
        isSceneOpening: true,
        cameraTerms: ['缓慢推镜'],
        lightingTerms: ['暖色调'],
        focusCharacterNames: ['许洛薇'],
        focusLocationName: '城堡大厅',
        timelineTag: 'flashback',
      },
    ],
  },
  {
    episodeNumber: 1,
    chapterId: 'ch1',
    plan: {
      id: 'p_v4',
      bookId: 'b1',
      episodeId: 'ep1',
      title: 'ep1',
      createdAt: 1,
      updatedAt: 1,
      segments: [
        { id: 'seg6', index: 1, title: '40分钟前闪回', summary: '闪回记忆', durationSec: 8, semanticSource: { sceneDescription: '40分钟前' } } as any,
      ],
    } as any,
    showBible: bible,
    clusterH3: { maxReferenceImages: 5 } as any,
    characters: chars as any,
    locations: locs as any,
    entityCardPlan: cardWithCostumes,
  },
);
assert.equal(v4FlashbackDir.segments[0]?.timelineTag, 'flashback');
assert.match(v4FlashbackDir.segments[0]?.extraRequirement || '', /闪回时空标记/);

const renderedDedupVocal = renderH3PerformancePlan({
  plan: {
    version: 1,
    timeBase: 'clip',
    overallSoundscape: 'Quiet.',
    nonDiegeticMusic: 'N/A',
    shots: [{
      shotIndex: 1,
      startSec: 0,
      visualDescription: 'Hospital corridor.',
      events: [
        { eventId: 'v1', kind: 'vocal', speakerCharacterIds: ['c1'], channel: 'on-screen', vocalDescription: 'One startled cry.', startSec: 1.6, endSec: 3.0 },
        { eventId: 'v2', kind: 'vocal', speakerCharacterIds: ['c1'], channel: 'on-screen', vocalDescription: 'Duplicate cry text.', startSec: 1.6, endSec: 3.0, speakerAction: 'She freezes.' },
      ],
    }],
  },
  characters: [{ characterId: 'c1', name: '许洛薇', referenceAnchor: '<Subject 1> is 许洛薇.' }],
  language: 'en',
  audioMode: 'stereo',
  mode: 'full-reference',
});
assert.equal((renderedDedupVocal.prompt.match(/non-verbal vocal sound/gu) || []).length, 1);
assert.equal(renderedDedupVocal.prompt.includes('She freezes.'), true);
assert.equal(POOL_DISCUSSANT_MEMBERS.find((m) => m.model === 'glm-5.3-flash')?.maxTokens, 5120);

// 11. V5 vertical native i2va & Stage 1 script cast extraction
const extractedCast = extractExplicitScriptCastNames(
  '### 第1集\n出场人物：陆轻舟、陆建国、周秀兰、糯糯\n**陆轻舟（旁白）**：六年了。\n**糯糯**：好饿。',
);
assert.deepEqual(extractedCast, ['陆轻舟', '陆建国', '周秀兰', '糯糯']);

const scrubbedAliases = dedupeCrossCharacterAliases([
  { name: '陆建国', aliases: ['父亲', '老两口', '老人'] },
  { name: '周秀兰', aliases: ['母亲', '老两口', '老人'] },
]);
assert.deepEqual(scrubbedAliases, [
  { name: '陆建国', aliases: ['父亲'] },
  { name: '周秀兰', aliases: ['母亲'] },
]);

const v5AutoDir = validateAndNormalizeEpisodeDirection(
  {
    segments: [
      {
        segmentId: 's1',
        sceneCutGroupId: 'g1',
        isSceneOpening: true,
        cameraTerms: ['缓慢推镜'],
        lightingTerms: ['正午强光'],
        focusCharacterNames: ['许洛薇'],
        focusLocationName: '城堡大厅',
      },
      {
        segmentId: 's2',
        sceneCutGroupId: 'g1',
        isSceneOpening: false,
        chainFromPreviousTail: false,
        cameraTerms: ['固定镜头'],
        lightingTerms: ['正午强光'],
        focusCharacterNames: ['许洛薇'],
      },
    ],
  },
  {
    episodeNumber: 1,
    chapterId: 'ch1',
    plan: {
      id: 'p_v5',
      bookId: 'b1',
      episodeId: 'ep1',
      title: 'ep1',
      createdAt: 1,
      updatedAt: 1,
      segments: [
        { id: 's1', index: 1, title: '开场', summary: '开场', durationSec: 8 } as any,
        { id: 's2', index: 2, title: '切反打', summary: '切反打', durationSec: 8 } as any,
      ],
    } as any,
    showBible: bible,
    clusterH3: { maxReferenceImages: 4, preferredTaskMode: 'auto' } as any,
    characters: chars as any,
    locations: locs as any,
    entityCardPlan: cardWithCostumes,
  },
);
assert.equal(v5AutoDir.segments[0]?.taskMode, 'keyframe');
assert.equal(v5AutoDir.segments[0]?.generateFirstFrame, true);
assert.equal(v5AutoDir.segments[0]?.shotMode, 'exact');
assert.equal(v5AutoDir.segments[0]?.shotCount, 1);
assert.equal(v5AutoDir.segments[1]?.chainFromPreviousTail, false);
assert.equal(v5AutoDir.segments[1]?.generateFirstFrame, true);
assert.equal(v5AutoDir.segments[1]?.taskMode, 'keyframe');
assert.equal(v5AutoDir.segments[1]?.shotCount, 1);

// 12. V6 (ResearchLoop Round 2): ref2va locks shotCount=1 & high-risk prop/multi-actor/timeline shifts route to i2va pixel lock
const v6Round2Dir = validateAndNormalizeEpisodeDirection(
  {
    segments: [
      {
        segmentId: 'r2_s1',
        sceneCutGroupId: 'g1',
        isSceneOpening: true,
        cameraTerms: ['缓慢推镜'],
        lightingTerms: ['正午强光'],
        focusCharacterNames: ['许洛薇'],
        focusLocationName: '城堡大厅',
      },
      {
        segmentId: 'r2_s2',
        sceneCutGroupId: 'g1',
        isSceneOpening: false,
        chainFromPreviousTail: true,
        taskMode: 'ref2va',
        shotMode: 'exact',
        shotCount: 2,
        cameraTerms: ['微距特写'],
        lightingTerms: ['正午强光'],
        focusCharacterNames: ['许洛薇'],
        timelineTag: 'present',
      },
      {
        segmentId: 'r2_s3',
        sceneCutGroupId: 'g1',
        isSceneOpening: false,
        chainFromPreviousTail: true,
        taskMode: 'ref2va',
        shotMode: 'exact',
        shotCount: 2,
        cameraTerms: ['固定镜头'],
        lightingTerms: ['正午强光'],
        focusCharacterNames: ['许洛薇'],
        timelineTag: 'present',
      },
    ],
  },
  {
    episodeNumber: 1,
    chapterId: 'ch1',
    plan: {
      id: 'p_v6',
      bookId: 'b1',
      episodeId: 'ep1',
      title: 'ep1',
      createdAt: 1,
      updatedAt: 1,
      segments: [
        { id: 'r2_s1', index: 1, title: '开场', summary: '开场', durationSec: 8 } as any,
        { id: 'r2_s2', index: 2, title: '低头看手机', summary: '确认转账页面', durationSec: 8 } as any,
        { id: 'r2_s3', index: 3, title: '静默聆听', summary: '原地沉默反应', durationSec: 8 } as any,
      ],
    } as any,
    showBible: bible,
    clusterH3: { maxReferenceImages: 4, preferredTaskMode: 'auto' } as any,
    characters: chars as any,
    locations: locs as any,
    entityCardPlan: cardWithCostumes,
  },
);
assert.equal(v6Round2Dir.segments[1]?.taskMode, 'keyframe', 'phone/UI prop beats route to i2va pixel lock');
assert.equal(v6Round2Dir.segments[1]?.shotCount, 1);
assert.equal(v6Round2Dir.segments[2]?.taskMode, 'ref2va', 'calm single-actor same-timeline beat can remain ref2va');
assert.equal(v6Round2Dir.segments[2]?.shotCount, 1, 'ref2va also locks shotCount=1 to block 2-shot temporal jump cuts');

console.log('directorSchemas.test.ts PASSED');
