import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TextApiConfig } from '../../src/types';
import { parseModelJsonObject } from '../adapters/textPoolRouter';
import type { EpisodeDirectionPlan, PipelineConfig, RunManifest, ShowBiblePlan } from '../types';

export interface CouncilMemberSpec {
  id: string;
  roleTitle: string;
  model: string;
  focus: string;
  supportsVision: boolean;
  quotaSource: 'api_pool';
  maxTokens?: number;
}

/** Strict 3-member API-pool discussant panel (gpt-6.2-sol, deepseek, glm). */
export const POOL_DISCUSSANT_MEMBERS: readonly CouncilMemberSpec[] = [
  {
    id: 'visual_director',
    roleTitle: '视觉摄影与竖屏构图评议席 (Vision · 号池)',
    model: 'gpt-6.2-sol',
    focus: '检查画面锐度与实拍质感、9:16 竖屏安全区与无硬裁切、跨段连戏/服装一致性、空镜防幻觉以及肢体/物理解剖缺陷。',
    supportsVision: true,
    quotaSource: 'api_pool',
    maxTokens: 4096,
  },
  {
    id: 'h3_protocol_critic',
    roleTitle: 'MiniMax H3 协议与声画密度评议席 (Text · 号池)',
    model: 'deepseek-v4.1-flash',
    focus: '审查英文 H3 协议格式（i2va 三字段或 ref2va 六字段）、8s 单段微事件密度（是否超过 3 拍过载）、是否误写否定诱导词、画外音与口型归属。',
    supportsVision: false,
    quotaSource: 'api_pool',
    maxTokens: 6144,
  },
  {
    id: 'narrative_pacing_critic',
    roleTitle: '短剧节奏与类型化分镜评议席 (Text · 号池)',
    model: 'glm-5.3-flash',
    focus: '结合剧本与分镜调度，评估钩子强度、情绪递进、景别/运镜丰富度，以及针对当前题材的自动化调度改进建议。',
    supportsVision: false,
    quotaSource: 'api_pool',
    maxTokens: 5120,
  },
];

export const ACCOUNT_QUOTA_CHAIRS = {
  deputy: {
    id: 'deputy_decision_maker',
    roleTitle: '副决策者 (Antigravity 账号额度)',
    model: 'Gemini Neon',
    quotaSource: 'antigravity_account_quota' as const,
  },
  primary: {
    id: 'primary_decision_maker',
    roleTitle: '主决策者 (Antigravity 账号额度)',
    model: 'Claude 5.5 Opus (High)',
    quotaSource: 'antigravity_account_quota' as const,
  },
};

const ACCOUNT_ONLY_MODEL_RE = /\b(?:claude|opus|sonnet|haiku|gemini|neon)\b/i;

/** Hard guard guaranteeing Claude 5.5 Opus and Gemini Neon NEVER hit the external API pool. */
export const assertPoolAllowedModel = (model: string): void => {
  if (ACCOUNT_ONLY_MODEL_RE.test(model)) {
    throw new Error(
      `Quota policy violation: "${model}" must use Antigravity account quota, NEVER the external API pool.`,
    );
  }
};

export interface RunTelemetryAudit {
  runId: string;
  runDir: string;
  showTitle: string;
  directorStyle: string;
  visualStyle: string;
  aspectRatio: string;
  episodeCount: number;
  clipCount: number;
  totalDurationSec: number;
  resolutions: string[];
  aspectViolations: Array<{ name: string; width?: number; height?: number }>;
  promptCount: number;
  promptMetrics: Array<{
    file: string;
    chars: number;
    leftoverCjk: number;
    rawJsonLeak: boolean;
    negativeHits: string[];
    fromToCount: number;
  }>;
  contactSheets: string[];
}

export interface CouncilDefectItem {
  severity: 'P0' | 'P1' | 'P2';
  location: string;
  symptom: string;
  likelyRootCause: string;
  suggestedFix: string;
}

export interface CouncilScores {
  visualSharpness: number;
  verticalFraming: number;
  continuity: number;
  storyFidelity: number;
  promptHygiene: number;
}

export interface CouncilMemberCritique {
  memberId: string;
  roleTitle: string;
  model: string;
  quotaSource: 'api_pool';
  usedVision: boolean;
  ok: boolean;
  error?: string;
  scores: CouncilScores;
  strengths: string[];
  defects: CouncilDefectItem[];
  rawSummary: string;
}

export interface DeputyChairReview {
  model: string;
  quotaSource: 'antigravity_account_quota';
  scores: CouncilScores;
  keyObservations: string[];
  recommendedPriorities: Array<{
    severity: 'P0' | 'P1' | 'P2';
    title: string;
    targetStageOrFile: string;
    recommendation: string;
  }>;
  agreementsWithPool: string[];
  challengesToPool: string[];
  summary: string;
}

export interface PrimaryChairRuling {
  model: string;
  quotaSource: 'antigravity_account_quota';
  overallScores: CouncilScores & { average: number };
  executiveSummary: string;
  consensusFindings: Array<{
    severity: 'P0' | 'P1' | 'P2';
    title: string;
    agreedBy: string[];
    evidence: string;
    targetStageOrFile: string;
    concreteChange: string;
  }>;
  deputyAlignmentNotes: string[];
  disagreementsOrNuances: string[];
  nextLoopActions: string[];
}

export interface DiscussantsBundle {
  version: 2;
  createdAt: string;
  runId: string;
  governance: {
    poolDiscussants: string[];
    deputyDecisionMaker: typeof ACCOUNT_QUOTA_CHAIRS.deputy;
    primaryDecisionMaker: typeof ACCOUNT_QUOTA_CHAIRS.primary;
  };
  audit: RunTelemetryAudit;
  sharedContextPayload: string;
  promptSamplesPath: string;
  memberCritiques: CouncilMemberCritique[];
}

export interface CouncilMeetingMinutes {
  version: 2;
  createdAt: string;
  runId: string;
  governance: DiscussantsBundle['governance'];
  audit: RunTelemetryAudit;
  memberCritiques: CouncilMemberCritique[];
  deputyReview: DeputyChairReview;
  synthesis: PrimaryChairRuling;
}

export type CouncilRequestFn = (input: {
  model: string;
  system: string;
  userText: string;
  imagePaths?: string[];
  jsonObject?: boolean;
  maxTokens?: number;
}) => Promise<string>;

export type AccountQuotaChairFn<TInput, TOutput> = (input: TInput) => Promise<TOutput>;

const NEGATIVE_PHRASE_PATTERNS: RegExp[] = [
  /\bno one appears\b/gi,
  /\bno nighttime escape\b/gi,
  /\bno inserted shots\b/gi,
  /\bno people,\s*silhouettes\b/gi,
  /不使用[^\s，。；,]{1,20}质感/gu,
  /\banimal ears\b/gi,
  /\bgenital reference\b/gi,
  /\bwithout prescribing\b/gi,
  /\bneither first nor last\b/gi,
  /\bdoes not (?:use|override|place|appear)\b/gi,
  /\bdo not add another body\b/gi,
  /\bno blood on\b/gi,
  /\bno wounds(?:\s+or\s+blood)?\b/gi,
  /\bNeither reference image\b/gi,
  /\bnot the frontal orientation\b/gi,
  /\bwith no impact sound\b/gi,
];

const readJsonIfExists = <T>(filePath: string): T | undefined => {
  if (!fs.existsSync(filePath)) return undefined;
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
};

const collectKnownCharacterNames = (absRunDir: string): string[] => {
  const names = new Set<string>();
  const cards = readJsonIfExists<{ characters?: Array<{ name?: string; baseName?: string; aliases?: string[] }> }>(
    path.join(absRunDir, '02_character_cards.json'),
  );
  for (const c of cards?.characters || []) {
    if (c.name) names.add(c.name);
    if (c.baseName) names.add(c.baseName);
    for (const a of c.aliases || []) if (a) names.add(a);
  }
  const state = readJsonIfExists<{
    project?: {
      characters?: Array<{ name?: string; baseName?: string; aliases?: string[] }>;
      assets?: Array<{ role?: string; name?: string }>;
    };
  }>(path.join(absRunDir, 'state.current.json'));
  for (const c of state?.project?.characters || []) {
    if (c.name) names.add(c.name);
    if (c.baseName) names.add(c.baseName);
    for (const a of c.aliases || []) if (a) names.add(a);
  }
  for (const a of state?.project?.assets || []) {
    if (a.role === 'character' && a.name) {
      names.add(a.name.replace(/-(?:full-body|three-view|five-view|turnaround)$/u, ''));
    }
  }
  return [...names].sort((a, b) => b.length - a.length);
};

/** Collect deterministic prompt, resolution, and contact-sheet metrics from a run directory. */
export const auditPipelineRun = (runDir: string): RunTelemetryAudit => {
  const absRunDir = path.resolve(runDir);
  const manifest = readJsonIfExists<RunManifest>(path.join(absRunDir, 'manifest.json'));
  const showBible = manifest?.showBible || readJsonIfExists<ShowBiblePlan>(path.join(absRunDir, '01_show_bible.json'));
  const state = readJsonIfExists<{ project?: { assets?: Array<{ name?: string; role?: string; width?: number; height?: number }> } }>(
    path.join(absRunDir, 'state.current.json'),
  );

  const aspectRatio = showBible?.aspectRatio || '9:16';
  const assets = state?.project?.assets || [];
  const aspectViolations =
    aspectRatio === '9:16'
      ? assets
          .filter(
            (a) =>
              ['character', 'scene', 'first-frame', 'last-frame'].includes(String(a.role || ''))
              && Number(a.width || 0) > Number(a.height || 0),
          )
          .map((a) => ({ name: String(a.name || 'unknown'), width: a.width, height: a.height }))
      : [];

  const promptsDir = path.join(absRunDir, 'deliverables', 'prompts');
  const promptFiles = fs.existsSync(promptsDir)
    ? fs.readdirSync(promptsDir).filter((f) => f.endsWith('.en.txt')).sort()
    : [];

  const characterNames = collectKnownCharacterNames(absRunDir);
  const promptMetrics = promptFiles.map((file) => {
    const txt = fs.readFileSync(path.join(promptsDir, file), 'utf8');
    let noDlg = txt.replace(/<d>[\s\S]*?<\/d>/gu, '');
    for (const nm of characterNames) noDlg = noDlg.split(nm).join('');
    const cjk = noDlg.match(/[\u4e00-\u9fff]+/gu) || [];
    const leftoverCjk = cjk.reduce((acc, s) => acc + s.length, 0);
    const negativeHits = NEGATIVE_PHRASE_PATTERNS.flatMap((re) => txt.match(re) || []);
    const fromToCount = (txt.match(/^From\s+\d+(?:\.\d+)?\s+to\s+\d+(?:\.\d+)?\s+seconds/gmi) || []).length;
    return {
      file,
      chars: txt.length,
      leftoverCjk,
      rawJsonLeak: txt.includes('"h3Prompt"'),
      negativeHits: [...new Set(negativeHits)],
      fromToCount,
    };
  });

  const deliverablesDir = path.join(absRunDir, 'deliverables');
  const contactSheets = fs.existsSync(deliverablesDir)
    ? fs
        .readdirSync(deliverablesDir)
        .filter((f) => /^qa_contact_sheet_ep\d+\.(?:jpg|jpeg|png)$/i.test(f))
        .sort()
        .map((f) => path.join(deliverablesDir, f))
    : [];

  const clips = manifest?.clips || [];
  const resolutions = [...new Set(clips.map((c) => `${c.width}x${c.height}`))];
  const totalDurationSec = clips.reduce((acc, c) => acc + (c.durationSec || 0), 0);

  return {
    runId: manifest?.runId || path.basename(absRunDir),
    runDir: absRunDir,
    showTitle: showBible?.showTitle || manifest?.episodes?.[0]?.episodeTitle || path.basename(absRunDir),
    directorStyle: showBible?.directorStyleName || 'unknown',
    visualStyle: showBible?.visualStyle || 'unknown',
    aspectRatio,
    episodeCount: manifest?.episodes?.length || 0,
    clipCount: clips.length,
    totalDurationSec,
    resolutions,
    aspectViolations,
    promptCount: promptFiles.length,
    promptMetrics,
    contactSheets,
  };
};

export const createStrictPoolRequest = (baseConfig: Pick<TextApiConfig, 'baseUrl' | 'apiKey'>): CouncilRequestFn => {
  const endpoint = `${baseConfig.baseUrl.replace(/\/+$/u, '')}/chat/completions`;
  return async ({ model, system, userText, imagePaths = [], jsonObject = true, maxTokens = 2800 }) => {
    assertPoolAllowedModel(model);
    const contentParts: Array<Record<string, unknown>> = [{ type: 'text', text: userText }];
    for (const imgPath of imagePaths) {
      if (!fs.existsSync(imgPath)) continue;
      const ext = path.extname(imgPath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
      const b64 = fs.readFileSync(imgPath).toString('base64');
      contentParts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } });
    }
    const body: Record<string, unknown> = {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: imagePaths.length ? contentParts : userText },
      ],
      max_tokens: maxTokens,
      ...(jsonObject ? { response_format: { type: 'json_object' } } : {}),
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${baseConfig.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(150_000),
        });
        const raw = await resp.text();
        if (!resp.ok) {
          const err = new Error(`Pool discussant failed (${model}, HTTP ${resp.status}): ${raw.slice(0, 300)}`);
          if ((resp.status === 524 || resp.status >= 500) && attempt < 2) continue;
          throw err;
        }
        const parsed = JSON.parse(raw) as {
          choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
        };
        const msg = parsed.choices?.[0]?.message;
        const text = msg?.content?.trim()
          ? msg.content
          : (msg?.reasoning_content && /"scores"\s*:/.test(msg.reasoning_content) ? msg.reasoning_content : '');
        if (!text || !text.trim()) {
          throw new Error(`Pool discussant ${model} returned empty content`);
        }
        return text;
      } catch (err) {
        if (attempt < 2 && err instanceof Error && /fetch failed|timeout|abort|ECONNRESET|empty content/iu.test(err.message)) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw err;
      }
    }
    throw new Error(`Pool discussant ${model} exhausted retries`);
  };
};

const buildPromptSampleDigest = (runDir: string, maxCharsPerFile = 1100): string => {
  const promptsDir = path.join(runDir, 'deliverables', 'prompts');
  if (!fs.existsSync(promptsDir)) return '(无 prompts 文件)';
  const files = fs.readdirSync(promptsDir).filter((f) => f.endsWith('.en.txt')).sort();
  return files
    .map((f) => {
      const txt = fs.readFileSync(path.join(promptsDir, f), 'utf8');
      const clipText = txt.length > maxCharsPerFile ? `${txt.slice(0, maxCharsPerFile)}\n...[truncated ${txt.length - maxCharsPerFile} chars]` : txt;
      return `=== ${f} ===\n${clipText}`;
    })
    .join('\n\n');
};

const clampScore = (val: unknown, fallback = 7): number => {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(10, Math.round(n * 10) / 10));
};

const formatDiscussantsBriefMarkdown = (bundle: DiscussantsBundle): string => {
  const lines: string[] = [
    `# ResearchLoop 号池讨论纪要（待副决策者 Gemini Neon 与主决策者 Claude 5.5 Opus High 裁定）`,
    '',
    `- **Run ID**: \`${bundle.runId}\``,
    `- **作品**: ${bundle.audit.showTitle}（${bundle.audit.directorStyle} / ${bundle.audit.visualStyle}）`,
    `- **号池讨论席位（严格走 webaiproxy 号池）**: ${bundle.governance.poolDiscussants.map((m) => `\`${m}\``).join(', ')}`,
    `- **副决策者（严格走本账号额度）**: \`${bundle.governance.deputyDecisionMaker.model}\``,
    `- **主决策者（严格走本账号额度）**: \`${bundle.governance.primaryDecisionMaker.model}\``,
    '',
    `## 1. 供副决策者与主决策者核查的本地视觉与提示词文件`,
    '',
    ...(bundle.audit.contactSheets.length
      ? bundle.audit.contactSheets.map((p) => `- 抽帧拼图: \`${p}\``)
      : ['- （当前运行尚无抽帧拼图）']),
    `- 提示词汇总文本: \`${bundle.promptSamplesPath}\``,
    `- 程序审计指标: ${bundle.audit.clipCount} clips / ${bundle.audit.totalDurationSec.toFixed(1)}s / ${bundle.audit.resolutions.join(', ') || '无'} / 画幅违规=${bundle.audit.aspectViolations.length} / 未译中文残留片段=${bundle.audit.promptMetrics.filter((p) => p.leftoverCjk > 0).length} / >4拍高密度片段=${bundle.audit.promptMetrics.filter((p) => p.fromToCount > 4).map((p) => `${p.file}(${p.fromToCount})`).join(', ') || '无'}`,
    '',
    `## 2. 号池讨论席位独立观点`,
    '',
  ];

  for (const c of bundle.memberCritiques) {
    lines.push(`### ${c.roleTitle} — \`${c.model}\` (${c.usedVision ? '视觉+遥测' : '纯文本协议'})`);
    if (!c.ok) {
      lines.push(`- **状态**: 调用失败（${c.error}）`, '');
      continue;
    }
    lines.push(
      `- **分项打分**: 锐度=${c.scores.visualSharpness} / 构图=${c.scores.verticalFraming} / 连戏=${c.scores.continuity} / 剧情=${c.scores.storyFidelity} / 协议=${c.scores.promptHygiene}`,
      `- **总评**: ${c.rawSummary}`,
      `- **亮点**: ${c.strengths.join('；') || '无'}`,
    );
    for (const d of c.defects) {
      lines.push(`  - **[${d.severity}] ${d.location}**: ${d.symptom} -> 根因: ${d.likelyRootCause} -> 建议: ${d.suggestedFix}`);
    }
    lines.push('');
  }

  lines.push(
    `## 3. 下一步决策流程（本账号额度）`,
    '',
    `1. **副决策者 (${bundle.governance.deputyDecisionMaker.model})** 审阅上方号池讨论与抽帧拼图，输出结构化 \`deputy_decision.json\`（指出共识与盲区）。`,
    `2. **主决策者 (${bundle.governance.primaryDecisionMaker.model})** 结合号池观点与副决策者意见做出最终裁定 \`chair_decision.json\`。`,
    `3. 运行 \`cli.mjs council-decide --run-dir <dir> --deputy-json <deputy.json> --chair-json <chair.json>\` 落盘最终会议纪要。`,
    '',
  );
  return lines.join('\n');
};

const prepareVisionContactImages = (contactSheets: readonly string[], outDir: string): string[] => {
  if (!contactSheets.length) return [];
  const ffmpeg = process.env.LIANHUA_FFMPEG_PATH || 'ffmpeg';
  const ffprobe = process.env.LIANHUA_FFPROBE_PATH || 'ffprobe';
  const tilesDir = path.join(outDir, 'vision_tiles');
  const out: string[] = [];
  for (const sheet of contactSheets) {
    if (!fs.existsSync(sheet)) continue;
    let height = 0;
    try {
      const probe = spawnSync(
        ffprobe,
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=height', '-of', 'csv=p=0', sheet],
        { encoding: 'utf8', windowsHide: true },
      );
      height = Number(probe.stdout?.trim() || 0);
    } catch {
      height = 0;
    }
    if (!height || height <= 3200) {
      out.push(sheet);
      continue;
    }
    fs.mkdirSync(tilesDir, { recursive: true });
    const base = path.basename(sheet, path.extname(sheet));
    const slices = Math.min(4, Math.ceil(height / 3200));
    const sliceH = Math.ceil(height / slices);
    let okAll = true;
    const generated: string[] = [];
    for (let i = 0; i < slices; i++) {
      const y = i * sliceH;
      const curH = Math.min(sliceH, height - y);
      if (curH <= 0) break;
      const dst = path.join(tilesDir, `${base}_p${i + 1}.jpg`);
      const res = spawnSync(
        ffmpeg,
        ['-hide_banner', '-loglevel', 'error', '-y', '-i', sheet, '-vf', `crop=iw:${curH}:0:${y},scale=768:-1`, '-q:v', '4', dst],
        { windowsHide: true },
      );
      if (res.status !== 0 || !fs.existsSync(dst)) {
        okAll = false;
        break;
      }
      generated.push(dst);
    }
    out.push(...(okAll && generated.length ? generated : [sheet]));
  }
  return out;
};

/** Phase 1: Convene ONLY the 3 API-pool discussants (gpt-6.2-sol, deepseek, glm) and prepare decision brief for account-quota chairs. */
export const gatherPoolDiscussants = async (input: {
  runDir: string;
  config: PipelineConfig;
  members?: readonly CouncilMemberSpec[];
  requestFn?: CouncilRequestFn;
}): Promise<{ bundle: DiscussantsBundle; bundlePath: string; briefPath: string }> => {
  const absRunDir = path.resolve(input.runDir);
  const audit = auditPipelineRun(absRunDir);
  const members = input.members || POOL_DISCUSSANT_MEMBERS;
  const reqFn = input.requestFn || createStrictPoolRequest(input.config.textPool.director);

  const showBible = readJsonIfExists<ShowBiblePlan>(path.join(absRunDir, '01_show_bible.json'));
  const epDirs = fs
    .readdirSync(absRunDir)
    .filter((f) => /^03_direction_ep\d+\.json$/.test(f))
    .sort()
    .map((f) => readJsonIfExists<EpisodeDirectionPlan>(path.join(absRunDir, f)))
    .filter((d): d is EpisodeDirectionPlan => Boolean(d));

  const reportMd = fs.existsSync(path.join(absRunDir, 'deliverables', 'final_delivery_report.md'))
    ? fs.readFileSync(path.join(absRunDir, 'deliverables', 'final_delivery_report.md'), 'utf8')
    : '';
  const promptDigest = buildPromptSampleDigest(absRunDir, 1100);

  const sharedContextPayload = JSON.stringify(
    {
      audit,
      showBible: showBible
        ? {
            showTitle: showBible.showTitle,
            directorStyleName: showBible.directorStyleName,
            visualStyle: showBible.visualStyle,
            globalVisualBible: showBible.globalVisualBible,
            wardrobeAndColorAnchors: showBible.wardrobeAndColorAnchors,
            globalCameraGrammar: showBible.globalCameraGrammar,
          }
        : undefined,
      directionSummary: epDirs.map((ep) => ({
        episodeNumber: ep.episodeNumber,
        segments: ep.segments.map((s) => ({
          idx: s.segmentIndex,
          sceneGroup: s.sceneCutGroupId,
          opening: s.isSceneOpening,
          chars: s.focusCharacterNames,
          costumes: s.characterCostumeStates,
          loc: s.focusLocationName,
          needsLocPlate: s.needsLocationPlate,
          camera: s.cameraTerms,
          lighting: s.lightingTerms,
        })),
      })),
      deliveryReportPreview: reportMd.slice(0, 2000),
    },
    null,
    2,
  );

  const councilDir = path.join(absRunDir, 'council');
  fs.mkdirSync(councilDir, { recursive: true });
  const visionImages = prepareVisionContactImages(audit.contactSheets, councilDir);

  const memberCritiques = await Promise.all(
    members.map(async (member): Promise<CouncilMemberCritique> => {
      assertPoolAllowedModel(member.model);
      const useImages = member.supportsVision && visionImages.length > 0;
      const system = [
        `你正在参加「莲华端到端 AI 短剧工作流 ResearchLoop 评审会」的号池讨论环节，你的席位是：${member.roleTitle}。`,
        '你的讨论意见将提交给副决策者（Gemini Neon）与主决策者（Claude 5.5 Opus High）审定。',
        `你的核心审查视角：${member.focus}`,
        '请基于真实提供的抽帧拼图（若有）与结构化遥测/提示词数据给出冷静、尖锐、有证据锚点的讨论意见，不空泛夸赞。',
        '严格返回 JSON 对象：',
        JSON.stringify({
          scores: { visualSharpness: 8, verticalFraming: 8, continuity: 8, storyFidelity: 8, promptHygiene: 8 },
          strengths: ['string'],
          defects: [
            {
              severity: 'P0 | P1 | P2',
              location: '例如 ep04_seg06 / 拼图第2行第3帧 / stage4_prompts.ts',
              symptom: '具体看到的缺陷或文本问题',
              likelyRootCause: '推测的管线或提示词根因',
              suggestedFix: '可直接落地的代码/提示词改进方案',
            },
          ],
          rawSummary: '150字以内的中文总评',
        }),
      ].join('\n');

      const userText = [
        useImages
          ? `随附 ${audit.contactSheets.length} 张按分段顺序排列的 9:16 抽帧拼图（每行对应 1 个 8s 片段的首/中/尾 3 帧）。请逐行核查后再输出 JSON 讨论意见。`
          : '当前席位为纯文本协议与导演逻辑审校（无图像输入），请深入分析以下提示词样本与调度元数据：',
        '',
        '<run_telemetry_and_direction>',
        sharedContextPayload,
        '</run_telemetry_and_direction>',
        '',
        member.supportsVision ? '' : `<h3_prompt_samples>\n${promptDigest.slice(0, 14000)}\n</h3_prompt_samples>`,
      ]
        .filter(Boolean)
        .join('\n');

      try {
        const raw = await reqFn({
          model: member.model,
          system,
          userText,
          imagePaths: useImages ? visionImages : [],
          jsonObject: true,
          maxTokens: member.maxTokens || 2800,
        });
        const parsed = parseModelJsonObject<Record<string, unknown>>(raw, []) || {};
        const sc = (parsed.scores || {}) as Record<string, unknown>;
        const defectsRaw = Array.isArray(parsed.defects) ? parsed.defects : [];
        return {
          memberId: member.id,
          roleTitle: member.roleTitle,
          model: member.model,
          quotaSource: 'api_pool',
          usedVision: useImages,
          ok: true,
          scores: {
            visualSharpness: clampScore(sc.visualSharpness),
            verticalFraming: clampScore(sc.verticalFraming),
            continuity: clampScore(sc.continuity),
            storyFidelity: clampScore(sc.storyFidelity),
            promptHygiene: clampScore(sc.promptHygiene),
          },
          strengths: Array.isArray(parsed.strengths) ? parsed.strengths.map(String) : [],
          defects: defectsRaw.map((d) => {
            const rec = (d || {}) as Record<string, unknown>;
            const sev = String(rec.severity || 'P1').toUpperCase();
            return {
              severity: sev === 'P0' || sev === 'P2' ? sev : 'P1',
              location: String(rec.location || 'unknown'),
              symptom: String(rec.symptom || ''),
              likelyRootCause: String(rec.likelyRootCause || ''),
              suggestedFix: String(rec.suggestedFix || ''),
            };
          }),
          rawSummary: String(parsed.rawSummary || raw.slice(0, 300)),
        };
      } catch (err) {
        return {
          memberId: member.id,
          roleTitle: member.roleTitle,
          model: member.model,
          quotaSource: 'api_pool',
          usedVision: useImages,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          scores: { visualSharpness: 0, verticalFraming: 0, continuity: 0, storyFidelity: 0, promptHygiene: 0 },
          strengths: [],
          defects: [],
          rawSummary: `号池讨论席位调用失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }),
  );

  const promptSamplesPath = path.join(councilDir, 'prompt_samples_digest.txt');
  fs.writeFileSync(promptSamplesPath, promptDigest, 'utf8');

  const bundle: DiscussantsBundle = {
    version: 2,
    createdAt: new Date().toISOString(),
    runId: audit.runId,
    governance: {
      poolDiscussants: members.map((m) => m.model),
      deputyDecisionMaker: ACCOUNT_QUOTA_CHAIRS.deputy,
      primaryDecisionMaker: ACCOUNT_QUOTA_CHAIRS.primary,
    },
    audit,
    sharedContextPayload,
    promptSamplesPath,
    memberCritiques,
  };

  const bundlePath = path.join(councilDir, 'discussants_bundle.json');
  const briefPath = path.join(councilDir, 'discussants_brief.md');
  fs.writeFileSync(bundlePath, JSON.stringify(bundle, null, 2), 'utf8');
  fs.writeFileSync(briefPath, formatDiscussantsBriefMarkdown(bundle), 'utf8');
  return { bundle, bundlePath, briefPath };
};

/** Phase 2: Combine pool discussants with Deputy (Gemini Neon) & Primary (Claude 5.5 Opus High) decisions into final minutes. */
export const finalizeCouncilWithChairs = (input: {
  runDir: string;
  bundle?: DiscussantsBundle;
  deputyReview: DeputyChairReview;
  primaryRuling: PrimaryChairRuling;
}): { minutes: CouncilMeetingMinutes; jsonPath: string; reportPath: string } => {
  const absRunDir = path.resolve(input.runDir);
  const councilDir = path.join(absRunDir, 'council');
  const bundle = input.bundle || readJsonIfExists<DiscussantsBundle>(path.join(councilDir, 'discussants_bundle.json'));
  if (!bundle) {
    throw new Error(`No discussants_bundle.json found in ${councilDir}. Run phase 1 (council) first.`);
  }
  if (input.deputyReview.quotaSource !== 'antigravity_account_quota') {
    throw new Error('Deputy decision maker (Gemini Neon) must declare quotaSource="antigravity_account_quota".');
  }
  if (input.primaryRuling.quotaSource !== 'antigravity_account_quota') {
    throw new Error('Primary decision maker (Claude 5.5 Opus High) must declare quotaSource="antigravity_account_quota".');
  }

  const minutes: CouncilMeetingMinutes = {
    version: 2,
    createdAt: new Date().toISOString(),
    runId: bundle.runId,
    governance: bundle.governance,
    audit: bundle.audit,
    memberCritiques: bundle.memberCritiques,
    deputyReview: input.deputyReview,
    synthesis: input.primaryRuling,
  };

  fs.mkdirSync(councilDir, { recursive: true });
  const jsonPath = path.join(councilDir, 'council_minutes.json');
  const reportPath = path.join(councilDir, 'council_meeting_report.md');
  fs.writeFileSync(jsonPath, JSON.stringify(minutes, null, 2), 'utf8');
  fs.writeFileSync(reportPath, formatCouncilMarkdown(minutes), 'utf8');
  return { minutes, jsonPath, reportPath };
};

/**
 * Full 2-tier Council orchestrator:
 * - Pool discussants (gpt-6.2-sol, deepseek-v4.1-flash, glm-5.3-flash) ALWAYS run on external API pool.
 * - Deputy (Gemini Neon) & Primary (Claude 5.5 Opus High) NEVER call the external API pool;
 *   they run via caller-supplied account-quota callbacks (e.g. Antigravity Swarm / account session).
 */
export const conveneMultiModelCouncil = async (input: {
  runDir: string;
  config: PipelineConfig;
  members?: readonly CouncilMemberSpec[];
  requestFn?: CouncilRequestFn;
  deputyDecisionFn: AccountQuotaChairFn<{ bundle: DiscussantsBundle }, DeputyChairReview>;
  primaryDecisionFn: AccountQuotaChairFn<{ bundle: DiscussantsBundle; deputyReview: DeputyChairReview }, PrimaryChairRuling>;
}): Promise<{ minutes: CouncilMeetingMinutes; jsonPath: string; reportPath: string }> => {
  const { bundle } = await gatherPoolDiscussants(input);
  const deputyReview = await input.deputyDecisionFn({ bundle });
  const primaryRuling = await input.primaryDecisionFn({ bundle, deputyReview });
  return finalizeCouncilWithChairs({
    runDir: input.runDir,
    bundle,
    deputyReview,
    primaryRuling,
  });
};

export const formatCouncilMarkdown = (m: CouncilMeetingMinutes): string => {
  const s = m.synthesis.overallScores;
  const lines: string[] = [
    `# 多模型专家评审会议纪要（ResearchLoop · 分层决策版）`,
    '',
    `- **Run ID**: \`${m.runId}\``,
    `- **作品**: ${m.audit.showTitle}（${m.audit.directorStyle} / ${m.audit.visualStyle}）`,
    `- **成片规模**: ${m.audit.episodeCount} 集 / ${m.audit.clipCount} 段 / ${m.audit.totalDurationSec.toFixed(1)}s（${m.audit.resolutions.join(', ') || '未生成视频'}）`,
    `- **主决策者（本账号额度）**: \`${m.synthesis.model}\``,
    `- **副决策者（本账号额度）**: \`${m.deputyReview.model}\``,
    `- **号池讨论席（webaiproxy 号池）**: ${m.governance.poolDiscussants.map((x) => `\`${x}\``).join(', ')}`,
    `- **成文时间**: ${m.createdAt}`,
    '',
    `## 1. 主决策者综合评分（10 分制）`,
    '',
    `| 画面锐度 | 9:16 竖屏构图 | 跨段连戏 | 剧本还原度 | H3 提示词洁净度 | **均分** |`,
    `| :---: | :---: | :---: | :---: | :---: | :---: |`,
    `| ${s.visualSharpness} | ${s.verticalFraming} | ${s.continuity} | ${s.storyFidelity} | ${s.promptHygiene} | **${s.average}** |`,
    '',
    `> ${m.synthesis.executiveSummary}`,
    '',
    `## 2. 自动化程序审计指标`,
    '',
    `- **9:16 图像画幅违规**: ${m.audit.aspectViolations.length} 项${m.audit.aspectViolations.length ? ` (${m.audit.aspectViolations.map((v) => `${v.name}:${v.width}x${v.height}`).join(', ')})` : ''}`,
    `- **H3 英文提示词总数**: ${m.audit.promptCount} 份`,
    `- **未译中文残留片段**: ${m.audit.promptMetrics.filter((p) => p.leftoverCjk > 0).length} 份`,
    `- **JSON 外壳泄漏片段**: ${m.audit.promptMetrics.filter((p) => p.rawJsonLeak).length} 份`,
    `- **含负面诱导词片段**: ${m.audit.promptMetrics.filter((p) => p.negativeHits.length > 0).length} 份`,
    `- **高密度微事件片段（>4 拍/8s）**: ${m.audit.promptMetrics.filter((p) => p.fromToCount > 4).map((p) => `${p.file}(${p.fromToCount})`).join(', ') || '无'}`,
    '',
    `## 3. 号池讨论席位独立意见（webaiproxy 号池）`,
    '',
  ];

  for (const c of m.memberCritiques) {
    lines.push(`### ${c.roleTitle} — \`${c.model}\` (${c.usedVision ? '多模态视觉+数据' : '纯文本协议'})`);
    if (!c.ok) {
      lines.push(`- **状态**: 调用失败（${c.error}）`, '');
      continue;
    }
    lines.push(
      `- **分项打分**: 锐度=${c.scores.visualSharpness} / 构图=${c.scores.verticalFraming} / 连戏=${c.scores.continuity} / 剧情=${c.scores.storyFidelity} / 协议=${c.scores.promptHygiene}`,
      `- **总评**: ${c.rawSummary}`,
      `- **亮点**: ${c.strengths.join('；') || '无'}`,
    );
    for (const d of c.defects) {
      lines.push(`  - **[${d.severity}] ${d.location}**: ${d.symptom} -> 根因: ${d.likelyRootCause} -> 建议: ${d.suggestedFix}`);
    }
    lines.push('');
  }

  lines.push(
    `## 4. 副决策者复核意见 — \`${m.deputyReview.model}\` (${m.deputyReview.quotaSource})`,
    '',
    `- **独立打分**: 锐度=${m.deputyReview.scores.visualSharpness} / 构图=${m.deputyReview.scores.verticalFraming} / 连戏=${m.deputyReview.scores.continuity} / 剧情=${m.deputyReview.scores.storyFidelity} / 协议=${m.deputyReview.scores.promptHygiene}`,
    `- **总评**: ${m.deputyReview.summary}`,
    `- **关键观察**: ${m.deputyReview.keyObservations.join('；') || '无'}`,
    `- **赞同号池处**: ${m.deputyReview.agreementsWithPool.join('；') || '无'}`,
    `- **质疑/补充号池盲区**: ${m.deputyReview.challengesToPool.join('；') || '无'}`,
    '',
    ...m.deputyReview.recommendedPriorities.map(
      (p) => `- **[${p.severity}] ${p.title}** (\`${p.targetStageOrFile}\`): ${p.recommendation}`,
    ),
    '',
    `## 5. 主决策者最终裁定 — \`${m.synthesis.model}\` (${m.synthesis.quotaSource})`,
    '',
  );

  for (const f of m.synthesis.consensusFindings) {
    lines.push(
      `### [${f.severity}] ${f.title}`,
      `- **支持席位**: ${f.agreedBy.join(', ')}`,
      `- **目标模块/文件**: \`${f.targetStageOrFile}\``,
      `- **实证依据**: ${f.evidence}`,
      `- **落地改动**: ${f.concreteChange}`,
      '',
    );
  }
  if (m.synthesis.deputyAlignmentNotes.length) {
    lines.push(`### 主/副决策者协同结论`, ...m.synthesis.deputyAlignmentNotes.map((x) => `- ${x}`), '');
  }
  if (m.synthesis.disagreementsOrNuances.length) {
    lines.push(`### 席位分歧与保留意见`, ...m.synthesis.disagreementsOrNuances.map((x) => `- ${x}`), '');
  }
  if (m.synthesis.nextLoopActions.length) {
    lines.push(`### 下一轮自动化优化排期`, ...m.synthesis.nextLoopActions.map((x, i) => `${i + 1}. ${x}`), '');
  }
  return lines.join('\n');
};

/** Prepare cross-run brief + optional pool discussants digest without calling pool as Chair. */
export const prepareCrossRunMetaBrief = (input: {
  runDirs: string[];
  outDir: string;
}): { briefJsonPath: string; briefMdPath: string; runCount: number } => {
  const runs = input.runDirs
    .map((dir) => readJsonIfExists<CouncilMeetingMinutes>(path.join(path.resolve(dir), 'council', 'council_minutes.json')))
    .filter((m): m is CouncilMeetingMinutes => Boolean(m));
  if (!runs.length) {
    throw new Error('No finalized council_minutes.json found in the provided run directories.');
  }

  const compactRuns = runs.map((r) => ({
    runId: r.runId,
    showTitle: r.audit.showTitle,
    genreStyle: `${r.audit.directorStyle} / ${r.audit.visualStyle}`,
    scores: r.synthesis.overallScores,
    deputySummary: r.deputyReview.summary,
    consensusFindings: r.synthesis.consensusFindings,
    nextLoopActions: r.synthesis.nextLoopActions,
    auditSummary: {
      clips: r.audit.clipCount,
      aspectViolations: r.audit.aspectViolations.length,
      leftoverCjkFiles: r.audit.promptMetrics.filter((p) => p.leftoverCjk > 0).length,
      highDensityFiles: r.audit.promptMetrics.filter((p) => p.fromToCount > 4).map((p) => `${p.file}(${p.fromToCount})`),
    },
  }));

  fs.mkdirSync(path.resolve(input.outDir), { recursive: true });
  const briefJsonPath = path.resolve(input.outDir, 'meta_council_brief.json');
  const briefMdPath = path.resolve(input.outDir, 'meta_council_brief.md');
  fs.writeFileSync(briefJsonPath, JSON.stringify({ evaluatedRuns: compactRuns }, null, 2), 'utf8');
  const mdLines = [
    '# 跨题材 ResearchLoop 元评审简报（待 Gemini Neon 副决策 + Claude 5.5 Opus High 主决策）',
    '',
    ...compactRuns.map(
      (r) =>
        `## ${r.showTitle} (\`${r.runId}\`)\n- **风格**: ${r.genreStyle}\n- **均分**: ${r.scores.average}\n- **副决策摘要**: ${r.deputySummary}\n- **共识问题数**: ${r.consensusFindings.length}`,
    ),
    '',
  ];
  fs.writeFileSync(briefMdPath, mdLines.join('\n'), 'utf8');
  return { briefJsonPath, briefMdPath, runCount: runs.length };
};

/** Finalize Cross-Run Meta-Council report with account-quota Deputy & Primary Chairs. */
export const conveneCrossRunMetaCouncil = async (input: {
  runDirs: string[];
  outMarkdownPath: string;
  primaryMetaFn: AccountQuotaChairFn<{ evaluatedRunsJson: string }, string>;
}): Promise<string> => {
  const absOut = path.resolve(input.outMarkdownPath);
  const { briefJsonPath } = prepareCrossRunMetaBrief({ runDirs: input.runDirs, outDir: path.dirname(absOut) });
  const evaluatedRunsJson = fs.readFileSync(briefJsonPath, 'utf8');
  const md = await input.primaryMetaFn({ evaluatedRunsJson });
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, md, 'utf8');
  return absOut;
};
