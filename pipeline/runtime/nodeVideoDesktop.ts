import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import WebSocket from 'ws';
import type { VideoGenerationTask } from '../../src/types';
import type {
  GeneratedMediaDownloadRequest,
  GeneratedMediaDownloadResult,
  VideoDesktopProgressEvent,
  VideoDesktopRequest,
  VideoGenerationDesktop,
} from '../../src/videoGenerationTypes';
import type {
  VideoWorkbenchStatus,
  WorkbenchFrameRequest,
  WorkbenchFrameResult,
  WorkbenchProgress,
  WorkbenchRenderRequest,
  WorkbenchRenderResult,
  WorkbenchVideoProbe,
  WorkbenchMediaSource,
} from '../../src/videoWorkbenchTypes';

import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const __runtimeDir = path.dirname(fileURLToPath(import.meta.url));
const __mediaDir = fs.existsSync(path.join(__runtimeDir, 'media', 'videoWorkbench.cjs'))
  ? path.join(__runtimeDir, 'media')
  : path.resolve(__runtimeDir, '..', 'runtime', 'media');
const { createVideoWorkbench } = require(path.join(__mediaDir, 'videoWorkbench.cjs'));
const { createVideoTaskCheckpointJournal } = require(path.join(__mediaDir, 'videoTaskCheckpoint.cjs'));
const { readVideoReferenceImage, storeVideoReferenceImage } = require(path.join(__mediaDir, 'videoReferenceImage.cjs'));
const { importVideoArchive } = require(path.join(__mediaDir, 'videoArchive.cjs'));

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export const atomicWriteFileSync = (filePath: string, content: string | Buffer): void => {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
};

const mimeFromExtension = (ext: string): string => {
  switch (ext.toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.gif': return 'image/gif';
    case '.mp4': return 'video/mp4';
    case '.mov': return 'video/quicktime';
    case '.webm': return 'video/webm';
    case '.mkv': return 'video/x-matroska';
    case '.mp3': return 'audio/mpeg';
    case '.wav': return 'audio/wav';
    case '.m4a': return 'audio/mp4';
    default: return 'application/octet-stream';
  }
};

const extensionFromMimeOrUrl = (contentType: string, url: string, fallback = '.mp4'): string => {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('video/mp4')) return '.mp4';
  if (ct.includes('video/webm')) return '.webm';
  if (ct.includes('video/quicktime')) return '.mov';
  if (ct.includes('image/png')) return '.png';
  if (ct.includes('image/jpeg')) return '.jpg';
  if (ct.includes('image/webp')) return '.webp';
  if (ct.includes('application/zip')) return '.zip';
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (ext && ext.length <= 6) return ext;
  } catch {
    // ignore invalid url
  }
  return fallback;
};

const decodeDataUrl = (dataUrl: string): { mimeType: string; bytes: Buffer } => {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(dataUrl.trim());
  if (!match) throw new Error('Invalid base64 dataUrl');
  return { mimeType: match[1].toLowerCase(), bytes: Buffer.from(match[2], 'base64') };
};

export interface NodeLinuxVideoDesktopOptions {
  assetRoot: string;
  checkpointDir: string;
  tempRoot?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export interface NodeLinuxVideoDesktopHandle {
  desktop: VideoGenerationDesktop;
  assetRoot: string;
  probeMedia: (source: WorkbenchMediaSource, kind?: 'video' | 'audio') => Promise<WorkbenchVideoProbe>;
  renderTimeline: (request: WorkbenchRenderRequest) => Promise<WorkbenchRenderResult>;
  storeLocalFileAsManagedAsset: (input: {
    sourceFilePath: string;
    folder: 'image' | 'video' | 'audio';
    fileName?: string;
  }) => {
    fileName: string;
    relativePath: string;
    absolutePath: string;
    checksum: string;
    sizeBytes: number;
    mediaType: 'image' | 'video' | 'audio';
    mimeType: string;
    managed: true;
    missing: false;
    url: string;
  };
  storeBufferAsManagedImage: (input: {
    bytes: Buffer;
    mimeType: string;
    fileName?: string;
    folder?: string;
  }) => {
    fileName: string;
    relativePath: string;
    absolutePath: string;
    checksum: string;
    sizeBytes: number;
    mediaType: 'image';
    mimeType: string;
    managed: true;
    missing: false;
    url: string;
  };
  dispose: () => void;
}

export const createNodeLinuxVideoDesktop = (
  options: NodeLinuxVideoDesktopOptions,
): NodeLinuxVideoDesktopHandle => {
  const assetRoot = path.resolve(options.assetRoot);
  const tempRoot = path.resolve(options.tempRoot || path.join(assetRoot, '..', 'temp'));
  const checkpointDir = path.resolve(options.checkpointDir);

  for (const dir of [
    assetRoot,
    path.join(assetRoot, 'image'),
    path.join(assetRoot, 'video'),
    path.join(assetRoot, 'audio'),
    tempRoot,
    checkpointDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const workbench = createVideoWorkbench({
    assetRoot,
    tempRoot,
    ffmpegPath: options.ffmpegPath || process.env.LIANHUA_FFMPEG_PATH,
    ffprobePath: options.ffprobePath || process.env.LIANHUA_FFPROBE_PATH,
    onProgress: (event: WorkbenchProgress) => {
      for (const listener of workbenchListeners) {
        try {
          listener(event);
        } catch {
          // ignore listener errors
        }
      }
    },
  });

  const journal = createVideoTaskCheckpointJournal({
    directory: checkpointDir,
    atomicWriteFile: (file: string, content: string) => atomicWriteFileSync(file, content),
  });

  const credentials = new Map<string, string>();
  const activeRequests = new Map<string, AbortController>();
  const activeWatches = new Map<string, WebSocket>();
  const progressListeners = new Set<(event: VideoDesktopProgressEvent) => void>();
  const workbenchListeners = new Set<(event: WorkbenchProgress) => void>();
  const OWNER_ID = 1;

  const emitProgress = (event: VideoDesktopProgressEvent): void => {
    for (const listener of progressListeners) {
      try {
        listener(event);
      } catch {
        // ignore listener errors
      }
    }
  };

  const storeLocalFileAsManagedAsset: NodeLinuxVideoDesktopHandle['storeLocalFileAsManagedAsset'] = ({
    sourceFilePath,
    folder,
    fileName,
  }) => {
    const bytes = fs.readFileSync(sourceFilePath);
    const checksum = sha256(bytes);
    const ext = path.extname(fileName || sourceFilePath) || (folder === 'video' ? '.mp4' : folder === 'audio' ? '.mp3' : '.png');
    const safeName = `${path.basename(fileName || sourceFilePath, ext).replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').slice(0, 120) || folder}${ext}`;
    const relativePath = `${folder}/${checksum}${ext}`;
    const absolutePath = path.join(assetRoot, folder, `${checksum}${ext}`);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    if (!fs.existsSync(absolutePath)) {
      atomicWriteFileSync(absolutePath, bytes);
    }
    return {
      fileName: safeName,
      relativePath,
      absolutePath,
      checksum,
      sizeBytes: bytes.length,
      mediaType: folder,
      mimeType: mimeFromExtension(ext),
      managed: true,
      missing: false,
      url: `lianhua-asset://local/${relativePath}`,
    };
  };

  const storeBufferAsManagedImage: NodeLinuxVideoDesktopHandle['storeBufferAsManagedImage'] = ({
    bytes,
    mimeType,
    fileName,
    folder = 'image',
  }) => {
    const dataUrl = `data:${mimeType};base64,${bytes.toString('base64')}`;
    const saved = storeVideoReferenceImage({
      assetRoot,
      dataUrl,
      fileName: fileName || 'image.png',
      relativeDirectory: folder,
    });
    return {
      ...saved,
      absolutePath: path.join(assetRoot, ...saved.relativePath.split('/')),
      mediaType: 'image',
      managed: true,
      missing: false,
    };
  };

  const desktop: VideoGenerationDesktop = {
    videoRequest: async (payload: VideoDesktopRequest) => {
      const controller = new AbortController();
      activeRequests.set(payload.requestId, controller);
      try {
        const headers: Record<string, string> = { ...(payload.headers || {}) };
        let body: BodyInit | undefined;
        if (payload.multipart) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'content-type') delete headers[key];
          }
          const form = new FormData();
          const fields = payload.multipart.fields;
          if (Array.isArray(fields)) {
            for (const entry of fields) form.append(entry.name, entry.value);
          } else if (fields) {
            for (const [k, v] of Object.entries(fields)) form.append(k, v);
          }
          for (const file of payload.multipart.files) {
            const { mimeType, bytes } = decodeDataUrl(file.dataUrl);
            form.append(
              file.fieldName || file.name || 'file',
              new Blob([new Uint8Array(bytes)], { type: mimeType }),
              file.fileName,
            );
          }
          body = form;
        } else if (payload.body !== undefined) {
          body = payload.bodyEncoding === 'base64' ? new Uint8Array(Buffer.from(payload.body, 'base64')) : payload.body;
        }

        const response = await fetch(payload.url, {
          method: payload.method || 'GET',
          headers,
          body,
          signal: controller.signal,
        });
        const contentType = response.headers.get('content-type') || '';
        const responseType = payload.responseType || 'text';
        const wantsBase64 =
          responseType === 'base64'
          || (responseType === 'auto' && !/json|text|xml|javascript/i.test(contentType));
        if (wantsBase64) {
          const buf = Buffer.from(await response.arrayBuffer());
          return {
            status: response.status,
            body: buf.toString('base64'),
            bodyEncoding: 'base64',
            contentType,
          };
        }
        return {
          status: response.status,
          body: await response.text(),
          bodyEncoding: 'text',
          contentType,
        };
      } finally {
        activeRequests.delete(payload.requestId);
      }
    },

    cancelVideoRequest: async (requestId: string) => {
      const controller = activeRequests.get(requestId);
      if (!controller) return false;
      controller.abort();
      activeRequests.delete(requestId);
      return true;
    },

    watchVideoProgress: async ({ watchId, url, headers }) => {
      const existing = activeWatches.get(watchId);
      if (existing) {
        try { existing.close(); } catch { /* ignore */ }
        activeWatches.delete(watchId);
      }
      await new Promise<void>((resolve) => {
        const ws = new WebSocket(url, { headers });
        activeWatches.set(watchId, ws);
        let settled = false;
        const done = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        ws.on('open', () => {
          emitProgress({ watchId, type: 'connected' });
          done();
        });
        ws.on('message', (raw) => {
          const text = typeof raw === 'string' ? raw : raw.toString('utf8');
          let data: unknown = text;
          try { data = JSON.parse(text); } catch { /* keep string */ }
          emitProgress({ watchId, type: 'message', data });
        });
        ws.on('close', () => {
          activeWatches.delete(watchId);
          emitProgress({ watchId, type: 'disconnected' });
          done();
        });
        ws.on('error', (err) => {
          emitProgress({ watchId, type: 'error', message: err instanceof Error ? err.message : String(err) });
          done();
        });
      });
    },

    unwatchVideoProgress: async (watchId: string) => {
      const ws = activeWatches.get(watchId);
      if (!ws) return false;
      activeWatches.delete(watchId);
      try { ws.close(); } catch { /* ignore */ }
      return true;
    },

    onVideoProgress: (callback) => {
      progressListeners.add(callback);
      return () => { progressListeners.delete(callback); };
    },

    setVideoTaskCredential: async ({ taskId, apiKey }) => {
      credentials.set(taskId, apiKey);
      return { persisted: true };
    },

    getVideoTaskCredential: async (taskId: string) => credentials.get(taskId) ?? null,

    downloadGeneratedMedia: async (request: GeneratedMediaDownloadRequest): Promise<GeneratedMediaDownloadResult> => {
      const controller = new AbortController();
      activeRequests.set(request.requestId, controller);
      try {
        // Support file:// local paths directly for cluster-local H3 outputs
        if (request.url.startsWith('file://')) {
          const localFile = decodeURIComponent(new URL(request.url).pathname);
          const resolvedLocal = process.platform === 'win32' && localFile.startsWith('/') ? localFile.slice(1) : localFile;
          const stored = storeLocalFileAsManagedAsset({
            sourceFilePath: resolvedLocal,
            folder: 'video',
            fileName: request.fileName || path.basename(resolvedLocal),
          });
          return {
            fileName: stored.fileName,
            relativePath: stored.relativePath,
            checksum: stored.checksum,
            sizeBytes: stored.sizeBytes,
            mediaType: 'video',
            mimeType: stored.mimeType,
            managed: true,
            missing: false,
            url: stored.url,
          };
        }

        const response = await fetch(request.url, {
          headers: request.headers,
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Media download failed (${response.status}) from ${request.url}`);
        }
        const contentType = response.headers.get('content-type') || '';
        const bytes = Buffer.from(await response.arrayBuffer());
        const ext = extensionFromMimeOrUrl(contentType, request.url, '.mp4');

        if ((ext === '.zip' || request.archiveHint) && request.allowVideoArchive) {
          const tmpZip = path.join(tempRoot, `archive-${randomUUID()}.zip`);
          atomicWriteFileSync(tmpZip, bytes);
          try {
            const imported = await importVideoArchive({
              archivePath: tmpZip,
              assetRoot,
              projectId: request.projectId,
              fileName: request.fileName,
              ffprobePath: options.ffprobePath || process.env.LIANHUA_FFPROBE_PATH,
            });
            return imported;
          } finally {
            try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }
          }
        }

        const checksum = sha256(bytes);
        const safeStem = (request.fileName || 'generated-video')
          .replace(/\.[^.]+$/u, '')
          .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
          .slice(0, 120) || 'generated-video';
        const relativePath = `video/${checksum}${ext}`;
        const absolutePath = path.join(assetRoot, 'video', `${checksum}${ext}`);
        if (!fs.existsSync(absolutePath)) {
          atomicWriteFileSync(absolutePath, bytes);
        }
        return {
          fileName: `${safeStem}${ext}`,
          relativePath,
          checksum,
          sizeBytes: bytes.length,
          mediaType: 'video',
          mimeType: mimeFromExtension(ext),
          managed: true,
          missing: false,
          url: `lianhua-asset://local/${relativePath}`,
        };
      } finally {
        activeRequests.delete(request.requestId);
      }
    },

    readManagedImageDataUrl: async ({ relativePath, expectedChecksum }) => {
      const result = readVideoReferenceImage({ assetRoot, relativePath, expectedChecksum });
      return { dataUrl: result.dataUrl };
    },

    readVideoReferenceImage: async ({ relativePath, expectedChecksum }) => {
      return readVideoReferenceImage({ assetRoot, relativePath, expectedChecksum });
    },

    storeGeneratedImage: async ({ dataUrl, fileName }) => {
      return storeVideoReferenceImage({ assetRoot, dataUrl, fileName: fileName || 'generated.png', relativeDirectory: 'image' });
    },

    storeVideoReferenceImage: async ({ dataUrl, fileName }) => {
      return storeVideoReferenceImage({ assetRoot, dataUrl, fileName: fileName || 'reference.png', relativeDirectory: 'image' });
    },

    saveVideoTaskCheckpoint: async (task: VideoGenerationTask) => journal.save(task),
    getVideoTaskCheckpoint: async (taskId: string) => journal.get(taskId),
    deleteVideoTaskCheckpoint: async (taskId: string) => journal.delete(taskId),

    videoWorkbenchStatus: async (): Promise<VideoWorkbenchStatus> => workbench.status(),
    extractWorkbenchFrames: async (request: WorkbenchFrameRequest): Promise<WorkbenchFrameResult> =>
      workbench.extractFrames(request, OWNER_ID),
    cancelWorkbenchJob: async (jobId: string): Promise<boolean> => workbench.cancel(jobId, OWNER_ID),
    onWorkbenchProgress: (callback) => {
      workbenchListeners.add(callback);
      return () => { workbenchListeners.delete(callback); };
    },
  };

  return {
    desktop,
    assetRoot,
    probeMedia: async (source, kind = 'video') => workbench.probe(source, kind, OWNER_ID),
    renderTimeline: async (request) => workbench.renderTimeline(request, OWNER_ID),
    storeLocalFileAsManagedAsset,
    storeBufferAsManagedImage,
    dispose: () => {
      for (const controller of activeRequests.values()) {
        try { controller.abort(); } catch { /* ignore */ }
      }
      activeRequests.clear();
      for (const ws of activeWatches.values()) {
        try { ws.close(); } catch { /* ignore */ }
      }
      activeWatches.clear();
    },
  };
};
