# 莲华 ResearchLoop `/swarm` 协同操作指南

本指南用于配合工作区技能 [SKILL.md](file:///d:/莲华工作台/.agents/skills/researchloop-council/SKILL.md) 启动 Antigravity 原生 `/swarm` 多模型协同。

## 架构与额度边界

| 层级 | 角色 | 模型 | 额度来源 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **主决策者** | Swarm Coordinator | `Claude 5.5 Opus (High)` | **当前账号额度** | 主持全局、审阅号池与副决策意见、输出最终裁定并落地代码修复 |
| **副决策者** | Swarm Worker (`deputy_neon`) | `Gemini Neon` | **当前账号额度** | 看图（`qa_contact_sheet_ep*.jpg`）与审提示词、补盲纠偏、输出 `deputy_decision.json` |
| **讨论席 1** | 视觉摄影与竖屏构图评议 | `gpt-6.2-sol` | **webaiproxy 号池** | `cli.mjs council` 自动调用，含多模态抽帧拼图 |
| **讨论席 2** | MiniMax H3 协议与密度评议 | `deepseek-v4.1-flash` | **webaiproxy 号池** | `cli.mjs council` 自动调用，`maxTokens: 10240` |
| **讨论席 3** | 短剧节奏与类型化导演评议 | `glm-5.3-flash` | **webaiproxy 号池** | `cli.mjs council` 自动调用，`maxTokens: 10240` |

> 硬隔离机制：[multiModelCouncil.ts](file:///d:/莲华工作台/pipeline/research/multiModelCouncil.ts) 中的 `assertPoolAllowedModel` 会在代码层阻止 `claude` / `opus` / `gemini` / `neon` 任何变体访问号池 API。

## 已预置的待评 / 待跑题材矩阵

- **奇幻古堡基线（已完成全片与第 1 轮号池讨论）**：`pipeline-runs/dragon-king-v2`（[discussants_brief.md](file:///d:/莲华工作台/pipeline-runs/dragon-king-v2/council/discussants_brief.md)）
- **现代都市商战（已提取第 1 集 + 配置就绪）**：`pipeline-runs/ceo_ep1.config.json`（《总裁归来：从天桥开始》）
- **仙侠雪夜（已提取第 1 集 + 配置就绪）**：`pipeline-runs/immortal_ep1.config.json`（《万古流芳》）
- **古装宅斗（已提取第 1 集 + 配置就绪）**：`pipeline-runs/period_ep1.config.json`（《冲喜福妻改写克妻命》）

## 一键启动话术（将对话切到 `Claude 5.5 Opus High` 后直接发送）

```text
/swarm 请按 researchloop-council 技能执行分层评审会：
1. 在 swarm 中查询可用模型并拉起名为 deputy_neon、模型为 Gemini Neon 的副决策者，你自身（Claude 5.5 Opus High）担任主决策者；
2. 先完成 pipeline-runs/dragon-king-v2 的副决策者复核与主决策者最终裁定（写入 deputy_decision.json / chair_decision.json 并运行 cli.mjs council-decide）；
3. 接着用 ceo_ep1.config.json 与 immortal_ep1.config.json 生成新视频（本地 Stage 0-5 + nus-h200 GPU Stage 6-7），每跑完一部就召集“号池三席 + Gemini Neon 副决策 + Claude 5.5 Opus High 主决策”开会分析，最终产出跨题材改善并落地到源码。
```

## 决策 JSON 校验模板

- 副决策模板：[deputy_decision.template.json](file:///d:/莲华工作台/pipeline/research/schemas/deputy_decision.template.json)
- 主决策模板：[chair_decision.template.json](file:///d:/莲华工作台/pipeline/research/schemas/chair_decision.template.json)
