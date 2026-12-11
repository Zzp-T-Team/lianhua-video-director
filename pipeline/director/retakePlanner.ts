import fs from 'node:fs';
import path from 'node:path';
import {
  auditPipelineRun,
  type CouncilMeetingMinutes,
  type DiscussantsBundle,
} from '../research/multiModelCouncil';
import type {
  EpisodeDirectionPlan,
  RunManifest,
  SegmentRetakeOverride,
} from '../types';

export interface SurgicalRetakePlan {
  version: 1;
  createdAt: string;
  runId: string;
  round: number;
  sourceEvidence: Array<'council_minutes' | 'discussants_bundle' | 'telemetry_audit'>;
  selectedSegmentKeys: string[];
  overrides: Record<string, SegmentRetakeOverride>;
  skippedCandidates: Array<{ segmentKey: string; severity: string; reason: string }>;
}

const canonicalSegKey = (ep: number, segIdx: number): string =>
  `ep${String(ep).padStart(2, '0')}_seg${String(segIdx).padStart(2, '0')}`;

/**
 * Parse natural or structured defect location strings (e.g. "ep01_seg03", "E1-S3",
 * "第1集第3段", "seg02", "拼图第4行") into exact (episodeNumber, segmentIndex) targets.
 */
export const parseDefectSegmentTargets = (
  locationText: string,
  knownEpisodes: readonly number[],
): Array<{ episodeNumber: number; segmentIndex: number }> => {
  const text = locationText.trim();
  if (!text) return [];
  const defaultEp = knownEpisodes[0] || 1;
  const results: Array<{ episodeNumber: number; segmentIndex: number }> = [];
  const pushUnique = (ep: number, seg: number) => {
    if (ep > 0 && seg > 0 && !results.some((r) => r.episodeNumber === ep && r.segmentIndex === seg)) {
      results.push({ episodeNumber: ep, segmentIndex: seg });
    }
  };

  for (const m of text.matchAll(/\bep0*(\d+)[_-]?seg0*(\d+)\b/giu)) {
    pushUnique(Number(m[1]), Number(m[2]));
  }
  for (const m of text.matchAll(/\be0*(\d+)\s*[-:_]\s*s(?:eg)?0*(\d+)\b/giu)) {
    pushUnique(Number(m[1]), Number(m[2]));
  }
  for (const m of text.matchAll(/第\s*0*(\d+)\s*集[^\n\d]{0,8}第\s*0*(\d+)\s*[段镜]/gu)) {
    pushUnique(Number(m[1]), Number(m[2]));
  }
  if (!results.length) {
    for (const m of text.matchAll(/\bseg(?:ment)?\s*0*(\d+)\b/giu)) {
      pushUnique(defaultEp, Number(m[1]));
    }
    for (const m of text.matchAll(/(?:拼图)?第\s*0*(\d+)\s*[行段]/gu)) {
      pushUnique(defaultEp, Number(m[1]));
    }
  }
  return results;
};

const severityRank = (sev: 'P0' | 'P1' | 'P2'): number => (sev === 'P0' ? 3 : sev === 'P1' ? 2 : 1);

/**
 * Build a bounded, deterministic surgical retake plan from Council minutes / discussants / telemetry audit.
 * Never enters unbounded retry loops: caps retakes per episode (default 3) and upgrades unstable Ref2VA
 * clips to 9:16 First-Frame Pixel-Lock (`keyframe` i2va) with deterministic seed rotation.
 */
export const buildSurgicalRetakePlan = (input: {
  runDir: string;
  manifest: RunManifest;
  maxPerEpisode?: number;
  includeP2?: boolean;
  requireAudio?: boolean;
}): SurgicalRetakePlan => {
  const { runDir, manifest, maxPerEpisode = 3, includeP2 = false, requireAudio = true } = input;
  const absRunDir = path.resolve(runDir);
  const round = (manifest.retakeRound || 0) + 1;
  const knownEpisodes = manifest.episodes.map((e) => e.episodeNumber);
  const validSegments = new Map<string, { episodeNumber: number; segmentIndex: number; segmentId: string }>();

  for (const [epStr, dirPlan] of Object.entries(manifest.directionPlans || {})) {
    const epNum = Number(epStr);
    for (const seg of dirPlan.segments) {
      validSegments.set(canonicalSegKey(epNum, seg.segmentIndex), {
        episodeNumber: epNum,
        segmentIndex: seg.segmentIndex,
        segmentId: seg.segmentId,
      });
    }
  }

  const candidateMap = new Map<
    string,
    {
      episodeNumber: number;
      segmentIndex: number;
      segmentId?: string;
      severity: 'P0' | 'P1' | 'P2';
      reasons: Set<string>;
      needsPixelLock: boolean;
      needsBeatCondense: boolean;
    }
  >();

  const recordDefect = (
    ep: number,
    segIdx: number,
    severity: 'P0' | 'P1' | 'P2',
    reason: string,
    hints: { pixelLock?: boolean; beatCondense?: boolean } = {},
  ) => {
    const key = canonicalSegKey(ep, segIdx);
    const known = validSegments.get(key);
    if (!known && validSegments.size > 0) return;
    const prev = candidateMap.get(key) || {
      episodeNumber: ep,
      segmentIndex: segIdx,
      segmentId: known?.segmentId,
      severity,
      reasons: new Set<string>(),
      needsPixelLock: false,
      needsBeatCondense: false,
    };
    if (severityRank(severity) > severityRank(prev.severity)) {
      prev.severity = severity;
    }
    prev.reasons.add(reason.trim());
    if (hints.pixelLock) prev.needsPixelLock = true;
    if (hints.beatCondense) prev.needsBeatCondense = true;
    candidateMap.set(key, prev);
  };

  const sourceEvidence: SurgicalRetakePlan['sourceEvidence'] = [];

  // 1. Read finalized Council minutes if present
  const minutesPath = path.join(absRunDir, 'council', 'council_minutes.json');
  if (fs.existsSync(minutesPath)) {
    try {
      const minutes = JSON.parse(fs.readFileSync(minutesPath, 'utf8')) as CouncilMeetingMinutes;
      sourceEvidence.push('council_minutes');
      for (const f of minutes.synthesis?.consensusFindings || []) {
        const targets = parseDefectSegmentTargets(`${f.title} ${f.evidence} ${f.targetStageOrFile}`, knownEpisodes);
        for (const t of targets) {
          recordDefect(t.episodeNumber, t.segmentIndex, f.severity, `[议会裁定] ${f.title}`, {
            pixelLock: /切边|裁切|脱靶|幻觉|重影|分身|双镜|构图|drift|crop|hallucin/iu.test(`${f.title} ${f.evidence}`),
            beatCondense: /节拍|过载|密度|快进|from.*to|beat/iu.test(`${f.title} ${f.evidence}`),
          });
        }
      }
      for (const p of minutes.deputyReview?.recommendedPriorities || []) {
        const targets = parseDefectSegmentTargets(`${p.title} ${p.recommendation}`, knownEpisodes);
        for (const t of targets) {
          recordDefect(t.episodeNumber, t.segmentIndex, p.severity, `[副决策复核] ${p.title}`, {
            pixelLock: true,
          });
        }
      }
    } catch {
      // ignore corrupted council file
    }
  }

  // 2. Read pool discussants bundle if finalized minutes absent or supplementary
  const bundlePath = path.join(absRunDir, 'council', 'discussants_bundle.json');
  if (fs.existsSync(bundlePath)) {
    try {
      const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8')) as DiscussantsBundle;
      sourceEvidence.push('discussants_bundle');
      for (const critique of bundle.memberCritiques || []) {
        if (!critique.ok) continue;
        for (const d of critique.defects || []) {
          const targets = parseDefectSegmentTargets(d.location, knownEpisodes);
          for (const t of targets) {
            recordDefect(t.episodeNumber, t.segmentIndex, d.severity, `[${critique.model}] ${d.symptom}`, {
              pixelLock: /切边|裁切|脱靶|幻觉|重影|构图|崩|穿模|crop|drift/iu.test(d.symptom),
              beatCondense: /节拍|过载|from.*to|密度/iu.test(d.symptom),
            });
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // 3. Deterministic telemetry & prompt hygiene audit (0 LLM calls)
  const audit = auditPipelineRun(absRunDir);
  sourceEvidence.push('telemetry_audit');
  for (const pm of audit.promptMetrics) {
    const targets = parseDefectSegmentTargets(pm.file, knownEpisodes);
    if (!targets.length) continue;
    const { episodeNumber, segmentIndex } = targets[0];
    if (pm.rawJsonLeak) {
      recordDefect(episodeNumber, segmentIndex, 'P0', 'H3 提示词残留 JSON 外壳泄漏');
    }
    if (pm.leftoverCjk > 4) {
      recordDefect(episodeNumber, segmentIndex, 'P1', `英文 H3 提示词残留未译中文 (${pm.leftoverCjk} 字)`);
    }
    if (pm.negativeHits.length > 0) {
      recordDefect(episodeNumber, segmentIndex, 'P1', `H3 提示词含反向诱导词 (${pm.negativeHits.slice(0, 2).join(', ')})`);
    }
    if (pm.fromToCount > 4) {
      recordDefect(episodeNumber, segmentIndex, 'P1', `8s 单镜微时间窗过载 (${pm.fromToCount} 拍)`, { beatCondense: true });
    }
  }

  for (const clip of manifest.clips || []) {
    if (requireAudio && !clip.hasAudio) {
      recordDefect(clip.episodeNumber, clip.segmentIndex, 'P0', '生成视频缺失音轨 (hasAudio=false)');
    }
    if (audit.aspectRatio === '9:16' && clip.width > clip.height) {
      recordDefect(clip.episodeNumber, clip.segmentIndex, 'P0', `竖屏项目误产出横屏视频 (${clip.width}x${clip.height})`, {
        pixelLock: true,
      });
    }
  }

  // Filter & cap per episode
  const eligible = [...candidateMap.entries()]
    .filter(([, c]) => includeP2 || c.severity === 'P0' || c.severity === 'P1')
    .sort((a, b) => {
      const rankDiff = severityRank(b[1].severity) - severityRank(a[1].severity);
      if (rankDiff !== 0) return rankDiff;
      return b[1].reasons.size - a[1].reasons.size;
    });

  const perEpCount = new Map<number, number>();
  const overrides: Record<string, SegmentRetakeOverride> = {};
  const selectedSegmentKeys: string[] = [];
  const skippedCandidates: SurgicalRetakePlan['skippedCandidates'] = [];

  for (const [segKey, cand] of eligible) {
    const count = perEpCount.get(cand.episodeNumber) || 0;
    if (count >= maxPerEpisode) {
      skippedCandidates.push({
        segmentKey: segKey,
        severity: cand.severity,
        reason: `超出单集单轮补拍上限 (${maxPerEpisode} 段)`,
      });
      continue;
    }
    perEpCount.set(cand.episodeNumber, count + 1);
    selectedSegmentKeys.push(segKey);

    const remedies = [
      '补拍增强：人物面部与双眼稳居 9:16 中央 70% 上半部安全区，保持清晰单一主体焦点与自然稳定站姿',
      cand.needsBeatCondense ? '全段浓缩为 2 个从容连贯的 From...to 动作时间窗' : '',
    ].filter(Boolean);

    overrides[segKey] = {
      segmentKey: segKey,
      episodeNumber: cand.episodeNumber,
      segmentIndex: cand.segmentIndex,
      segmentId: cand.segmentId,
      round,
      severity: cand.severity,
      reasons: [...cand.reasons],
      forceKeyframePixelLock: cand.needsPixelLock || cand.severity === 'P0',
      seedOffset: 107 * round,
      extraRequirementAppend: remedies.join('；'),
    };
  }

  selectedSegmentKeys.sort();
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    runId: manifest.runId,
    round,
    sourceEvidence,
    selectedSegmentKeys,
    overrides,
    skippedCandidates,
  };
};

/**
 * Apply surgical retake overrides directly into `manifest.directionPlans` so Stage 4, Stage 5, and Stage 6
 * execute with upgraded `keyframe` (i2va) pixel-lock framing and repaired positive director constraints.
 */
export const applySurgicalRetakePlanToDirection = (
  directionPlans: Record<number, EpisodeDirectionPlan>,
  retakePlan: SurgicalRetakePlan,
): void => {
  for (const ov of Object.values(retakePlan.overrides)) {
    const epPlan = directionPlans[ov.episodeNumber];
    if (!epPlan) continue;
    const spec = epPlan.segments.find(
      (s) => s.segmentIndex === ov.segmentIndex || (ov.segmentId && s.segmentId === ov.segmentId),
    );
    if (!spec) continue;
    if (ov.forceKeyframePixelLock) {
      spec.taskMode = 'keyframe';
      spec.generateFirstFrame = true;
      spec.chainFromPreviousTail = false;
      spec.shotMode = 'exact';
      spec.shotCount = 1;
    }
    if (ov.extraRequirementAppend && !spec.extraRequirement.includes(ov.extraRequirementAppend)) {
      spec.extraRequirement = `${spec.extraRequirement} ${ov.extraRequirementAppend}`.trim();
    }
  }
};
