# 外部高星端到端 AI 导演台调研与莲华 V4 调度借鉴对照表

> 定位原则：以**莲华工作台现有架构**（Node/TS 编排 + `6.2-sol`/`6.1-sol` + `gpt-image-2` + 本地 `MiniMax H3 Ref2VA`）为主干，只吸收能直接根治三题材实测（奇幻 `dragon-king-v2` / 都市 `ceo_ep1` / 仙侠 `immortal_ep1`）P0/P1 问题的调度与状态管理设计；**不引入**重型运维栈（MySQL/Temporal/ComfyUI 替换），也**不违反** [AGENTS.md](file:///d:/莲华工作台/AGENTS.md)（不加运行时 VLM 盲目重试/内容审核拦截循环）。

## 1. 精选高星持续维护代表项目（来自实时检索）

| 仓库 | 检索规模 / 活跃度 | 核心定位 | 最值得莲华借鉴的调度机制 | 明确舍弃的部分 |
| :--- | :--- | :--- | :--- | :--- |
| **`waooAI/waoowaoo`** | `10k–12k+` Stars | 工业级 AI 短剧/影视智能体工作台 | **`character_bible.core_dna` 只读常量锚点** + 面板级 `acting direction` 与舞台空间坐标锁定，禁止后续 LLM 动态改写人物五官/服饰句 | Temporal + MySQL + MinIO + Caddy 重容器栈 |
| **`ArcReel/ArcReel`** | `~7.1k` Stars | Agent 驱动小说/剧本→分镜→成片与剪映草稿 | 跨镜资产锁定（人物卡/风格/道具解耦绑定）+ 全链路 Token/出图/生成成本台账 | 剪映/NLE 生态适配（我们已有 FFmpeg Stage 7 + 抽帧 QA） |
| **`HKUDS/ViMax`** | `~3.5k–5.6k+` Stars | 全流程多智能体导演框架（Idea/Script/Novel2Video） | **`camera_tree.json` 父子场景→微镜头树**（子镜头继承父场景光影/道具/相对坐标，记录镜头切换树）+ 确定性 `ReferenceImageSelector` | 多候选关键帧并行出图 + 运行时 VLM 打分重roll 循环（违反 `AGENTS.md`） |
| **`HITsz-TMG/VideoClaw`**（原 `FilmAgent`） | `~1.9k+` Stars | 多智能体电影调度与舞台走位框架 | **Actor Blocking（演员舞台调度）与 Cinematographer 轴线/景别约束解耦**：先定站位与主焦点角色，再定摄影机机位 | 3D 虚拟引擎渲染路径 |
| **`alibaba/lumenx`** | 阿里开源 | AI 短漫剧一站式生产平台 | 深度实体提取（主配角持续底卡 vs 临时群演隔离）+ 场景底板与可移动道具解耦 | 云端 DashScope / ComfyUI 专属绑定 |
| **`Agions/kineo`** | 开源多智能体 | Hub-and-Spoke 共享黑板 `ProjectBlackboard` | **共享黑板唯一真源**：所有下游分镜读写同一份 `ProjectBlackboard` 状态，消除多分支提示词口径打架 | — |

---

## 2. 外部设计 × 莲华三题材实测 P0/P1 缺陷 1 对 1 落地映射（V4 改造清单）

| 莲华当前实测缺陷（三题材共性） | 借鉴来源机制 | 莲华 V4 具体代码改造点 |
| :--- | :--- | :--- |
| **`[P0]` 无参考图角色混入 `<Subject>` 引发复制或幻觉**<br>（都市 `seg02/03` 双老人、`seg09` 黑衣蒙眼女子；仙侠 `seg05` 膨胀至 10 个 `<Subject>`） | `ViMax` `ReferenceImageSelector` + `VideoClaw` 主焦点锁定 | [referencePolicy.ts](file:///d:/莲华工作台/pipeline/runtime/referencePolicy.ts) + [stage4_prompts.ts](file:///d:/莲华工作台/pipeline/stages/stage4_prompts.ts)：严格要求 **H3 `<Subject N>` 可见名单 ⊆ 实际传入 `segmentRefs` 的在场角色 + 前序尾帧已有背景群体（≤3 人）**；未配底卡的远景/零星角色绝不在 `subject_definitions` 占用独立视觉词条（仅作为环境背景或画外音），杜绝 `Picture` 编号与正文声明数错位。 |
| **`[P0]` `subject_definitions` 混入动作动词 + `charId` 串号/发缝漂移**<br>（都市 `seg02` 写进「持砖/扇耳光」、发缝 `30/70 ↔ 70/30`；仙侠 `seg02`「陈公 is 陈长生」） | `waoowaoo` `core_dna` 锁死 + `kineo` `ProjectBlackboard` 单一真源 | [stage4_prompts.ts](file:///d:/莲华工作台/pipeline/stages/stage4_prompts.ts) + [src/singleSegmentPrompt.ts](file:///d:/莲华工作台/src/singleSegmentPrompt.ts)：`subject_definitions` 强制仅由 `(characterId, costumeStateKey)` 渲染静态外貌/服装 `core_dna`；`stage1_analyze` / `entityCardDesigner` 确保有长期对白或互动的核心老者/老板（如 `陈公`）独立建卡，不与主角共用显示名拼接。 |
| **`[P1]` 竖屏 OTS 前景肩背遮挡过重与左右切脸**<br>（三部 OTS 段均有半幅黑背挤出说话人） | `VideoClaw` Blocking + `ViMax` `camera_tree` | [segmentMicroDirector.ts](file:///d:/莲华工作台/pipeline/director/segmentMicroDirector.ts)：竖屏 `9:16` 对话反打改用**四分之三单人反应特写 / 极轻边角前景（≤15% 边缘）**，去掉“肩背占前景”重遮挡写法；对 3 人以上群戏强制拆成纵深排队或单人反应正反打。 |
| **`[P1]` 场景底板误固化临时道具 + 闪回缺少视觉签名**<br>（都市 `seg06` 40 分钟前背景仍出现礼袋与相同正午光） | `lumenx` 净空底板 + `ViMax` 父子 `camera_tree` 时间线标记 | [entityCardDesigner.ts](file:///d:/莲华工作台/pipeline/director/entityCardDesigner.ts) + [segmentMicroDirector.ts](file:///d:/莲华工作台/pipeline/director/segmentMicroDirector.ts)：1) 场景 `landscape` 底板描述强制只画固定建筑与陈设，**剔除剧本一次性可移动道具（礼袋/手机/跌落铜钱）**；2) 分镜增加 `timelineTag: 'present' \| 'flashback'`，闪回场景自动切不同景别/光影色温暗示。 |
| **`[P1]` 8s 节拍过载（6–14 拍）与残余否定词 / `glm` 长输出截断** | `waoowaoo` 结构化 `panel` 编译预算 | [stage4_prompts.ts](file:///d:/莲华工作台/pipeline/stages/stage4_prompts.ts) + [multiModelCouncil.ts](file:///d:/莲华工作台/pipeline/research/multiModelCouncil.ts)：提示词压缩至 `2500–4500` 字符与 `2–4` 个核心动作区间、扩大否定短语正向改写规则、`glm-5.3-flash` 评审 `maxTokens` 提升至 `16384`，交付分辨率评估 `684×1216`（精确 9:16）。 |
