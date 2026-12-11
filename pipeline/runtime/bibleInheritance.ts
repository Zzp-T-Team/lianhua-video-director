import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AppState, ReferenceAsset } from '../../src/types';
import { atomicWriteFileSync } from './nodeVideoDesktop';
import type { PipelineProjectStore } from './projectStore';
import type { RunManifest } from '../types';
import { readWorldStateIfExists, WORLD_STATE_ARTIFACT_NAME } from './worldState';

export interface BibleInheritanceSummary {
  sourceRunDir: string;
  inheritedShowBible: boolean;
  inheritedWorldState: boolean;
  charactersInherited: number;
  locationsInherited: number;
  propsInherited: number;
  assetsCopied: number;
}

/**
 * Carry forward locked ShowBible, named character dossiers, face/costume reference cards,
 * voice identity audio samples, and recurring empty-scene plates from a previous episode batch runDir.
 */
export const inheritProductionBibleFromPreviousRun = (input: {
  previousRunDir: string;
  state: AppState;
  manifest: RunManifest;
  store: PipelineProjectStore;
  replanShowBible?: boolean;
}): BibleInheritanceSummary => {
  const { previousRunDir, state, manifest, store, replanShowBible } = input;
  const srcRoot = path.resolve(previousRunDir);
  if (!fs.existsSync(srcRoot)) {
    throw new Error(`inheritFromRunDir does not exist: ${srcRoot}`);
  }

  const prevManifestPath = path.join(srcRoot, 'manifest.json');
  const prevStatePath = fs.existsSync(path.join(srcRoot, 'state.stage2_assets.json'))
    ? path.join(srcRoot, 'state.stage2_assets.json')
    : path.join(srcRoot, 'state.current.json');

  if (!fs.existsSync(prevStatePath)) {
    throw new Error(`No persisted state found in inheritFromRunDir: ${srcRoot}`);
  }

  const prevManifest = fs.existsSync(prevManifestPath)
    ? (JSON.parse(fs.readFileSync(prevManifestPath, 'utf8')) as RunManifest)
    : undefined;
  const prevState = JSON.parse(fs.readFileSync(prevStatePath, 'utf8')) as AppState;
  const prevAssetRoot = path.join(srcRoot, 'assets');

  const reusableRoles = new Set(['character', 'scene', 'prop', 'audio']);
  const copiedAssetIds = new Set<string>();
  const copiedAssets: ReferenceAsset[] = [];

  for (const asset of prevState.project.assets || []) {
    if (asset.missing || !asset.relativePath) continue;
    if (!reusableRoles.has(asset.role) && !asset.tags?.includes('character-voice-anchor')) continue;
    if (asset.tags?.includes('extracted-tail-frame')) continue;

    const rel = asset.relativePath.replace(/\\/gu, '/').replace(/^\/+/, '');
    const srcFile = path.resolve(prevAssetRoot, ...rel.split('/'));
    if (!fs.existsSync(srcFile) || !fs.statSync(srcFile).isFile()) continue;

    const bytes = fs.readFileSync(srcFile);
    const actualChecksum = createHash('sha256').update(bytes).digest('hex');
    if (asset.checksum && asset.checksum.toLowerCase() !== actualChecksum) continue;

    const dstFile = path.resolve(store.assetRoot, ...rel.split('/'));
    if (!fs.existsSync(dstFile)) {
      atomicWriteFileSync(dstFile, bytes);
    }
    copiedAssetIds.add(asset.id);
    copiedAssets.push({ ...asset, missing: false });
  }

  const existingAssetIds = new Set(state.project.assets.map((a) => a.id));
  for (const a of copiedAssets) {
    if (!existingAssetIds.has(a.id)) {
      state.project.assets.push(a);
      existingAssetIds.add(a.id);
    }
  }

  const existingCharNames = new Set(state.project.characters.map((c) => c.name.trim()));
  let charsAdded = 0;
  for (const c of prevState.project.characters || []) {
    if (existingCharNames.has(c.name.trim())) continue;
    state.project.characters.push({
      ...c,
      assetIds: (c.assetIds || []).filter((id) => copiedAssetIds.has(id)),
    });
    existingCharNames.add(c.name.trim());
    charsAdded += 1;
  }

  const existingLocNames = new Set(state.project.locations.map((l) => l.name.trim()));
  let locsAdded = 0;
  for (const l of prevState.project.locations || []) {
    if (existingLocNames.has(l.name.trim())) continue;
    state.project.locations.push({
      ...l,
      assetIds: (l.assetIds || []).filter((id) => copiedAssetIds.has(id)),
    });
    existingLocNames.add(l.name.trim());
    locsAdded += 1;
  }

  const existingPropNames = new Set(state.project.props.map((p) => p.name.trim()));
  let propsAdded = 0;
  for (const p of prevState.project.props || []) {
    if (existingPropNames.has(p.name.trim())) continue;
    state.project.props.push({
      ...p,
      assetIds: (p.assetIds || []).filter((id) => copiedAssetIds.has(id)),
    });
    existingPropNames.add(p.name.trim());
    propsAdded += 1;
  }

  if (prevState.project.voicePresets) {
    const validCharPresets = Object.fromEntries(
      Object.entries(prevState.project.voicePresets.characters || {}).filter(([, preset]) =>
        copiedAssetIds.has(preset.assetId),
      ),
    );
    state.project.voicePresets = {
      characters: {
        ...(state.project.voicePresets?.characters || {}),
        ...validCharPresets,
      },
      ...(prevState.project.voicePresets.narrator && copiedAssetIds.has(prevState.project.voicePresets.narrator.assetId)
        ? { narrator: prevState.project.voicePresets.narrator }
        : {}),
    };
  }

  let inheritedShowBible = false;
  if (!replanShowBible && prevManifest?.showBible && !manifest.showBible) {
    manifest.showBible = prevManifest.showBible;
    store.writeJsonArtifact('01_show_bible.json', prevManifest.showBible);
    inheritedShowBible = true;
  }
  let inheritedWorldState = false;
  const prevWorldState = prevManifest?.exitWorldState || readWorldStateIfExists(srcRoot);
  if (prevWorldState && !manifest.exitWorldState) {
    manifest.exitWorldState = prevWorldState;
    store.writeJsonArtifact(WORLD_STATE_ARTIFACT_NAME, prevWorldState);
    inheritedWorldState = true;
  }

  manifest.inheritedFromRunDir = srcRoot;
  store.saveManifest(manifest);
  store.saveState(state);

  return {
    sourceRunDir: srcRoot,
    inheritedShowBible,
    inheritedWorldState,
    charactersInherited: charsAdded,
    locationsInherited: locsAdded,
    propsInherited: propsAdded,
    assetsCopied: copiedAssets.length,
  };
};
