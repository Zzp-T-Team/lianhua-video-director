# 无头 8 智能体端到端短剧制片引擎架构说明 (v5.5.3)

## 1. 全链路闭环状态机 (Stage 0 → Stage 7 + Surgical Retake)

- **Stage 0 (`stage0_ingest.ts`)**：支持 `--inherit-from` 经 SHA-256 校验继承前序批次的角色脸卡/换装卡、声纹样本、常驻空镜以及动态 `03_world_state_handoff.json`；小说/粗纲由 `scriptAdapterAgent.ts` 自动改编为含黄金 3 秒钩子、`△` 动作与精炼台词的分场剧本。
- **Stage 1 (`stage1_analyze.ts`)**：多集**并行**执行 LLM 剧情提取，随后按集序做跨集实体消解与集体别名净化，锁定全局 `ShowBible`。
- **Stage 2 (`stage2_assets.ts`)**：角色主身份卡先行 + 图生图锁脸并行衍生多套 `costumeStates`；`voice_sound_director` 并行合成或导入专属声纹；场景空镜与核心道具卡全并发生成。
- **Stage 3 (`stage3_segment.ts`)**：多集**并行**执行带语速时长下限保护（Speech-First Floor）的语义拆段；微导演结合跨集 `WorldState` 顺序传递动态服装账本、绑定 `focusPropNames`、计算动态 H3 时长（`5.17s–8.0s`）、精剪出点 `editorialTrimOutSec`、J-Cut 预叠音 `audioPreLapSec` 与 `cameraSetupKey`，并落盘 `03_world_state_handoff.json`。
- **Stage 4 (`stage4_prompts.ts`)**：按 `sceneCutGroupId` **跨场景组并发**编撰 H3 提示词（同场内顺序传递 `sequenceHandoff`），锁定 `<Subject N> ⊆ 已绑定参考图`、剥离动态词、`≤3` 拍微时间窗合并与全正向句式净化。
- **Stage 5 (`stage5_keyframes.ts`)**：Wave 1 并行合成场次建立首帧；Wave 2 维护 `Camera Setup Registry`，同场 `A → B → A` 往返正反打自动复用同一角色的前序同机位首帧作为 `continuityAssetId`。
- **Stage 6 (`stage6_videos.ts`)**：免 ComfyUI 多后端并发生成视频；同时支持 6 字段 `ref2va` 与 3 字段 `keyframe` (`i2va`) 的 `<Audio 1..3>` 说话人声纹锚定；同场景支持末帧或 AI 视觉选尾帧接力。
- **Stage 7 (`stage7_assemble.ts`)**：执行非串联段精剪裁切与 J-Cut 微叠音、按 `dramaticFunction` 拼接分幕情绪 BGM 与重音 Stingers 并做对白侧链闪避、可选 `--post-dub-tts` 精确时间窗配音叠加、`-16 LUFS` 无损视频流响度均衡，导出智能断行 `.srt` / `.ass`（含片头剧名集数角标）与烧录成片。
- **Closed-Loop Surgical Retake (`retakePlanner.ts` + `cli.ts retake`)**：消费 `council_minutes.json` / `discussants_bundle.json` / 确定性遥测审计，对缺陷分镜生成有上限的定向处方（强制升级 `keyframe` 首帧像素锁、旋转 `seedOffset`、追加构图与节拍修正），级联重跑受影响分镜并重新合成成片。
