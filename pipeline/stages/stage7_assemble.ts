import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AppState, Storyboard, VideoSequencePlan } from '../../src/types';
import type { WorkbenchMediaSource, WorkbenchRenderClip } from '../../src/videoWorkbenchTypes';
import type { ProducerTaskBoardManager } from '../director/producerTaskBoard';
import type { NodeLinuxVideoDesktopHandle } from '../runtime/nodeVideoDesktop';
import type { PipelineProjectStore } from '../runtime/projectStore';
import {
  applyPostTtsTimedDubbing,
  buildCommercialAssSubtitles,
  buildCompositeMoodScoreTrack,
  discoverMoodBgmTracks,
  wrapVerticalSubtitleLines,
  type EpisodeSubtitleCue,
} from '../runtime/soundDesign';
import type {
  EpisodeDirectionPlan,
  GeneratedClipRecord,
  PipelineConfig,
  RunManifest,
} from '../types';

export interface Stage7Output {
  deliverables: NonNullable<RunManifest['deliverables']>;
}

const resolveFfmpegBin = (config: PipelineConfig): string =>
  config.ffmpegPath || process.env.LIANHUA_FFMPEG_PATH || 'ffmpeg';

const formatSrtTimestamp = (sec: number): string => {
  const clamped = Math.max(0, sec);
  const totalMs = Math.round(clamped * 1000);
  const hh = String(Math.floor(totalMs / 3_600_000)).padStart(2, '0');
  const mm = String(Math.floor((totalMs % 3_600_000) / 60_000)).padStart(2, '0');
  const ss = String(Math.floor((totalMs % 60_000) / 1000)).padStart(2, '0');
  const ms = String(totalMs % 1000).padStart(3, '0');
  return `${hh}:${mm}:${ss},${ms}`;
};

interface TimedDialogueCue {
  speaker?: string;
  text: string;
  localStartSec?: number;
  localEndSec?: number;
}

export const extractTimedDialoguesForClip = (
  plan: VideoSequencePlan | undefined,
  storyboards: readonly Storyboard[],
  clip: GeneratedClipRecord,
): TimedDialogueCue[] => {
  const board = storyboards.find((b) => b.id === clip.storyboardId);
  const promptSrc = clip.promptText || board?.officialPromptEn || board?.officialPromptZh || '';

  const timedCues: TimedDialogueCue[] = [];
  for (const rawLine of promptSrc.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.includes('<d>')) continue;
    const enWin = line.match(/\bFrom\s+(\d+(?:\.\d+)?)\s+to\s+(\d+(?:\.\d+)?)\s+seconds\b/iu);
    const zhWin = !enWin ? line.match(/(?:本段\s*)?(\d+(?:\.\d+)?)\s*(?:[-–—~至到])\s*(\d+(?:\.\d+)?)\s*秒/u) : null;
    const winMatch = enWin || zhWin;
    const dMatches = [
      ...line.matchAll(/(?:([A-Za-z0-9_\u4e00-\u9fff]+)\s*(?:\(S\d+\))?\s*(?:says?|asks?|replies?|whispers?|shouts?|说|道|问|喊)?\s*[:：]?\s*)?<d>(?:\[[A-Za-z]+\])?([^<]+)<\/d>/giu),
    ];
    if (!dMatches.length) continue;

    if (winMatch) {
      const winStart = Number(winMatch[1]);
      const winEnd = Math.max(winStart + 0.35, Number(winMatch[2]));
      const totalSpan = winEnd - winStart;
      const items = dMatches
        .map((m) => ({ speaker: m[1]?.trim(), text: m[2].trim() }))
        .filter((x) => Boolean(x.text));
      const totalChars = Math.max(1, items.reduce((s, x) => s + x.text.length, 0));
      let cursor = winStart;
      for (const item of items) {
        const subDur = totalSpan * (item.text.length / totalChars);
        timedCues.push({
          speaker: item.speaker && !/^(?:clip|seconds|this)$/iu.test(item.speaker) ? item.speaker : undefined,
          text: item.text,
          localStartSec: cursor,
          localEndSec: Math.min(winEnd, cursor + Math.max(0.35, subDur)),
        });
        cursor += subDur;
      }
    } else {
      for (const m of dMatches) {
        const text = m[2].trim();
        if (text) timedCues.push({ speaker: m[1]?.trim(), text });
      }
    }
  }

  if (timedCues.some((c) => c.localStartSec !== undefined)) {
    return timedCues;
  }

  const seg = plan?.segments.find((s) => s.id === clip.segmentId);
  const semDialogues = (seg?.semanticSource?.dialogues || [])
    .filter((d) => Boolean(d.text?.trim()))
    .map((d) => ({ speaker: d.speaker?.trim(), text: d.text!.trim() }));
  if (semDialogues.length > 0) return semDialogues;

  if (timedCues.length > 0) return timedCues;

  const rawContent = seg?.content || '';
  const scriptLines = [...rawContent.matchAll(/(?:^|\n)\s*\*\*([^*（(\n]+)(?:[（(][^)）]*[)）])?\*\*\s*[:：]\s*([^\n]+)/gu)];
  return scriptLines
    .map((m) => ({ speaker: m[1].trim(), text: m[2].trim() }))
    .filter((d) => Boolean(d.text));
};

const resolveEffectiveClipBounds = (
  clip: GeneratedClipRecord,
  nextClip: GeneratedClipRecord | undefined,
  nextSpecAudioPreLapSec: number | undefined,
  crossSceneTransitionSec: number,
  enableJCutOverlap: boolean,
): { inSec: number; outSec: number; effectiveDur: number; transitionSec: number } => {
  const inSec = clip.usedTailFrameAssetId && clip.durationSec > 1 ? 1 / 24 : 0;
  // Never trim outSec early if the next clip tail-chains from this clip's exact last frame!
  const canTrimTail = !nextClip?.usedTailFrameAssetId;
  const rawOut =
    canTrimTail && clip.editorialTrimOutSec && clip.editorialTrimOutSec > inSec + 1.2
      ? Math.min(clip.durationSec, clip.editorialTrimOutSec)
      : clip.durationSec;
  const effectiveDur = Math.max(0.25, rawOut - inSec);

  const isCrossScene = Boolean(nextClip && nextClip.sceneCutGroupId !== clip.sceneCutGroupId);
  let transitionSec = 0;
  if (isCrossScene && crossSceneTransitionSec > 0) {
    transitionSec = Math.min(crossSceneTransitionSec, Math.max(0, effectiveDur / 4));
  } else if (
    enableJCutOverlap
    && nextClip
    && !isCrossScene
    && !nextClip.usedTailFrameAssetId
    && nextSpecAudioPreLapSec
    && nextSpecAudioPreLapSec > 0
  ) {
    transitionSec = Math.min(nextSpecAudioPreLapSec, Math.max(0, effectiveDur / 6));
  }
  return { inSec, outSec: rawOut, effectiveDur, transitionSec };
};

export const buildEpisodeSubtitleCues = (input: {
  plan?: VideoSequencePlan;
  directionPlan?: EpisodeDirectionPlan;
  storyboards: readonly Storyboard[];
  epClips: readonly GeneratedClipRecord[];
  crossSceneTransitionSec: number;
  enableJCutOverlap?: boolean;
  maxCharsPerLine?: number;
}): EpisodeSubtitleCue[] => {
  const {
    plan,
    directionPlan,
    storyboards,
    epClips,
    crossSceneTransitionSec,
    enableJCutOverlap = true,
    maxCharsPerLine = 13,
  } = input;
  if (!epClips.length) return [];

  const cues: EpisodeSubtitleCue[] = [];
  let cueIndex = 1;
  let timelineCursorSec = 0;

  for (let i = 0; i < epClips.length; i++) {
    const clip = epClips[i];
    const next = epClips[i + 1];
    const nextSpec = next
      ? directionPlan?.segments.find((s) => s.segmentId === next.segmentId || s.segmentIndex === next.segmentIndex)
      : undefined;
    const { inSec, effectiveDur, transitionSec } = resolveEffectiveClipBounds(
      clip,
      next,
      nextSpec?.audioPreLapSec,
      crossSceneTransitionSec,
      enableJCutOverlap,
    );

    const lines = extractTimedDialoguesForClip(plan, storyboards, clip);
    if (lines.length > 0) {
      const hasExactWindows = lines.every((l) => l.localStartSec !== undefined && l.localEndSec !== undefined);
      if (hasExactWindows) {
        for (const dlg of lines) {
          const localStart = Math.max(0, (dlg.localStartSec ?? 0) - inSec);
          if (localStart >= effectiveDur - 0.1) continue;
          const localEnd = Math.min(effectiveDur - 0.03, Math.max(localStart + 0.35, (dlg.localEndSec ?? effectiveDur) - inSec));
          const wrapped = wrapVerticalSubtitleLines(dlg.text, maxCharsPerLine);
          if (!wrapped.length) continue;
          cues.push({
            index: cueIndex++,
            startSec: timelineCursorSec + localStart,
            endSec: timelineCursorSec + Math.max(localStart + 0.35, localEnd),
            speaker: dlg.speaker,
            rawText: dlg.text,
            wrappedLines: wrapped,
          });
        }
      } else {
        const totalChars = Math.max(1, lines.reduce((acc, d) => acc + Math.max(1, d.text.length), 0));
        let localOffset = 0.12;
        const usableWindow = Math.max(0.4, effectiveDur - 0.24);
        for (const dlg of lines) {
          const weight = Math.max(1, dlg.text.length) / totalChars;
          const cueDur = Math.max(0.55, usableWindow * weight);
          const startSec = timelineCursorSec + localOffset;
          const endSec = Math.min(timelineCursorSec + effectiveDur - 0.04, startSec + cueDur);
          const wrapped = wrapVerticalSubtitleLines(dlg.text, maxCharsPerLine);
          if (wrapped.length) {
            cues.push({
              index: cueIndex++,
              startSec,
              endSec: Math.max(startSec + 0.35, endSec),
              speaker: dlg.speaker,
              rawText: dlg.text,
              wrappedLines: wrapped,
            });
          }
          localOffset += cueDur;
        }
      }
    }
    timelineCursorSec += Math.max(0.1, effectiveDur - transitionSec);
  }

  return cues;
};

export const buildEpisodeSrtSubtitles = (input: {
  plan?: VideoSequencePlan;
  directionPlan?: EpisodeDirectionPlan;
  storyboards: readonly Storyboard[];
  epClips: readonly GeneratedClipRecord[];
  crossSceneTransitionSec: number;
  enableJCutOverlap?: boolean;
  maxCharsPerLine?: number;
}): string => {
  const cues = buildEpisodeSubtitleCues(input);
  return cues
    .map(
      (cue) =>
        `${cue.index}\n${formatSrtTimestamp(cue.startSec)} --> ${formatSrtTimestamp(cue.endSec)}\n${cue.wrappedLines.join('\n')}\n`,
    )
    .join('\n');
};

const normalizeVideoAudioLoudnessWithFfmpeg = (input: {
  ffmpegBin: string;
  sourceMp4Path: string;
  destMp4Path: string;
  tempRoot: string;
}): boolean => {
  const { ffmpegBin, sourceMp4Path, destMp4Path, tempRoot } = input;
  const tmpNorm = path.join(tempRoot, `loudnorm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.mp4`);
  try {
    const res = spawnSync(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        sourceMp4Path,
        '-c:v',
        'copy',
        '-af',
        'loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-movflags',
        '+faststart',
        tmpNorm,
      ],
      { windowsHide: true },
    );
    if (res.status === 0 && fs.existsSync(tmpNorm) && fs.statSync(tmpNorm).size > 0) {
      fs.copyFileSync(tmpNorm, destMp4Path);
      return true;
    }
    fs.copyFileSync(sourceMp4Path, destMp4Path);
    return false;
  } catch {
    fs.copyFileSync(sourceMp4Path, destMp4Path);
    return false;
  } finally {
    try { fs.rmSync(tmpNorm, { force: true }); } catch { /* ignore */ }
  }
};

const burnAssOrSrtSubtitlesWithFfmpeg = (input: {
  ffmpegBin: string;
  videoPath: string;
  assPath?: string;
  srtPath: string;
  outPath: string;
  aspectRatio: string;
}): boolean => {
  const { ffmpegBin, videoPath, assPath, srtPath, outPath, aspectRatio } = input;
  const subFile = assPath && fs.existsSync(assPath) ? assPath : srtPath;
  if (!fs.existsSync(videoPath) || !fs.existsSync(subFile)) return false;

  const escapedPath = subFile
    .replace(/\\/gu, '/')
    .replace(/:/gu, '\\:')
    .replace(/'/gu, "\\'");
  const vfFilter =
    subFile.toLowerCase().endsWith('.ass')
      ? `ass='${escapedPath}'`
      : `subtitles='${escapedPath}':force_style='Alignment=2,MarginV=${aspectRatio === '9:16' ? 62 : 28},Fontsize=${aspectRatio === '9:16' ? 15 : 18},PrimaryColour=&H00FFFFFF,OutlineColour=&H00141414,BorderStyle=1,Outline=2,Shadow=1'`;

  const res = spawnSync(
    ffmpegBin,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      videoPath,
      '-vf',
      vfFilter,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'copy',
      '-movflags',
      '+faststart',
      outPath,
    ],
    { windowsHide: true },
  );
  return res.status === 0 && fs.existsSync(outPath);
};

const generateEpisodeContactSheet = (input: {
  ffmpegBin: string;
  tempRoot: string;
  outPath: string;
  epClips: GeneratedClipRecord[];
}): boolean => {
  const { ffmpegBin, tempRoot, outPath, epClips } = input;
  if (!epClips.length) return false;
  const sheetTmp = path.join(tempRoot, `qa-sheet-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(sheetTmp, { recursive: true });
  try {
    const rowInputs: string[] = [];
    for (let r = 0; r < epClips.length; r++) {
      const clip = epClips[r];
      if (!fs.existsSync(clip.absolutePath)) return false;
      const dur = Math.max(0.5, clip.durationSec);
      const tStart = Math.min(0.4, Math.max(0, dur * 0.1));
      const tMid = Math.max(0, dur * 0.5);
      const tEnd = Math.max(0, dur - Math.min(0.15, dur * 0.1));
      const fStart = path.join(sheetTmp, `r${r}_0.png`);
      const fMid = path.join(sheetTmp, `r${r}_1.png`);
      const fEnd = path.join(sheetTmp, `r${r}_2.png`);
      for (const [ts, dst] of [[tStart, fStart], [tMid, fMid], [tEnd, fEnd]] as const) {
        const res = spawnSync(
          ffmpegBin,
          ['-hide_banner', '-loglevel', 'error', '-y', '-ss', ts.toFixed(3), '-i', clip.absolutePath, '-frames:v', '1', dst],
          { windowsHide: true },
        );
        if (res.status !== 0 || !fs.existsSync(dst)) return false;
      }
      rowInputs.push(fStart, fMid, fEnd);
    }

    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
    for (const p of rowInputs) args.push('-i', p);
    const rows = epClips.length;
    const rowFilters: string[] = [];
    const stackRefs: string[] = [];
    for (let r = 0; r < rows; r++) {
      const i0 = r * 3;
      rowFilters.push(`[${i0}:v][${i0 + 1}:v][${i0 + 2}:v]hstack=inputs=3[r${r}]`);
      stackRefs.push(`[r${r}]`);
    }
    const vstack = rows > 1 ? `${stackRefs.join('')}vstack=inputs=${rows},scale=1080:-1` : `[r0]scale=1080:-1`;
    args.push('-filter_complex', `${rowFilters.join(';')};${vstack}`, outPath);
    const stacked = spawnSync(ffmpegBin, args, { windowsHide: true });
    return stacked.status === 0 && fs.existsSync(outPath);
  } catch {
    return false;
  } finally {
    fs.rmSync(sheetTmp, { recursive: true, force: true });
  }
};

const clipsToRenderList = (
  clips: GeneratedClipRecord[],
  directionPlan: EpisodeDirectionPlan | undefined,
  crossSceneTransitionSec: number,
  enableJCutOverlap: boolean,
): WorkbenchRenderClip[] =>
  clips.map((clip, idx) => {
    const next = clips[idx + 1];
    const nextSpec = next
      ? directionPlan?.segments.find((s) => s.segmentId === next.segmentId || s.segmentIndex === next.segmentIndex)
      : undefined;
    const { inSec, outSec, transitionSec } = resolveEffectiveClipBounds(
      clip,
      next,
      nextSpec?.audioPreLapSec,
      crossSceneTransitionSec,
      enableJCutOverlap,
    );
    return {
      source: {
        assetId: clip.videoAssetId,
        relativePath: clip.relativePath,
        expectedChecksum: clip.checksum,
      },
      inSec,
      outSec,
      volume: 1,
      ...(transitionSec > 0
        ? { transitionAfter: { type: 'crossfade' as const, durationSec: transitionSec } }
        : {}),
    };
  });

export const runStage7Assemble = async (input: {
  config: PipelineConfig;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  desktopHandle: NodeLinuxVideoDesktopHandle;
  taskBoard?: ProducerTaskBoardManager;
  mockMode?: boolean;
}): Promise<Stage7Output> => {
  const { config, state, manifest, store, desktopHandle, taskBoard, mockMode } = input;
  const project = state.project;
  const crossSec = config.generation.crossSceneTransitionSec ?? 0;
  const fadeInSec = config.generation.fadeInSec ?? 0;
  const fadeOutSec = config.generation.fadeOutSec ?? 0;
  const enableJCut = config.generation.enableJCutOverlap !== false;
  const shouldNormalizeLoudness = config.generation.normalizeLoudness !== false;
  const maxSubChars = config.generation.subtitleMaxCharsPerLine || 13;
  const ffmpegBin = resolveFfmpegBin(config);

  if (!manifest.clips.length) {
    throw new Error('Stage 7 failed: no generated video clips found to assemble');
  }

  const outDir = store.deliverablesDir;
  fs.mkdirSync(outDir, { recursive: true });

  const moodTracks = discoverMoodBgmTracks(config.generation);

  const episodeDeliverables: NonNullable<RunManifest['deliverables']>['episodes'] = [];
  const episodeRenderedSources: WorkbenchRenderClip[] = [];

  for (const epMeta of manifest.episodes) {
    const epClips = manifest.clips
      .filter((c) => c.episodeNumber === epMeta.episodeNumber)
      .sort((a, b) => a.segmentIndex - b.segmentIndex);
    if (!epClips.length) continue;

    const epPad = String(epMeta.episodeNumber).padStart(2, '0');
    const epFileName = `episode_${epPad}.mp4`;
    const epDirection = manifest.directionPlans[epMeta.episodeNumber];
    const plan = project.sequencePlans.find((p) => p.id === epMeta.sequencePlanId);

    const assembleEpTask = async () => {
      const renderClips = clipsToRenderList(epClips, epDirection, crossSec, enableJCut);
      const estTotalDur = renderClips.reduce((s, c) => s + Math.max(0.2, c.outSec - c.inSec), 0);

      // Build dynamic multi-mood BGM + optional dramatic stingers track
      let bgmSource: WorkbenchMediaSource | undefined;
      let moodScored = false;
      const compositeBgmPath = buildCompositeMoodScoreTrack({
        ffmpegBin,
        tempRoot: store.tempRoot,
        episodeNumber: epMeta.episodeNumber,
        epClips,
        directionPlan: epDirection,
        moodTracks,
        enableDramaticStingers: config.generation.enableDramaticStingers,
        totalDurationSec: estTotalDur,
      });
      if (compositeBgmPath && fs.existsSync(compositeBgmPath)) {
        const storedBgm = desktopHandle.storeLocalFileAsManagedAsset({
          sourceFilePath: compositeBgmPath,
          folder: 'audio',
          fileName: path.basename(compositeBgmPath),
        });
        bgmSource = {
          assetId: `bgm_ep_${epMeta.episodeNumber}`,
          relativePath: storedBgm.relativePath,
          expectedChecksum: storedBgm.checksum,
        };
        moodScored = true;
      }

      const rendered = await desktopHandle.renderTimeline({
        jobId: `render_ep${epMeta.episodeNumber}_${Date.now()}`,
        projectId: project.id,
        clips: renderClips,
        output: {
          width: epClips[0].width,
          height: epClips[0].height,
          fps: 24,
          fileName: epFileName,
          ...(fadeInSec > 0 ? { fadeInSec } : {}),
          ...(fadeOutSec > 0 ? { fadeOutSec } : {}),
        },
        ...(bgmSource || fadeInSec > 0 || fadeOutSec > 0
          ? {
              audio: {
                ...(bgmSource ? { bgm: bgmSource, bgmVolume: config.generation.bgmVolume ?? 0.14, ducking: true } : {}),
                ...(fadeInSec > 0 ? { fadeInSec } : {}),
                ...(fadeOutSec > 0 ? { fadeOutSec } : {}),
              },
            }
          : {}),
      });

      let workingVideoPath = path.join(desktopHandle.assetRoot, ...rendered.relativePath.split('/'));
      const cues = buildEpisodeSubtitleCues({
        plan,
        directionPlan: epDirection,
        storyboards: project.storyboards,
        epClips,
        crossSceneTransitionSec: crossSec,
        enableJCutOverlap: enableJCut,
        maxCharsPerLine: maxSubChars,
      });

      // Optional Post-TTS Timed Dialogue Dubbing
      let postDubbed = false;
      if (config.generation.postDubWithTts && cues.length > 0) {
        const dubbedTmp = path.join(store.tempRoot, `dubbed_ep${epPad}_${Date.now()}.mp4`);
        if (
          await applyPostTtsTimedDubbing({
            ffmpegBin,
            tempRoot: store.tempRoot,
            videoPath: workingVideoPath,
            outPath: dubbedTmp,
            cues,
            project,
            config,
            mockMode,
          })
        ) {
          workingVideoPath = dubbedTmp;
          postDubbed = true;
        }
      }

      const deliverablePath = path.join(outDir, epFileName);
      let loudnessNormalized = false;
      if (shouldNormalizeLoudness && rendered.probe.hasAudio) {
        loudnessNormalized = normalizeVideoAudioLoudnessWithFfmpeg({
          ffmpegBin,
          sourceMp4Path: workingVideoPath,
          destMp4Path: deliverablePath,
          tempRoot: store.tempRoot,
        });
      } else {
        fs.copyFileSync(workingVideoPath, deliverablePath);
      }

      let srtPath: string | undefined;
      let assPath: string | undefined;
      let subtitledPath: string | undefined;
      if (config.generation.exportSubtitles !== false) {
        const srtText = cues
          .map(
            (cue) =>
              `${cue.index}\n${formatSrtTimestamp(cue.startSec)} --> ${formatSrtTimestamp(cue.endSec)}\n${cue.wrappedLines.join('\n')}\n`,
          )
          .join('\n');
        if (srtText.trim() || config.generation.burnEpisodeTitleBadge !== false) {
          if (srtText.trim()) {
            srtPath = store.writeTextArtifact(path.join('deliverables', `episode_${epPad}.srt`), srtText);
          }
          const assText = buildCommercialAssSubtitles({
            cues,
            aspectRatio: config.generation.aspectRatio,
            showTitle: manifest.showBible?.showTitle || project.name,
            episodeNumber: epMeta.episodeNumber,
            episodeTitle: epMeta.episodeTitle,
            includeTitleBadge: config.generation.burnEpisodeTitleBadge !== false,
          });
          assPath = store.writeTextArtifact(path.join('deliverables', `episode_${epPad}.ass`), assText);

          if (config.generation.burnSubtitles && (srtPath || assPath)) {
            const subCandidate = path.join(outDir, `episode_${epPad}.subtitled.mp4`);
            if (
              burnAssOrSrtSubtitlesWithFfmpeg({
                ffmpegBin,
                videoPath: deliverablePath,
                assPath,
                srtPath: srtPath || assPath,
                outPath: subCandidate,
                aspectRatio: config.generation.aspectRatio,
              })
            ) {
              subtitledPath = subCandidate;
            }
          }
        }
      }

      return { rendered, deliverablePath, srtPath, assPath, subtitledPath, loudnessNormalized, moodScored, postDubbed };
    };

    const epDeps = epClips.map(
      (c) => `stage6:ep${String(c.episodeNumber).padStart(2, '0')}_seg${String(c.segmentIndex).padStart(2, '0')}`,
    );
    const { rendered, deliverablePath, srtPath, assPath, subtitledPath, loudnessNormalized, moodScored, postDubbed } = taskBoard
      ? await taskBoard.runTask(
          {
            taskId: `stage7:assemble_ep${epPad}`,
            stage: 'stage7_assemble',
            assignedAgent: 'post_editor',
            title: `FFmpeg 精剪、分幕配乐混音、响度均衡与商业字幕导出 第 ${epMeta.episodeNumber} 集`,
            dependsOn: epDeps,
            episodeNumber: epMeta.episodeNumber,
          },
          async () => {
            const out = await assembleEpTask();
            return {
              result: out,
              summary: `${out.rendered.probe.durationSec.toFixed(2)}s (${out.rendered.probe.width}x${out.rendered.probe.height})${out.loudnessNormalized ? ' + -16LUFS' : ''}${out.srtPath ? ' + SRT/ASS' : ''}${out.moodScored ? ' + 配乐闪避' : ''}${out.postDubbed ? ' + TTS精配' : ''}`,
              artifacts: [
                out.deliverablePath,
                ...(out.srtPath ? [out.srtPath] : []),
                ...(out.assPath ? [out.assPath] : []),
                ...(out.subtitledPath ? [out.subtitledPath] : []),
              ],
            };
          },
        )
      : await assembleEpTask();

    episodeDeliverables.push({
      episodeNumber: epMeta.episodeNumber,
      path: deliverablePath,
      ...(srtPath ? { srtPath } : {}),
      ...(assPath ? { assPath } : {}),
      ...(subtitledPath ? { subtitledPath } : {}),
      loudnessNormalized,
      moodScored,
      postDubbed,
      durationSec: rendered.probe.durationSec,
      width: rendered.probe.width,
      height: rendered.probe.height,
      hasAudio: rendered.probe.hasAudio,
    });

    const normManaged = desktopHandle.storeLocalFileAsManagedAsset({
      sourceFilePath: deliverablePath,
      folder: 'video',
      fileName: epFileName,
    });
    episodeRenderedSources.push({
      source: {
        assetId: `ep_final_${epMeta.episodeNumber}`,
        relativePath: normManaged.relativePath,
        expectedChecksum: normManaged.checksum,
      },
      inSec: 0,
      outSec: rendered.probe.durationSec,
      volume: 1,
    });
  }

  const contactSheetPaths: string[] = [];
  for (const epMeta of manifest.episodes) {
    const epClips = manifest.clips
      .filter((c) => c.episodeNumber === epMeta.episodeNumber)
      .sort((a, b) => a.segmentIndex - b.segmentIndex);
    if (!epClips.length) continue;
    const sheetPath = path.join(outDir, `qa_contact_sheet_ep${String(epMeta.episodeNumber).padStart(2, '0')}.jpg`);
    if (generateEpisodeContactSheet({ ffmpegBin, tempRoot: store.tempRoot, outPath: sheetPath, epClips })) {
      contactSheetPaths.push(sheetPath);
    }
  }

  let combinedPath: string | undefined;
  let combinedDurationSec: number | undefined;
  if (episodeRenderedSources.length > 1) {
    const allUniform = episodeDeliverables.every(
      (ep) =>
        ep.width === episodeDeliverables[0].width
        && ep.height === episodeDeliverables[0].height
        && ep.hasAudio === episodeDeliverables[0].hasAudio,
    );
    const outCombined = path.join(outDir, 'combined_episodes.mp4');
    let streamCopied = false;
    if (allUniform) {
      const concatListPath = path.join(store.tempRoot, `combined-concat-${Date.now()}.txt`);
      fs.writeFileSync(
        concatListPath,
        episodeDeliverables
          .map((ep) => `file '${ep.path.replace(/'/g, "'\\''")}'`)
          .join('\n'),
        'utf8',
      );
      const copyRes = spawnSync(
        ffmpegBin,
        ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', concatListPath, '-c', 'copy', '-movflags', '+faststart', outCombined],
        { windowsHide: true },
      );
      fs.rmSync(concatListPath, { force: true });
      if (copyRes.status === 0 && fs.existsSync(outCombined)) {
        streamCopied = true;
        combinedPath = outCombined;
        combinedDurationSec = episodeDeliverables.reduce((acc, ep) => acc + ep.durationSec, 0);
      }
    }
    if (!streamCopied) {
      const combinedRendered = await desktopHandle.renderTimeline({
        jobId: `render_combined_${Date.now()}`,
        projectId: project.id,
        clips: episodeRenderedSources,
        output: {
          width: episodeDeliverables[0].width,
          height: episodeDeliverables[0].height,
          fps: 24,
          fileName: 'combined_episodes.mp4',
        },
      });
      const combinedAbs = path.join(desktopHandle.assetRoot, ...combinedRendered.relativePath.split('/'));
      fs.copyFileSync(combinedAbs, outCombined);
      combinedPath = outCombined;
      combinedDurationSec = combinedRendered.probe.durationSec;
    }
  } else if (episodeDeliverables.length === 1) {
    combinedPath = episodeDeliverables[0].path;
    combinedDurationSec = episodeDeliverables[0].durationSec;
  }

  let worldStatePath: string | undefined;
  if (manifest.exitWorldState) {
    worldStatePath = store.writeJsonArtifact(
      path.join('deliverables', 'episode_exit_world_state.json'),
      manifest.exitWorldState,
    );
  }

  let taskBoardReportPath: string | undefined;
  if (taskBoard) {
    taskBoardReportPath = store.writeTextArtifact(
      path.join('deliverables', 'task_board_summary.md'),
      taskBoard.renderMarkdownSummary(),
    );
  }

  const usage = store.readUsage();
  const usageSummary = new Map<string, { count: number; ok: number; totalMs: number }>();
  for (const u of usage) {
    const k = `${u.role}:${u.model}`;
    const prev = usageSummary.get(k) || { count: 0, ok: 0, totalMs: 0 };
    prev.count += 1;
    if (u.ok) prev.ok += 1;
    prev.totalMs += u.durationMs;
    usageSummary.set(k, prev);
  }

  const generatedImages = project.assets.filter((a) => a.mediaType === 'image' && !a.tags?.includes('extracted-tail-frame'));
  const voiceAssets = project.assets.filter((a) => a.mediaType === 'audio' && a.tags?.includes('character-voice-anchor'));

  const reportLines: string[] = [
    `# 无头端到端 AI 短剧多智能体生成交付报告 (v5.5.3)`,
    ``,
    `- **Run ID**: \`${manifest.runId}\`${manifest.retakeRound ? ` (补拍轮次 Round ${manifest.retakeRound})` : ''}`,
    `- **项目名称**: ${project.name}`,
    ...(manifest.inheritedFromRunDir ? [`- **跨集继承圣经源**: \`${manifest.inheritedFromRunDir}\``] : []),
    `- **画幅 / 默认时长 / 视频后端**: ${config.generation.aspectRatio} / ${config.generation.segmentDurationSec}s (动态网格=${config.generation.dynamicClipDuration !== false ? '开启' : '关闭'}) / \`${config.clusterH3.mode}\` (\`${config.clusterH3.preferredTaskMode}\`)`,
    `- **导演风格 / 视觉风格**: ${manifest.showBible?.directorStyleName || '-'} / ${manifest.showBible?.visualStyle || '-'}`,
    `- **角色声纹样本数**: ${voiceAssets.length}`,
    `- **完成时间**: ${new Date().toISOString()}`,
    ...(worldStatePath ? [`- **跨集动态连戏快照 (WorldState)**: \`${worldStatePath}\``] : []),
    ...(taskBoardReportPath ? [`- **8 智能体任务分配台账**: \`${taskBoardReportPath}\``] : []),
    ``,
    `## 1. 成片与商业字幕交付（FFprobe 实测）`,
    ``,
    `| 产物 | 视频路径 | SRT / ASS 字幕 | 烧录成片版 | 响度与配乐 | 实测时长 (s) | 分辨率 |`,
    `| :--- | :--- | :--- | :--- | :---: | :---: | :---: |`,
    ...episodeDeliverables.map(
      (ep) =>
        `| 第 ${ep.episodeNumber} 集 | \`${ep.path}\` | ${ep.srtPath ? `\`${path.basename(ep.srtPath)}\`` : '-'}${ep.assPath ? ` / \`${path.basename(ep.assPath)}\`` : ''} | ${ep.subtitledPath ? `\`${ep.subtitledPath}\`` : '-'} | ${ep.loudnessNormalized ? '-16 LUFS' : (ep.hasAudio ? '原始' : '无音轨')}${ep.moodScored ? ' + 分幕BGM' : ''}${ep.postDubbed ? ' + TTS精配' : ''} | ${ep.durationSec.toFixed(2)} | ${ep.width}×${ep.height} |`,
    ),
    ...(combinedPath && episodeDeliverables.length > 1
      ? [`| 多集合并版 | \`${combinedPath}\` | - | - | - | ${(combinedDurationSec || 0).toFixed(2)} | ${episodeDeliverables[0].width}×${episodeDeliverables[0].height} |`]
      : []),
    ``,
    `## 2. 逐段 MiniMax H3 实跑明细`,
    ``,
    `| 集-段 | 场景组 | 模式 | 图像参考 | 声纹参考 | 尾帧串联 | 生成/精剪时长 (s) | 分辨率 | 种子 |`,
    `| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |`,
    ...manifest.clips.map(
      (c) =>
        `| E${c.episodeNumber}-S${c.segmentIndex} | ${c.sceneCutGroupId} | ${c.taskMode} | ${c.referenceAssetIds.length} | ${c.audioReferenceAssetIds?.length || 0} | ${c.usedTailFrameAssetId ? `是 (${c.tailSelectionSource || 'last'})` : '否'} | ${c.durationSec.toFixed(2)}${c.editorialTrimOutSec ? ` → ${c.editorialTrimOutSec.toFixed(2)}` : ''} | ${c.width}×${c.height} | ${c.seedUsed ?? '-'}${c.retakeRound ? ` (R${c.retakeRound})` : ''} |`,
    ),
    ``,
    `## 3. 图像资产与画幅核验（${generatedImages.length} 张）`,
    ``,
    `| 资产名称 | 角色/类别 | 变体 | 实测像素 | 方向 |`,
    `| :--- | :---: | :---: | :---: | :---: |`,
    ...generatedImages.map((a) => {
      const w = a.width || 0;
      const h = a.height || 0;
      const orient = w && h ? (h > w ? '竖屏' : w > h ? '横屏' : '方形') : '-';
      return `| ${a.name} | ${a.role} | ${a.imageVariant || '-'} | ${w}×${h} | ${orient} |`;
    }),
    ``,
    `## 4. 模型与智能体调用统计`,
    ``,
    `| 角色:模型 | 调用次数 | 成功次数 | 累计耗时 (s) |`,
    `| :--- | :---: | :---: | :---: |`,
    ...[...usageSummary.entries()].map(
      ([k, v]) => `| \`${k}\` | ${v.count} | ${v.ok} | ${(v.totalMs / 1000).toFixed(1)} |`,
    ),
    ...(contactSheetPaths.length
      ? ['', `## 5. 自动视觉抽帧总览表`, '', ...contactSheetPaths.map((p) => `- \`${p}\``)]
      : []),
  ];

  const reportPath = store.writeTextArtifact(
    path.join('deliverables', 'final_delivery_report.md'),
    reportLines.join('\n'),
  );

  const deliverables: NonNullable<RunManifest['deliverables']> = {
    episodes: episodeDeliverables,
    combinedPath,
    combinedDurationSec,
    ...(worldStatePath ? { worldStatePath } : {}),
    ...(manifest.deliverables?.retakePlanPath ? { retakePlanPath: manifest.deliverables.retakePlanPath } : {}),
    reportPath,
    ...(taskBoardReportPath ? { taskBoardReportPath } : {}),
    ...(contactSheetPaths.length ? { contactSheetPaths } : {}),
  };
  manifest.deliverables = deliverables;
  store.markStageCompleted(manifest, 'stage7_assemble', state);
  return { deliverables };
};
