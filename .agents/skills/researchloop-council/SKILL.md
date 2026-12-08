---
name: researchloop-council
description: >-
  Orchestrate the two-tier ResearchLoop Multi-Model Critic Council in Antigravity
  using /swarm: external API pool discussants (gpt-6.2-sol, deepseek-v4.1-flash,
  glm-5.3-flash) via cli.mjs, plus Antigravity account-quota Deputy Decision Maker
  (Gemini Neon) and Primary Decision Maker (Claude 5.5 Opus High). Activate when
  running /swarm for video workflow review, ResearchLoop evaluation, or council-decide.
---

# ResearchLoop 分层多模型评审会（/swarm 操作规程）

## 1. 额度与权限硬性边界（不可违背）

1. **号池讨论席（严格走 `webaiproxy.top` 号池，仅限以下 3 席）**：
   - `gpt-6.2-sol`（视觉摄影、9:16 构图、跨段连戏、解剖物理缺陷）
   - `deepseek-v4.1-flash`（MiniMax H3 六字段协议、8s 微事件拍数、正向句式、声画口型）
   - `glm-5.3-flash`（短剧节奏、钩子强度、类型化分镜、场景光影连续性）
2. **本账号额度决策席（严格走 Antigravity `/swarm` 本账号额度，严禁调用号池）**：
   - **主决策者（Coordinator）**：`Claude 5.5 Opus (High)` — 当前对话主控席位。
   - **副决策者（Worker: `deputy_neon`）**：`Gemini Neon` — 通过 `swarm` 原生工具按本账号模型名拉起。
3. **代码层防护**：[multiModelCouncil.ts](file:///d:/莲华工作台/pipeline/research/multiModelCouncil.ts) 中的 `assertPoolAllowedModel` 会拒绝任何 `claude` / `opus` / `sonnet` / `haiku` / `gemini` / `neon` 进入外部号池请求函数。

## 2. 在 `/swarm` 会话中的标准执行步骤

当用户发起 `/swarm` 并指定要评审的 `<runDir>`（例如 `pipeline-runs/dragon-king-v2`）时：

### Step A：加载面板并查询本账号可用模型
1. 加载内置 `swarm_pane` 技能，用 `swarm({ action: "title", title: "莲华 ResearchLoop 评审会" })` 命名。
2. 调用 `swarm({ action: "models", all: true })`，从返回列表中精确识别 **Gemini Neon** 对应的模型名（匹配 `neon`）。

### Step B：确认号池讨论已落盘
1. 若 `<runDir>/council/discussants_bundle.json` 与 `discussants_brief.md` 尚未生成（或需刷新），由主协调者执行：
   ```powershell
   node ./pipeline/dist/cli.mjs council --run-dir <runDir> --config <configPath>
   ```
2. 主协调者先审阅 `<runDir>/council/discussants_brief.md` 与 `deliverables/qa_contact_sheet_ep*.jpg`。

### Step C：拉起副决策者 `deputy_neon`（Gemini Neon · 本账号额度）
调用 `swarm({ action: "add", name: "deputy_neon", model: "<exact-neon-model-id>", workspace: "inherit", brief: "..." })`。
`brief` 必须包含：
- 目标运行目录 `<runDir>`
- 必读文件列表：
  - `<runDir>/council/discussants_brief.md`
  - `<runDir>/deliverables/qa_contact_sheet_ep*.jpg`（使用 `read_file` 亲自看图核查）
  - `<runDir>/council/prompt_samples_digest.txt`（抽查高密度/高 CJK 残留段落）
- **核心指令**：独立给出 `scores`、指出号池 3 位评委达成的真共识、驳斥其中不符合 [AGENTS.md](file:///d:/莲华工作台/AGENTS.md) 约束的建议（**严禁**新增运行时模型校验、内容审核拦截或盲目重试循环），并补充号池遗漏的视觉/剧情盲区。
- **输出文件**：将符合 `DeputyChairReview` 格式（`quotaSource` 固定为 `"antigravity_account_quota"`，`model` 为 `"Gemini Neon"`）的 JSON 写入 `<runDir>/council/deputy_decision.json`，完成后 `@coordinator` 汇报。

### Step D：主决策者 `Claude 5.5 Opus (High)` 最终裁定与落盘
1. 收到 `@deputy_neon` 汇报后，主决策者读取 `<runDir>/council/deputy_decision.json`，结合三席号池观点与自身对拼图/代码的判断做出最终裁定。
2. 过滤掉所有违背 [AGENTS.md](file:///d:/莲华工作台/AGENTS.md) 的伪修复（例如加运行时审核/重试），将根因精确映射至 `src/` 与 `pipeline/` 具体模块，写入 `<runDir>/council/chair_decision.json`（`quotaSource` 固定为 `"antigravity_account_quota"`，`model` 为 `"Claude 5.5 Opus (High)"`）。
3. 执行合并命令生成最终正式纪要：
   ```powershell
   node ./pipeline/dist/cli.mjs council-decide `
     --run-dir <runDir> `
     --deputy-json <runDir>/council/deputy_decision.json `
     --chair-json <runDir>/council/chair_decision.json
   ```
4. 验证生成的 `<runDir>/council/council_minutes.json` 与 `<runDir>/council/council_meeting_report.md`。

## 3. JSON 数据结构契约

### `deputy_decision.json` (`DeputyChairReview`)
```json
{
  "model": "Gemini Neon",
  "quotaSource": "antigravity_account_quota",
  "scores": {
    "visualSharpness": 7.5,
    "verticalFraming": 7.0,
    "continuity": 6.0,
    "storyFidelity": 7.0,
    "promptHygiene": 5.5
  },
  "keyObservations": ["..."],
  "recommendedPriorities": [
    {
      "severity": "P0",
      "title": "...",
      "targetStageOrFile": "src/... or pipeline/...",
      "recommendation": "..."
    }
  ],
  "agreementsWithPool": ["..."],
  "challengesToPool": ["..."],
  "summary": "200字以内副决策者总评"
}
```

### `chair_decision.json` (`PrimaryChairRuling`)
```json
{
  "model": "Claude 5.5 Opus (High)",
  "quotaSource": "antigravity_account_quota",
  "overallScores": {
    "visualSharpness": 7.5,
    "verticalFraming": 7.0,
    "continuity": 6.0,
    "storyFidelity": 7.0,
    "promptHygiene": 5.5,
    "average": 6.6
  },
  "executiveSummary": "200字以内主决策者最终裁定总结",
  "consensusFindings": [
    {
      "severity": "P0",
      "title": "...",
      "agreedBy": ["gpt-6.2-sol", "deepseek-v4.1-flash", "Gemini Neon"],
      "evidence": "...",
      "targetStageOrFile": "pipeline/stages/stage4_prompts.ts",
      "concreteChange": "根因修复方案（不新增运行时校验/审核/重试）"
    }
  ],
  "deputyAlignmentNotes": ["..."],
  "disagreementsOrNuances": ["..."],
  "nextLoopActions": ["..."]
}
```
