import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PipelineConfig } from './types';

/** Load .env key-value pairs into process.env without overriding existing env vars. */
export const loadDotEnv = (envFilePath?: string): void => {
  const candidates = envFilePath
    ? [envFilePath]
    : [path.resolve(process.cwd(), '.env'), path.resolve(process.cwd(), 'pipeline/.env')];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, 'utf8');
    for (const rawLine of content.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
};

/**
 * Resolve API key from environment or local Codex webaiproxy provider config.
 * Never logs or writes raw secrets to manifest/state files.
 */
export const resolveWebAiProxyApiKey = (explicitKey?: string): string => {
  if (explicitKey && explicitKey.trim() && !explicitKey.startsWith('${')) {
    return explicitKey.trim();
  }
  const fromEnv =
    process.env.WEBAIPROXY_API_KEY
    || process.env.OPENAI_API_KEY
    || process.env.LIANHUA_POOL_API_KEY
    || '';
  if (fromEnv.trim()) return fromEnv.trim();

  const codexConfigPath = path.join(os.homedir(), '.codex', 'config.toml');
  if (fs.existsSync(codexConfigPath)) {
    const raw = fs.readFileSync(codexConfigPath, 'utf8');
    const pool2 = raw.match(/\[model_providers\.webaiproxy_pool_2\][\s\S]*?experimental_bearer_token\s*=\s*"([^"]+)"/);
    if (pool2?.[1]) return pool2[1].trim();
    const pool1 = raw.match(/\[model_providers\.webaiproxy_pool\][\s\S]*?experimental_bearer_token\s*=\s*"([^"]+)"/);
    if (pool1?.[1]) return pool1[1].trim();
  }
  return '';
};

const expandEnvPlaceholders = <T>(value: T): T => {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => {
      const envVal = process.env[name];
      if (envVal !== undefined && envVal !== '') return envVal;
      if (name === 'WEBAIPROXY_API_KEY' || name === 'OPENAI_API_KEY') {
        const resolved = resolveWebAiProxyApiKey();
        if (resolved) return resolved;
      }
      return fallback ?? '';
    }) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandEnvPlaceholders(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = expandEnvPlaceholders(v);
    }
    return out as T;
  }
  return value;
};

export const buildDefaultConfig = (overrides: Partial<PipelineConfig> = {}): PipelineConfig => {
  const apiKey = resolveWebAiProxyApiKey();
  const baseUrl = process.env.WEBAIPROXY_BASE_URL || 'https://webaiproxy.top/v1';
  const runId = overrides.runId || `run-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  const runDir = overrides.runDir || path.resolve(process.cwd(), 'pipeline-runs', runId);

  const base: PipelineConfig = {
    runId,
    runDir,
    ffmpegPath: process.env.LIANHUA_FFMPEG_PATH,
    ffprobePath: process.env.LIANHUA_FFPROBE_PATH,
    scriptSource: {
      mode: 'sqlite_ssh',
      sshHost: 'apiproxynew',
      sqlitePath: '/var/lib/screenwriter-workbench/app.db',
      bookId: 'prj_c10cd770c277',
      artifactId: 'art_d18f983a1323',
      episodes: [4, 5],
    },
    textPool: {
      director: {
        enabled: true,
        provider: 'openai_compatible',
        baseUrl,
        apiKey,
        model: process.env.DIRECTOR_MODEL || 'gpt-6.2-sol',
        temperature: 0.35,
        maxTokens: 16384,
        vision: true,
      },
      worker: {
        enabled: true,
        provider: 'openai_compatible',
        baseUrl,
        apiKey,
        model: process.env.WORKER_MODEL || 'gpt-6.1-sol',
        temperature: 0.45,
        maxTokens: 32768,
        vision: false,
      },
      vision: {
        enabled: true,
        provider: 'openai_compatible',
        baseUrl,
        apiKey,
        model: process.env.DIRECTOR_MODEL || 'gpt-6.2-sol',
        temperature: 0.2,
        maxTokens: 4096,
        vision: true,
      },
      maxConcurrency: 3,
    },
    imagePool: {
      enabled: true,
      backend: 'openai',
      imageProtocol: 'openai-compatible',
      baseUrl,
      apiKey,
      model: process.env.IMAGE_MODEL || 'gpt-image-2',
      workflowJson: '',
      comfyuiPathMode: 'preset',
      comfyuiPromptPath: '/prompt',
      comfyuiWorkflows: [],
      activeComfyuiWorkflowId: null,
      maxConcurrency: 2,
    },
    clusterH3: {
      mode: 'local_cli',
      preferredTaskMode: 'keyframe',
      maxReferenceImages: 4,
      defaultDurationSec: 8,
      aspectRatio: '9:16',
      megapixels: 1.0,
      promptLanguage: 'en',
      maxConcurrency: 1,
      localCli: {
        repoDir: '/home/zitong/Minimax-H3-Turbo',
        venvPython: '/home/zitong/venvs/h3/bin/python',
        inferenceScript: '/home/zitong/lianhua-e2e/scripts/cluster/inference_minimax_h3_adaptive.py',
        hfHubCache: '/mnt/hf-cache/hub',
        ref2vaLoraPath: '/home/zitong/videogen_dl/ref2v_turbo_4step_v0.1_bf16.safetensors',
        ref2vaSteps: 4,
        baseLoraPath: '/home/zitong/videogen_dl/minimax_h3_fl2v_turbo_8step_v1.0_768p_bf16.safetensors',
        baseSteps: 8,
        baseVideoShift: 6,
        baseAudioShift: 3,
        gpuIds: [0],
        memoryLeaseScript: '/home/zitong/videogen_dl/MemoryConstructRun-wholelease.sh',
        checkRef2vaScript: '/home/zitong/videogen_dl/overnight/check_ref2va_ready.py',
        seedBase: 42,
        referenceResizeMode: 'match',
        memoryReserveMargin: '58GB',
        upscale1080p: {
          enabled: true,
          scriptPath: '/home/zitong/lianhua-e2e/scripts/cluster/upscale_video_1080p.py',
          modelPath: '/home/zitong/videogen_dl/realesr-general-x4v3.pth',
          denoiseStrength: 0.3,
          batchSize: 4,
          crf: 16,
        },
      },
    },
    generation: {
      aspectRatio: '9:16',
      resolution: '1080P',
      segmentDurationSec: 8,
      audioMode: 'stereo',
      tailSelectionMode: 'last',
      crossSceneTransitionSec: 0,
      smokeSingleSegment: false,
    },
  };

  return {
    ...base,
    ...overrides,
    scriptSource: { ...base.scriptSource, ...(overrides.scriptSource || {}) },
    textPool: {
      director: { ...base.textPool.director, ...(overrides.textPool?.director || {}) },
      worker: { ...base.textPool.worker, ...(overrides.textPool?.worker || {}) },
      vision: { ...(base.textPool.vision || base.textPool.director), ...(overrides.textPool?.vision || {}) },
      maxConcurrency: overrides.textPool?.maxConcurrency ?? base.textPool.maxConcurrency,
    },
    imagePool: { ...base.imagePool, ...(overrides.imagePool || {}) },
    clusterH3: {
      ...base.clusterH3,
      ...(overrides.clusterH3 || {}),
      localCli: overrides.clusterH3?.localCli
        ? {
            ...base.clusterH3.localCli!,
            ...overrides.clusterH3.localCli,
            ...(overrides.clusterH3.localCli.upscale1080p
              ? {
                  upscale1080p: {
                    ...base.clusterH3.localCli!.upscale1080p!,
                    ...overrides.clusterH3.localCli.upscale1080p,
                  },
                }
              : {}),
          }
        : base.clusterH3.localCli,
    },
    generation: { ...base.generation, ...(overrides.generation || {}) },
  };
};

export const loadPipelineConfig = (configPath?: string): PipelineConfig => {
  loadDotEnv();
  if (!configPath) return buildDefaultConfig();
  const raw = fs.readFileSync(path.resolve(configPath), 'utf8');
  const parsed = expandEnvPlaceholders(JSON.parse(raw) as Partial<PipelineConfig>);
  const merged = buildDefaultConfig(parsed);
  if (!merged.textPool.director.apiKey) merged.textPool.director.apiKey = resolveWebAiProxyApiKey();
  if (!merged.textPool.worker.apiKey) merged.textPool.worker.apiKey = resolveWebAiProxyApiKey();
  if (merged.textPool.vision && !merged.textPool.vision.apiKey) {
    merged.textPool.vision.apiKey = resolveWebAiProxyApiKey();
  }
  if (!merged.imagePool.apiKey) merged.imagePool.apiKey = resolveWebAiProxyApiKey();
  return merged;
};
