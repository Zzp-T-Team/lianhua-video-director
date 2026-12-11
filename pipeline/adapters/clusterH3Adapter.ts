import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { runningHubVideoResults } from '../../src/videoGenerationApi';
import type { ReferenceAsset } from '../../src/types';
import type { ClusterH3Config } from '../types';
import type { NodeLinuxVideoDesktopHandle } from '../runtime/nodeVideoDesktop';
import type { PipelineProjectStore } from '../runtime/projectStore';
import { atomicWriteFileSync } from '../runtime/nodeVideoDesktop';

export interface ClusterH3ClipRequest {
  clipKey: string;
  taskMode: 'ref2va' | 'keyframe';
  prompt: string;
  durationSec: number;
  aspectRatio: ClusterH3Config['aspectRatio'];
  megapixels: number;
  seed: number;
  /** Ordered reference images matching <Picture 1..N> in the prompt. */
  referenceImages: Array<{
    assetId: string;
    role: 'first-frame' | 'last-frame' | 'character' | 'scene' | 'prop' | 'general';
    absolutePath: string;
  }>;
  /** Optional ordered voice/audio reference files matching <Audio 1..3> in MiniMax H3. */
  referenceAudios?: Array<{
    assetId: string;
    slotIndex: number;
    absolutePath: string;
  }>;
  gpuId?: number;
}

export interface ClusterH3ClipResult {
  videoAsset: ReferenceAsset;
  absolutePath: string;
  relativePath: string;
  checksum: string;
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
  wallTimeMs: number;
  gpuId?: number;
}

const spawnAsync = (
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    logFile?: string;
  },
): Promise<{ code: number; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      shell: false,
    });
    const logStream = options.logFile ? fs.createWriteStream(options.logFile, { flags: 'a' }) : undefined;
    let stderrTail = '';
    child.stdout.on('data', (chunk: Buffer) => {
      logStream?.write(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      logStream?.write(chunk);
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
    });
    child.once('error', (err) => {
      logStream?.end();
      reject(err);
    });
    child.once('close', (code) => {
      logStream?.end();
      resolve({ code: code ?? 1, stderr: stderrTail });
    });
  });

/**
 * Resolve exact MiniMax H3 24fps 17*n+5 frame-aligned duration in seconds.
 */
export const snapDurationToH3Grid = (durationSec: number): number => {
  const rawFrames = Math.max(5, Math.round(durationSec * 24));
  const alignedFrames = rawFrames + ((5 - (rawFrames % 17)) % 17);
  const finalFrames = Math.max(124, alignedFrames);
  return Number((finalFrames / 24).toFixed(6));
};

export const bindRunningHubAppTemplate = (
  templateText: string,
  vars: Record<string, unknown>,
  occupiedImageSlots: ReadonlySet<number>,
  occupiedAudioSlots: ReadonlySet<number> = new Set(),
): Record<string, unknown> => {
  const expand = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(expand);
    if (val && typeof val === 'object') {
      return Object.fromEntries(Object.entries(val as Record<string, unknown>).map(([k, v]) => [k, expand(v)]));
    }
    if (typeof val !== 'string') return val;
    const exact = val.match(/^\{\{(\w+)\}\}$/u)?.[1];
    if (exact && Object.prototype.hasOwnProperty.call(vars, exact)) return vars[exact];
    return val.replace(/\{\{(\w+)\}\}/gu, (whole, key: string) => {
      const replacement = vars[key];
      return replacement === undefined ? whole : typeof replacement === 'string' ? replacement : JSON.stringify(replacement);
    });
  };
  const raw = JSON.parse(templateText) as Record<string, unknown>;
  if (Array.isArray(raw.nodeInfoList)) {
    raw.nodeInfoList = raw.nodeInfoList.map((node) => {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
      const rec = node as Record<string, unknown>;
      if (typeof rec.fieldValue === 'string') {
        const imgSlot = rec.fieldValue.match(/^\{\{image_([1-9]\d*)\}\}$/u);
        if (imgSlot && !occupiedImageSlots.has(Number(imgSlot[1]) - 1)) {
          return { ...rec, fieldValue: '' };
        }
        const audSlot = rec.fieldValue.match(/^\{\{audio_([1-9]\d*)\}\}$/u);
        if (audSlot && !occupiedAudioSlots.has(Number(audSlot[1]) - 1)) {
          return { ...rec, fieldValue: '' };
        }
      }
      return rec;
    });
  }
  return expand(raw) as Record<string, unknown>;
};

export class ClusterH3Adapter {
  private readonly config: ClusterH3Config;
  private readonly desktopHandle: NodeLinuxVideoDesktopHandle;
  private readonly store: PipelineProjectStore;
  private ref2vaVerified = false;

  constructor(options: {
    config: ClusterH3Config;
    desktopHandle: NodeLinuxVideoDesktopHandle;
    store: PipelineProjectStore;
  }) {
    this.config = options.config;
    this.desktopHandle = options.desktopHandle;
    this.store = options.store;
  }

  async generateClip(request: ClusterH3ClipRequest): Promise<ClusterH3ClipResult> {
    const started = Date.now();
    try {
      let result: ClusterH3ClipResult;
      if (this.config.mode === 'mock') {
        result = await this.runMockClip(request, started);
      } else if (this.config.mode === 'local_cli') {
        result = await this.runLocalCliClip(request, started);
      } else if (this.config.mode === 'http_gateway' || this.config.mode === 'minimax_api') {
        result = await this.runHttpGatewayClip(request, started);
      } else if (this.config.mode === 'runninghub_api') {
        result = await this.runRunningHubCloudClip(request, started);
      } else {
        throw new Error(
          `Cluster H3 mode '${this.config.mode}' requires ComfyUI workflow runner; use minimax_api, runninghub_api, http_gateway, or local_cli for ComfyUI-free generation`,
        );
      }

      this.store.appendUsage({
        timestamp: new Date().toISOString(),
        stage: 'stage6_videos',
        role: 'video',
        model: `minimax-h3-${this.config.mode}-${request.taskMode}`,
        label: request.clipKey,
        durationMs: result.wallTimeMs,
        ok: true,
        meta: {
          durationSec: result.durationSec,
          width: result.width,
          height: result.height,
          hasAudio: result.hasAudio,
          gpuId: result.gpuId,
          refs: request.referenceImages.length,
          audios: request.referenceAudios?.length || 0,
        },
      });
      return result;
    } catch (error) {
      this.store.appendUsage({
        timestamp: new Date().toISOString(),
        stage: 'stage6_videos',
        role: 'video',
        model: `minimax-h3-${this.config.mode}-${request.taskMode}`,
        label: request.clipKey,
        durationMs: Date.now() - started,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async ingestGeneratedVideoFile(
    rawMp4Path: string,
    request: ClusterH3ClipRequest,
    started: number,
  ): Promise<ClusterH3ClipResult> {
    const stored = this.desktopHandle.storeLocalFileAsManagedAsset({
      sourceFilePath: rawMp4Path,
      folder: 'video',
      fileName: `${request.clipKey}.mp4`,
    });
    const probe = await this.desktopHandle.probeMedia(
      {
        assetId: `probe-${request.clipKey}`,
        relativePath: stored.relativePath,
        expectedChecksum: stored.checksum,
      },
      'video',
    );
    const now = Date.now();
    const videoAsset: ReferenceAsset = {
      id: `video_${request.clipKey}_${randomUUID().slice(0, 6)}`,
      name: `${request.clipKey}.mp4`,
      type: 'video',
      role: 'motion',
      referenceRole: 'motion',
      source: 'generated',
      mediaType: 'video',
      mimeType: 'video/mp4',
      relativePath: stored.relativePath,
      fileName: stored.fileName,
      checksum: stored.checksum,
      sizeBytes: stored.sizeBytes,
      url: stored.url,
      width: probe.width,
      height: probe.height,
      durationSec: probe.durationSec,
      prompt: request.prompt,
      tags: ['h3-generated', request.taskMode],
      createdAt: now,
      updatedAt: now,
    };
    return {
      videoAsset,
      absolutePath: stored.absolutePath,
      relativePath: stored.relativePath,
      checksum: stored.checksum,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      hasAudio: probe.hasAudio,
      wallTimeMs: Date.now() - started,
      gpuId: request.gpuId,
    };
  }

  private async runLocalCliClip(request: ClusterH3ClipRequest, started: number): Promise<ClusterH3ClipResult> {
    const cli = this.config.localCli;
    if (!cli) throw new Error('clusterH3.localCli configuration is missing');

    const workDir = path.join(this.store.tempRoot, 'h3-jobs', `${request.clipKey}-${Date.now()}`);
    const outDir = path.join(workDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const jobJsonPath = path.join(workDir, 'job.json');
    const logFile = path.join(this.store.logsDir, `h3_${request.clipKey}.log`);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HF_HUB_CACHE: cli.hfHubCache,
      PYTHONNOUSERSITE: '1',
      CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
      PYTORCH_CUDA_ALLOC_CONF: 'expandable_segments:True',
    };

    const isRef2va = request.taskMode === 'ref2va' && request.referenceImages.length > 0;
    const duration = snapDurationToH3Grid(request.durationSec);

    if (isRef2va && !this.ref2vaVerified && cli.checkRef2vaScript && fs.existsSync(cli.checkRef2vaScript)) {
      const check = await spawnAsync(cli.venvPython, [cli.checkRef2vaScript, cli.ref2vaLoraPath], {
        cwd: cli.repoDir,
        env,
        logFile,
      });
      if (check.code !== 0) {
        throw new Error(`Ref2VA weights preflight check failed: ${check.stderr}`);
      }
      this.ref2vaVerified = true;
    }

    let example: Record<string, unknown>;
    if (isRef2va) {
      example = {
        task: 'ref2va',
        references: [
          ...request.referenceImages.map((img) => ({
            type: 'image',
            path: img.absolutePath,
          })),
          ...(request.referenceAudios || []).map((aud) => ({
            type: 'audio',
            path: aud.absolutePath,
          })),
        ],
        prompt: request.prompt,
        duration,
        aspect_ratio: request.aspectRatio,
        megapixels: request.megapixels,
      };
    } else if (request.referenceImages.length >= 2) {
      example = {
        task: 'fl2va',
        images: [request.referenceImages[0].absolutePath, request.referenceImages[1].absolutePath],
        prompt: request.prompt,
        duration,
        aspect_ratio: request.aspectRatio,
        megapixels: request.megapixels,
      };
    } else if (request.referenceImages.length === 1) {
      example = {
        task: 'i2va',
        image: request.referenceImages[0].absolutePath,
        prompt: request.prompt,
        duration,
        aspect_ratio: request.aspectRatio,
        megapixels: request.megapixels,
      };
    } else {
      example = {
        task: 't2va',
        prompt: request.prompt,
        duration,
        aspect_ratio: request.aspectRatio,
        megapixels: request.megapixels,
      };
    }

    atomicWriteFileSync(jobJsonPath, JSON.stringify({ examples: [example] }, null, 2));

    const pyArgs = [
      cli.inferenceScript || path.join(cli.repoDir, 'inference_minimax_h3.py'),
      '--jobs-json',
      jobJsonPath,
      ...(cli.modelId ? ['--model-id', cli.modelId] : []),
      '--seed',
      String(request.seed),
      '--output-dir',
      outDir,
      ...(cli.memoryReserveMargin ? ['--memory-reserve-margin', cli.memoryReserveMargin] : []),
    ];
    if (isRef2va) {
      pyArgs.push('--lora-path', cli.ref2vaLoraPath, '--inference-steps', String(cli.ref2vaSteps));
      if (cli.ref2vaLoraAlpha !== undefined) pyArgs.push('--lora-alpha', String(cli.ref2vaLoraAlpha));
      if (cli.referenceResizeMode) pyArgs.push('--reference-resize-mode', cli.referenceResizeMode);
    } else {
      pyArgs.push('--lora-path', cli.baseLoraPath, '--inference-steps', String(cli.baseSteps));
      if (cli.baseLoraAlpha !== undefined) pyArgs.push('--lora-alpha', String(cli.baseLoraAlpha));
      if (cli.baseVideoShift !== undefined) pyArgs.push('--video-shift', String(cli.baseVideoShift));
      if (cli.baseAudioShift !== undefined) pyArgs.push('--audio-shift', String(cli.baseAudioShift));
    }

    const gpuId = request.gpuId ?? cli.gpuIds[0] ?? 0;
    let command = cli.venvPython;
    let args = pyArgs;
    if (cli.memoryLeaseScript && fs.existsSync(cli.memoryLeaseScript)) {
      command = 'bash';
      args = [cli.memoryLeaseScript, String(gpuId), '--', cli.venvPython, ...pyArgs];
    } else {
      env.CUDA_VISIBLE_DEVICES = String(gpuId);
    }

    const res = await spawnAsync(command, args, { cwd: cli.repoDir, env, logFile });
    if (res.code !== 0) {
      throw new Error(`MiniMax H3 CLI failed for ${request.clipKey} (exit ${res.code}): ${res.stderr}`);
    }

    const mp4s = fs
      .readdirSync(outDir)
      .filter((f) => f.toLowerCase().endsWith('.mp4'))
      .sort();
    if (!mp4s.length) {
      throw new Error(`MiniMax H3 CLI succeeded but produced no MP4 in ${outDir}`);
    }
    return this.ingestGeneratedVideoFile(path.join(outDir, mp4s[0]), { ...request, gpuId }, started);
  }

  private async runHttpGatewayClip(request: ClusterH3ClipRequest, started: number): Promise<ClusterH3ClipResult> {
    const gw = this.config.httpGateway;
    if (!gw || !gw.baseUrl) throw new Error('clusterH3.httpGateway.baseUrl configuration is missing');
    const base = gw.baseUrl.replace(/\/+$/u, '').replace(/\/v2\/video_generation$/iu, '');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (gw.apiKey) headers.Authorization = `Bearer ${gw.apiKey}`;

    const content: Array<Record<string, unknown>> = [{ type: 'text', text: request.prompt }];
    for (const img of request.referenceImages) {
      const bytes = fs.readFileSync(img.absolutePath);
      const ext = path.extname(img.absolutePath).toLowerCase();
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
      const role =
        img.role === 'first-frame' ? 'first_frame' : img.role === 'last-frame' ? 'last_frame' : 'reference_image';
      content.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` },
        role,
      });
    }
    for (const aud of request.referenceAudios || []) {
      if (!fs.existsSync(aud.absolutePath)) continue;
      const bytes = fs.readFileSync(aud.absolutePath);
      const ext = path.extname(aud.absolutePath).toLowerCase();
      const mime = ext === '.wav' ? 'audio/wav' : ext === '.flac' ? 'audio/flac' : 'audio/mpeg';
      content.push({
        type: 'audio_url',
        audio_url: { url: `data:${mime};base64,${bytes.toString('base64')}` },
        role: 'reference_audio',
      });
    }

    const isOfficialCloud =
      this.config.mode === 'minimax_api' || /api\.minimax(?:i)?\.(?:io|com)/iu.test(base);
    const model = gw.model || 'MiniMax-H3';
    const hasRefMedia = request.referenceImages.length > 0;
    const officialRatio =
      hasRefMedia && model !== 'MiniMax-H3-Lite' ? 'adaptive' : request.aspectRatio;

    const submitPayload: Record<string, unknown> = isOfficialCloud
      ? {
          model,
          duration: Math.round(request.durationSec),
          resolution: gw.resolution || '768P',
          ratio: officialRatio,
          seed: request.seed,
          content,
        }
      : {
          model,
          task_mode: request.taskMode,
          duration: snapDurationToH3Grid(request.durationSec),
          ratio: request.aspectRatio,
          megapixels: request.megapixels,
          seed: request.seed,
          content,
        };

    const submitResp = await fetch(`${base}/v2/video_generation`, {
      method: 'POST',
      headers,
      body: JSON.stringify(submitPayload),
    });
    if (!submitResp.ok) {
      throw new Error(`H3 API submit failed (${submitResp.status}): ${await submitResp.text()}`);
    }
    const submitJson = (await submitResp.json()) as {
      task_id?: string;
      id?: string;
      download_url?: string;
      task?: { id?: string; status?: string; content?: { url?: string } };
    };
    const taskId = submitJson.task?.id || submitJson.task_id || submitJson.id;
    let downloadUrl = submitJson.task?.content?.url || submitJson.download_url;

    const pollIntervalMs = gw.pollIntervalMs ?? 4000;
    while (!downloadUrl) {
      if (!taskId) throw new Error('H3 API returned neither task_id nor download_url');
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const pollResp = await fetch(`${base}/v2/query/video_generation/${encodeURIComponent(taskId)}`, { headers });
      if (!pollResp.ok) throw new Error(`H3 API poll failed (${pollResp.status}): ${await pollResp.text()}`);
      const pollJson = (await pollResp.json()) as {
        status?: string;
        download_url?: string;
        video_url?: string;
        file_id?: string;
        output_path?: string;
        error?: string | { message?: string };
        message?: string;
        task?: {
          status?: string;
          error?: { message?: string } | string;
          content?: { url?: string };
        };
      };
      const st = String(pollJson.task?.status || pollJson.status || '').toLowerCase();
      if (/^(?:failed|fail|error|cancelled|canceled)$/u.test(st)) {
        const errObj = pollJson.task?.error || pollJson.error;
        const errMsg =
          typeof errObj === 'string'
            ? errObj
            : errObj?.message || pollJson.message || 'unknown error';
        throw new Error(`H3 API job ${taskId} failed: ${errMsg}`);
      }
      if (/^(?:succeeded|success|completed|done)$/u.test(st)) {
        if (pollJson.output_path && fs.existsSync(pollJson.output_path)) {
          return this.ingestGeneratedVideoFile(pollJson.output_path, request, started);
        }
        downloadUrl = pollJson.task?.content?.url || pollJson.download_url || pollJson.video_url;
        if (!downloadUrl && pollJson.file_id) {
          const fileResp = await fetch(
            `${base}/v1/files/retrieve?file_id=${encodeURIComponent(pollJson.file_id)}`,
            { headers },
          );
          if (fileResp.ok) {
            const fileJson = (await fileResp.json()) as { file?: { download_url?: string } };
            downloadUrl = fileJson.file?.download_url;
          }
        }
        if (!downloadUrl) {
          throw new Error(`H3 API job ${taskId} succeeded without content.url or download_url`);
        }
      }
    }

    const dl = await this.desktopHandle.desktop.downloadGeneratedMedia({
      requestId: `dl-${request.clipKey}`,
      url: downloadUrl,
      headers: gw.apiKey && !/^https?:\/\/[^/]*s3/iu.test(downloadUrl) ? { Authorization: `Bearer ${gw.apiKey}` } : undefined,
      fileName: `${request.clipKey}.mp4`,
      noTimeout: true,
    });
    const absPath = path.join(this.desktopHandle.assetRoot, ...dl.relativePath.split('/'));
    return this.ingestGeneratedVideoFile(absPath, request, started);
  }

  private async runRunningHubCloudClip(request: ClusterH3ClipRequest, started: number): Promise<ClusterH3ClipResult> {
    const rh = this.config.runningHub;
    if (!rh || !rh.appId || !rh.requestTemplate) {
      throw new Error('clusterH3.runningHub.{appId, requestTemplate} configuration is missing');
    }
    const base = (rh.baseUrl || 'https://www.runninghub.ai').replace(/\/+$/u, '');
    const authHeaders: Record<string, string> = rh.apiKey ? { Authorization: `Bearer ${rh.apiKey}` } : {};

    const uploadedNames: string[] = [];
    for (let i = 0; i < request.referenceImages.length; i++) {
      const img = request.referenceImages[i];
      const bytes = fs.readFileSync(img.absolutePath);
      const ext = path.extname(img.absolutePath).toLowerCase() || '.png';
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), `${request.clipKey}_ref${i + 1}${ext}`);
      const upResp = await fetch(`${base}/openapi/v2/media/upload/binary`, {
        method: 'POST',
        headers: authHeaders,
        body: form,
      });
      if (!upResp.ok) {
        throw new Error(`RunningHub media upload failed (${upResp.status}): ${await upResp.text()}`);
      }
      const upJson = (await upResp.json()) as { data?: { fileName?: string }; fileName?: string };
      const cloudFileName = upJson.data?.fileName || upJson.fileName;
      if (!cloudFileName) {
        throw new Error(`RunningHub media upload returned no data.fileName for ${img.absolutePath}`);
      }
      uploadedNames.push(cloudFileName);
    }

    const uploadedAudios: Array<{ slotIndex: number; fileName: string }> = [];
    for (const aud of request.referenceAudios || []) {
      if (!fs.existsSync(aud.absolutePath)) continue;
      const bytes = fs.readFileSync(aud.absolutePath);
      const ext = path.extname(aud.absolutePath).toLowerCase() || '.mp3';
      const mime = ext === '.wav' ? 'audio/wav' : ext === '.flac' ? 'audio/flac' : 'audio/mpeg';
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), `${request.clipKey}_audio${aud.slotIndex + 1}${ext}`);
      const upResp = await fetch(`${base}/openapi/v2/media/upload/binary`, {
        method: 'POST',
        headers: authHeaders,
        body: form,
      });
      if (!upResp.ok) {
        throw new Error(`RunningHub audio upload failed (${upResp.status}): ${await upResp.text()}`);
      }
      const upJson = (await upResp.json()) as { data?: { fileName?: string }; fileName?: string };
      const cloudFileName = upJson.data?.fileName || upJson.fileName;
      if (!cloudFileName) {
        throw new Error(`RunningHub audio upload returned no data.fileName for ${aud.absolutePath}`);
      }
      uploadedAudios.push({ slotIndex: aud.slotIndex, fileName: cloudFileName });
    }

    const occupiedSlots = new Set(uploadedNames.map((_, idx) => idx));
    const occupiedAudioSlots = new Set(uploadedAudios.map((a) => a.slotIndex));
    const firstFrameIdx = request.referenceImages.findIndex((r) => r.role === 'first-frame');
    const lastFrameIdx = request.referenceImages.findIndex((r) => r.role === 'last-frame');
    const vars: Record<string, unknown> = {
      prompt: request.prompt,
      duration: Math.round(request.durationSec),
      aspect_ratio: request.aspectRatio,
      ratio: request.aspectRatio,
      seed: request.seed,
      first_image: firstFrameIdx >= 0 ? uploadedNames[firstFrameIdx] : uploadedNames[0] || '',
      last_image: lastFrameIdx >= 0 ? uploadedNames[lastFrameIdx] : '',
      ...Object.fromEntries(uploadedNames.map((fn, idx) => [`image_${idx + 1}`, fn])),
      ...Object.fromEntries(uploadedAudios.map((a) => [`audio_${a.slotIndex + 1}`, a.fileName])),
    };
    const submitBody = bindRunningHubAppTemplate(rh.requestTemplate, vars, occupiedSlots, occupiedAudioSlots);

    const submitResp = await fetch(`${base}/openapi/v2/run/ai-app/${encodeURIComponent(rh.appId)}`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(submitBody),
    });
    if (!submitResp.ok) {
      throw new Error(`RunningHub AI App submit failed (${submitResp.status}): ${await submitResp.text()}`);
    }
    const submitJson = (await submitResp.json()) as { taskId?: string; data?: { taskId?: string }; errorMessage?: string };
    const taskId = submitJson.taskId || submitJson.data?.taskId;
    if (!taskId) {
      throw new Error(`RunningHub AI App returned no taskId: ${submitJson.errorMessage || JSON.stringify(submitJson)}`);
    }

    const pollIntervalMs = rh.pollIntervalMs ?? 4000;
    let candidate: { resultUrl: string; archiveHint?: boolean } | undefined;
    while (!candidate) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const pollResp = await fetch(`${base}/openapi/v2/query`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId }),
      });
      if (!pollResp.ok) {
        throw new Error(`RunningHub poll failed (${pollResp.status}): ${await pollResp.text()}`);
      }
      const pollJson = (await pollResp.json()) as { status?: string; errorMessage?: string; results?: unknown[] };
      const st = String(pollJson.status || '').toLowerCase();
      if (/^(?:failed|fail|error|cancelled|canceled)$/u.test(st)) {
        throw new Error(`RunningHub job ${taskId} failed: ${pollJson.errorMessage || 'unknown error'}`);
      }
      const found = runningHubVideoResults(pollJson, rh.outputNodeIds || []);
      if (found.length > 0) {
        candidate = found[0];
        break;
      }
      if (/^(?:succeeded|success|completed|done)$/u.test(st)) {
        throw new Error(`RunningHub job ${taskId} completed without downloadable video results`);
      }
    }

    const dl = await this.desktopHandle.desktop.downloadGeneratedMedia({
      requestId: `dl-rh-${request.clipKey}`,
      url: candidate.resultUrl,
      fileName: `${request.clipKey}.mp4`,
      allowVideoArchive: true,
      archiveHint: candidate.archiveHint,
      noTimeout: true,
    });
    const absPath = path.join(this.desktopHandle.assetRoot, ...dl.relativePath.split('/'));
    return this.ingestGeneratedVideoFile(absPath, request, started);
  }

  private async runMockClip(request: ClusterH3ClipRequest, started: number): Promise<ClusterH3ClipResult> {
    const ffmpeg = process.env.LIANHUA_FFMPEG_PATH || 'ffmpeg';
    const outFile = path.join(this.store.tempRoot, `mock-${request.clipKey}-${Date.now()}.mp4`);
    const size = request.aspectRatio === '9:16' ? '360x640' : '640x360';
    const colors = ['0x2b3a67', '0x496a81', '0x66999b', '0x5c415d', '0x3a5a40', '0x7f4f24'];
    const c1 = colors[request.seed % colors.length];
    const c2 = colors[(request.seed + 2) % colors.length];
    const dur = Math.min(2.0, Math.max(1.0, request.durationSec / 4));
    const half = Number((dur / 2).toFixed(2));
    const res = await spawnAsync(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        '-error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=${c1}:s=${size}:r=24:d=${half}`,
        '-f',
        'lavfi',
        '-i',
        `color=c=${c2}:s=${size}:r=24:d=${half}`,
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=${320 + (request.seed % 6) * 40}:sample_rate=48000:duration=${dur}`,
        '-filter_complex',
        '[0:v][1:v]concat=n=2:v=1:a=0[v]',
        '-map',
        '[v]',
        '-map',
        '2:a',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-shortest',
        '-threads',
        '1',
        outFile,
      ].map((x) => (x === '-error' ? 'error' : x)),
      {},
    );
    if (res.code !== 0) {
      throw new Error(`Mock FFmpeg clip generation failed: ${res.stderr}`);
    }
    return this.ingestGeneratedVideoFile(outFile, request, started);
  }
}
