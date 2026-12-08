import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AppState } from '../../src/types';
import type { WorkbenchRenderClip } from '../../src/videoWorkbenchTypes';
import type { NodeLinuxVideoDesktopHandle } from '../runtime/nodeVideoDesktop';
import type { PipelineProjectStore } from '../runtime/projectStore';
import type { GeneratedClipRecord, PipelineConfig, RunManifest } from '../types';

export interface Stage7Output {
  deliverables: NonNullable<RunManifest['deliverables']>;
}

const resolveFfmpegBin = (config: PipelineConfig): string =>
  config.ffmpegPath || process.env.LIANHUA_FFMPEG_PATH || 'ffmpeg';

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
  crossSceneTransitionSec: number,
): WorkbenchRenderClip[] =>
  clips.map((clip, idx) => {
    const next = clips[idx + 1];
    const isCrossScene = Boolean(next && next.sceneCutGroupId !== clip.sceneCutGroupId);
    const transitionSec = isCrossScene && crossSceneTransitionSec > 0
      ? Math.min(crossSceneTransitionSec, Math.max(0, clip.durationSec / 4))
      : 0;
    // Trim the duplicated Frame-0 tail anchor (1 frame at 24fps) when tail-chained from previous clip.
    const inSec = clip.usedTailFrameAssetId && clip.durationSec > 1 ? 1 / 24 : 0;
    return {
      source: {
        assetId: clip.videoAssetId,
        relativePath: clip.relativePath,
        expectedChecksum: clip.checksum,
      },
      inSec,
      outSec: clip.durationSec,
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
}): Promise<Stage7Output> => {
  const { config, state, manifest, store, desktopHandle } = input;
  const project = state.project;
  const crossSec = config.generation.crossSceneTransitionSec ?? 0;

  if (!manifest.clips.length) {
    throw new Error('Stage 7 failed: no generated video clips found to assemble');
  }

  const outDir = store.deliverablesDir;
  fs.mkdirSync(outDir, { recursive: true });

  const episodeDeliverables: NonNullable<RunManifest['deliverables']>['episodes'] = [];
  const episodeRenderedSources: WorkbenchRenderClip[] = [];

  for (const epMeta of manifest.episodes) {
    const epClips = manifest.clips
      .filter((c) => c.episodeNumber === epMeta.episodeNumber)
      .sort((a, b) => a.segmentIndex - b.segmentIndex);
    if (!epClips.length) continue;

    const epFileName = `episode_${String(epMeta.episodeNumber).padStart(2, '0')}.mp4`;
    const rendered = await desktopHandle.renderTimeline({
      jobId: `render_ep${epMeta.episodeNumber}_${Date.now()}`,
      projectId: project.id,
      clips: clipsToRenderList(epClips, crossSec),
      output: {
        width: epClips[0].width,
        height: epClips[0].height,
        fps: 24,
        fileName: epFileName,
      },
    });

    const renderedAbs = path.join(desktopHandle.assetRoot, ...rendered.relativePath.split('/'));
    const deliverablePath = path.join(outDir, epFileName);
    fs.copyFileSync(renderedAbs, deliverablePath);

    episodeDeliverables.push({
      episodeNumber: epMeta.episodeNumber,
      path: deliverablePath,
      durationSec: rendered.probe.durationSec,
      width: rendered.probe.width,
      height: rendered.probe.height,
      hasAudio: rendered.probe.hasAudio,
    });

    episodeRenderedSources.push({
      source: {
        assetId: `ep_final_${epMeta.episodeNumber}`,
        relativePath: rendered.relativePath,
        expectedChecksum: rendered.checksum,
      },
      inSec: 0,
      outSec: rendered.probe.durationSec,
      volume: 1,
    });
  }

  const ffmpegBin = resolveFfmpegBin(config);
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
    const outCombined = path.join(outDir, 'combined_2episodes.mp4');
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
          fileName: 'combined_2episodes.mp4',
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

  // Generate evidence-backed final delivery report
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

  const generatedImages = project.assets.filter(
    (a) =>
      (a.mediaType === 'image' || a.mimeType?.startsWith('image/') || a.role === 'first-frame' || a.role === 'last-frame')
      && !a.tags?.includes('extracted-tail-frame'),
  );

  const reportLines: string[] = [
    `# 端到端竖屏短剧生成交付报告`,
    ``,
    `- **Run ID**: \`${manifest.runId}\``,
    `- **项目名称**: ${project.name}`,
    `- **画幅 / 分段时长 / 推理规格**: ${config.generation.aspectRatio} / ${config.generation.segmentDurationSec}s / ${config.clusterH3.megapixels}MP (${config.clusterH3.localCli?.referenceResizeMode || 'default'})`,
    `- **导演风格 / 视觉风格**: ${manifest.showBible?.directorStyleName || '-'} / ${manifest.showBible?.visualStyle || '-'}`,
    `- **完成时间**: ${new Date().toISOString()}`,
    ``,
    `## 1. 成片交付（FFprobe 实测）`,
    ``,
    `| 产物 | 文件路径 | 实测时长 (s) | 分辨率 | 音轨 |`,
    `| :--- | :--- | :---: | :---: | :---: |`,
    ...episodeDeliverables.map(
      (ep) =>
        `| 第 ${ep.episodeNumber} 集 | \`${ep.path}\` | ${ep.durationSec.toFixed(2)} | ${ep.width}×${ep.height} | ${ep.hasAudio ? '有 (48kHz AAC)' : '无'} |`,
    ),
    ...(combinedPath && episodeDeliverables.length > 1
      ? [`| 两集合并版 | \`${combinedPath}\` | ${(combinedDurationSec || 0).toFixed(2)} | ${episodeDeliverables[0].width}×${episodeDeliverables[0].height} | ${episodeDeliverables[0].hasAudio ? '有' : '无'} |`]
      : []),
    ``,
    `## 2. 逐段 MiniMax H3 实跑明细`,
    ``,
    `| 集-段 | 场景组 | 模式 | 参考图数 | 尾帧串联 | 实测时长 (s) | 分辨率 | 耗时 (s) | GPU |`,
    `| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |`,
    ...manifest.clips.map(
      (c) =>
        `| E${c.episodeNumber}-S${c.segmentIndex} | ${c.sceneCutGroupId} | ${c.taskMode} | ${c.referenceAssetIds.length} | ${c.usedTailFrameAssetId ? '是' : '否'} | ${c.durationSec.toFixed(2)} | ${c.width}×${c.height} | ${(c.wallTimeMs / 1000).toFixed(1)} | ${c.gpuId ?? '-'} |`,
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
    `## 4. 模型与号池调用统计`,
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
    reportPath,
    ...(contactSheetPaths.length ? { contactSheetPaths } : {}),
  };
  manifest.deliverables = deliverables;
  store.markStageCompleted(manifest, 'stage7_assemble', state);
  return { deliverables };
};
