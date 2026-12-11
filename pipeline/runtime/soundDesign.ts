import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Character, Project } from '../../src/types';
import type {
  BgmMoodKey,
  EpisodeDirectionPlan,
  GeneratedClipRecord,
  PipelineConfig,
} from '../types';
import { selectDistinctTtsVoiceForCharacter } from '../adapters/voiceCastingAdapter';

export interface EpisodeSubtitleCue {
  index: number;
  startSec: number;
  endSec: number;
  speaker?: string;
  rawText: string;
  wrappedLines: string[];
}

const CJK_BREAK_PUNCT = new Set(['，', '、', '；', '。', '！', '？', '：', ',', ';', '.', '!', '?']);

/**
 * Wrap vertical 9:16 subtitle text cleanly into <=2 balanced lines (default <=13 chars/line)
 * breaking preferentially at natural punctuation pauses so text never clips narrow phone screens.
 */
export const wrapVerticalSubtitleLines = (rawText: string, maxCharsPerLine = 13): string[] => {
  const text = rawText.replace(/\s+/gu, ' ').trim();
  if (!text) return [];
  const cap = Math.max(8, maxCharsPerLine);
  if (text.length <= cap) return [text];

  // Find punctuation split closest to midpoint
  const mid = Math.floor(text.length / 2);
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 3; i < text.length - 3; i++) {
    if (CJK_BREAK_PUNCT.has(text[i])) {
      const dist = Math.abs(i + 1 - mid);
      if (dist < bestDist && i + 1 <= cap + 3 && text.length - (i + 1) <= cap + 4) {
        bestDist = dist;
        bestIdx = i + 1;
      }
    }
  }

  if (bestIdx > 0) {
    const left = text.slice(0, bestIdx).replace(/^[，、；,\s]+|[，、；,\s]+$/gu, '').trim();
    const right = text.slice(bestIdx).replace(/^[，、；,\s]+/gu, '').trim();
    if (left && right) return [left, right];
  }

  // Balanced 2-line fallback (or 3-line for unusually long sentences)
  const lines: string[] = [];
  let cursor = 0;
  const lineTarget = Math.min(cap, Math.ceil(text.length / Math.ceil(text.length / cap)));
  while (cursor < text.length) {
    let sliceEnd = Math.min(text.length, cursor + lineTarget);
    if (sliceEnd < text.length && text.length - sliceEnd <= 2) {
      sliceEnd = text.length;
    }
    lines.push(text.slice(cursor, sliceEnd).trim());
    cursor = sliceEnd;
  }
  return lines.filter(Boolean);
};

const formatAssTime = (sec: number): string => {
  const clamped = Math.max(0, sec);
  const csTotal = Math.round(clamped * 100);
  const h = Math.floor(csTotal / 360_000);
  const m = String(Math.floor((csTotal % 360_000) / 6_000)).padStart(2, '0');
  const s = String(Math.floor((csTotal % 6_000) / 100)).padStart(2, '0');
  const cs = String(csTotal % 100).padStart(2, '0');
  return `${h}:${m}:${s}.${cs}`;
};

const escapeAssText = (text: string): string =>
  text
    .replace(/\\/gu, '\\\\')
    .replace(/\{/gu, '（')
    .replace(/\}/gu, '）');

/**
 * Generate commercial short-drama `.ass` subtitle script with:
 * - Clean speaker-prefix-free wrapped dialogue positioned in the 9:16 lower safe zone
 * - Optional sleek opening top-safe-zone Show & Episode Hook Badge (`《剧名》 · 第X集`)
 */
export const buildCommercialAssSubtitles = (input: {
  cues: readonly EpisodeSubtitleCue[];
  aspectRatio: string;
  showTitle?: string;
  episodeNumber?: number;
  episodeTitle?: string;
  includeTitleBadge?: boolean;
}): string => {
  const isVertical = input.aspectRatio === '9:16' || input.aspectRatio === '3:4';
  const resX = isVertical ? 1080 : 1920;
  const resY = isVertical ? 1920 : 1080;
  const dlgFontSize = isVertical ? 54 : 46;
  const dlgMarginV = isVertical ? 230 : 72;
  const badgeFontSize = isVertical ? 42 : 38;
  const badgeMarginV = isVertical ? 135 : 54;

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${resX}`,
    `PlayResY: ${resY}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Dialogue,Noto Sans CJK SC,${dlgFontSize},&H00FFFFFF,&H0000FFFF,&H00141414,&H64000000,-1,0,0,0,100,100,1.2,0,1,3.4,1.5,2,72,72,${dlgMarginV},1`,
    `Style: TitleBadge,Noto Sans CJK SC,${badgeFontSize},&H00D8F3FF,&H00FFFFFF,&H00181818,&H80000000,-1,0,0,0,100,100,2.5,0,1,2.6,1.2,8,80,80,${badgeMarginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events: string[] = [];
  if (input.includeTitleBadge && (input.showTitle || input.episodeTitle)) {
    const cleanShow = (input.showTitle || '').replace(/[（(]第[^)）]+集[)）]/gu, '').trim();
    const epTag = input.episodeNumber ? `第${input.episodeNumber}集` : '';
    const subTitle = (input.episodeTitle || '').replace(/^第\s*\d+\s*集\s*/u, '').trim();
    const line1 = [cleanShow ? `《${cleanShow}》` : '', epTag].filter(Boolean).join(' · ');
    const badgeBody = subTitle && subTitle !== cleanShow ? `${escapeAssText(line1)}\N{\fs${Math.round(badgeFontSize * 0.78)}}${escapeAssText(subTitle)}` : escapeAssText(line1 || subTitle);
    if (badgeBody) {
      events.push(`Dialogue: 1,0:00:00.10,0:00:02.60,TitleBadge,,0,0,0,,{\fad(250,450)}${badgeBody}`);
    }
  }

  for (const cue of input.cues) {
    const body = cue.wrappedLines.map(escapeAssText).join('\N');
    if (!body) continue;
    events.push(
      `Dialogue: 0,${formatAssTime(cue.startSec)},${formatAssTime(Math.max(cue.startSec + 0.35, cue.endSec))},Dialogue,,0,0,0,,{\fad(60,60)}${body}`,
    );
  }

  return [...header, ...events, ''].join('\n');
};

/**
 * Discover mood-categorized BGM tracks from `bgmMoodMap`, `bgmDir`, and fallback `bgmPath`.
 */
export const discoverMoodBgmTracks = (
  generation: PipelineConfig['generation'],
): Partial<Record<BgmMoodKey | 'default', string>> => {
  const out: Partial<Record<BgmMoodKey | 'default', string>> = {};
  if (generation.bgmPath && fs.existsSync(path.resolve(generation.bgmPath))) {
    out.default = path.resolve(generation.bgmPath);
  }
  if (generation.bgmDir && fs.existsSync(path.resolve(generation.bgmDir))) {
    const dir = path.resolve(generation.bgmDir);
    const aliases: Record<BgmMoodKey | 'default', RegExp> = {
      hook: /^(?:hook|opening|tension|开场|钩子|悬疑)/iu,
      development: /^(?:development|normal|dialogue|narrative|推进|日常|对话)/iu,
      climax: /^(?:climax|battle|conflict|action|高潮|冲突|爆发)/iu,
      cliffhanger: /^(?:cliffhanger|ending|suspense|悬念|结尾|反转)/iu,
      flashback: /^(?:flashback|memory|warm|闪回|回忆)/iu,
      default: /^(?:bgm|default|main|主配乐)/iu,
    };
    for (const f of fs.readdirSync(dir)) {
      const ext = path.extname(f).toLowerCase();
      if (!['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'].includes(ext)) continue;
      const stem = path.basename(f, ext);
      for (const [mood, re] of Object.entries(aliases) as Array<[BgmMoodKey | 'default', RegExp]>) {
        if (!out[mood] && re.test(stem)) {
          out[mood] = path.join(dir, f);
        }
      }
      if (!out.default) out.default = path.join(dir, f);
    }
  }
  for (const [mood, filePath] of Object.entries(generation.bgmMoodMap || {}) as Array<[BgmMoodKey, string | undefined]>) {
    if (filePath && fs.existsSync(path.resolve(filePath))) {
      out[mood] = path.resolve(filePath);
    }
  }
  return out;
};

/**
 * Build a composite episode BGM & optional dramatic stinger audio WAV file aligned to each clip's
 * dramaticFunction (`hook` / `development` / `climax` / `cliffhanger`) and `timelineTag` (`flashback`),
 * ready to be mixed with dialogue-priority sidechain ducking in `videoWorkbench.cjs`.
 */
export const buildCompositeMoodScoreTrack = (input: {
  ffmpegBin: string;
  tempRoot: string;
  episodeNumber: number;
  epClips: readonly GeneratedClipRecord[];
  directionPlan?: EpisodeDirectionPlan;
  moodTracks: Partial<Record<BgmMoodKey | 'default', string>>;
  enableDramaticStingers?: boolean;
  totalDurationSec: number;
}): string | undefined => {
  const {
    ffmpegBin,
    tempRoot,
    episodeNumber,
    epClips,
    directionPlan,
    moodTracks,
    enableDramaticStingers,
    totalDurationSec,
  } = input;

  const uniqueTrackCount = new Set(Object.values(moodTracks).filter(Boolean)).size;
  if (uniqueTrackCount === 0 && !enableDramaticStingers) return undefined;
  // Single static BGM without stingers can go directly to workbench native loop
  if (uniqueTrackCount === 1 && moodTracks.default && Object.keys(moodTracks).length === 1 && !enableDramaticStingers) {
    return moodTracks.default;
  }

  const workDir = path.join(tempRoot, `mood-score-ep${episodeNumber}-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });
  const outWav = path.join(tempRoot, `ep${String(episodeNumber).padStart(2, '0')}_mood_score_${Date.now()}.wav`);

  try {
    // Group contiguous clips sharing the same resolved audio track so music flows continuously within acts
    interface ScoreSpan {
      trackPath?: string;
      durationSec: number;
      mood: BgmMoodKey;
    }
    const spans: ScoreSpan[] = [];
    for (const clip of epClips) {
      const spec = directionPlan?.segments.find((s) => s.segmentId === clip.segmentId || s.segmentIndex === clip.segmentIndex);
      const inSec = clip.usedTailFrameAssetId && clip.durationSec > 1 ? 1 / 24 : 0;
      const outSec = clip.editorialTrimOutSec && clip.editorialTrimOutSec > inSec + 0.5 ? Math.min(clip.durationSec, clip.editorialTrimOutSec) : clip.durationSec;
      const dur = Math.max(0.5, outSec - inSec);
      const mood: BgmMoodKey =
        spec?.timelineTag === 'flashback'
          ? 'flashback'
          : spec?.dramaticFunction || 'development';
      const chosenTrack = moodTracks[mood] || moodTracks.default;
      const prev = spans[spans.length - 1];
      if (prev && prev.trackPath === chosenTrack) {
        prev.durationSec += dur;
      } else {
        spans.push({ trackPath: chosenTrack, durationSec: dur, mood });
      }
    }

    const partFiles: string[] = [];
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i];
      const partOut = path.join(workDir, `span_${i}.wav`);
      const durStr = sp.durationSec.toFixed(3);
      const fadeOutStart = Math.max(0, sp.durationSec - 0.35).toFixed(3);
      if (sp.trackPath && fs.existsSync(sp.trackPath)) {
        const res = spawnSync(
          ffmpegBin,
          [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-stream_loop', '-1', '-i', sp.trackPath,
            '-t', durStr,
            '-af', `aresample=48000,aformat=channel_layouts=stereo,afade=t=in:st=0:d=0.25,afade=t=out:st=${fadeOutStart}:d=0.35`,
            partOut,
          ],
          { windowsHide: true },
        );
        if (res.status === 0 && fs.existsSync(partOut)) {
          partFiles.push(partOut);
          continue;
        }
      }
      const sil = spawnSync(
        ffmpegBin,
        ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${durStr}`, partOut],
        { windowsHide: true },
      );
      if (sil.status === 0 && fs.existsSync(partOut)) partFiles.push(partOut);
    }

    if (!partFiles.length) return moodTracks.default;

    const baseConcatWav = path.join(workDir, 'concat_bgm.wav');
    const listTxt = path.join(workDir, 'list.txt');
    fs.writeFileSync(listTxt, partFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
    const concatRes = spawnSync(
      ffmpegBin,
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listTxt, '-c:a', 'pcm_s16le', baseConcatWav],
      { windowsHide: true },
    );
    if (concatRes.status !== 0 || !fs.existsSync(baseConcatWav)) return moodTracks.default;

    if (!enableDramaticStingers) {
      fs.copyFileSync(baseConcatWav, outWav);
      return outWav;
    }

    // Overlay subtle low-end dramatic opening hook impact (0.05s) & cliffhanger suspense hit (end - 1.2s)
    const cliffDelayMs = Math.max(400, Math.round(Math.max(1, totalDurationSec - 1.2) * 1000));
    const stingerRes = spawnSync(
      ffmpegBin,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', baseConcatWav,
        '-f', 'lavfi', '-i', 'sine=frequency=62:sample_rate=48000:duration=0.85',
        '-f', 'lavfi', '-i', 'sine=frequency=55:sample_rate=48000:duration=1.1',
        '-filter_complex',
        `[1:a]aformat=channel_layouts=stereo,afade=t=in:st=0:d=0.02,afade=t=out:st=0.12:d=0.73,volume=0.45[hookhit];` +
        `[2:a]aformat=channel_layouts=stereo,afade=t=in:st=0:d=0.05,afade=t=out:st=0.25:d=0.85,volume=0.45,adelay=${cliffDelayMs}|${cliffDelayMs}[cliffhit];` +
        `[0:a][hookhit][cliffhit]amix=inputs=3:duration=first:normalize=0[outa]`,
        '-map', '[outa]', '-c:a', 'pcm_s16le', outWav,
      ],
      { windowsHide: true },
    );
    if (stingerRes.status === 0 && fs.existsSync(outWav)) return outWav;
    fs.copyFileSync(baseConcatWav, outWav);
    return outWav;
  } catch {
    return moodTracks.default;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
};

/**
 * Optional Post-TTS Timed Dialogue Dubbing (`--post-dub-tts`):
 * Synthesizes per-cue character dialogue lines using each character's distinct TTS voice and overlays
 * them at the exact `EpisodeSubtitleCue` timestamps while ducking the original video dialogue region,
 * guaranteeing 100% cross-clip voice consistency even on video backends without native `reference_audio`.
 */
export const applyPostTtsTimedDubbing = async (input: {
  ffmpegBin: string;
  tempRoot: string;
  videoPath: string;
  outPath: string;
  cues: readonly EpisodeSubtitleCue[];
  project: Pick<Project, 'characters' | 'assets'>;
  config: PipelineConfig;
  mockMode?: boolean;
}): Promise<boolean> => {
  const { ffmpegBin, tempRoot, videoPath, outPath, cues, project, config, mockMode } = input;
  const tts = config.ttsPool;
  if (!tts?.enabled || !cues.length || !fs.existsSync(videoPath)) return false;

  const workDir = path.join(tempRoot, `postdub-${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // Map character names to stable voice IDs
    const usedVoices = new Set<string>();
    const voiceByCharName = new Map<string, string>();
    for (const ch of project.characters) {
      const taggedAsset = project.assets.find(
        (a) => a.sourceEntityId === ch.id && a.tags?.some((t) => t.startsWith('tts-voice:')),
      );
      const existingTag = taggedAsset?.tags?.find((t) => t.startsWith('tts-voice:'))?.slice('tts-voice:'.length);
      const vId = existingTag || selectDistinctTtsVoiceForCharacter(ch, usedVoices, tts.voiceCatalog);
      usedVoices.add(vId);
      voiceByCharName.set(ch.name, vId);
    }

    const stemInputs: Array<{ path: string; delayMs: number; startSec: number; endSec: number }> = [];
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      const text = cue.rawText.trim();
      if (!text) continue;
      const voiceId = (cue.speaker && voiceByCharName.get(cue.speaker)) || 'nova';
      const rawLineFile = path.join(workDir, `cue_${i}.${mockMode ? 'wav' : 'mp3'}`);
      if (mockMode) {
        const dur = Math.max(0.4, Math.min(4.0, cue.endSec - cue.startSec));
        const res = spawnSync(
          ffmpegBin,
          ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=240:sample_rate=48000:duration=${dur.toFixed(2)}`, rawLineFile],
          { windowsHide: true },
        );
        if (res.status !== 0) continue;
      } else {
        const resp = await fetch(`${tts.baseUrl.replace(/\/+$/u, '')}/audio/speech`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(tts.apiKey ? { Authorization: `Bearer ${tts.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: tts.model || 'gpt-4o-mini-tts',
            voice: voiceId,
            input: text,
            response_format: 'mp3',
            speed: tts.speed || 1.05,
          }),
        });
        if (!resp.ok) continue;
        fs.writeFileSync(rawLineFile, Buffer.from(await resp.arrayBuffer()));
      }
      stemInputs.push({
        path: rawLineFile,
        delayMs: Math.max(0, Math.round(cue.startSec * 1000)),
        startSec: cue.startSec,
        endSec: cue.endSec,
      });
    }

    if (!stemInputs.length) return false;

    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoPath];
    for (const s of stemInputs) args.push('-i', s.path);

    const duckWindows = stemInputs
      .map((s) => `between(t,${Math.max(0, s.startSec - 0.06).toFixed(2)},${(s.endSec + 0.08).toFixed(2)})`)
      .join('+');
    const filterParts: string[] = [
      `[0:a]aresample=48000,aformat=channel_layouts=stereo,volume='if(${duckWindows},0.18,1.0)':eval=frame[bed]`,
    ];
    const mixRefs = ['[bed]'];
    stemInputs.forEach((s, idx) => {
      const inIdx = idx + 1;
      const lbl = `[dub${idx}]`;
      filterParts.push(
        `[${inIdx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${s.delayMs}|${s.delayMs}${lbl}`,
      );
      mixRefs.push(lbl);
    });
    filterParts.push(
      `${mixRefs.join('')}amix=inputs=${mixRefs.length}:duration=first:normalize=0,alimiter=limit=0.98[aout]`,
    );

    args.push(
      '-filter_complex',
      filterParts.join(';'),
      '-map', '0:v:0',
      '-map', '[aout]',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-ac', '2',
      '-movflags', '+faststart',
      outPath,
    );
    const mixRes = spawnSync(ffmpegBin, args, { windowsHide: true });
    return mixRes.status === 0 && fs.existsSync(outPath);
  } catch {
    return false;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
};
