import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../runtime/nodeVideoDesktop';
import type {
  AgentRoleId,
  AgentTaskItem,
  AgentTaskStatus,
  PipelineConfig,
  ProducerTaskBoard,
  StageName,
} from '../types';

/**
 * Normalize user-specified segment selectors (e.g. "ep01_seg03", "1:3", "E1-S3", "seg_id")
 * into canonical episode:index or segmentId matchers for selective invalidation.
 */
export const matchesSegmentSelector = (
  selectors: readonly string[] | undefined,
  target: { episodeNumber: number; segmentIndex: number; segmentId?: string },
): boolean => {
  if (!selectors || selectors.length === 0) return false;
  const epPad = `ep${String(target.episodeNumber).padStart(2, '0')}_seg${String(target.segmentIndex).padStart(2, '0')}`;
  const epShort = `ep${target.episodeNumber}_seg${target.segmentIndex}`;
  const colonKey = `${target.episodeNumber}:${target.segmentIndex}`;
  const esKey = `e${target.episodeNumber}-s${target.segmentIndex}`;
  for (const raw of selectors) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    if (
      token === epPad
      || token === epShort
      || token === colonKey
      || token === esKey
      || (target.segmentId && token === target.segmentId.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Multi-Agent Producer DAG Task Board Manager:
 * Explicitly decomposes short-drama production into dependency-tracked tasks, assigns each task
 * to a specialized AI agent role, persists real-time execution status to `task_board.json`,
 * and renders a human-readable multi-agent execution ledger Markdown report.
 */
export class ProducerTaskBoardManager {
  readonly filePath: string;
  private board: ProducerTaskBoard;

  constructor(config: PipelineConfig) {
    this.filePath = path.join(path.resolve(config.runDir), 'task_board.json');
    const agents: ProducerTaskBoard['agents'] = [
      {
        id: 'producer_orchestrator',
        title: '总制片调度智能体 (Producer Orchestrator)',
        backingModel: 'Deterministic DAG State Machine',
        responsibility: '全局任务拆解、依赖拓扑校验、跨场景并发派单、断点续跑与定向单镜重制调度',
      },
      {
        id: 'showrunner_writer',
        title: '短剧总编审与总导演智能体 (Showrunner & Script Adapter)',
        backingModel: config.textPool.director.model,
        responsibility: '小说/粗纲转标准竖屏短剧剧本（黄金3秒钩子+对白动作化）、跨集实体消解与全局视觉圣经 ShowBible 制定',
      },
      {
        id: 'casting_art_director',
        title: '选角造型与美术资产智能体 (Casting & Art Director)',
        backingModel: `${config.textPool.director.model} + ${config.imagePool.model}`,
        responsibility: '预置选角导入、基准脸先行 + 图生图锁脸多套换装卡 (costumeStates)、竖屏净空场景底板并行生成',
      },
      {
        id: 'voice_sound_director',
        title: '声纹选角与配音锚定智能体 (Voice Casting & Sound Director)',
        backingModel: config.ttsPool?.enabled ? `TTS (${config.ttsPool.model}) + H3 Audio Ref` : 'Precast Voice + H3 Audio Ref',
        responsibility: '为开口角色分配不冲突专属音色、导入/合成定妆干声样本并绑定 MiniMax H3 <Audio 1..3> 锁死跨镜嗓音',
      },
      {
        id: 'micro_director',
        title: '分镜拆段与舞台轴线微导演智能体 (Segmentation & Micro-Director)',
        backingModel: `${config.textPool.worker.model} + ${config.textPool.director.model}`,
        responsibility: '8秒物理承载语义拆段、时空闪回切分、同场服装连续性账本、180度正反打视线锚定与 i2va/ref2va 模式路由',
      },
      {
        id: 'h3_prompt_writer',
        title: 'MiniMax H3 视听提示词编剧智能体 (H3 Multimodal Prompt Writer)',
        backingModel: config.textPool.worker.model,
        responsibility: '官方 H3 三字段/六字段正向提示词编撰、静态 core_dna 锁定、对白声源 (S1/S2) 绑定与 ≤3 拍时间窗收敛',
      },
      {
        id: 'cinematographer',
        title: '关键帧与动态摄影执行智能体 (Keyframe & Video Cinematographer)',
        backingModel: `${config.imagePool.model} + MiniMax-H3 (${config.clusterH3.mode})`,
        responsibility: '开场/切机位原生 9:16 首帧像素合成、跨场景并发视频生成、同场景真实尾帧（或 AI 视觉选帧）接力',
      },
      {
        id: 'post_editor',
        title: '后期精剪混音与字幕合成智能体 (FFmpeg Post-Production Editor)',
        backingModel: 'FFmpeg Workbench + Deterministic Subtitle Aligner',
        responsibility: '尾帧接缝 1 帧去重精剪、BGM 对白优先侧链闪避混音、帧级对齐 .srt 字幕生成、竖屏安全区字幕烧录与质检拼图',
      },
    ];

    if (fs.existsSync(this.filePath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as ProducerTaskBoard;
        this.board = {
          ...existing,
          runId: config.runId,
          agents,
          updatedAt: new Date().toISOString(),
        };
      } catch {
        this.board = {
          version: 1,
          runId: config.runId,
          updatedAt: new Date().toISOString(),
          agents,
          tasks: [],
        };
      }
    } else {
      this.board = {
        version: 1,
        runId: config.runId,
        updatedAt: new Date().toISOString(),
        agents,
        tasks: [],
      };
    }
    this.save();
  }

  get snapshot(): ProducerTaskBoard {
    return this.board;
  }

  save(): void {
    this.board.updatedAt = new Date().toISOString();
    atomicWriteFileSync(this.filePath, JSON.stringify(this.board, null, 2));
  }

  upsertTask(input: {
    taskId: string;
    stage: StageName;
    assignedAgent: AgentRoleId;
    title: string;
    dependsOn?: string[];
    episodeNumber?: number;
    segmentId?: string;
    segmentIndex?: number;
    sceneCutGroupId?: string;
  }): AgentTaskItem {
    const existing = this.board.tasks.find((t) => t.taskId === input.taskId);
    if (existing) {
      existing.title = input.title;
      existing.assignedAgent = input.assignedAgent;
      if (input.dependsOn) existing.dependsOn = [...new Set(input.dependsOn)];
      if (input.episodeNumber !== undefined) existing.episodeNumber = input.episodeNumber;
      if (input.segmentId !== undefined) existing.segmentId = input.segmentId;
      if (input.segmentIndex !== undefined) existing.segmentIndex = input.segmentIndex;
      if (input.sceneCutGroupId !== undefined) existing.sceneCutGroupId = input.sceneCutGroupId;
      this.save();
      return existing;
    }
    const created: AgentTaskItem = {
      taskId: input.taskId,
      stage: input.stage,
      assignedAgent: input.assignedAgent,
      title: input.title,
      dependsOn: input.dependsOn ? [...new Set(input.dependsOn)] : [],
      status: 'pending',
      episodeNumber: input.episodeNumber,
      segmentId: input.segmentId,
      segmentIndex: input.segmentIndex,
      sceneCutGroupId: input.sceneCutGroupId,
    };
    this.board.tasks.push(created);
    this.save();
    return created;
  }

  markStatus(
    taskId: string,
    status: AgentTaskStatus,
    extra: { outputSummary?: string; artifacts?: string[]; error?: string; durationMs?: number } = {},
  ): void {
    const task = this.board.tasks.find((t) => t.taskId === taskId);
    if (!task) return;
    const now = new Date().toISOString();
    task.status = status;
    if (status === 'running') {
      task.startedAt = now;
      task.error = undefined;
    } else if (status === 'completed' || status === 'failed' || status === 'skipped') {
      task.completedAt = now;
      if (extra.durationMs !== undefined) {
        task.durationMs = extra.durationMs;
      } else if (task.startedAt) {
        task.durationMs = Math.max(0, Date.now() - Date.parse(task.startedAt));
      }
    }
    if (extra.outputSummary !== undefined) task.outputSummary = extra.outputSummary;
    if (extra.artifacts !== undefined) task.artifacts = extra.artifacts;
    if (extra.error !== undefined) task.error = extra.error;
    this.save();
  }

  async runTask<T>(
    spec: {
      taskId: string;
      stage: StageName;
      assignedAgent: AgentRoleId;
      title: string;
      dependsOn?: string[];
      episodeNumber?: number;
      segmentId?: string;
      segmentIndex?: number;
      sceneCutGroupId?: string;
    },
    fn: () => Promise<{ result: T; summary?: string; artifacts?: string[] }>,
  ): Promise<T> {
    this.upsertTask(spec);
    const started = Date.now();
    this.markStatus(spec.taskId, 'running');
    try {
      const { result, summary, artifacts } = await fn();
      this.markStatus(spec.taskId, 'completed', {
        durationMs: Date.now() - started,
        outputSummary: summary,
        artifacts,
      });
      return result;
    } catch (err) {
      this.markStatus(spec.taskId, 'failed', {
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  renderMarkdownSummary(): string {
    const byAgent = new Map<AgentRoleId, { total: number; completed: number; failed: number; totalMs: number }>();
    for (const ag of this.board.agents) {
      byAgent.set(ag.id, { total: 0, completed: 0, failed: 0, totalMs: 0 });
    }
    for (const t of this.board.tasks) {
      const stat = byAgent.get(t.assignedAgent) || { total: 0, completed: 0, failed: 0, totalMs: 0 };
      stat.total += 1;
      if (t.status === 'completed' || t.status === 'skipped') stat.completed += 1;
      if (t.status === 'failed') stat.failed += 1;
      stat.totalMs += t.durationMs || 0;
      byAgent.set(t.assignedAgent, stat);
    }

    const lines: string[] = [
      `# AI 总制片多智能体任务分配与执行台账 (Producer DAG Task Board)`,
      ``,
      `- **Run ID**: \`${this.board.runId}\``,
      `- **更新时间**: ${this.board.updatedAt}`,
      `- **总子任务数**: ${this.board.tasks.length}（已完成: ${this.board.tasks.filter((t) => t.status === 'completed' || t.status === 'skipped').length}，失败: ${this.board.tasks.filter((t) => t.status === 'failed').length}）`,
      ``,
      `## 1. 专职智能体分工与负载汇总`,
      ``,
      `| 智能体角色 | 驱动模型 / 引擎 | 分配任务数 | 完成数 | 失败数 | 累计耗时 (s) |`,
      `| :--- | :--- | :---: | :---: | :---: | :---: |`,
      ...this.board.agents.map((ag) => {
        const st = byAgent.get(ag.id)!;
        return `| **${ag.title}** | \`${ag.backingModel}\` | ${st.total} | ${st.completed} | ${st.failed} | ${(st.totalMs / 1000).toFixed(1)} |`;
      }),
      ``,
      `## 2. DAG 子任务拓扑与完成明细`,
      ``,
      `| 任务 ID | 阶段 | 负责智能体 | 状态 | 前置依赖 | 耗时 (s) | 交付摘要 |`,
      `| :--- | :---: | :---: | :---: | :--- | :---: | :--- |`,
      ...this.board.tasks.map((t) => {
        const deps = t.dependsOn.length > 0 ? t.dependsOn.slice(0, 3).join(', ') + (t.dependsOn.length > 3 ? '…' : '') : '-';
        const dur = t.durationMs !== undefined ? (t.durationMs / 1000).toFixed(1) : '-';
        const note = (t.error ? `ERROR: ${t.error}` : t.outputSummary || '-').replace(/\|/gu, '/').slice(0, 90);
        return `| \`${t.taskId}\` | ${t.stage} | \`${t.assignedAgent}\` | **${t.status}** | \`${deps}\` | ${dur} | ${note} |`;
      }),
      ``,
    ];
    return lines.join('\n');
  }
}
