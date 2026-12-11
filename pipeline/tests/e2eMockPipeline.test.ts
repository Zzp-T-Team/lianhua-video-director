import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildDefaultConfig } from '../config';
import { runEndToEndPipeline, runSurgicalRetake } from '../orchestrator';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lianhua-e2e-mock-'));
const scriptFile = path.join(tmpRoot, 'two_episodes.json');
const runDir = path.join(tmpRoot, 'run-01');

// Create a valid 16x16 PNG buffer using FFmpeg so image reference validation passes cleanly
const pngFile = path.join(tmpRoot, 'sample.png');
const genPng = spawnSync('ffmpeg', [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', 'color=c=0x335577:s=64x96', '-frames:v', '1', pngFile,
], { windowsHide: true });
assert.equal(genPng.status, 0, `FFmpeg failed creating sample PNG: ${genPng.stderr?.toString()}`);
const samplePngBytes = fs.readFileSync(pngFile);

fs.writeFileSync(scriptFile, JSON.stringify({
  bookId: 'book_mock_01',
  bookTitle: '契约反击（测试）',
  episodes: [
    {
      bookId: 'book_mock_01',
      bookTitle: '契约反击（测试）',
      episodeNumber: 1,
      episodeTitle: '第1集 宴会反击',
      annotatedDurationSec: 16,
      rawText: '### 第1集 宴会反击\n**第1场｜00:00—00:16**\n时间：夜 场景：酒店大厅（内）\n△林晚提着礼服推门而入，目光冷峻。\n**林晚**：今天这笔账，我们当场算清。',
    },
    {
      bookId: 'book_mock_01',
      bookTitle: '契约反击（测试）',
      episodeNumber: 2,
      episodeTitle: '第2集 走廊对峙',
      annotatedDurationSec: 16,
      rawText: '### 第2集 走廊对峙\n**第1场｜00:00—00:16**\n时间：夜 场景：酒店走廊（内）\n△林晚转身离开，背后脚步追来。\n**林晚**：晚了，协议已经生效。',
    },
  ],
}, null, 2));

const config = buildDefaultConfig({
  runId: 'e2e-mock-test',
  runDir,
  scriptSource: {
    mode: 'local_file',
    localPath: scriptFile,
    bookId: 'book_mock_01',
    episodes: [1, 2],
  },
  ttsPool: {
    enabled: true,
    baseUrl: 'http://mock-tts.local/v1',
    apiKey: 'mock',
    model: 'gpt-4o-mini-tts',
  },
  clusterH3: {
    mode: 'mock',
    preferredTaskMode: 'ref2va',
    maxReferenceImages: 4,
    defaultDurationSec: 8,
    aspectRatio: '9:16',
    megapixels: 0.5,
    promptLanguage: 'en',
    maxConcurrency: 2,
  },
  generation: {
    aspectRatio: '9:16',
    resolution: '768P',
    segmentDurationSec: 8,
    audioMode: 'stereo',
    tailSelectionMode: 'last',
    crossSceneTransitionSec: 0,
    smokeSingleSegment: false,
  },
});

const mockTextHandler = async ({ label }: { label: string }) => {
  if (label === 'planShowBible') {
    return JSON.stringify({
      showTitle: '契约反击（测试）',
      directorCategory: '悬疑',
      directorStyleId: 'david_fincher',
      directorStyleSummary: '冷峻克制、精准推镜',
      visualStyle: 'short_drama',
      defaultWorkflow: 'drama',
      defaultPace: 'tight',
      globalVisualBible: '竖屏 9:16 高级都市短剧质感',
      wardrobeAndColorAnchors: '林晚黑色礼服配冷色高光',
      globalCameraGrammar: '竖屏近景正反打与慢推',
      globalLightingMood: '霓虹冷暖对比',
      episodeBridgeNote: '同夜连续推进',
      rationale: 'mock',
    });
  }
  if (label === 'designEntityCards') {
    return JSON.stringify({
      characters: [{
        name: '主角',
        appearance: '黑长直发，清冷五官',
        outfit: '黑色修身礼服',
        anchor: '黑礼服都市女主',
        voiceProfile: { version: 1, perceivedAge: '26岁', timbre: '低沉冷静', language: 'Chinese', source: 'story' },
        cardVariants: ['full-body'],
        costumeStates: [
          { stateKey: 'gala_black', label: '宴会黑礼服', outfit: '黑色修身丝绒礼服', cardVariant: 'full-body' },
          { stateKey: 'corridor_coat', label: '长廊风衣', outfit: '深灰剪裁长风衣', cardVariant: 'full-body' },
        ],
      }],
      locations: [{
        name: '第1集 宴会反击主场景',
        description: '奢华现代酒店宴会大厅空镜',
        cardVariants: ['landscape'],
      }],
      props: [],
      rationale: 'mock',
    });
  }
  if (label.startsWith('directEpisode:')) {
    return JSON.stringify({
      segments: [
        {
          segmentIndex: 1, sceneCutGroupId: 'scene1', isSceneOpening: true,
          workflow: 'drama', pace: 'tight', shotMode: 'auto',
          cameraTerms: ['缓慢推镜'], lightingTerms: ['逆光轮廓'],
          extraRequirement: '竖屏近景开场', taskMode: 'ref2va',
          generateFirstFrame: true, generateLastFrame: false, chainFromPreviousTail: false,
          focusCharacterNames: ['主角'], focusLocationName: '第1集 宴会反击主场景',
        },
        {
          segmentIndex: 2, sceneCutGroupId: 'scene1', isSceneOpening: false,
          workflow: 'drama', pace: 'tight', shotMode: 'auto',
          cameraTerms: ['手持呼吸感'], lightingTerms: ['逆光轮廓'],
          extraRequirement: '承接上段尾帧继续对峙', taskMode: 'ref2va',
          generateFirstFrame: false, generateLastFrame: false, chainFromPreviousTail: true,
          focusCharacterNames: ['主角'], focusLocationName: '第1集 宴会反击主场景',
        },
      ],
    });
  }
  return JSON.stringify({ ok: true });
};

const mockImageHandler = async () => ({
  bytes: samplePngBytes,
  mimeType: 'image/png' as const,
});

try {
  // Run 1: Full Stage 0 -> Stage 7
  const manifest = await runEndToEndPipeline({
    config,
    mockMode: true,
    mockTextHandler,
    mockImageHandler,
    onLog: () => {},
  });

  assert.equal(manifest.completedStages.length, 8, 'all 8 stages must complete');
  assert.equal(manifest.clips.length, 4, '2 episodes x 2 segments = 4 clips');
  // Segment 2 of each episode must have extracted and chained a real FFmpeg tail frame from Segment 1
  const tailChained = manifest.clips.filter((c) => Boolean(c.usedTailFrameAssetId));
  assert.equal(tailChained.length, 2, 'each episode segment 2 must chain real FFmpeg tail frame');
  assert.ok(manifest.deliverables?.combinedPath && fs.existsSync(manifest.deliverables.combinedPath), 'combined MP4 must exist');
  assert.ok(manifest.deliverables?.reportPath && fs.existsSync(manifest.deliverables.reportPath), 'delivery report must exist');
  assert.ok(manifest.taskBoardPath && fs.existsSync(manifest.taskBoardPath), 'multi-agent DAG task_board.json must exist');
  assert.ok(manifest.deliverables?.taskBoardReportPath && fs.existsSync(manifest.deliverables.taskBoardReportPath), 'task_board_summary.md must exist');
  assert.ok(manifest.deliverables?.episodes[0].srtPath && fs.existsSync(manifest.deliverables.episodes[0].srtPath), 'episode_01.srt subtitle file must exist');
  assert.ok(manifest.deliverables?.episodes[0].assPath && fs.existsSync(manifest.deliverables.episodes[0].assPath), 'episode_01.ass commercial subtitle file must exist');
  assert.ok(manifest.deliverables?.worldStatePath && fs.existsSync(manifest.deliverables.worldStatePath), 'episode_exit_world_state.json must exist');
  const finalState = JSON.parse(fs.readFileSync(path.join(runDir, 'state.current.json'), 'utf8'));
  assert.ok(finalState.project.assets.some((a: { tags?: string[] }) => a.tags?.includes('face-locked-costume')), 'secondary costume card must be face-locked to primary identity card');
  assert.ok(finalState.project.assets.some((a: { tags?: string[] }) => a.tags?.includes('character-voice-anchor')), 'voice_sound_director must synthesize character voice anchor');
  assert.equal(manifest.deliverables.episodes.length, 2, 'both episodes rendered');
  assert.equal(manifest.deliverables.episodes[0].width, 360);
  assert.equal(manifest.deliverables.episodes[0].height, 640);
  assert.equal(manifest.deliverables.episodes[0].hasAudio, true);

  // Run 2: Resume from stage6_videos should reuse existing verified clips without regenerating
  const beforeUsageCount = fs.readFileSync(path.join(runDir, 'logs', 'api_usage.jsonl'), 'utf8').trim().split('\n').length;
  const resumed = await runEndToEndPipeline({
    config,
    resumeFrom: 'stage6_videos',
    mockMode: true,
    mockTextHandler,
    mockImageHandler,
    onLog: () => {},
  });
  const afterUsageCount = fs.readFileSync(path.join(runDir, 'logs', 'api_usage.jsonl'), 'utf8').trim().split('\n').length;
  assert.equal(resumed.clips.length, 4);
  assert.equal(afterUsageCount, beforeUsageCount, 'resuming stage6 must reuse verified clips with 0 new video calls');

  const dryRetake = await runSurgicalRetake({ config, dryRun: true, mockMode: true, onLog: () => {} });
  assert.equal(dryRetake.retakePlan.round, 1);

  console.log('e2eMockPipeline.test.ts PASSED (4 vertical 9:16 clips, 2 tail-chains, 2 episodes + combined MP4 + resume verified)');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
