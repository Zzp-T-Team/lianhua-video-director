import { requestTextModel } from '../../src/services/llm';

export type TextModelRequestOptions = Parameters<typeof requestTextModel>[4];

/** Extract the last balanced JSON object containing all required keys from model output. */
export const parseModelJsonObject = <T extends Record<string, unknown>>(
  raw: string,
  requiredKeys: string[] = [],
): T | null => {
  const text = raw.trim();
  if (!text) return null;
  const candidates: T[] = [];

  // Try direct JSON parse first
  try {
    const direct = JSON.parse(text) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      const obj = direct as T;
      if (requiredKeys.every((k) => Object.prototype.hasOwnProperty.call(obj, k))) {
        return obj;
      }
    }
  } catch {
    // scan balanced braces below
  }

  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          const slice = text.slice(start, i + 1);
          try {
            const parsed = JSON.parse(slice) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const obj = parsed as T;
              if (requiredKeys.every((k) => Object.prototype.hasOwnProperty.call(obj, k))) {
                candidates.push(obj);
              }
            }
          } catch {
            // ignore non-JSON brace blocks
          }
          start = -1;
        }
      }
    }
  }
  return candidates.length > 0 ? candidates[candidates.length - 1] : null;
};
import type { TextApiConfig } from '../../src/types';
import type { PipelineProjectStore } from '../runtime/projectStore';

export type TextPoolRole = 'director' | 'worker' | 'vision';

export type MockTextHandler = (input: {
  role: TextPoolRole;
  stage: string;
  label: string;
  system: string;
  user: string;
  options?: TextModelRequestOptions;
}) => Promise<string> | string;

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

export class TextPoolRouter {
  private readonly semaphore: Semaphore;
  private readonly directorConfig: TextApiConfig;
  private readonly workerConfig: TextApiConfig;
  private readonly visionConfig: TextApiConfig;
  private readonly store?: PipelineProjectStore;
  private readonly mockHandler?: MockTextHandler;

  constructor(options: {
    director: TextApiConfig;
    worker: TextApiConfig;
    vision?: TextApiConfig;
    maxConcurrency?: number;
    store?: PipelineProjectStore;
    mockHandler?: MockTextHandler;
  }) {
    this.directorConfig = options.director;
    this.workerConfig = options.worker;
    this.visionConfig = options.vision || options.director;
    this.semaphore = new Semaphore(Math.max(1, options.maxConcurrency ?? 3));
    this.store = options.store;
    this.mockHandler = options.mockHandler;
  }

  configFor(role: TextPoolRole): TextApiConfig {
    if (role === 'director') return this.directorConfig;
    if (role === 'vision') return this.visionConfig;
    return this.workerConfig;
  }

  async requestText(
    role: TextPoolRole,
    stage: string,
    label: string,
    system: string,
    user: string,
    options?: TextModelRequestOptions,
    signal?: AbortSignal,
  ): Promise<string> {
    const config = this.configFor(role);
    const started = Date.now();
    try {
      const output = await this.semaphore.run(async () => {
        if (this.mockHandler) {
          return await this.mockHandler({ role, stage, label, system, user, options });
        }
        return await requestTextModel(config, system, user, signal, options);
      });
      this.store?.appendUsage({
        timestamp: new Date().toISOString(),
        stage,
        role,
        model: config.model,
        label,
        durationMs: Date.now() - started,
        ok: true,
        meta: { charsOut: output.length },
      });
      return output;
    } catch (error) {
      this.store?.appendUsage({
        timestamp: new Date().toISOString(),
        stage,
        role,
        model: config.model,
        label,
        durationMs: Date.now() - started,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async requestJson<T extends Record<string, unknown>>(
    role: TextPoolRole,
    stage: string,
    label: string,
    system: string,
    user: string,
    requiredKeys: string[],
    options?: TextModelRequestOptions,
    signal?: AbortSignal,
  ): Promise<T> {
    const raw = await this.requestText(
      role,
      stage,
      label,
      system,
      user,
      { ...options, jsonObject: true },
      signal,
    );
    const parsed = parseModelJsonObject<T>(raw, requiredKeys);
    if (!parsed) {
      throw new Error(
        `[${stage}/${label}] Failed to parse JSON with required keys [${requiredKeys.join(', ')}]. Output preview: ${raw.slice(0, 300)}`,
      );
    }
    return parsed;
  }

  /**
   * Build a callback compatible with Lianhua's `generateSingleSegmentPrompt` / `translateVideoPromptToEnglish`
   * injected `request` parameter.
   */
  asLianhuaRequestCallback(
    role: TextPoolRole,
    stage: string,
    labelPrefix: string,
  ): (system: string, user: string, purpose?: string) => Promise<string> {
    return async (system: string, user: string, purpose?: string) => {
      return this.requestText(role, stage, `${labelPrefix}:${purpose || 'text'}`, system, user);
    };
  }
}
