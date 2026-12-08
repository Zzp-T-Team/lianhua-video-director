import fs from 'node:fs';
import path from 'node:path';
import { installStreamingChatFetchShim } from './runtime/streamingFetchShim';
import { loadPipelineConfig } from './config';

installStreamingChatFetchShim();
import { fetchEpisodesFromSource } from './adapters/scriptSource';
import { TextPoolRouter } from './adapters/textPoolRouter';
import { createNodeLinuxVideoDesktop } from './runtime/nodeVideoDesktop';
import { runEndToEndPipeline } from './orchestrator';
import {
  finalizeCouncilWithChairs,
  gatherPoolDiscussants,
  prepareCrossRunMetaBrief,
  type DeputyChairReview,
  type PrimaryChairRuling,
} from './research/multiModelCouncil';
import { ORDERED_STAGES, type RunManifest, type StageName } from './types';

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

const runProbe = async (configPath?: string) => {
  const config = loadPipelineConfig(configPath);
  const report: Record<string, unknown> = {};

  // 1. FFmpeg / FFprobe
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

  // 2. Script Source
  try {
    const eps = await fetchEpisodesFromSource(config.scriptSource);
    report.scriptSource = {
      ok: true,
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

  // 3. Text Pool (6.2sol & 6.1sol)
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

  // 4. Cluster H3 local files check
  if (config.clusterH3.mode === 'local_cli' && config.clusterH3.localCli) {
    const cli = config.clusterH3.localCli;
    report.clusterH3 = {
      mode: 'local_cli',
      repoExists: fs.existsSync(path.join(cli.repoDir, 'inference_minimax_h3.py')),
      venvPythonExists: fs.existsSync(cli.venvPython),
      ref2vaLoraExists: fs.existsSync(cli.ref2vaLoraPath),
      baseLoraExists: fs.existsSync(cli.baseLoraPath),
      memoryLeaseExists: cli.memoryLeaseScript ? fs.existsSync(cli.memoryLeaseScript) : false,
    };
  }

  console.log(JSON.stringify(report, null, 2));
};

const main = async () => {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const configPath = typeof flags.config === 'string' ? flags.config : undefined;

  if (command === 'help' || command === '--help') {
    console.log(`
Lianhua End-to-End Video Director CLI

Commands:
  probe   --config <path>                              Check FFmpeg, script source, 6.2sol/6.1sol pool & Cluster H3
  run     --config <path> [--smoke-single-segment]     Run full Stage 0 -> Stage 7 pipeline
          [--resume-from <stage>] [--stop-after <stage>]
          [--book <bookId>] [--episodes 4,5] [--run-dir <dir>]
  inspect --run-dir <dir>                              Print current RunManifest summary
  council --run-dir <dir> --config <path>              Run API-pool discussants (gpt-6.2-sol, deepseek, glm) & export brief
  council-decide --run-dir <dir> --deputy-json <path>  Merge Gemini Neon (deputy) & Claude 5.5 Opus High (primary) decisions
                 --chair-json <path>
  meta-council --runs <d1,d2,...> --config <path>      Prepare cross-genre ResearchLoop meta brief for account-quota chairs
               --out-dir <dir>
`);
    return;
  }

  if (command === 'probe') {
    await runProbe(configPath);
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
      episodes: manifest.episodes,
      showBible: manifest.showBible ? `${manifest.showBible.directorStyleName} / ${manifest.showBible.visualStyle}` : null,
      clips: manifest.clips.length,
      deliverables: manifest.deliverables,
    }, null, 2));
    return;
  }

  if (command === 'run' || command === 'resume') {
    const config = loadPipelineConfig(configPath);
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
