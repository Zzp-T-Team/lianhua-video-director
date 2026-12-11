import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createId } from '../../src/storage';
import type { Character, Project, ReferenceAsset } from '../../src/types';
import type { NodeLinuxVideoDesktopHandle } from '../runtime/nodeVideoDesktop';
import type { PipelineProjectStore } from '../runtime/projectStore';
import type { PipelineConfig, PrecastAssetsConfig, TtsPoolConfig } from '../types';

const FEMALE_VOICES = ['nova', 'shimmer', 'coral', 'ballad', 'sage'] as const;
const MALE_VOICES = ['onyx', 'echo', 'ash', 'alloy', 'fable'] as const;

/**
 * Deterministically assign distinct TTS voice IDs to speaking characters based on
 * gender, apparentAge, and encounter index so co-starring characters never collide on the same voice.
 */
export const selectDistinctTtsVoiceForCharacter = (
  character: Pick<Character, 'name' | 'gender' | 'apparentAge'>,
  usedVoices: Set<string>,
  customCatalog?: readonly string[],
): string => {
  if (customCatalog && customCatalog.length > 0) {
    const unused = customCatalog.find((v) => !usedVoices.has(v));
    const picked = unused || customCatalog[usedVoices.size % customCatalog.length];
    usedVoices.add(picked);
    return picked;
  }
  const isMale = /男|male|man|boy|父|爷|叔|哥|弟/iu.test(`${character.gender || ''} ${character.name}`);
  const isChild = /童|幼|\b[3-9]岁|\b1[0-2]岁|child|girl|boy/iu.test(character.apparentAge || '');
  const pool: readonly string[] = isMale
    ? isChild
      ? ['alloy', 'echo', 'ash', 'onyx', 'fable']
      : MALE_VOICES
    : isChild
      ? ['shimmer', 'nova', 'coral', 'ballad', 'sage']
      : FEMALE_VOICES;

  const unused = pool.find((v) => !usedVoices.has(v));
  const chosen = unused || pool[usedVoices.size % pool.length];
  usedVoices.add(chosen);
  return chosen;
};

/**
 * Scan `precastAssets.castDir` (if configured) and merge with explicit `characterImages`,
 * `characterVoices`, and `locationImages` maps.
 */
export const discoverPrecastFiles = (precast?: PrecastAssetsConfig): {
  characterImages: Map<string, string>;
  characterVoices: Map<string, string>;
  locationImages: Map<string, string>;
} => {
  const characterImages = new Map<string, string>();
  const characterVoices = new Map<string, string>();
  const locationImages = new Map<string, string>();

  if (precast?.castDir && fs.existsSync(path.resolve(precast.castDir))) {
    const root = path.resolve(precast.castDir);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      const stem = path.basename(entry.name, ext).trim();
      const full = path.join(root, entry.name);
      if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
        characterImages.set(stem, full);
        locationImages.set(stem, full);
      } else if (['.mp3', '.wav', '.flac'].includes(ext)) {
        characterVoices.set(stem, full);
      }
    }
  }

  for (const [k, v] of Object.entries(precast?.characterImages || {})) {
    if (v && fs.existsSync(path.resolve(v))) characterImages.set(k.trim(), path.resolve(v));
  }
  for (const [k, v] of Object.entries(precast?.characterVoices || {})) {
    if (v && fs.existsSync(path.resolve(v))) characterVoices.set(k.trim(), path.resolve(v));
  }
  for (const [k, v] of Object.entries(precast?.locationImages || {})) {
    if (v && fs.existsSync(path.resolve(v))) locationImages.set(k.trim(), path.resolve(v));
  }

  return { characterImages, characterVoices, locationImages };
};

export const attachCharacterVoiceAsset = (
  project: Project,
  character: Character,
  audioAsset: ReferenceAsset,
  notes?: string,
): void => {
  if (!project.assets.some((a) => a.id === audioAsset.id)) {
    project.assets.push(audioAsset);
  }
  character.voiceProfile = {
    version: character.voiceProfile?.version || 1,
    perceivedAge: character.voiceProfile?.perceivedAge || character.apparentAge || '成年',
    timbre: character.voiceProfile?.timbre || '清晰自然富有戏剧表现力',
    language: character.voiceProfile?.language || 'Chinese',
    style: character.voiceProfile?.style,
    notes: notes || character.voiceProfile?.notes,
    referenceAssetId: audioAsset.id,
    source: 'reference',
  };
  if (!project.voicePresets) {
    project.voicePresets = { characters: {} };
  }
  project.voicePresets.characters[character.id] = {
    assetId: audioAsset.id,
    retainMode: 'reference',
    ...(notes ? { notes } : {}),
  };
};

/**
 * Ingest a user-supplied voice sample or synthesize a clean voice reference clip
 * via OpenAI-compatible `/audio/speech` TTS API (or deterministic FFmpeg tone in mockMode).
 */
export const ingestOrSynthesizeCharacterVoice = async (input: {
  character: Character;
  precastAudioPath?: string;
  ttsConfig?: TtsPoolConfig;
  assignedVoiceId: string;
  desktopHandle: NodeLinuxVideoDesktopHandle;
  store?: PipelineProjectStore;
  config: PipelineConfig;
  mockMode?: boolean;
}): Promise<ReferenceAsset | undefined> => {
  const { character, precastAudioPath, ttsConfig, assignedVoiceId, desktopHandle, store, config, mockMode } = input;
  const started = Date.now();

  if (precastAudioPath && fs.existsSync(precastAudioPath)) {
    const stored = desktopHandle.storeLocalFileAsManagedAsset({
      sourceFilePath: precastAudioPath,
      folder: 'audio',
      fileName: `${character.name}-voice${path.extname(precastAudioPath).toLowerCase() || '.mp3'}`,
    });
    const now = Date.now();
    return {
      id: createId(`voice_${character.id}`),
      name: `${character.name}-定妆声纹`,
      type: 'audio',
      role: 'audio',
      referenceRole: 'audio',
      source: 'upload',
      mediaType: 'audio',
      mimeType: stored.mimeType,
      relativePath: stored.relativePath,
      fileName: stored.fileName,
      checksum: stored.checksum,
      sizeBytes: stored.sizeBytes,
      url: stored.url,
      sourceEntityId: character.id,
      sourceEntityKind: 'character',
      tags: ['character-voice-anchor', 'precast-voice'],
      createdAt: now,
      updatedAt: now,
    };
  }

  if (!ttsConfig?.enabled) return undefined;

  const tmpOut = path.join(
    store?.tempRoot || path.resolve(config.runDir, 'temp'),
    `tts_${character.id}_${Date.now()}.${mockMode ? 'wav' : 'mp3'}`,
  );
  fs.mkdirSync(path.dirname(tmpOut), { recursive: true });

  try {
    if (mockMode) {
      const ffmpegBin = config.ffmpegPath || process.env.LIANHUA_FFMPEG_PATH || 'ffmpeg';
      const freq = 180 + (assignedVoiceId.charCodeAt(0) % 7) * 35;
      const res = spawnSync(
        ffmpegBin,
        [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=44100:duration=2.0`,
          '-ac', '1', tmpOut,
        ],
        { windowsHide: true },
      );
      if (res.status !== 0 || !fs.existsSync(tmpOut)) {
        throw new Error(`Mock TTS FFmpeg synthesis failed: ${res.stderr?.toString() || res.status}`);
      }
    } else {
      const endpoint = `${ttsConfig.baseUrl.replace(/\/+$/u, '')}/audio/speech`;
      const sampleLine = `我是${character.name}。记住我现在的声音，今天这件事情，我会亲自处理到底。`;
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(ttsConfig.apiKey ? { Authorization: `Bearer ${ttsConfig.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: ttsConfig.model || 'gpt-4o-mini-tts',
          voice: assignedVoiceId,
          input: sampleLine,
          response_format: 'mp3',
          ...(ttsConfig.speed ? { speed: ttsConfig.speed } : {}),
        }),
      });
      if (!resp.ok) {
        throw new Error(`TTS API failed (${resp.status}): ${(await resp.text()).slice(0, 240)}`);
      }
      const audioBytes = Buffer.from(await resp.arrayBuffer());
      if (audioBytes.length < 256) {
        throw new Error('TTS API returned empty or truncated audio payload');
      }
      fs.writeFileSync(tmpOut, audioBytes);
    }

    const stored = desktopHandle.storeLocalFileAsManagedAsset({
      sourceFilePath: tmpOut,
      folder: 'audio',
      fileName: `${character.name}-voice-${assignedVoiceId}${path.extname(tmpOut)}`,
    });
    const now = Date.now();
    const asset: ReferenceAsset = {
      id: createId(`voice_${character.id}`),
      name: `${character.name}-声纹样本(${assignedVoiceId})`,
      type: 'audio',
      role: 'audio',
      referenceRole: 'audio',
      source: 'generated',
      mediaType: 'audio',
      mimeType: stored.mimeType,
      relativePath: stored.relativePath,
      fileName: stored.fileName,
      checksum: stored.checksum,
      sizeBytes: stored.sizeBytes,
      url: stored.url,
      sourceEntityId: character.id,
      sourceEntityKind: 'character',
      tags: ['character-voice-anchor', `tts-voice:${assignedVoiceId}`],
      createdAt: now,
      updatedAt: now,
    };
    store?.appendUsage({
      timestamp: new Date().toISOString(),
      stage: 'stage2_assets',
      role: 'tts',
      model: ttsConfig.model || 'tts',
      label: `voiceAnchor:${character.name}:${assignedVoiceId}`,
      durationMs: Date.now() - started,
      ok: true,
      meta: { voice: assignedVoiceId, bytes: stored.sizeBytes },
    });
    return asset;
  } catch (error) {
    store?.appendUsage({
      timestamp: new Date().toISOString(),
      stage: 'stage2_assets',
      role: 'tts',
      model: ttsConfig.model || 'tts',
      label: `voiceAnchor:${character.name}:${assignedVoiceId}`,
      durationMs: Date.now() - started,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    try { fs.rmSync(tmpOut, { force: true }); } catch { /* ignore */ }
  }
};
