# 莲华端到端 AI 短剧总制片引擎 (Headless Multi-Agent Edition · v5.5.3)

纯无头（Headless）多智能体端到端 AI 短剧导演与制片引擎。输入任意剧本（`.txt` / `.md` / `.json`）或小说正文，由总制片 DAG 状态机自动编排 **8 大专职智能体**，免 ComfyUI 直出五官/服装/道具/嗓音/机位全链路一致、快切节奏紧凑、带分幕情绪配乐与竖屏商业字幕包装、响度达 `-16 LUFS` 投放标准的短剧成片，并支持**审片议会驱动的闭环单镜精确补拍（Surgical Retake）**。

## v5.5.3 核心新增与闭环能力

1. **总制片闭环精确补拍 (`retakePlanner.ts` + `npm run retake`)**：自动读取多模型评审纪要（`council_minutes.json` / `discussants_bundle.json`）与确定性遥测审计（无声片段、画幅违规、中文/JSON 泄漏、节拍过载），按优先级开具单集封顶 3 段的补拍处方（自动升级 `keyframe` 首帧像素锁、旋转随机种子 `+107*round`、注入居中构图与减拍约束），零盲目重抽循环完成定向重制与重拼成片。
2. **全模式（3 字段 `i2va` + 6 字段 `ref2va`）角色声纹锚定与可选后置 TTS 精配**：打通 3 字段 `integrated_multimodal_description` 的 `<Audio 1..3>` 说话人音色绑定，并新增 `--post-dub-tts` 按 H3 精确发声窗口叠加多角色独立 TTS 干声轨，彻底消除跨镜头变声。
3. **动态短剧镜头网格 + 精剪出点 (`editorialTrimOutSec`) + J-Cut 声音叠化**：按台词与动作密度自动在 H3 原生网格（`5.17s` / `5.88s` / `6.58s` / `7.29s` / `8.0s`）动态选档，非尾帧串联段在戏剧高潮点利落切出，并在同场快切交界自动施加 J-Cut 声音微叠化消除停顿感。
4. **核心道具参考图绑定 + 同场 `A → B → A` 正反打机位记忆库 (`Camera Setup Registry`)**：Stage 2 生成的核心道具卡自动接入 Stage 5/6 参考图槽；同场对话来回切正反打时自动匹配角色前序同机位首帧作为 `continuityAssetId`，锁死机位高度与背景透视。
5. **分幕情绪 BGM / 重音音效 + 商业竖屏双行字幕 (`.ass`) 与剧名集数角标**：支持 `--bgm-dir` 按 `hook` / `development` / `climax` / `cliffhanger` / `flashback` 自动分段铺设情绪配乐与 `--stingers` 悬念低频重音；自动生成每行 `≤13` 字智能断句居中 `.ass` 商业竖屏字幕及片头安全区淡入淡出剧名集数角标。
6. **全阶段场景级并行加速 + 跨集动态世界状态交接 (`WorldState`)**：Stage 1 多集并行提取、Stage 3 多集并行语义拆段、Stage 4 按 `sceneCutGroupId` 场景组并发撰写 H3 提示词；每集结束自动导出 `episode_exit_world_state.json`，跨集或 `--inherit-from` 续拍无缝承接结尾服装、所在地点与持有道具。

## 快速开始

```bash
npm install
npm test

export WEBAIPROXY_API_KEY="your-llm-image-tts-key"
export MINIMAX_API_KEY="your-minimax-h3-key"

# 1) 一键从剧本或小说端到端生成商业短剧成片（含声纹锁定、分幕配乐、重音卡点与竖屏商业字幕+剧名角标烧录）
npm run run --   --script ./pipeline-runs/sample-short-drama.md   --video-mode minimax_api   --enable-tts   --bgm-dir ./my_mood_bgms   --stingers   --burn-subtitles   --run-dir ./pipeline-runs/ep01_02

# 2) 运行多模型评审会 + 总制片闭环精确补拍（自动识别 P0/P1 缺陷分镜，升级像素锁并重拼成片）
npm run council -- --run-dir ./pipeline-runs/ep01_02
npm run retake -- --run-dir ./pipeline-runs/ep01_02 --max-per-episode 3

# 3) 跨批次续拍第 3-4 集（自动继承 ShowBible、锁脸换装卡、声纹以及第 2 集结尾动态 WorldState）
npm run run --   --script ./ep03_04.md   --inherit-from ./pipeline-runs/ep01_02   --video-mode minimax_api   --enable-tts   --burn-subtitles   --run-dir ./pipeline-runs/ep03_04
```
