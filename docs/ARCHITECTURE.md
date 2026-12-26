# 心声冥想 (SoundTherapyPro) — 技术架构与项目进展

> 本文件是面向人类开发者与 **AI 协作 agent（如 unsloth）** 的统一总览入口。
> 目标：让任何新加入的协作者一次读完后，能准确掌握「用了什么栈、代码怎么分层、当前进展到哪、有哪些坑与约束」。
>
> - 最后更新：2026-12-26（下载链路 A+D1+D3 改动 + vc150 真机取证五项记录，见 §6.3；音频场景快速切换 v3.0 + Jest pnpm 兼容修复，见 §3.1）
> - App 版本：**1.4.7 / versionCode 150**（工作区未提交；Play 商店线上现为 1.4.6/149，仓库版本号曾落后线上，12-26 起 bump 至 150 以允许真机覆盖安装）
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
- **场景快速切换 v3.0（2026-12-26，未提交）**：`switchSoundscape` 竞态处理由「isFading 期间丢弃请求」改为「合并 + 补切」——切换进行中（`isFading || isSwitchingScene`）的新请求只写入 `pendingSwitch`（last-write-wins），当前切换的 finally 释放全部锁后，若 pending 目标 ≠ 正在播放场景则自动补切一次（finally 内 await，调用方 Promise 在最终场景落定后才 settle；补切失败只记日志、不覆盖原始错误）。异常路径同样释放全部锁且 pending 仍会补切。默认时长改为淡出 300ms / 淡入 500ms / 无交叉等待（原 2000/1500/500），新增 `SwitchSoundscapeOptions` 参数可按调用覆盖；`seamlessSwitch`（漫游）保持独立 1500/1500 路径不受影响。**手动优先调度（第二轮加固）**：新增 `origin: 'roam' | 'manual'` 请求来源与 `activeSwitchOrigin` 在途标记——手动切换在途或已排队时，漫游来源请求（executeRoamSwitch / Ended / QueueEnded 均标记 `origin='roam'`）被守卫丢弃；`consumePendingSwitch()` 统一收口 pending 消费，`seamlessSwitch` finally 与 `executeRoamSwitch`（释放锁后 `await setRepeatMode` 空档的双信号让位：pending 非空或 currentBaseScene 已变化）均接入，持锁路径期间到达的手动切换不再丢失。单测：`src/services/__tests__/AudioService.switchSoundscape.test.ts`（12 用例：连发 5 请求只播第 5 个 / 同目标幂等 / 异常释放锁 + 补切 / 默认时长 / options 覆盖 / T-A seamlessSwitch 持锁手动不丢 / T-B 漫游让位排队手动 / T-C setRepeatMode 空档手动不被覆盖 / T-D 守卫丢弃规则 / T-E·T-F 手动切换在途时的 Ended/QueueEnded（漫游开启）在处理器顶部直接返回、不释放锁不改状态 / T-G 手动 pending 排队时 Ended 同样直接返回）。`ImmersivePlayerNew` 背景图交叉淡入已从 2000ms 同步缩短为 500ms（与 300/500ms 音频切换对齐）。
- **Jest pnpm 兼容修复（2026-12-26）**：RN preset 的 `transformIgnorePatterns` 不识别 `.pnpm` 目录结构，pnpm 安装下所有测试套件加载期即抛 `Cannot use import statement outside a module`（含既有 watchdog 套件）；`jest.config.js` 增加 `.pnpm` 放行段修复，内层白名单过滤行为不变。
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

- **Sleep 助眠分类上线（2026-12-25）**：新增第 7 个一级分类 `Sleep`（`SceneCategory` 类型扩展、HomeScreen `CATEGORY_PRIORITY` 末位追加、图标 🌙），下挂 4 个一级场景卡片（不设大场景入口、不入 `SMALL_SCENE_IDS`）：`sleep_sink_in`(order 35) / `sleep_slow_down`(36) / `sleep_deep_glow`(37) / `sleep_step_by_step`(38)。音频 `sleep/*.m4a`（CDN 下载；AUDIO_MANIFEST.size 与 ASSET_LIST.expectedSize 均按源文件实际字节数填写，合计约 7.55MB）；缩略图为 `src/assets/images/scenes/{sink_in,slow_down,deep_glow,step_by_step}.webp`（`SLEEP_THUMBNAIL_MAP` require 静态资源）+ `sleep_thumbnail.webp` 作分类占位图（TODO：待正式睡眠主题背景图）。三语 i18n 已补齐（zh/en 含 `soundscape.categories.Sleep`；ja 无 soundscape 段属既有缺口，未新建）。⚠️ 真机可播前提：`sleep/` 目录 4 个 m4a 需先上传 `sunislee/sound-therapy-assets` 仓库。tsc 基线 0 错误，改后复测 0 新增。
- **1.4.4 / vc147（2026-09-15，Google Play 热修）**：恢复被污染文本吞掉的 `addSleepTimerListener`/`addSmallScenesListener`；修 `MultiTrackAudioService` 未定义 `volumeStep`、Mixer 路由名、下载弹窗裸 key（补三语 `download.message`）、`AudioContext` 重复键；恢复 Crashlytics 构建期集成 + GlobalErrorBoundary 接入。tsc 报错 182 → 176。
- 近期专题报告：`docs/architecture/2026-09-25-invalid-scene-id-and-builtin-readiness.md`、`docs/reports/2026-09-25-ghost-tabs-and-zero-percent.md`、`docs/reports/2026-09-26-b-batch-failure-ledger-proposal.md`。
- 基线快照：`docs/baseline-2026-0915.md`。
- **HEAD 现状（2026-10-05）**：本地 `main` = `97f3b389`（`fd8398f5` 的子提交，仅多「第八铁律」文档改动）；`github/main` = `fd8398f5`。工作区无已跟踪文件被改（仅未跟踪 `src/assets/audio/`）。tsc 报错基线现测 **170**（≤ 任务给定 176，未扩大；差异源于 HEAD 已从 fd8398f5 前进、中间提交收敛了部分报错）。

### 5.1 D-C7-1「bootstrap 未接编排器」根因与修复结论（2026-10-05 通宵复核 · **已撤回上一版结案**）

> ⚠️ **更正声明**：本小节上一版误判为「修复早已落地、CHECKLIST BLOCKED 是旧标注未同步」，并拿
> `git diff HEAD` 为空当证据。该结论**错误并已撤回**——`git diff HEAD` 只证明工作区==HEAD，不证明运行时生效；
> 且 CHECKLIST:138 与报告 §⑪ 均记录 D-C7-1 系 **release ENOSPC 真机实测发现**（非静态推断）。以下为纠正后的时间线与结论。

- **缺陷性质：真机实测发现的真实缺陷。** 报告 §⑪（2026-09-26）实测留痕：
  - 步骤 b：filler 灌满 df=100%/avail=0，`pm clear` 冷启动 `[Builtin] ❌×5 (Directory could not be created)`、`🏁 就绪 0/5`（**13:16:51**）。
  - 步骤 c1：首轮失败后观察 **8 分钟**——无 round2/3、无 attemptsExhausted、卡片恒「资源正在下载」→ **FAIL → 缺陷 D-C7-1**。
  - 步骤 f：删 filler 后重启（**13:20:50**）再次 `就绪 0/5`，编排器从未启动。
  - §11.2 明确：位置 `BuiltinAssetBootstrap.ts:119-135`（bootstrap 单轮串行拷贝），修复方向「**待批，未动工**」。
- **接线代码归属（git 双证）**：`git blame -L 145,174` 与 `git show 95748691 -- <file>` 一致证明 L145-174
  （`startOrchestratedRetry` / `ensureBuiltinReadyWithRetry` 调用）由提交 **`95748691`（2026-09-26 16:58:25）** 以 `+` 新增引入。
  该提交 message 只写「降噪提速 + 推荐修复」，**漏写 bootstrap/编排器**（大杂烩提交、message 不规范），但 blame/diff 是权威证据。
- **决定性一问的答案：那次实测装的是「接线之前」的包。** 铁证 = 实测时间戳 **13:16/13:20 早于接线提交 16:58**，且 §11.2 写「待批未动工」。
  ⇒ 旧包 `bootstrap()` 收尾无编排器调用（旧代码仅打「等待下次重试」日志即返回），故 stalled/自愈不可达、C7 c/f FAIL。
  ⚠️ **诚实边界**：仓库内**无法锁定当时精确 versionCode**（`/tmp/c2` 实测残留已清、CHECKLIST §C0 的 vc148 是清单「将要装」的目标而非实测包）。故只断言「接线前的构建，不含 L145-174」，不编造具体 vcYYY。
- **运行时静态审查（接线代码存在 ≠ 生效；大哥点名四疑点）**：
  1. `failedIds` 能否收集 ENOSPC 项 → **能**：`ensureOneBuiltin` 满载下三次 `copyFileAssets` 抛错→throw→catch `return false`→bootstrap `else failedIds.push(id)`；与报告 `❌×5 / 就绪 0/5` 吻合。
  2. App mount 时 registry 是否就绪 → **是**：`activeRetries` 为 `builtinReadiness.ts` 模块级单例 Map，无 React/异步初始化竞态。
  3. bootstrap↔编排器时序 → **无竞态**：收尾 fire-and-forget，在 for 循环后同步发起。
  4. `wakeBuiltinRetries()` 是否真触发 → **有真实隐患**：报告步骤 e——/data 满载会杀进程（PID 变化），HOME→重进变冷启动而非 AppState active；接线补上 registry 非空，但满载杀进程这一环境副作用仍在。
- **仍存运行时隐患（未验证，不粉饰）**：
  - **stalled 出现耗时可达数分钟**：`ensureBuiltinReadyWithRetry` 须到 round==fastRounds(3) 才写 stalled，每轮 `capMs=180s` + 轮间 `fastDelayMs=30s`。旧包 c1「8 分钟无 stalled」主因是无编排器；新包 stalled 亦非秒出。
  - ~~**接线后运行时从未真机验证**~~ → **已验证（2026-10-06 模拟器）**：ENOSPC 注入探针行命中，bootstrap→编排器接线在运行时生效确认。真机复跑待执行。
- **改动文件清单（现状快照）**：`BuiltinAssetBootstrap.ts`(190) 接线 L40-41/L145-151/L159-174；`builtinReadiness.ts`(313) 编排器 L250-313/`wakeBuiltinRetries` L214/`builtinStalledState` L186；`HomeScreen.tsx`(1829) `runBuiltinEnsure` L652+/AppState→active→wake L687-693；`App.tsx`(389) 挂载触发 bootstrap L344-348。回归锁：`BuiltinAssetBootstrap.test.ts`(169，D-C7-1 三例)/`builtinReadiness.test.ts`(283)，两套件 20 例全绿（**但只覆盖纯逻辑与 mock 接线断言，非真机运行时**）。



## 6. 已知遗留 / 待办（诚实口径）
- Crashlytics 仅构建期集成，React 边界错误未真正进 Firebase 控制台（需改原生模块 + 注册 Package + apply google-services）。
- SFXPlayer P0-2 修复保留在 `keep/P0-2-sfxplayer` 分支，待真机音频验证。
- 推荐引擎 `mood` / `listeningDuration` 仍 INERT，等待真实输入源接入后激活。

### 6.1 vc148 模拟器取证（2026-10-06，release vc148 / Pixel 9 Pro API37）

> **环境**：Android 17 (API 37) x86_64 emulator · `com.anonymous.soundtherapyapp` v1.4.5/vc148 · 非 debuggable（第七铁律）。
> **结论口径**：全部为模拟器取证，真机复跑前 CHECKLIST 相关项不得改为 ✅——只允许「模拟器 PASS / 真机 ⏳」。

| 项 | 结果 | 判据摘录 | 备注 |
|----|------|----------|------|
| **D-C7-1** | **结案**（模拟器） | ENOSPC 注入下命中 `[Builtin] 🔁 1 个未就绪 → 自动进入编排式重试(快阶段→stalled→慢阶段自愈)` → 快阶段 3/3 → `标记「本地准备受阻」(attemptsExhausted)`；全程无手动点击、不回落 CDN | 原始 logcat 未单独留存，依据为本文抄录摘录 + evidence 目录 full.log |
| **C7** stalled | ✅（模拟器） | `第 1/3 → 2/3 → 连续 3 轮未落盘 → attemptsExhausted`；慢阶段退避 60s→240s→300s 可观测 | 模拟器 ENOSPC 注入，真机待复跑 |
| **C7** 自愈收敛 | ✅ 终态证实（模拟器） | 失败项 `city_rain_urban` 无干预回到「已就绪」→ 🏁 就绪 5/5；过程原句未单独捕获，终态通过后续冷启 `[Builtin] ✅ city_rain_urban 拷贝完成并已就绪` + `就绪 5/5` 间接证实 | 模拟器 ENOSPC 注入，真机待复跑 |
| **C1** 内置卡断网+pm clear → Ready/100 | ✅（模拟器） | 五条走真拷贝路径 → `🏁 内置场景落盘完成：就绪 5/5`（124ms）；断网态下卡片 Ready | 证据：`scripts/forensics/evidence/emulator_release_vc148_20261006_builtin.log` |
| **C3** 内置卡绝不显示「需要网络」 | ✅（模拟器） | ENOSPC 冷启全程 logcat（~10min）无任何 `[Builtin]` 行含「需要网络/下载失败」；5 张内置卡始终停在 downloading → ready，从未翻 error | D-NET-1 销案为「认知歧义非缺陷」（详见 §6.2） |
| **C2** 多轮重试链路 | ⚠️ BLOCKED | `run-as` 对 release 非 debuggable 不可用 → 无法注入残缺脏文件；可用 C7 ENOSPC 等效旁证（已 PASS） | 待批 debug 包 |
| **C4** 无效场景 id 点名 | ⚠️ BLOCKED | 编辑 AsyncStorage 依赖 `run-as` → release BLOCKED | 待批 debug 包 |
| **C5** 非内置下载路径未崩 | ⏳ 未跑 | — | 需大哥在场操作（断网/联网切换 + 人眼确认进度条） |

- **诚实遗留（不粉饰）**：
  1. C2/C4 release 下 `run-as` 被禁，待批 debug。
  2. C5 未跑——需大哥在场操作非内置场景下载/断网切换 + 人眼确认进度条爬升与孤儿清算。
  3. 全部结论为**模拟器口径**（API 37 x86_64），真机 ARM / ext4 vs f2fs 下 ENOSPC 错误形态可能有差异；真机复跑前 CHECKLIST 相关项不得由 agent 改为 ✅。
  4. `wakeBuiltinRetries` 仅接在 HomeScreen AppState 监听内：非首页场景慢阶段退避仍自愈（≤300s），「立即探测」依赖回首页——既有设计，非本轮引入。
- **B 批 FailureLedger / Step B/C 残留清理**：未获批准，本批次**未触碰**。

### 6.2 D-NET-1 · 内置卡断网时显示「需要网络 · 点按重试」（已销案：认知歧义非缺陷）

| 字段 | 内容 |
|------|------|
| **发现时间** | 2026-10-06（大哥反馈截图，若干卡片在断网态出现橙色「需要网络 · 点按重试」） |
| **销案结论** | **非缺陷**。截图中五卡（oriental_morning_buddha 等）经 `src/constants/audioAssets.ts:192-201` BUILTIN_SCENES 核实，均不在内置 5 id 名单内——它们是 CDN 场景。CDN 卡在断网时显示「需要网络」是**正确行为**。 |
| **内置 5 id（唯一真相源）** | city_rain_urban / nature_deep_sea / nature_misty_forest / healing_zen_bowl / interactive_white_noise |
| **C3 实测佐证** | vc148 模拟器 ENOSPC 冷启全程 logcat（~10min）：5 张内置卡始终停在 downloading → ready，从未翻 error/need_network；不变式成立 |
| **代码护栏确认** | `sceneCardStatus.ts` L66：isBuiltin 短路在 offline/error 判定之前返回 downloading，逻辑不可绕过；HomeScreen L351 正确传入 isBuiltin |
| **UX 建议（可选）** | 给内置卡添加「随包」标签或区分底色，避免用户将 CDN 卡误认为内置（P3-UX 改进项） |

### 6.3 vc150 下载链路真机取证 · 五项待跟进问题（2026-12-26 记录）

> 来源：12-26 下载链路 A+D1+D3 改动（CDN 速度感知重排 / arrayBuffer 不确定态进度 / 分块 base64）构建 vc150/1.4.7 后，
> 真机 899cae03 pm clear 全量冷启动 + logcat 流式捕获取证。
> 正向结论：gh-proxy.com 提为主源真机生效（22 个成功文件 / 45.6MB / 平均 903KB/s，单文件 159~1905KB/s）；
> 速度感知慢速冷却首次真机触发（连续 2 次 <80KB/s → 冷却降位）；D1 进度逐秒递增、无恒 0% 卡死、无 >60s 空窗。
> 以下为待跟进的五项：

#### 6.3.1 西方教会 4 张背景图的远程下载注册是死通道
- **现状**：western_church_candlelight / corridor / light_rays / sunlight_monastery 在 `sunislee/sound-therapy-assets` 资源仓库不存在（HEAD 探测全 404），但仍在下载清单注册，每轮自愈 sweep 都会重试 → 404 → 退避，循环产生日志噪音。
- **影响**：只产生下载失败日志噪音，不影响使用——App 实际显示来自 APK 内 require() 静态引用（`src/constants/scenes.ts` L180-187 `WESTERN_CHURCH_THUMBNAIL_MAP`，已编译进 APK 为 res/T7|uz|NW|Dm.webp，与仓库源文件逐字节一致），不依赖下载；删除资源（pm clear）后显示依然正常。
- **处理方案**：二选一——① 从 `audioAssets.ts` AUDIO_MANIFEST（约 L180-183）与 ASSET_LIST（约 L328-331）、`ResourceConfig.ts`（约 L260-285）摘除这 4 条注册；② 补传 4 个 webp 到资源仓库（下载通道激活，但显示效果不变，静态图与下载图为同一张）。
- **状态**：暂不处理，待后续统一优化时决定
- **记录日期**：2026-12-26

#### 6.3.2 crystal_bowl.m4a 的文件大小登记错误
- **现状**：仓库真实大小 5,233,231B，`audioAssets.ts` 清单登记 5,242,880B（AUDIO_MANIFEST.size 与 ASSET_LIST.expectedSize 均需修正；ASSET_LIST 处"保持原值"注释长期未更新）。
- **影响**：每次新安装先白下 5.2MB，落盘后报「大小校验失败: 期望 5242880B，实际 5233231B」，再靠 failover 次源 HTTP 416 续传路径绕过校验才落盘成功（真机日志 14:16:06.498 实证）；文件最终正确，但浪费一次全量下载。
- **处理方案**：修正 `audioAssets.ts` 中 AUDIO_MANIFEST.size 与 ASSET_LIST.expectedSize 为 5233231；修改前先对仓库文件做 md5 和 size 复核（@architecture-constraint：expectedSize 须与清单逐字节对齐）。
- **修复说明**：登记大小已按仓库真实文件修正为 5233231 字节（三方复核 CDN/本地/GitHub blob 一致）。
- **状态**：已修复（2026-12-26）
- **记录日期**：2026-12-26

#### 6.3.3 进度条切源时回退
- **现状**：healing_crystal 下载进度从 58% 回落到 17%（真机日志 14:16:06.443 → 14:16:07.522，发生在 CDN 源切换瞬间）。
- **影响**：failover 时进度条视觉回退；无功能危害（不影响完成判定与就绪逻辑）。
- **处理方案**：`streamDownloadTo` 内的 `lastNotified` 是局部变量、每次尝试从头计数；把每个资源的最大已报进度提升到 `downloadResource` 层做跨尝试种子。
- **状态**：低优先级，待处理
- **记录日期**：2026-12-26

#### 6.3.4 慢速冷却对小文件偏敏感
- **现状**：zen 系列小文件（482-822KB）真机实测 64-101KB/s（TTFB 占比高），连续 2 次 <80KB/s 即触发 gh-proxy.com 5 分钟冷却降位（14:15:30.530 日志实证）；同捕获窗口大文件平均 903KB/s 零触发。
- **影响**：小文件可能仅因连接时延触发冷却/降位，轻微拖延后续任务（冷却 5min 自动恢复，暂未观察到实际危害）。
- **处理方案**：可选——提高慢速判定的最小样本门槛（当前 MIN_SPEED_SAMPLE_BYTES=32KB，可提至 ~256KB），或给小文件加 TTFB 豁免；属可调参数。
- **状态**：待观察，需要更多真机数据再决定
- **记录日期**：2026-12-26

#### 6.3.5 完整全量下载耗时尚未测量
- **现状**：12-26 流式捕获总窗 3m52s（14:12:56→14:16:48），其中活跃下载仅约 1.5 分钟（跨 1956/2668 两个进程段），队列正式轮（tasks=27）在捕获结束时未跑完；已测得 25 文件 / 47.4MB 耗时 1m29.6s，全量（含剩余背景图与降噪 8track 103.9MB）完整耗时无数据。
- **影响**：缺少「首次完整下载总时长」基线，后续下载优化无法做前后对比。
- **处理方案**：pm clear 清空数据后做一次完整流式捕获（logcat 流式落盘避开环形缓冲区滚动），测全量耗时 + 每文件表 + 各源吞吐。
- **状态**：待测量
- **记录日期**：2026-12-26

## 7. 给协作 agent 的下一步建议

### 7.1 明早真机验收 · 操作手册（2026-10-06）

**开机第一步（确认环境，全只读）**：
```bash
cd ~/Documents/esonare_SoundTherapyPro
git rev-parse --short HEAD          # 期望 97f3b389（fd8398f5 子提交）；若不同先核对
adb devices                         # 需 ≥1 台 status=device
npm run release:android:install     # 【第七铁律】只装 release；脚本会再校验 vc148/非 debuggable
```

**跑取证脚本（统一在 `scripts/forensics/`，共享库 `lib.sh`）**：
```bash
cd scripts/forensics
./run_all.sh                        # 顺序跑 C1→C3→C5→C2→C4；C2/C4 在 release 下会 BLOCKED（需 debug）
RUN_C7=1 ./run_all.sh               # 追加 C7（占满 /data，脚本内 EXIT trap 自动清理 filler）
# 单跑某条：./c1_builtin_ready.sh   （每条独立采集到 /tmp/forensics/<case>/logcat.log）
```
- 脚本开头强制 `assert_release_build`：非 vc148/vN1.4.5 或带 DEBUGGABLE → 直接退出，不会误跑 debug。
- 需要点按/编辑脏数据的步骤会暂停等回车（`pause_for_operator`）；每条结束打印 PASS/FAIL + 👁人眼确认清单。

**看哪几行日志（判据锚点）**：
- C1：`[Builtin] 🏁 内置场景落盘完成：就绪 5/5`（必须 5/5）；点深海后 `[HomeScreen] ✅ [内置闭环] nature_deep_sea 已落盘 → ready/100`。
- D-C7-1（**结案关键判据**）：冷启动必须出现 `[Builtin] 🔁 N 个未就绪 → 自动进入编排式重试`——此探针行是「接线在运行时生效」的唯一证据；**上次(9-26 13:16)实测装的是接线前的包、该行缺失导致 FAIL**。随后应见 `[内置闭环] ...第 n/3 轮未落盘`→`标记「本地准备受阻」`=stalled。⏱ **stalled 非秒出**：快阶段 round1..3，最坏数分钟才出现，判读须给足时间窗（勿因 2-3 分钟内未见 stalled 即判 FAIL）。
- C7：`[内置闭环] <id> 第 n/3 轮未落盘` → `标记「本地准备受阻」(attemptsExhausted)` = stalled；删 filler + 切后台回前台后 `[Builtin] ✅ <id> 拷贝完成并已就绪` = 自愈收敛。全程**绝不出现**「需要网络/下载失败」。
- C4：`[AudioService] ⚠️ [TrackChanged] 无效场景 id: life_rain_urban` + `非法 id=life_rain_urban`（null 仍点名）。

**收尾**：逐条把 PASS/FAIL + 人眼确认结果写回 `docs/CHECKLIST.md`（本批次守约未改，状态仅允许 ⏳ 待真机 / 大哥手勾 ✅）；C2/C4 若确定走 debug 排查，先在此文件顶部报备。

### 7.2 通用建议
- 若任务涉及「让 AI 推荐更聪明」：先解决**真实情绪输入源**（问卷/穿戴/文本情绪识别），再考虑重新启用 `experiments/laya/`，否则命中率仍卡随机水平。
- 若任务涉及音频无声/切换异常类 bug：优先查 `docs/reports/` 与 memory 标签 `esonare-soundtherapy-pro` 的历史结论，避免重复诊断。

