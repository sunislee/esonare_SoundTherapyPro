# 心声冥想 (SoundTherapyPro) — 技术架构与项目进展

> 本文件是面向人类开发者与 **AI 协作 agent（如 unsloth）** 的统一总览入口。
> 目标：让任何新加入的协作者一次读完后，能准确掌握「用了什么栈、代码怎么分层、当前进展到哪、有哪些坑与约束」。
>
> - 最后更新：2026-09-28
> - App 版本：**1.4.4 / versionCode 147**（已上线 Google Play）
> - 包名：`com.anonymous.soundtherapyapp` ｜ displayName：心声冥想
> - 数据来源：`package.json`、`app.json`、`CHANGELOG.md`、`src/` 实测目录结构。修改代码后请同步本文件对应小节。

---

## 0. AI Agent 阅读指引（meta）

- **本文是「事实快照」**，不是设计愿望清单。凡标注「已停用 / 归档 / INERT」的，代表线上不生效，不要据此改行为。
- 想深挖单次专题决策：看 `docs/architecture/`（日期前缀专题报告）与 `docs/reports/`。
- 想看逐版本发布明细：看根目录 `CHANGELOG.md`。
- 项目协作规则（memory 标签、单一目的修改、必须用 `@dr.pogodin/react-native-fs` 等）见根目录 `AGENTS.md` 与 `.clinerules`。
- 带 `@architecture-constraint` 的注释块是「铁律」，改动前必须遵守，不要"顺手优化"绕过。

---

## 1. 技术栈总览

| 层 | 选型 | 版本 | 说明 |
|----|------|------|------|
| 语言 | TypeScript | ^5.8.3 | 全量 TS；`tsc` 计数作为质量门禁指标跟踪 |
| 框架 | React Native | **0.81.5** | **裸 RN CLI，非 Expo**（RN Community CLI 20.0.0） |
| UI 运行时 | React | 19.1.0 | React 19 + New Architecture 时代栈 |
| 构建/打包 | Metro + Babel | `@react-native/metro-config` 0.81.5 | `patch-package` 在 postinstall 打补丁 |
| 测试 | Jest | ^29.7.0 | `npm test`；用例见各 `__tests__/` |

### 1.1 依赖按能力分组（真实 dependencies）

- **导航**：`@react-navigation/native` + `native-stack` + `bottom-tabs`（+ `stack`）。入口封装在 `src/navigation/`（`RootNavigation.ts` / `MainNavigator.tsx` / `MainTabNavigator.tsx`）。
- **UI / 视觉**：`react-native-paper`（Material 组件库）、`@react-native-community/blur`、`react-native-svg`、`react-native-vector-icons`、`react-native-reanimated` ^3.19、`react-native-gesture-handler`、`react-native-safe-area-context`、`react-native-screens`、`react-native-toast-message`。
- **音频核心（项目重头戏）**：`react-native-sound`、`react-native-track-player` ^4.1（系统级播放/锁屏控制）、`react-native-background-actions`（后台常驻）；自研引擎见 §3。
- **文件系统**：**`@dr.pogodin/react-native-fs` ^2.38.2**（⚠️ 铁律：禁用 `react-native-fs`，因 NPE bug 已迁移，见 AGENTS.md）。
- **本地存储**：`@react-native-async-storage/async-storage`。
- **网络 / 下载**：`axios`、`@react-native-community/netinfo`；下载与离线编排自研（§3.3）。
- **国际化**：`i18next` ^25 + `react-i18next` ^16，三语 **zh / en / ja**（`src/i18n/`）。
- **多媒体 / 交互**：`react-native-video`、`react-native-webview`、`react-native-image-picker`、`react-native-haptic-feedback`。

### 1.2 原生侧 / 平台

- Android：target SDK 34，已完成 **16KB page size** 适配（见根目录 `ANDROID_16KB_STRESS_TEST_REPORT.md`）。
- 崩溃上报：**Firebase Crashlytics** 目前仅「构建期集成」——JS 边界错误实际只落 `console.warn`（原生 Package 未注册，内部走 Bugly 反射但无 Bugly 依赖）。完整接入列为后续待办。
- **无 productFlavors**：单变体 `bundleRelease` / `assembleRelease` 出包。

---

## 2. 代码分层与目录结构（src/）

```
src/
├── navigation/   路由入口：RootNavigation / MainNavigator / MainTabNavigator
├── screens/      17 个页面（HomeScreen、ImmersivePlayerNew、MixerScreen、BreathDetailScreen…）
├── context/      AudioContext.tsx —— 全局音频状态 Provider
├── services/     业务与引擎层（项目核心，见 §3），26 个服务
├── modules/      原生桥封装：NativeEQ / MultiTrackMixer / AudioLevel
├── components/   UI 组件（SleepTimerSheet、QuickPresets…）
├── constants/    scenes.ts（场景清单单一真相源）等
├── i18n/         zh / en / ja 三语资源
├── hooks/ theme/ config/ utils/ assets/
```

---

## 3. 核心子系统

### 3.1 音频引擎（最重、最易出问题的一层）
- `AudioService.ts`（约 4000 行，巨型文件）：播放/睡眠定时/场景切换等总控。⚠️ 跨文件分析建议交给强模型，勿用弱本地模型硬跑（见 .clinerules）。
- 多轨混音：`MultiTrackAudioService.ts` / `MultiTrackMixer.ts` / `8TrackAudioService.ts` / `NoiseAudioService.ts`。
- 音效层：`SFXPlayer.ts`（one-shot 独立池；P0-2 修复在 `keep/P0-2-sfxplayer` 分支，待真机验证）。
- EQ / 频谱：`EQManager.ts`、`EQGenerator.ts`、`AudioAnalyzer.ts`、`LFOService.ts`，原生桥 `modules/NativeEQ.ts`。
- 播放控制：`PlaybackService.ts` + `react-native-track-player`（锁屏/通知栏）+ `NotificationService.ts`。

### 3.2 推荐系统
- **唯一线上推荐源 = `RecommendationEngine.ts`（纯本地规则引擎，无网络、无后端）**。
  - 实际生效维度：`hour`（设备时钟，驱动时段加分）+ `recentScenes`（最近 4 个环形去重）。
  - `mood` / `listeningDuration` = **INERT**（App 无真实输入源，HomeScreen 传 `'unknown'` / `0`）。
  - 回归测试：`src/services/__tests__/RecommendationEngine.test.ts`（可达性 + 反循环锁定）。
- **Laya 大模型推荐 = 已停用 / 归档**（`experiments/laya/`，未接入线上、未打进 release）：
  - Laya 是 Convai Innovations 开源的**非自回归决策/分类模型**（闭源决策模型的开源平替）。本项目用其 `typed-decisions` checkpoint，经本地 Flask(`laya_service.py`) 以 choice 分类做声景路由。
  - 停用根因：App 无真实情绪输入 → state 近常量 → confidence≈0.01、Top-1≈13% < 5 类随机基线(20%)。**问题在输入端，调参无增量信息**。恢复前置条件：先接入可写入的真实 mood 信号。详见 `experiments/laya/README.md`。

### 3.3 资源下载 / 离线
- `DownloadService.ts` / `DownloaderService.ts` / `useResourceDownloader`：双轨下载与进度。
- `OfflineService.ts`（资源完整性校验、缺失/损坏检测）、`NetworkGateService.ts`（网络门控）、`ResourceStatusManager.ts`、`NoiseResourceChecker.ts`、`BuiltinAssetBootstrap.ts`。
- CDN 走 ghproxy.net 格式，本地代理端口 17897（见 AGENTS.md）。

---

## 4. 关键架构约束（@architecture-constraint）

1. **必须 `@dr.pogodin/react-native-fs`，禁止 `react-native-fs`**（NPE bug）。
2. **推荐唯一源是规则引擎**；Laya 仅在接入真实情绪输入后才重新评估，禁止用时段伪造 mood「让维度看起来生效」。
3. `scenes.ts` 是场景 id 的单一真相源；出包前跑 `npm run check:scene-ids`。
4. 出包必须先打 git tag + 跑「未跟踪源码门禁」（历史上多次靠打包机未提交文件侥幸能跑）。
5. **禁止修改**：`android/settings.gradle` 的 includeBuild、`libs.versions.toml`。
6. 真机验证一律装 **release 包**（App 已正式上线），除非明确要求先用 debug 看日志。

---

## 5. 当前进展与版本

- **1.4.4 / vc147（2026-09-15，Google Play 热修）**：恢复被污染文本吞掉的 `addSleepTimerListener`/`addSmallScenesListener`；修 `MultiTrackAudioService` 未定义 `volumeStep`、Mixer 路由名、下载弹窗裸 key（补三语 `download.message`）、`AudioContext` 重复键；恢复 Crashlytics 构建期集成 + GlobalErrorBoundary 接入。tsc 报错 182 → 176。
- 近期专题报告：`docs/architecture/2026-09-25-invalid-scene-id-and-builtin-readiness.md`、`docs/reports/2026-09-25-ghost-tabs-and-zero-percent.md`、`docs/reports/2026-09-26-b-batch-failure-ledger-proposal.md`。
- 基线快照：`docs/baseline-2026-0915.md`。

## 6. 已知遗留 / 待办（诚实口径）
- Crashlytics 仅构建期集成，React 边界错误未真正进 Firebase 控制台（需改原生模块 + 注册 Package + apply google-services）。
- SFXPlayer P0-2 修复保留在 `keep/P0-2-sfxplayer` 分支，待真机音频验证。
- 推荐引擎 `mood` / `listeningDuration` 仍 INERT，等待真实输入源接入后激活。

## 7. 给协作 agent 的下一步建议
- 若任务涉及「让 AI 推荐更聪明」：先解决**真实情绪输入源**（问卷/穿戴/文本情绪识别），再考虑重新启用 `experiments/laya/`，否则命中率仍卡随机水平。
- 若任务涉及音频无声/切换异常类 bug：优先查 `docs/reports/` 与 memory 标签 `esonare-soundtherapy-pro` 的历史结论，避免重复诊断。

