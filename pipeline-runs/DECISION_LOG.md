# ResearchLoop Decision Log (莲华工作台端到端 AI 导演工作流)

## Round 0: V3 多题材基线诊断 (`dragon-king-v2` / `ceo_ep1` / `immortal_ep1`)
- **观察到的问题**：
  1. 画面像横屏 `16:9` 硬裁剪：角色脸被左右画框切半、前景过肩大块衣背占半屏。
  2. 内容缺失严重：`ceo_ep1` 原剧本 `118s` / `immortal_ep1` 原剧本 `141s`，被默认 `targetTotalDurationSec: 64` 强制压缩到 `72s`（9 段）。
  3. 上游偶发漏人/合人：`gpt-6.1-sol` 在 Stage 1 会误用 `老两口` 等共指别名把 `周秀兰` 与 `陆建国` 合并或吞掉 `糯糯`。
  4. 提示词节拍过载与负向残留：`ep01_seg05` 曾出现 `10` 个 `From...to` 微时间窗、`9,877` 字符、双生非语言人声与 `no blood on` 等否定残留。
- **对照实证 Pilot（`GPU 0`，单段 `ceo_ep1 seg06_first`）**：
  - 将 Stage 5 `gpt-image-2` 原生 `9:16` 首帧接入 **8 步 `i2va`**（`turbo_8step_v1.0.safetensors`）与干净 3 段式 `integrated_multimodal_description`，产出的 [test_i2va_seed42.mp4](file:///C:/Users/XC/.gemini/antigravity/brain/106d29f6-8dbb-41d6-baf4-05660807c411/scratch/test_i2va_seed42.mp4) 第 0 帧 100% 锁定竖屏构图、主角全程居于画面中心、口型同步清晰且音轨正常（`mean_volume: -14.7 dB`）。

## Round 1: V5 Pilot 改进计划（`ceo_ep1_v4`）
- **核心改动**：
  1. Stage 1 增加 `extractExplicitScriptCastNames` 与 `dedupeCrossCharacterAliases`，彻底杜绝 `周秀兰`/`糯糯` 被吞并或漏抽。
  2. Stage 3 优先遵循剧本 `annotatedDurationSec`（`118s` → `15` 段 `120s`），禁止 `64s` 默认上限腰斩剧情。
  3. 导演编排启用 `preferredTaskMode: 'auto'`：开场、切机位、正反打一律使用 `generateFirstFrame: true + taskMode: 'keyframe' + shotMode: 'exact', shotCount: 1`（一镜到底，8 步 `i2va` 像素级锁定第 0 帧）；同机位连续动作才串联 `chainFromPreviousTail: true`。
  4. Stage 4 强制仅保留焦点人物与在场发话人、压缩 `<0.5s` 零碎微拍、清理画框边缘半身截断描摹，Stage 6 对干净 3 段式 `i2va` 提示词跳过冗余 `Ref2VA` 过肩样板注入。
- **评议机制**：完成后拉取 V5 成片与抽帧联系表，交由三路号池评议席（`gpt-6.2-sol`、`deepseek-v4.1-flash`、`glm-5.3-flash`）与双轨主/副决策者（`Gemini Neon` / `Claude 5.5 Opus High`）同 `ceo_ep1` V3 基线做定量对比。
- **Round 1 实跑结果（`ceo_ep1_v4`）**：
  - 集群自研 **自适应分组卸载入口** [inference_minimax_h3_adaptive.py](file:///d:/莲华工作台/scripts/cluster/inference_minimax_h3_adaptive.py) 解决多租户拼卡下 `Qwen3-VL` (`63G`) `32GB` OOM 问题：当卡余显存 `< 88 GiB` 时自动启用 `diffusers` `leaf_level` (`text_encoder`) + `block_level` (`active_transformer`) 分组卸载，峰值显存压至 `~27.4 GiB`，在 GPU 4/5 跑通全集 14 段，零 OOM 交付 [episode_01.mp4](file:///d:/莲华工作台/pipeline-runs/ceo_ep1_v4/deliverables/episode_01.mp4)（`112.00s` / `672×1216` / `h264+aac 48kHz` / `mean_volume -15.0 dB`）与 [qa_contact_sheet_ep01.jpg](file:///d:/莲华工作台/pipeline-runs/ceo_ep1_v4/deliverables/qa_contact_sheet_ep01.jpg)。
  - **两级议会正式裁定**（见 [council_meeting_report.md](file:///d:/莲华工作台/pipeline-runs/ceo_ep1_v4/council/council_meeting_report.md)）：均分 **6.4/10**（`visualSharpness=7.5`, `verticalFraming=6.6`, `continuity=6.1`, `storyFidelity=6.6`, `promptHygiene=5.3`）。V3 横屏硬裁边与 64s 半集截断已全面消除，10 段 `i2va` 构图居中稳定；但残余 4 段 `ref2va`（`seg02/08/12/13`）出现左缘切边、脱靶父母、空街悬空 UI 框及 `seg13` 双镜硬切+错把`（画外·待确认）`台词归给 `糯糯`。同时号池 `gpt-6.2-sol` 与 `glm-5.3-flash` 出现超时/断连，已由副决策者 `Gemini Neon` 与主决策者 `Claude 5.5 Opus (High)` 在本账号额度下补齐视觉盲区并驳回违背 `AGENTS.md` 的运行时拦截建议。

## Round 2: 基于 Round 1 议会裁定的根因修复与复验（`ceo_ep1_v5` 完成，均分 `7.1 / 10`）
- **已落地的根因改进**：
  1. `pipeline/director/segmentMicroDirector.ts`：所有分段（含 `ref2va` 与 `keyframe`）强制 `shotMode: 'exact', shotCount: 1`，杜绝 8s 段内时空双镜硬切；含道具/屏幕交互、>=2 人或时空切换的续接段自动升级为 `keyframe`（8 步 `i2va` 首帧像素锁），`generateFirstFrame` 同步强制开启。
  2. `pipeline/stages/stage3_segment.ts` & `pipeline/stages/stage4_prompts.ts`：强约束「闪回→回到现在」及换场必须切断独立成段；排除 `（画外·待确认）` 通话台词误拉 `糯糯` 等非视觉到场角色卡；收紧全段 2–3 拍微节拍预算与正面化改写（清除 `does not override`/`do not carry over`/`倾斜机位`）。
  3. `pipeline/stages/stage5_keyframes.ts`：修复 `collectKeyframeReferences` 在 `i2va` 模式下丢弃角色卡与场景底图的 Bug，并扩展首帧安全正向替换以消除 `seg09` 安全拦截。
  4. `pipeline/stages/stage6_videos.ts` & `pipeline/stages/stage7_assemble.ts`：在集群组装前清理 `videoPictureReferenceEdits` 遗留断句（`Character  establishes` / `.  applies`）及 `do not add another body` 等负向诱发词；Stage 7 对尾帧串联段按 `inSec = 1/24` 裁去第 0 帧重复画面。
  5. `pipeline/research/multiModelCouncil.ts`：修复 `collectKnownCharacterNames` 读取 `state.project.characters`、对 `>3200px` 超高拼图切分为 `<=4` 张 `768px` `vision_tiles` 送给 `gpt-6.2-sol`，修复视觉席全面复原读图能力。
- **Round 2 实跑结果（`ceo_ep1_v5`）**：
  - 全集 **15/15 段全量 8 步 `i2va`** 在 `nus-h200` `GPU 0` 与 `GPU 1` 自适应卸载下零失误出片：成片 `episode_01.mp4` 实测 `120.00s`、`672×1216`、`24fps`、`h264+aac 48kHz stereo`、`73,159,156 B`、`volumedetect` `mean_volume: -15.2 dB` / `max_volume: 0.0 dB`（SHA256 `2ff3be04087ed4f6845603041d03ad85c99e3e7b3e19c144b7c77cef0a305dd5`）；联系表 [qa_contact_sheet_ep01.jpg](file:///d:/莲华工作台/pipeline-runs/ceo_ep1_v5/deliverables/qa_contact_sheet_ep01.jpg) 与交付报告 [final_delivery_report.md](file:///d:/莲华工作台/pipeline-runs/ceo_ep1_v5/deliverables/final_delivery_report.md) 已拉回本地校验通过。
  - **两级议会正式裁定**（[council_meeting_report.md](file:///d:/莲华工作台/pipeline-runs/ceo_ep1_v5/council/council_meeting_report.md)）：均分由 **`6.4 → 7.1 / 10`**（`visualSharpness=8.0`, `verticalFraming=7.7`, `continuity=6.3`, `storyFidelity=7.3`, `promptHygiene=6.2`）。号池视觉席 `gpt-6.2-sol` 成功审阅全部 15 行 45 帧；Round 1 四处 `ref2va` 裁边/脱靶/空街 UI/双镜错派已全面消除。

## Round 3: 基于 Round 2 议会裁定的继续根因修复（已合入源码待下一轮出片复测）
- **[P0] 消除 Stage 5 脱敏替代词引发的雕花砖、脸部脏点与 `seg15` 起势降腕**（`pipeline/stages/stage5_keyframes.ts`）：将“方形陶土工艺块”改为素面无雕花红褐色粘土砖描述，停止向未受伤肤面注入 `weathered dust mark` 脏点。
- **[P0] 统一 `糯糯` 单眼纱布贴锚点与清理 `seg02` 离屏人物描述**（`pipeline/stages/stage2_assets.ts`、`pipeline/stages/stage4_prompts.ts`）：锁定「仅右眼佩戴白色无菌医用单眼纱布贴（左眼露在外面）」，改写 `Two ophthalmic gauze patches / blindfolded` 冲突措辞；删除所有 `remain off-screen` 离屏人物描摹与背身不可见伤妆，补充 `6岁儿童相对成人身高比` 约束与纯音口语无字幕约束。
- **[P2] 校准多模型审计口径与资产报告清点**（`pipeline/research/multiModelCouncil.ts`、`pipeline/stages/stage7_assemble.ts`）：`fromToCount` 改为仅统计行首顶层时间窗；为 `glm-5.3-flash` 增加空响应重试与 `reasoning_content` 兜底；Stage 7 资产清点覆盖所有带图片 MIME/frame 角色的资产。
- **1080p 原生 9:16 1K 画质升级（已合入并打包）**：
  - `pipeline/adapters/image2Adapter.ts`：取消 `9:16` 下的 `4:5` 分支，全量单幅资产与首帧统一 `1024×1824`。
  - `pipeline/director/segmentMicroDirector.ts`：`preferredTaskMode: 'keyframe'` 强制全段走 `keyframe`，同场景尾帧串联封顶 2 代（`tailChainStreak < 2`）。
  - `scripts/cluster/inference_minimax_h3_adaptive.py`：开启 `pipe.vae.enable_tiling()` + `enable_slicing()` 防止 `1.0MP` 197 帧解码 OOM。
  - `scripts/cluster/upscale_video_1080p.py` + `pipeline/adapters/clusterH3Adapter.ts` + `pipeline/types.ts` + `pipeline/config.ts`：支持 `minimax_h3_fl2v_turbo_8step_v1.0_768p_bf16.safetensors`（`1.0MP` `768×1376`，`baseVideoShift=6`）并在 Stage 6 单段入库前自动调用纯 PyTorch `realesr-general-x4v3`（`denoiseStrength=0.3`）超分到 `1080×1920`，保证尾帧串联与 Stage 7 全链路原生 1K 竖屏输出。
