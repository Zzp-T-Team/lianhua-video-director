import fs from 'node:fs';
import path from 'node:path';
import type { AppState } from '../../src/types';
import { createInitialState } from '../../src/storage';
import { atomicWriteFileSync } from './nodeVideoDesktop';
import type { ApiUsageEntry, RunManifest, StageName } from '../types';
import { ORDERED_STAGES } from '../types';

export class PipelineProjectStore {
  readonly runDir: string;
  readonly assetRoot: string;
  readonly checkpointDir: string;
  readonly tempRoot: string;
  readonly logsDir: string;
  readonly scriptsDir: string;
  readonly deliverablesDir: string;
  readonly manifestPath: string;
  readonly statePath: string;
  readonly usageLogPath: string;

  constructor(runDir: string) {
    this.runDir = path.resolve(runDir);
    this.assetRoot = path.join(this.runDir, 'assets');
    this.checkpointDir = path.join(this.runDir, 'checkpoints');
    this.tempRoot = path.join(this.runDir, 'temp');
    this.logsDir = path.join(this.runDir, 'logs');
    this.scriptsDir = path.join(this.runDir, '00_source_scripts');
    this.deliverablesDir = path.join(this.runDir, 'deliverables');
    this.manifestPath = path.join(this.runDir, 'manifest.json');
    this.statePath = path.join(this.runDir, 'state.current.json');
    this.usageLogPath = path.join(this.logsDir, 'api_usage.jsonl');

    for (const dir of [
      this.runDir,
      this.assetRoot,
      this.checkpointDir,
      this.tempRoot,
      this.logsDir,
      this.scriptsDir,
      this.deliverablesDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  stageStatePath(stage: StageName): string {
    return path.join(this.runDir, `state.${stage}.json`);
  }

  loadOrCreateManifest(runId: string): RunManifest {
    if (fs.existsSync(this.manifestPath)) {
      return JSON.parse(fs.readFileSync(this.manifestPath, 'utf8')) as RunManifest;
    }
    const now = new Date().toISOString();
    const manifest: RunManifest = {
      runId,
      createdAt: now,
      updatedAt: now,
      completedStages: [],
      episodes: [],
      directionPlans: {},
      clips: [],
    };
    this.saveManifest(manifest);
    return manifest;
  }

  saveManifest(manifest: RunManifest): void {
    manifest.updatedAt = new Date().toISOString();
    atomicWriteFileSync(this.manifestPath, JSON.stringify(manifest, null, 2));
  }

  loadOrCreateState(resumeFromStage?: StageName): AppState {
    if (resumeFromStage) {
      const idx = ORDERED_STAGES.indexOf(resumeFromStage);
      if (idx > 0) {
        const prevStage = ORDERED_STAGES[idx - 1];
        const prevFile = this.stageStatePath(prevStage);
        if (fs.existsSync(prevFile)) {
          return JSON.parse(fs.readFileSync(prevFile, 'utf8')) as AppState;
        }
      }
    }
    if (fs.existsSync(this.statePath)) {
      return JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as AppState;
    }
    const initial = createInitialState();
    this.saveState(initial);
    return initial;
  }

  saveState(state: AppState, stage?: StageName): void {
    const serialized = JSON.stringify(state, null, 2);
    atomicWriteFileSync(this.statePath, serialized);
    if (stage) {
      atomicWriteFileSync(this.stageStatePath(stage), serialized);
    }
  }

  markStageCompleted(manifest: RunManifest, stage: StageName, state: AppState): void {
    this.saveState(state, stage);
    if (!manifest.completedStages.includes(stage)) {
      manifest.completedStages.push(stage);
    }
    manifest.currentStage = stage;
    this.saveManifest(manifest);
  }

  appendUsage(entry: ApiUsageEntry): void {
    fs.appendFileSync(this.usageLogPath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  readUsage(): ApiUsageEntry[] {
    if (!fs.existsSync(this.usageLogPath)) return [];
    return fs
      .readFileSync(this.usageLogPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as ApiUsageEntry);
  }

  writeJsonArtifact(relativePath: string, data: unknown): string {
    const target = path.join(this.runDir, relativePath);
    atomicWriteFileSync(target, JSON.stringify(data, null, 2));
    return target;
  }

  writeTextArtifact(relativePath: string, text: string): string {
    const target = path.join(this.runDir, relativePath);
    atomicWriteFileSync(target, text);
    return target;
  }
}
