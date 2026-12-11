import { applySurgicalRetakePlanToDirection, buildSurgicalRetakePlan, parseDefectSegmentTargets } from '../director/retakePlanner';
import { estimateSegmentNaturalDuration } from '../director/segmentMicroDirector';
import { computeEpisodeExitWorldState } from '../runtime/worldState';
import { buildCommercialAssSubtitles, wrapVerticalSubtitleLines } from '../runtime/soundDesign';
import { injectThreeFieldH3AudioTimbreAnchors } from '../stages/stage6_videos';
import { computeSpeechFirstDurationFloorSec } from '../adapters/scriptSource';
import { attachCharacterVoiceAsset, selectDistinctTtsVoiceForCharacter } from '../adapters/voiceCastingAdapter';
import { inheritProductionBibleFromPreviousRun } from '../runtime/bibleInheritance';
import { PipelineProjectStore } from '../runtime/projectStore';
import { createInitialState } from '../../src/storage';
import { prepareVideoAudioDraft } from '../../src/videoAudioReferences';
import { estimateEpisodeDurationFromText } from '../adapters/scriptSource';
import { bindRunningHubAppTemplate } from '../adapters/clusterH3Adapter';
import { filterCharactersToBoundReferences, lockStaticCharacterCoreDna } from '../runtime/referencePolicy';
import { coalesceExcessiveH3TimeWindows } from '../stages/stage4_prompts';
import { buildEpisodeSrtSubtitles } from '../stages/stage7_assemble';
import { isFormattedShortDramaScript } from '../director/scriptAdapterAgent';
import { matchesSegmentSelector, ProducerTaskBoardManager } from '../director/producerTaskBoard';
import { buildDefaultConfig } from '../config';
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


// 13. Headless Multi-Agent Director Engine tests (Prose detection, plain TXT parser, Costume Ledger, Eyeline, Bound <Subject>, Time-window coalescing, SRT, TaskBoard)
assert.equal(isFormattedShortDramaScript('林晚推开沉重的红木大门，心里满是不甘与愤怒，六年来的委屈涌上心头。'), false);
assert.equal(isFormattedShortDramaScript('出场人物：林晚、顾沉\n**第1场｜00:00—00:16**\n△林晚摔下合同。\n**林晚**：签字吧。'), true);

const plainParsed = parseScreenwriterMarkdown({
  bookId: 'plain_novel',
  bookTitle: '逆袭短剧',
  markdown: '△林晚猛地推开大门。\n**林晚**：今天这笔账我们算清楚！\n△顾沉愕然抬头。\n**顾沉**：你怎么会在这里？',
});
assert.equal(plainParsed.length, 1);
assert.equal(plainParsed[0].episodeNumber, 1);
assert.ok((plainParsed[0].annotatedDurationSec || 0) >= 16);
assert.equal((plainParsed[0].annotatedDurationSec || 0) % 8, 0);
assert.ok(estimateEpisodeDurationFromText('这是一段大约两百字的小说散文叙事。'.repeat(20), 8) >= 16);

// Costume continuity ledger + 180-degree dialogue eyeline alternation
const ledgerPlan: VideoSequencePlan = {
  ...fakePlan,
  segments: [
    { ...fakePlan.segments[0], id: 'lg1', index: 1, content: '对峙开场' },
    { ...fakePlan.segments[1], id: 'lg2', index: 2, content: '原地沉默凝视' },
    { ...fakePlan.segments[1], id: 'lg3', index: 3, content: '对方回话' },
  ],
};
const twoChars: Character[] = [
  chars[0],
  { ...chars[0], id: 'c2', name: '顾沉' },
];
const ledgerDir = validateAndNormalizeEpisodeDirection(
  {
    segments: [
      {
        segmentId: 'lg1', segmentIndex: 1, sceneCutGroupId: 'scene1', isSceneOpening: true,
        focusCharacterNames: ['许洛薇'], characterCostumeStates: { 许洛薇: 'night_bloodied' },
      },
      {
        segmentId: 'lg2', segmentIndex: 2, sceneCutGroupId: 'scene1', isSceneOpening: false,
        focusCharacterNames: ['顾沉'],
      },
      {
        segmentId: 'lg3', segmentIndex: 3, sceneCutGroupId: 'scene1', isSceneOpening: false,
        focusCharacterNames: ['许洛薇'], // omitted characterCostumeStates -> must inherit night_bloodied!
      },
    ],
  },
  {
    episodeNumber: 1, chapterId: 'ch1', plan: ledgerPlan, showBible: bible,
    clusterH3: { mode: 'mock', preferredTaskMode: 'auto', maxReferenceImages: 4, defaultDurationSec: 8, aspectRatio: '9:16', megapixels: 0.8, promptLanguage: 'en', maxConcurrency: 1 },
    characters: twoChars, locations: locs, entityCardPlan: cardWithCostumes,
  },
);
assert.equal(ledgerDir.segments[0].dramaticFunction, 'hook');
assert.equal(ledgerDir.segments[2].dramaticFunction, 'cliffhanger');
assert.equal(ledgerDir.segments[2].characterCostumeStates?.['许洛薇'], 'night_bloodied', 'costume ledger carries forward active costume inside same scene');
assert.notEqual(ledgerDir.segments[1].eyelineHint, ledgerDir.segments[2].eyelineHint, 'reverse shots alternate 180-degree eyeline');

// <Subject N> bound-reference filter & static core_dna lock
const boundFiltered = filterCharactersToBoundReferences({
  scopedCharacters: [
    chars[0],
    { ...chars[0], id: 'c_unreferenced_extra', name: '路人甲' },
  ],
  spec: { ...ledgerDir.segments[0], taskMode: 'ref2va', chainFromPreviousTail: false },
  boundAssets: [assetNight],
});
assert.deepEqual(boundFiltered.map((c) => c.id), ['c1'], 'unreferenced background extra excluded from Ref2VA <Subject>');
const lockedDna = lockStaticCharacterCoreDna({ ...chars[0], motionHabits: '说话爱挥手', negativeContinuity: '不要短发' }, '夜戏礼服');
assert.equal(lockedDna.outfit, '夜戏礼服');
assert.equal(lockedDna.motionHabits, '');

// Coalesce >3 From..to micro-windows
const denseH3 = [
  'integrated_multimodal_description:',
  '[Shot 1] Photorealistic 9:16.',
  'From 0.00 to 1.00 seconds of this clip, she turns her head.',
  'From 1.00 to 1.60 seconds of this clip, she inhales softly.',
  'From 1.60 to 3.20 seconds of this clip, she raises the contract.',
  'From 3.20 to 5.50 seconds of this clip, Lin Wan (S1) says: <d>[Chinese]签字吧。</d>',
  'From 5.50 to 8.00 seconds of this clip, she holds her gaze steadily.',
].join('\n');
const coalescedH3 = coalesceExcessiveH3TimeWindows(denseH3, 3);
assert.equal((coalescedH3.match(/From \d+\.\d+ to \d+\.\d+ seconds/gu) || []).length, 3);
assert.equal(coalescedH3.includes('<d>[Chinese]签字吧。</d>'), true);

// RunningHub v2 template slot binding clears unused image slots
const rhBound = bindRunningHubAppTemplate(
  JSON.stringify({
    nodeInfoList: [
      { nodeId: '1', fieldName: 'prompt', fieldValue: '{{prompt}}' },
      { nodeId: '2', fieldName: 'image', fieldValue: '{{image_1}}' },
      { nodeId: '3', fieldName: 'image', fieldValue: '{{image_2}}' },
    ],
  }),
  { prompt: 'hello', image_1: 'cloud_a.png' },
  new Set([0]),
);
assert.equal((rhBound.nodeInfoList as Array<{ fieldValue: string }>)[1].fieldValue, 'cloud_a.png');
assert.equal((rhBound.nodeInfoList as Array<{ fieldValue: string }>)[2].fieldValue, '');

// Frame-accurate SRT subtitle generation & ProducerTaskBoardManager
const srtSample = buildEpisodeSrtSubtitles({
  plan: undefined,
  storyboards: [],
  epClips: [
    {
      episodeNumber: 1, chapterId: 'ch1', sequencePlanId: 'p1', segmentId: 's1', segmentIndex: 1,
      storyboardId: 'b1', sceneCutGroupId: 'ep1_scene1', taskMode: 'keyframe', promptLanguage: 'en',
      promptText: 'From 1.00 to 4.00 seconds, Lin Wan (S1) says: <d>[Chinese]今天算清这笔账。</d>',
      referenceAssetIds: [], videoAssetId: 'v1', relativePath: 'video/v1.mp4', absolutePath: '/tmp/v1.mp4',
      checksum: 'abc', durationSec: 8, width: 672, height: 1216, hasAudio: true, wallTimeMs: 100,
    },
  ],
  crossSceneTransitionSec: 0,
});
assert.match(srtSample, /00:00:01,000 -->/);
assert.match(srtSample, /今天算清这笔账。/);

assert.equal(matchesSegmentSelector(['ep01_seg03', '2:1'], { episodeNumber: 1, segmentIndex: 3 }), true);
assert.equal(matchesSegmentSelector(['ep01_seg03', '2:1'], { episodeNumber: 2, segmentIndex: 1 }), true);
assert.equal(matchesSegmentSelector(['ep01_seg03'], { episodeNumber: 1, segmentIndex: 2 }), false);

const tmpTbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lianhua-tb-'));
const tb = new ProducerTaskBoardManager(buildDefaultConfig({ runId: 'tb-test', runDir: tmpTbDir }));
await tb.runTask(
  { taskId: 't1', stage: 'stage0_ingest', assignedAgent: 'producer_orchestrator', title: 'Ingest' },
  async () => ({ result: 42, summary: 'ok' }),
);
assert.equal(tb.snapshot.tasks[0].status, 'completed');
assert.match(tb.renderMarkdownSummary(), /Producer DAG Task Board/);
fs.rmSync(tmpTbDir, { recursive: true, force: true });


// 14. v5.5.2 Upgrades: Speech-First Duration Floor, Distinct Voice Casting + H3 <Audio 1> Binding, RunningHub Audio Slots, Exact H3 Timed SRT, Cross-Run Bible Inheritance
const denseDialogueScript = [
  '### 第1集 密集交锋',
  '**林晚**：第一句台词足足有二十二个字用来测试自然戏剧语速下限保护！',
  '**顾沉**：第二句反击台词同样超过二十个字确保不会被硬塞进短短八秒里！',
  '**林晚**：第三句继续追问真相让系统自动按八秒网格向上扩容分段预算！',
  '△林晚转身走向大门。',
].join('\n');
const speechFloor = computeSpeechFirstDurationFloorSec(denseDialogueScript, 8);
assert.ok(speechFloor >= 24, `Expected speechFloor >= 24s for ~70 spoken chars, got ${speechFloor}s`);
assert.equal(speechFloor % 8, 0);

// Distinct TTS voice assignment across co-starring female/male characters + H3 <Audio 1> prompt binding
const usedVoiceSet = new Set<string>();
const vFemale1 = selectDistinctTtsVoiceForCharacter({ name: '林晚', gender: '女', apparentAge: '25岁' }, usedVoiceSet);
const vFemale2 = selectDistinctTtsVoiceForCharacter({ name: '周秀兰', gender: '女', apparentAge: '52岁' }, usedVoiceSet);
const vMale1 = selectDistinctTtsVoiceForCharacter({ name: '顾沉', gender: '男', apparentAge: '28岁' }, usedVoiceSet);
assert.notEqual(vFemale1, vFemale2, 'co-starring female leads get distinct voice IDs');
assert.notEqual(vFemale1, vMale1, 'male and female leads get distinct voice IDs');

const audioTestState = createInitialState();
audioTestState.project.characters = [{ ...chars[0], id: 'c_linwan', name: '林晚' }];
const fakeVoiceAsset: ReferenceAsset = {
  id: 'voice_linwan_01',
  name: '林晚-声纹.mp3',
  type: 'audio',
  role: 'audio',
  referenceRole: 'audio',
  source: 'generated',
  mediaType: 'audio',
  mimeType: 'audio/mpeg',
  relativePath: 'audio/linwan.mp3',
  fileName: 'linwan.mp3',
  tags: ['character-voice-anchor'],
  createdAt: 1,
  updatedAt: 1,
};
attachCharacterVoiceAsset(audioTestState.project, audioTestState.project.characters[0], fakeVoiceAsset, '清冷女声');
const boundAudioDraft = prepareVideoAudioDraft(
  audioTestState.project,
  {
    name: 'ep01_seg01',
    prompt: [
      'subject_definitions:',
      '<Subject 1> is 林晚, preserving face and black evening dress from <Picture 1>.',
      '',
      'summary:',
      '[reference generation] Lin Wan confronts him.',
      '',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      '',
      'detailed_description:',
      '[Shot 1] Vertical 9:16.',
      'From 2.40 to 5.60 seconds of this clip, 林晚 (S1) says: <d>[Chinese]婚约作废。</d>',
      '',
      'overall_soundscape:',
      'Indoor hall.',
      '',
      'non_diegetic_music:',
      'N/A',
    ].join('\n'),
    backend: 'api',
    parameters: {},
    references: [],
    source: { language: 'en', promptFormat: 'h3' },
  },
  {
    enabled: true,
    provider: 'minimax_h3',
    model: 'MiniMax-H3',
    endpoint: '',
    statusEndpointTemplate: '',
    apiKey: '',
    authHeader: 'Authorization',
    authScheme: 'Bearer',
    taskIdPath: 'task_id',
    statusPath: 'task.status',
    resultUrlPath: 'task.content.url',
  },
);
assert.equal(boundAudioDraft.audioReferences?.length, 1, 'speaking character automatically binds 1 H3 audio slot');
assert.match(boundAudioDraft.prompt, /<Audio 1>/, '6-field H3 prompt injects <Audio 1> voice binding');

// RunningHub audio template slot clearing
const rhAudioBound = bindRunningHubAppTemplate(
  JSON.stringify({
    nodeInfoList: [
      { nodeId: '1', fieldName: 'prompt', fieldValue: '{{prompt}}' },
      { nodeId: '2', fieldName: 'audio', fieldValue: '{{audio_1}}' },
      { nodeId: '3', fieldName: 'audio', fieldValue: '{{audio_2}}' },
    ],
  }),
  { prompt: 'hi', audio_1: 'voice1.mp3' },
  new Set(),
  new Set([0]),
);
assert.equal((rhAudioBound.nodeInfoList as Array<{ fieldValue: string }>)[1].fieldValue, 'voice1.mp3');
assert.equal((rhAudioBound.nodeInfoList as Array<{ fieldValue: string }>)[2].fieldValue, '');

// Exact H3 `From 2.40 to 5.60 seconds` speech window SRT timestamp alignment
const exactTimedSrt = buildEpisodeSrtSubtitles({
  plan: undefined,
  storyboards: [],
  epClips: [
    {
      episodeNumber: 1, chapterId: 'ch1', sequencePlanId: 'p1', segmentId: 's1', segmentIndex: 1,
      storyboardId: 'b1', sceneCutGroupId: 'ep1_scene1', taskMode: 'keyframe', promptLanguage: 'en',
      promptText: [
        'integrated_multimodal_description:',
        '[Shot 1] Photorealistic 9:16.',
        'From 0.00 to 2.40 seconds of this clip, she pushes open the heavy door.',
        'From 2.40 to 5.60 seconds of this clip, Lin Wan (S1) says: <d>[Chinese]从今天起，婚约作废。</d>',
        'From 5.60 to 8.00 seconds of this clip, she holds her cold gaze.',
      ].join('\n'),
      referenceAssetIds: [], videoAssetId: 'v1', relativePath: 'video/v1.mp4', absolutePath: '/tmp/v1.mp4',
      checksum: 'abc', durationSec: 8, width: 672, height: 1216, hasAudio: true, wallTimeMs: 100,
    },
  ],
  crossSceneTransitionSec: 0,
});
assert.match(exactTimedSrt, /00:00:02,400 --> 00:00:05,600/, `Expected exact H3 speech window 02,400 --> 05,600, got: ${exactTimedSrt}`);

// Cross-batch Production Bible & Asset SHA-256 Inheritance + 8-Agent TaskBoard check
const prevBatchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lianhua-prev-batch-'));
const nextBatchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lianhua-next-batch-'));
try {
  const prevStore = new PipelineProjectStore(prevBatchDir);
  const prevManifest = prevStore.loadOrCreateManifest('batch-ep1-2');
  prevManifest.showBible = bible;
  prevStore.saveManifest(prevManifest);
  const prevState = prevStore.loadOrCreateState();
  const sampleImgBytes = Buffer.from('89504e470d0a1a0a', 'hex');
  const relImg = 'image/lead_face.png';
  fs.mkdirSync(path.join(prevStore.assetRoot, 'image'), { recursive: true });
  fs.writeFileSync(path.join(prevStore.assetRoot, 'image', 'lead_face.png'), sampleImgBytes);
  prevState.project.assets.push({
    id: 'asset_lead_1', name: '林晚-full-body', type: 'character', role: 'character', referenceRole: 'character',
    source: 'generated', mediaType: 'image', relativePath: relImg, width: 1024, height: 1824,
    sourceEntityId: 'c_lin', createdAt: 1, updatedAt: 1, tags: [],
  });
  prevState.project.characters = [{ ...chars[0], id: 'c_lin', name: '林晚', assetIds: ['asset_lead_1'] }];
  prevStore.saveState(prevState, 'stage2_assets');

  const nextStore = new PipelineProjectStore(nextBatchDir);
  const nextManifest = nextStore.loadOrCreateManifest('batch-ep3-4');
  const nextState = nextStore.loadOrCreateState();
  const inherited = inheritProductionBibleFromPreviousRun({
    previousRunDir: prevBatchDir,
    state: nextState,
    manifest: nextManifest,
    store: nextStore,
  });
  assert.equal(inherited.inheritedShowBible, true);
  assert.equal(inherited.charactersInherited, 1);
  assert.equal(inherited.assetsCopied, 1);
  assert.equal(fs.existsSync(path.join(nextStore.assetRoot, 'image', 'lead_face.png')), true);
  const tb8 = new ProducerTaskBoardManager(buildDefaultConfig({ runId: 'tb8', runDir: nextBatchDir }));
  assert.equal(tb8.snapshot.agents.length, 8, '8 specialized agents registered including voice_sound_director');
} finally {
  fs.rmSync(prevBatchDir, { recursive: true, force: true });
  fs.rmSync(nextBatchDir, { recursive: true, force: true });
}


// 15. v5.5.3 Upgrades: Surgical Retake Planner, 3-Field <Audio 1> Injection, Dynamic Duration & Editorial Trim Safety, Prop Reference Slot, Commercial ASS Wrapping & Title Badge, Cross-Episode WorldState Handoff

// 15a. Defect location parser & bounded Surgical Retake Planner
assert.deepEqual(parseDefectSegmentTargets('ep01_seg03 left edge crop and E2-S4 drift', [1, 2]), [
  { episodeNumber: 1, segmentIndex: 3 },
  { episodeNumber: 2, segmentIndex: 4 },
]);
assert.deepEqual(parseDefectSegmentTargets('第1集第2段人物切半', [1]), [{ episodeNumber: 1, segmentIndex: 2 }]);

const tmpRetakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lianhua-retake-'));
try {
  fs.mkdirSync(path.join(tmpRetakeDir, 'council'), { recursive: true });
  fs.mkdirSync(path.join(tmpRetakeDir, 'deliverables', 'prompts'), { recursive: true });
  const retakeManifest = {
    runId: 'retake-test',
    createdAt: '2026-12-11T00:00:00Z',
    updatedAt: '2026-12-11T00:00:00Z',
    completedStages: ['stage7_assemble'],
    episodes: [{ episodeNumber: 1, episodeTitle: '第1集', chapterId: 'ch1' }],
    directionPlans: {
      1: {
        version: 1,
        episodeNumber: 1,
        chapterId: 'ch1',
        sequencePlanId: 'p1',
        segments: [
          { ...epDir.segments[0], segmentId: 'seg1', segmentIndex: 1, taskMode: 'keyframe' },
          { ...epDir.segments[1], segmentId: 'seg2', segmentIndex: 2, taskMode: 'ref2va', chainFromPreviousTail: true, generateFirstFrame: false },
        ],
      },
    },
    clips: [
      { episodeNumber: 1, segmentId: 'seg1', segmentIndex: 1, durationSec: 8, width: 672, height: 1216, hasAudio: true },
      { episodeNumber: 1, segmentId: 'seg2', segmentIndex: 2, durationSec: 8, width: 672, height: 1216, hasAudio: false },
    ],
  } as any;
  fs.writeFileSync(path.join(tmpRetakeDir, 'manifest.json'), JSON.stringify(retakeManifest));
  fs.writeFileSync(
    path.join(tmpRetakeDir, 'council', 'council_minutes.json'),
    JSON.stringify({
      synthesis: {
        consensusFindings: [
          {
            severity: 'P0',
            title: 'ep01_seg02 Ref2VA 左缘裁切与人物漂移',
            agreedBy: ['gpt-6.2-sol', 'Gemini Neon'],
            evidence: 'ep01_seg02 角色偏出画框',
            targetStageOrFile: 'stage6_videos.ts',
            concreteChange: '升级首帧锁定',
          },
        ],
      },
    }),
  );
  const plannedRetake = buildSurgicalRetakePlan({ runDir: tmpRetakeDir, manifest: retakeManifest, maxPerEpisode: 2 });
  assert.deepEqual(plannedRetake.selectedSegmentKeys, ['ep01_seg02']);
  assert.equal(plannedRetake.overrides['ep01_seg02'].forceKeyframePixelLock, true);
  assert.equal(plannedRetake.overrides['ep01_seg02'].seedOffset, 107);
  applySurgicalRetakePlanToDirection(retakeManifest.directionPlans, plannedRetake);
  assert.equal(retakeManifest.directionPlans[1].segments[1].taskMode, 'keyframe', 'retake upgrades unstable ref2va to keyframe pixel lock');
  assert.equal(retakeManifest.directionPlans[1].segments[1].generateFirstFrame, true);
  assert.equal(retakeManifest.directionPlans[1].segments[1].chainFromPreviousTail, false);
} finally {
  fs.rmSync(tmpRetakeDir, { recursive: true, force: true });
}

// 15b. 3-Field `integrated_multimodal_description` <Audio 1> voice timbre injection
const threeFieldPrompt = [
  'integrated_multimodal_description:',
  '[Shot 1] Photorealistic vertical 9:16.',
  'From 1.20 to 4.20 seconds of this clip, 林晚 (S1) says: <d>[Chinese]协议已经生效。</d>',
  '',
  'overall_soundscape:',
  'Quiet corridor.',
  '',
  'non_diegetic_music:',
  'N/A',
].join('\n');
const threeFieldWithAudio = injectThreeFieldH3AudioTimbreAnchors({
  prompt: threeFieldPrompt,
  audioReferences: [{ slotIndex: 0, target: { kind: 'character', characterId: 'c_linwan' } }],
  characters: [{ id: 'c_linwan', name: '林晚' }],
  language: 'en',
});
assert.match(threeFieldWithAudio, /<Audio 1> anchors 林晚's speaking voice timbre/);
assert.equal(threeFieldWithAudio.startsWith('integrated_multimodal_description:'), true, 'preserves pure 3-field H3 header structure');

// 15c. Dynamic H3 duration estimation & Editorial Trim safety invariant (never trims tail-chained predecessor!)
const shortBeatEst = estimateSegmentNaturalDuration({
  segContent: '△林晚冷冷抬头。\n**林晚**：退婚！',
  dialogueCount: 1,
  spokenChars: 3,
  baseDurationSec: 8,
  dramaticFunction: 'hook',
});
assert.ok(shortBeatEst.recommendedDurationSec < 8, `Punchy 3-char beat should snap below 8s, got ${shortBeatEst.recommendedDurationSec}`);
assert.equal(epDir.segments[0].editorialTrimOutSec, undefined, 'Segment 1 must NOT trim outSec when Segment 2 tail-chains from it');

// 15d. Core Prop reference slot binding in referencePolicy
const assetProp: ReferenceAsset = {
  id: 'a_prop_contract', name: '退婚协议-close-up', type: 'prop', role: 'prop', referenceRole: 'prop',
  source: 'generated', mediaType: 'image', relativePath: 'image/contract.png', imageVariant: 'close-up',
  sourceEntityId: 'p_contract', tags: [], createdAt: 1, updatedAt: 1,
};
const projWithProp = {
  ...mockProject,
  props: [{ id: 'p_contract', name: '退婚协议', aliases: ['清算协议'], assetIds: ['a_prop_contract'] }],
  assets: [...mockProject.assets, assetProp],
} as unknown as Project;
const refsWithProp = resolveSegmentRuntimeReferenceEntries({
  project: projWithProp,
  spec: { ...openingSpec, focusPropNames: ['退婚协议'] },
  maxRefs: 4,
});
assert.ok(refsWithProp.entries.some((e) => e.role === 'prop' && e.asset.id === 'a_prop_contract'), 'Core prop card must bind into reference slots');

// 15e. Commercial vertical 9:16 subtitle wrapping & ASS Title Badge generation
const wrappedLines = wrapVerticalSubtitleLines('三分钟前城南项目的最大股东已经正式换成我的名字了！', 13);
assert.ok(wrappedLines.length >= 2 && wrappedLines.every((l) => l.length <= 14), `Expected <=14 chars per line, got ${JSON.stringify(wrappedLines)}`);
const assScript = buildCommercialAssSubtitles({
  cues: [{ index: 1, startSec: 1.2, endSec: 4.5, speaker: '林晚', rawText: '婚约作废。', wrappedLines: ['婚约作废。'] }],
  aspectRatio: '9:16',
  showTitle: '契约反击',
  episodeNumber: 1,
  episodeTitle: '第1集 订婚宴退婚',
  includeTitleBadge: true,
});
assert.match(assScript, /PlayResX: 1080/);
assert.match(assScript, /TitleBadge/);
assert.match(assScript, /《契约反击》 · 第1集/);

// 15f. Cross-Episode dynamic WorldState computation & costume inheritance into Episode 2
const ep1ExitWs = computeEpisodeExitWorldState({
  episodeNumber: 1,
  episodeTitle: '第1集',
  plan: ledgerPlan,
  directionPlan: ledgerDir,
  project: { characters: twoChars, props: [] },
  entityCardPlan: cardWithCostumes,
});
assert.equal(ep1ExitWs.characters['许洛薇']?.costumeStateKey, 'night_bloodied');
const ep2InheritedDir = validateAndNormalizeEpisodeDirection(
  {
    segments: [
      {
        segmentId: 'seg1', segmentIndex: 1, sceneCutGroupId: 'scene1', isSceneOpening: true,
        focusCharacterNames: ['许洛薇'], focusLocationName: '婚礼大厅',
      },
    ],
  },
  {
    episodeNumber: 2, chapterId: 'ch2', plan: { ...fakePlan, segments: [fakePlan.segments[0]] }, showBible: bible,
    clusterH3: { mode: 'mock', preferredTaskMode: 'auto', maxReferenceImages: 4, defaultDurationSec: 8, aspectRatio: '9:16', megapixels: 0.8, promptLanguage: 'en', maxConcurrency: 1 },
    characters: twoChars, locations: locs, entityCardPlan: cardWithCostumes,
    initialWorldState: ep1ExitWs,
  },
);
assert.equal(ep2InheritedDir.segments[0].characterCostumeStates?.['许洛薇'], 'night_bloodied', 'Episode 2 opening in continuing location inherits Episode 1 exit costumeState');

console.log('directorSchemas.test.ts PASSED');
