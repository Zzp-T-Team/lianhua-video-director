import type { TextPoolRouter } from '../adapters/textPoolRouter';
import { estimateEpisodeDurationFromText } from '../adapters/scriptSource';
import type { EpisodeScript } from '../types';

/**
 * Deterministically inspect whether raw input text is already a structured shooting script
 * (with action triangles △/▲, explicit speaker dialogue lines, or scene headers)
 * versus raw novel prose / rough story outline.
 */
export const isFormattedShortDramaScript = (rawText: string): boolean => {
  const text = rawText.trim();
  if (!text) return false;
  const hasActionTriangles = /(?:^|\n)\s*[△▲][^\n]+/u.test(text);
  const hasSceneHeader = /(?:^|\n)\s*(?:\*\*)?第\s*\d+\s*场/u.test(text);
  const dialogueCount = [...text.matchAll(/(?:^|\n)\s*(?:\*\*[^*\n]{1,20}\*\*|[^\s:：△▲#*-]{1,8}(?:[（(][^)）\n]{1,14}[)）])?)\s*[:：]\s*[^\n]+/gu)].length;
  const hasCastList = /(?:^|\n)\s*(?:出场人物|主要人物|登场人物)[:：]/u.test(text);
  return (hasActionTriangles && dialogueCount >= 1) || (hasSceneHeader && dialogueCount >= 2) || (hasCastList && dialogueCount >= 2);
};

/**
 * Adapt raw novel prose or a rough story outline into a production-ready vertical 9:16
 * short-drama shooting script with 3-second opening conflict hook, explicit cast list,
 * filmable physical action lines (△), crisp dialogue, and cliffhanger ending.
 */
export const adaptProseToShortDramaScript = async (input: {
  router: TextPoolRouter;
  episode: EpisodeScript;
  segmentDurationSec: number;
  targetDurationSec?: number;
  mockMode?: boolean;
}): Promise<EpisodeScript> => {
  const { router, episode, segmentDurationSec, targetDurationSec, mockMode } = input;
  const desiredDuration =
    targetDurationSec
    || episode.annotatedDurationSec
    || estimateEpisodeDurationFromText(episode.rawText, segmentDurationSec);

  if (mockMode) {
    const adaptedText = [
      `### 第${episode.episodeNumber}集 ${episode.episodeTitle.replace(/^第\d+集\s*/u, '')}`,
      `出场人物：主角`,
      `**第1场｜00:00—00:${String(Math.min(59, desiredDuration)).padStart(2, '0')}**`,
      `△${episode.rawText.replace(/\s+/gu, ' ').slice(0, 160)}`,
      `**主角（冷静）**：这一切从现在开始做个了断。`,
    ].join('\n');
    return {
      ...episode,
      rawText: adaptedText,
      annotatedDurationSec: desiredDuration,
      adaptedFromProse: true,
    };
  }

  const systemPrompt = [
    '你是顶级爆款竖屏短剧总编剧（Showrunner），擅长把小说原文、故事梗概或粗略文本改编为可直接进组拍摄并由 MiniMax H3 端到端生成视频的标准分场正式剧本。',
    '核心改编硬规则：',
    `1. 本集目标总时长约 ${desiredDuration} 秒（按每段 ${segmentDurationSec} 秒镜头节奏设计，全集约 ${Math.max(2, Math.round(desiredDuration / segmentDurationSec))} 个核心戏剧节拍）。`,
    '2. 剧本开头必须列出明确具名角色表：`出场人物：角色A、角色B、...`（绝不使用“老两口/众人”合并具名角色；所有开口说话或有正脸特写的角色必须有清晰独立名字）。',
    '3. 按物理地点或时间切换划分场次，格式严格为：`**第1场｜00:00—00:32**`，下一行写 `时间：... 场景：...（内/外）`。',
    '4. 黄金前 3 秒钩子：第 1 场前 3 秒必须用高张力、可直观拍摄的视觉动作或正面冲突台词开场，禁止空泛心理描写。',
    '5. 视觉化动作行（以 `△` 开头）：所有小说心理活动必须转化为外显的肢体动作、眼神变化、手持道具动作（每个动作拍简洁清晰，可在 8 秒单镜内完成）。',
    '6. 对白行格式严格为：`**角色名（情绪或表演状态）**：精炼口语台词`（单句台词干脆有力，不超过 22 个字，严禁长篇大论说教）。',
    '7. 集尾最后 4 秒必须留出情绪反转、身份揭晓或冲突悬念卡点（Cliffhanger）。',
    '8. 忠于原文核心人物关系、剧情事件与时代背景，不凭空捏造无关支线。',
    '只输出严格合法的 JSON 对象：{"episodeTitle": "string", "annotatedDurationSec": number, "formattedScript": "markdown string"}。',
  ].join('\n');

  const userPayload = {
    bookTitle: episode.bookTitle,
    episodeNumber: episode.episodeNumber,
    episodeTitle: episode.episodeTitle,
    targetDurationSec: desiredDuration,
    segmentDurationSec,
    rawInputProseOrOutline: episode.rawText,
  };

  const parsed = await router.requestJson<{
    episodeTitle?: string;
    annotatedDurationSec?: number;
    formattedScript: string;
  }>(
    'director',
    'stage0_ingest',
    `adaptProseToScript:ep${episode.episodeNumber}`,
    systemPrompt,
    JSON.stringify(userPayload, null, 2),
    ['formattedScript'],
  );

  const formatted = String(parsed.formattedScript || '').trim() || episode.rawText;
  const dur =
    typeof parsed.annotatedDurationSec === 'number' && parsed.annotatedDurationSec >= segmentDurationSec
      ? Math.round(parsed.annotatedDurationSec / segmentDurationSec) * segmentDurationSec
      : estimateEpisodeDurationFromText(formatted, segmentDurationSec);

  return {
    ...episode,
    episodeTitle: (typeof parsed.episodeTitle === 'string' && parsed.episodeTitle.trim()) || episode.episodeTitle,
    rawText: formatted,
    annotatedDurationSec: dur,
    adaptedFromProse: true,
  };
};
