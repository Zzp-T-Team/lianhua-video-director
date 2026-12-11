# 版本与工程规则（无头端到端短剧总制片引擎版）

- 版本号按十进位进位：`5.5.0 → 5.5.1`、`5.5.9 → 5.6.0`、`5.9.9 → 6.0.0`，小版本位和补丁位均限定为 `0–9`。
- 已移除 Electron 桌面工作台、React 前端与 Capacitor Android 壳，仓库专注于**无头多智能体端到端 AI 短剧导演与制片管线（`pipeline/` + `src/` 核心提示词与连续性领域引擎）**。

# 视频模型与协议规则

- 核心视频协议针对 **MiniMax H3** 官方规范：支持云端 `minimax_api`（官方 v2 API）、`runninghub_api`（RunningHub AI 应用云端 v2 接口，零 ComfyUI 部署）、`http_gateway` 以及集群 `local_cli`。
- H3 运镜写成动作句：动作类型 + 幅度 + 速度（例如 `The camera tilts down with small amplitude at slow speed toward …`）。向下看是 Tilt Down；整机下降才是 Pedestal Down。
- H3 正文统一使用正向停留句（`remain`、`preserving`），不在交给 H3 的正文中写入否定诱导词（`do not` / `without` / `neither`）。

# 根因修复与验证原则

- 修复问题直接处理调度、状态机与提示词编译根因，不新增运行时内容审核、生成拦截或盲目重试循环，不无故增加模型请求。
- 验证保持精炼定向：执行 `npm test`（覆盖 TypeScript 全量类型检查、多智能体调度 Schema 单测与 Stage 0–7 端到端 FFmpeg Mock 集成测试）。
