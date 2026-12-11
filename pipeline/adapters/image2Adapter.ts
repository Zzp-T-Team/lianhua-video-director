import { createHash } from 'node:crypto';
import { requestImageModelConcurrent } from '../../src/services/llm';
import { readGeneratedImageDimensions } from '../../src/imageDimensions';
import { resolveImageResolution } from '../../src/imageResolution';
import { createId } from '../../src/storage';
import type {
  AssetRole,
  AssetType,
  ImageApiConfig,
  ImageVariant,
  ReferenceAsset,
  ReferenceRole,
} from '../../src/types';
import type { NodeLinuxVideoDesktopHandle } from '../runtime/nodeVideoDesktop';
import type { PipelineProjectStore } from '../runtime/projectStore';

export type MockImageHandler = (input: {
  stage: string;
  label: string;
  prompt: string;
  width: number;
  height: number;
  referenceCount: number;
}) => Promise<{ bytes: Buffer; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }>;

export interface GenerateManagedImageInput {
  stage: string;
  label: string;
  name: string;
  prompt: string;
  negativePrompt?: string;
  assetType: AssetType;
  assetRole: AssetRole;
  referenceRole: ReferenceRole;
  variant: ImageVariant;
  aspectRatio: string;
  entityId?: string;
  entityName?: string;
  entityKind?: 'character' | 'location' | 'prop';
  chapterId?: string;
  storyboardId?: string;
  referenceAssets?: ReferenceAsset[];
  signal?: AbortSignal;
}

class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const decodeDataUrl = (dataUrl: string): { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; bytes: Buffer } => {
  const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([\s\S]+)$/i.exec(dataUrl.trim());
  if (!m) throw new Error('Generated image dataUrl is not a valid PNG/JPEG/WebP base64 payload');
  const rawMime = m[1].toLowerCase();
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : (rawMime as 'image/png' | 'image/jpeg' | 'image/webp');
  return { mimeType, bytes: Buffer.from(m[2], 'base64') };
};

export const preferredDimensionsForVariant = (variant: ImageVariant, projectAspectRatio: string): { width: number; height: number; logicalAspect: string } => {
  // Multi-panel turnaround sheets are horizontal 3:2 layout sheets
  if (variant === 'five-view' || variant === 'turnaround' || variant === 'three-view') {
    return { width: 1536, height: 1024, logicalAspect: '3:2' };
  }
  // Vertical short drama (9:16): native 9:16 vertical canvas (1024x1824, step-16 aligned) for full-body, locations, and keyframes
  if (projectAspectRatio === '9:16') {
    if (variant === 'portrait' || variant === 'close-up') {
      return { width: 1024, height: 1280, logicalAspect: '4:5' };
    }
    return { width: 1024, height: 1824, logicalAspect: '9:16' };
  }
  if (projectAspectRatio === '3:4') {
    if (variant === 'portrait' || variant === 'close-up') {
      return { width: 1024, height: 1024, logicalAspect: '1:1' };
    }
    return { width: 1024, height: 1360, logicalAspect: '3:4' };
  }
  if (projectAspectRatio === '1:1') {
    return { width: 1024, height: 1024, logicalAspect: '1:1' };
  }
  if (variant === 'portrait' || variant === 'half-body' || variant === 'full-body' || variant === 'close-up') {
    return { width: 1024, height: 1024, logicalAspect: '1:1' };
  }
  return { width: 1536, height: 1024, logicalAspect: '3:2' };
};

export class Image2PoolAdapter {
  private readonly config: ImageApiConfig;
  private readonly desktopHandle: NodeLinuxVideoDesktopHandle;
  private readonly store?: PipelineProjectStore;
  private readonly semaphore: Semaphore;
  private readonly mockHandler?: MockImageHandler;

  constructor(options: {
    config: ImageApiConfig;
    desktopHandle: NodeLinuxVideoDesktopHandle;
    store?: PipelineProjectStore;
    maxConcurrency?: number;
    mockHandler?: MockImageHandler;
  }) {
    this.config = options.config;
    this.desktopHandle = options.desktopHandle;
    this.store = options.store;
    this.semaphore = new Semaphore(Math.max(1, options.maxConcurrency ?? 2));
    this.mockHandler = options.mockHandler;
  }

  private async loadReferenceDataUrls(referenceAssets: ReferenceAsset[]): Promise<string[]> {
    const out: string[] = [];
    for (const asset of referenceAssets) {
      if (asset.dataUrl && asset.dataUrl.startsWith('data:image/')) {
        out.push(asset.dataUrl);
        continue;
      }
      if (asset.relativePath) {
        const res = await this.desktopHandle.desktop.readManagedImageDataUrl({
          relativePath: asset.relativePath,
          expectedChecksum: asset.checksum,
        });
        out.push(res.dataUrl);
      }
    }
    return out;
  }

  async generateAndStore(input: GenerateManagedImageInput): Promise<ReferenceAsset> {
    const started = Date.now();
    const dims = preferredDimensionsForVariant(input.variant, input.aspectRatio);
    const referenceAssets = input.referenceAssets || [];
    const referenceDataUrls = await this.loadReferenceDataUrls(referenceAssets);

    try {
      const { bytes, mimeType } = await this.semaphore.run(async () => {
        if (this.mockHandler) {
          return await this.mockHandler({
            stage: input.stage,
            label: input.label,
            prompt: input.prompt,
            width: dims.width,
            height: dims.height,
            referenceCount: referenceDataUrls.length,
          });
        }

        const resolvedRes = resolveImageResolution({
          config: this.config,
          tier: 'custom',
          logicalAspectRatio: dims.logicalAspect,
          width: dims.width,
          height: dims.height,
        });

        const result = await requestImageModelConcurrent(
          this.config,
          {
            prompt: input.prompt,
            negativePrompt: input.negativePrompt,
            width: resolvedRes.width || dims.width,
            height: resolvedRes.height || dims.height,
            sizeOverride: true,
            resolutionPlan: resolvedRes.resolutionPlan,
            referenceImages: referenceDataUrls.length > 0 ? referenceDataUrls : undefined,
            signal: input.signal,
          },
        );

        if (result.dataUrl) {
          return decodeDataUrl(result.dataUrl);
        }
        if (result.url) {
          const resp = await fetch(result.url, { signal: input.signal });
          if (!resp.ok) throw new Error(`Failed downloading generated image (${resp.status}) from ${result.url}`);
          const ct = (resp.headers.get('content-type') || 'image/png').toLowerCase();
          const detectedMime: 'image/png' | 'image/jpeg' | 'image/webp' =
            ct.includes('jpeg') || ct.includes('jpg')
              ? 'image/jpeg'
              : ct.includes('webp')
                ? 'image/webp'
                : 'image/png';
          return { mimeType: detectedMime, bytes: Buffer.from(await resp.arrayBuffer()) };
        }
        throw new Error('Image model returned neither dataUrl nor url');
      });

      const safeStem = `${input.name}-${input.variant}`.replace(/[<>:"/\\|?*\s]+/gu, '_').slice(0, 80);
      const ext = mimeType === 'image/jpeg' ? '.jpg' : mimeType === 'image/webp' ? '.webp' : '.png';
      const stored = this.desktopHandle.storeBufferAsManagedImage({
        bytes,
        mimeType,
        fileName: `${safeStem}${ext}`,
        folder: 'image',
      });

      const dataUrlForMeasure = `data:${mimeType};base64,${bytes.toString('base64')}`;
      const measured = readGeneratedImageDimensions(dataUrlForMeasure);
      const now = Date.now();
      const asset: ReferenceAsset = {
        id: createId('asset'),
        name: input.name,
        type: input.assetType,
        role: input.assetRole,
        referenceRole: input.referenceRole,
        source: 'generated',
        mediaType: 'image',
        mimeType,
        relativePath: stored.relativePath,
        fileName: stored.fileName,
        checksum: stored.checksum || createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: stored.sizeBytes,
        url: stored.url,
        width: measured?.width || dims.width,
        height: measured?.height || dims.height,
        imageVariant: input.variant,
        prompt: input.prompt,
        sourceEntityId: input.entityId,
        sourceEntityKind: input.entityKind,
        sourceStoryboardId: input.storyboardId,
        tags: [input.variant, input.assetType, ...(input.chapterId ? [`chapter:${input.chapterId}`] : [])],
        createdAt: now,
        updatedAt: now,
      };

      this.store?.appendUsage({
        timestamp: new Date().toISOString(),
        stage: input.stage,
        role: 'image',
        model: this.config.model,
        label: input.label,
        durationMs: Date.now() - started,
        ok: true,
        meta: { width: asset.width, height: asset.height, refs: referenceDataUrls.length, file: stored.relativePath },
      });
      return asset;
    } catch (error) {
      this.store?.appendUsage({
        timestamp: new Date().toISOString(),
        stage: input.stage,
        role: 'image',
        model: this.config.model,
        label: input.label,
        durationMs: Date.now() - started,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
}
