import fs from 'node:fs';
import path from 'node:path';
import { installStreamingChatFetchShim } from './runtime/streamingFetchShim';
import { loadPipelineConfig } from './config';

installStreamingChatFetchShim();
import { fetchEpisodesFromSource } from './adapters/scriptSource';
import { TextPoolRouter } from './adapters/textPoolRouter';
import { createNodeLinuxVideoDesktop } from './runtime/nodeVideoDesktop';
import { runEndToEndPipeline, runSurgicalRetake } from './orchestrator';
import {
  finalizeCouncilWithChairs,
  gatherPoolDiscussants,
  prepareCrossRunMetaBrief,
  type DeputyChairReview,
  type PrimaryChairRuling,
} from './research/multiModelCouncil';
import {
  ORDERED_STAGES,
  type ClusterH3BackendMode,
  type ProducerTaskBoard,
  type RunManifest,
  type StageName,
} from './types';

const parseArgs = (argv: string[]) => {
  const command = argv[0] || 'help';
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      flags[arg.slice(2)] = argv[++i];
    } else {
      flags[arg.slice(2)] = true;
    }
  }
  return { command, flags };
};

const asStage = (value: string | boolean | undefined): StageName | undefined => {
  if (typeof value !== 'string') return undefined;
  if ((ORDERED_STAGES as readonly string[]).includes(value)) return value as StageName;
  throw new Error(`Invalid stage '${value}'. Must be one of: ${ORDERED_STAGES.join(', ')}`);
};

const VALID_VIDEO_MODES: readonly ClusterH3BackendMode[] = [
  'minimax_api',
  'runninghub_api',
  'http_gateway',
  'local_cli',
  'comfyui',
  'mock',
];

const applyScriptFlags = (config: ReturnType<typeof loadPipelineConfig>, flags: Record<string, string | boolean>) => {
  if (typeof flags.script === 'string' && flags.script.trim()) {
    config.scriptSource.mode = 'local_file';
    config.scriptSource.localPath = path.resolve(flags.script.trim());
    const stem = path.basename(config.scriptSource.localPath, path.extname(config.scriptSource.localPath));
    if (!flags.book) config.scriptSource.bookId = stem;
  }
  if (typeof flags.title === 'string' && flags.title.trim()) {
    config.scriptSource.bookTitle = flags.title.trim();
  }
  if (typeof flags['adapt-prose'] === 'string') {
    const mode = flags['adapt-prose'].trim();
    if (mode === 'auto' || mode === 'always' || mode === 'never') {
      config.scriptSource.autoAdaptProse = mode;
    }
  }
};

const runProbe = async (configPath?: string, flags: Record<string, string | boolean> = {}) => {
  const config = loadPipelineConfig(configPath);
  applyScriptFlags(config, flags);
  const report: Record<string, unknown> = {};

  const desktop = createNodeLinuxVideoDesktop({
    assetRoot: path.join(config.runDir, 'probe-assets'),
    checkpointDir: path.join(config.runDir, 'probe-ckpt'),
    ffmpegPath: config.ffmpegPath,
    ffprobePath: config.ffprobePath,
  });
  try {
    report.mediaTools = await desktop.desktop.videoWorkbenchStatus!();
  } finally {
    desktop.dispose();
  }

  try {
    const eps = await fetchEpisodesFromSource(config.scriptSource);
    report.scriptSource = {
      ok: true,
      mode: config.scriptSource.mode,
      bookTitle: eps[0]?.bookTitle,
      episodes: eps.map((e) => ({
        episodeNumber: e.episodeNumber,
        episodeTitle: e.episodeTitle,
        chars: e.rawText.length,
        annotatedDurationSec: e.annotatedDurationSec,
      })),
    };
  } catch (err) {
    report.scriptSource = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const router = new TextPoolRouter({
    director: config.textPool.director,
    worker: config.textPool.worker,
  });
  for (const role of ['director', 'worker'] as const) {
    try {
      const json = await router.requestJson<{ ok: boolean }>(
        role,
        'probe',
        `probe_${role}`,
        'Return strictly JSON {"ok": true}.',
        'ping',
        ['ok'],
      );
      report[`textPool_${role}`] = { ok: json.ok === true, model: router.configFor(role).model };
    } catch (err) {
      report[`textPool_${role}`] = {
        ok: false,
        model: router.configFor(role).model,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (config.clusterH3.mode === 'local_cli' && config.clusterH3.localCli) {
    const cli = config.clusterH3.localCli;
    report.videoBackend = {
      mode: 'local_cli',
      repoExists: fs.existsSync(path.join(cli.repoDir, 'inference_minimax_h3.py')),
      venvPythonExists: fs.existsSync(cli.venvPython),
      ref2vaLoraExists: fs.existsSync(cli.ref2vaLoraPath),
      baseLoraExists: fs.existsSync(cli.baseLoraPath),
    };
  } else if (config.clusterH3.mode === 'minimax_api' || config.clusterH3.mode === 'http_gateway') {
    report.videoBackend = {
      mode: config.clusterH3.mode,
      baseUrl: config.clusterH3.httpGateway?.baseUrl,
      model: config.clusterH3.httpGateway?.model || 'MiniMax-H3',
      hasApiKey: Boolean(config.clusterH3.httpGateway?.apiKey),
    };
  } else if (config.clusterH3.mode === 'runninghub_api') {
    report.videoBackend = {
      mode: 'runninghub_api',
      baseUrl: config.clusterH3.runningHub?.baseUrl || 'https://www.runninghub.ai',
      appId: config.clusterH3.runningHub?.appId,
      hasApiKey: Boolean(config.clusterH3.runningHub?.apiKey),
    };
  } else {
    report.videoBackend = { mode: config.clusterH3.mode };
  }

  console.log(JSON.stringify(report, null, 2));
};

const main = async () => {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const configPath = typeof flags.config === 'string' ? flags.config : undefined;

  if (command === 'help' || command === '--help') {
    console.log(`
Lianhua Headless Multi-Agent End-to-End Short-Drama Director CLI

Commands:
  run            [--config <path>] [--script <txt|md|json>] [--title <showTitle>]
                 [--adapt-prose auto|always|never]
                 [--video-mode minimax_api|runninghub_api|http_gateway|local_cli|mock]
                 [--tail-mode last|ai-assisted]
                 [--inherit-from <prevRunDir>] [--replan-bible] [--cast-dir <precastDir>]
                 [--enable-tts] [--post-dub-tts]
                 [--bgm <audioFile>] [--bgm-dir <moodBgmDir>] [--bgm-volume <0.14>] [--stingers]
                 [--burn-subtitles] [--no-title-badge] [--no-dynamic-duration] [--no-loudnorm]
                 [--rerun-segments <ep01_seg03,1:4>] [--smoke-single-segment]
                 [--resume-from <stage>] [--stop-after <stage>] [--run-dir <dir>]
  retake         --run-dir <dir> [--config <path>]          Closed-loop surgical retake from Council/audit findings
                 [--max-per-episode <3>] [--include-p2] [--dry-run]
  probe          [--config <path>] [--script <path>]        Check FFmpeg, script source, LLM pool & video backend
  inspect        --run-dir <dir>                            Print RunManifest & deliverables summary
  tasks          --run-dir <dir>                            Inspect Multi-Agent Producer DAG Task Board status
  council        --run-dir <dir> [--config <path>]          Run Multi-Model Critic Council discussants
  council-decide --run-dir <dir> --deputy-json <p> --chair-json <p>
  meta-council   --runs <d1,d2,...> [--out-dir <dir>]
`);
    return;
  }

  if (command === 'probe') {
    await runProbe(configPath, flags);
    return;
  }

  if (command === 'inspect') {
    const runDir = typeof flags['run-dir'] === 'string' ? flags['run-dir'] : '';
    if (!runDir) throw new Error('--run-dir is required for inspect');
    const manifestPath = path.join(path.resolve(runDir), 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as RunManifest;
    console.log(JSON.stringify({
      runId: manifest.runId,
      completedStages: manifest.completedStages,
      taskBoardPath: manifest.taskBoardPath,
      episodes: manifest.episodes,
      showBible: manifest.showBible ? `${manifest.showBible.directorStyleName} / ${manifest.showBible.visualStyle}` : null,
      clips: manifest.clips.length,
      deliverables: manifest.deliverables,
    }, null, 2));
    return;
  }

  if (command === 'tasks') {
    const runDir = typeof flags['run-dir'] === 'string' ? flags['run-dir'] : '';
    if (!runDir) throw new Error('--run-dir is required for tasks');
    const boardPath = path.join(path.resolve(runDir), 'task_board.json');
    if (!fs.existsSync(boardPath)) throw new Error(`No task_board.json found in ${runDir}`);
    const board = JSON.parse(fs.readFileSync(boardPath, 'utf8')) as ProducerTaskBoard;
    console.log(JSON.stringify({
      runId: board.runId,
      updatedAt: board.updatedAt,
      totalTasks: board.tasks.length,
      completed: board.tasks.filter((t) => t.status === 'completed' || t.status === 'skipped').length,
      failed: board.tasks.filter((t) => t.status === 'failed').length,
      running: board.tasks.filter((t) => t.status === 'running').length,
      tasks: board.tasks.map((t) => ({
        taskId: t.taskId,
        agent: t.assignedAgent,
        status: t.status,
        durationMs: t.durationMs,
        summary: t.outputSummary || t.error,
      })),
    }, null, 2));
    return;
  }

  if (command === 'run' || command === 'resume') {
    const config = loadPipelineConfig(configPath);
    applyScriptFlags(config, flags);
    if (typeof flags['run-dir'] === 'string') config.runDir = path.resolve(flags['run-dir']);
    if (typeof flags['run-id'] === 'string') config.runId = flags['run-id'];
    if (typeof flags.book === 'string') config.scriptSource.bookId = flags.book;
    if (typeof flags.artifact === 'string') config.scriptSource.artifactId = flags.artifact;
    if (typeof flags.episodes === 'string') {
      config.scriptSource.episodes = flags.episodes
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
    }
    if (typeof flags['video-mode'] === 'string' && (VALID_VIDEO_MODES as readonly string[]).includes(flags['video-mode'])) {
      config.clusterH3.mode = flags['video-mode'] as ClusterH3BackendMode;
    }
    if (typeof flags['tail-mode'] === 'string' && (flags['tail-mode'] === 'last' || flags['tail-mode'] === 'ai-assisted')) {
      config.generation.tailSelectionMode = flags['tail-mode'];
    }
    if (typeof flags.bgm === 'string' && flags.bgm.trim()) {
      config.generation.bgmPath = path.resolve(flags.bgm.trim());
    }
    if (typeof flags['bgm-volume'] === 'string') {
      const vol = Number(flags['bgm-volume']);
      if (Number.isFinite(vol) && vol >= 0 && vol <= 0.5) config.generation.bgmVolume = vol;
    }
    if (typeof flags['inherit-from'] === 'string' && flags['inherit-from'].trim()) {
      config.inheritFromRunDir = path.resolve(flags['inherit-from'].trim());
    }
    if (flags['replan-bible'] === true) {
      config.replanShowBible = true;
    }
    if (typeof flags['cast-dir'] === 'string' && flags['cast-dir'].trim()) {
      config.precastAssets = {
        ...(config.precastAssets || {}),
        castDir: path.resolve(flags['cast-dir'].trim()),
      };
    }
    if (flags['enable-tts'] === true && config.ttsPool) {
      config.ttsPool.enabled = true;
    }
    if (flags['no-loudnorm'] === true) {
      config.generation.normalizeLoudness = false;
    }
    if (flags['burn-subtitles'] === true) {
      config.generation.burnSubtitles = true;
    }
    if (flags['no-title-badge'] === true) {
      config.generation.burnEpisodeTitleBadge = false;
    }
    if (flags['no-dynamic-duration'] === true) {
      config.generation.dynamicClipDuration = false;
    }
    if (typeof flags['bgm-dir'] === 'string' && flags['bgm-dir'].trim()) {
      config.generation.bgmDir = path.resolve(flags['bgm-dir'].trim());
    }
    if (flags.stingers === true) {
      config.generation.enableDramaticStingers = true;
    }
    if (flags['post-dub-tts'] === true) {
      config.generation.postDubWithTts = true;
      if (config.ttsPool) config.ttsPool.enabled = true;
    }
    if (typeof flags['rerun-segments'] === 'string') {
      config.generation.rerunSegments = flags['rerun-segments']
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (flags['smoke-single-segment'] === true) {
      config.generation.smokeSingleSegment = true;
    }
    if (typeof flags.megapixels === 'string') {
      const mp = Number(flags.megapixels);
      if (Number.isFinite(mp) && mp > 0) config.clusterH3.megapixels = mp;
    }
    if (typeof flags['resize-mode'] === 'string' && config.clusterH3.localCli) {
      if (flags['resize-mode'] === 'match' || flags['resize-mode'] === 'max' || flags['resize-mode'] === 'diffusers') {
        config.clusterH3.localCli.referenceResizeMode = flags['resize-mode'];
      }
    }

    const resumeFrom = asStage(flags['resume-from']);
    const stopAfter = asStage(flags['stop-after']);

    const manifest = await runEndToEndPipeline({
      config,
      resumeFrom,
      stopAfter,
    });
    console.log('\nPipeline completed. Deliverables:', JSON.stringify(manifest.deliverables || {}, null, 2));
    return;
  }

  if (command === 'retake') {
    const config = loadPipelineConfig(configPath);
    if (typeof flags['run-dir'] === 'string') config.runDir = path.resolve(flags['run-dir']);
    if (typeof flags['video-mode'] === 'string' && (VALID_VIDEO_MODES as readonly string[]).includes(flags['video-mode'])) {
      config.clusterH3.mode = flags['video-mode'] as ClusterH3BackendMode;
    }
    const maxPerEpisode = typeof flags['max-per-episode'] === 'string' ? Math.max(1, Number(flags['max-per-episode']) || 3) : 3;
    const includeP2 = flags['include-p2'] === true;
    const dryRun = flags['dry-run'] === true;
    const { retakePlan, manifest } = await runSurgicalRetake({
      config,
      maxPerEpisode,
      includeP2,
      dryRun,
    });
    console.log(JSON.stringify({
      runId: manifest.runId,
      round: retakePlan.round,
      dryRun,
      selectedSegmentKeys: retakePlan.selectedSegmentKeys,
      skippedCandidates: retakePlan.skippedCandidates,
      deliverables: manifest.deliverables,
    }, null, 2));
    return;
  }

  if (command === 'council') {
    const config = loadPipelineConfig(configPath);
    const runDir = typeof flags['run-dir'] === 'string' ? flags['run-dir'] : config.runDir;
    const { bundle, bundlePath, briefPath } = await gatherPoolDiscussants({ runDir, config });
    const deputyPath = typeof flags['deputy-json'] === 'string' ? flags['deputy-json'] : '';
    const chairPath = typeof flags['chair-json'] === 'string' ? flags['chair-json'] : '';
    if (deputyPath && chairPath) {
      const deputyReview = JSON.parse(fs.readFileSync(deputyPath, 'utf8')) as DeputyChairReview;
      const primaryRuling = JSON.parse(fs.readFileSync(chairPath, 'utf8')) as PrimaryChairRuling;
      const { minutes, jsonPath, reportPath } = finalizeCouncilWithChairs({
        runDir,
        bundle,
        deputyReview,
        primaryRuling,
      });
      console.log(JSON.stringify({
        runId: minutes.runId,
        poolDiscussants: minutes.governance.poolDiscussants,
        deputyChair: minutes.deputyReview.model,
        primaryChair: minutes.synthesis.model,
        scores: minutes.synthesis.overallScores,
        findings: minutes.synthesis.consensusFindings.length,
        jsonPath,
        reportPath,
      }, null, 2));
      return;
    }
    console.log(JSON.stringify({
      runId: bundle.runId,
      poolDiscussants: bundle.memberCritiques.map((m) => ({
        model: m.model,
        quotaSource: m.quotaSource,
        ok: m.ok,
        defects: m.defects.length,
      })),
      awaitingAccountQuotaDecision: {
        deputy: bundle.governance.deputyDecisionMaker,
        primary: bundle.governance.primaryDecisionMaker,
      },
      bundlePath,
      briefPath,
    }, null, 2));
    return;
  }

  if (command === 'council-decide') {
    const runDir = typeof flags['run-dir'] === 'string' ? flags['run-dir'] : '';
    const deputyPath = typeof flags['deputy-json'] === 'string' ? flags['deputy-json'] : '';
    const chairPath = typeof flags['chair-json'] === 'string' ? flags['chair-json'] : '';
    if (!runDir || !deputyPath || !chairPath) {
      throw new Error('--run-dir, --deputy-json, and --chair-json are all required for council-decide');
    }
    const deputyReview = JSON.parse(fs.readFileSync(deputyPath, 'utf8')) as DeputyChairReview;
    const primaryRuling = JSON.parse(fs.readFileSync(chairPath, 'utf8')) as PrimaryChairRuling;
    const { minutes, jsonPath, reportPath } = finalizeCouncilWithChairs({
      runDir,
      deputyReview,
      primaryRuling,
    });
    console.log(JSON.stringify({
      runId: minutes.runId,
      deputyChair: minutes.deputyReview.model,
      primaryChair: minutes.synthesis.model,
      scores: minutes.synthesis.overallScores,
      findings: minutes.synthesis.consensusFindings.length,
      jsonPath,
      reportPath,
    }, null, 2));
    return;
  }

  if (command === 'meta-council') {
    const config = loadPipelineConfig(configPath);
    const runsFlag = typeof flags.runs === 'string' ? flags.runs : '';
    const runDirs = runsFlag.split(',').map((s) => s.trim()).filter(Boolean);
    if (!runDirs.length) throw new Error('--runs <dir1,dir2,...> is required for meta-council');
    const outDir = typeof flags['out-dir'] === 'string' ? flags['out-dir'] : path.dirname(config.runDir);
    const brief = prepareCrossRunMetaBrief({ runDirs, outDir });
    console.log(JSON.stringify(brief, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
};

main().catch((err) => {
  console.error('[pipeline/cli] Fatal error:', err);
  process.exit(1);
});
