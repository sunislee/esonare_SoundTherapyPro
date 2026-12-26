/* eslint-env jest */
/**
 * 【快速切换合并 v3.0 · 行为规格测试】switchSoundscape
 *
 * 规格（与 AudioService.switchSoundscape 内注释一致）：
 *   1. 切换进行中（isFading / isSwitchingScene）再次请求 → 不丢弃，只记录最后一次目标
 *      （last-write-wins）；当前切换完成后，若 pending 目标 ≠ 正在播放场景 → 自动补切一次
 *   2. pending 目标 == 正在播放场景 → 不补切（幂等；防 ImmersivePlayerNew 路由 effect 与
 *      init effect 同目标重复触发）
 *   3. 切换异常 → 全部锁必须释放；pending 仍会被补切；原始错误照常向外抛出
 *   4. 默认时长：淡出 300ms / 淡入 500ms / 无 500ms 交叉等待；
 *      options 可显式区分旧版慢速交叉（2000/1500/500）
 *   5. 连续请求 5 个场景 → 最终只播第 5 个
 *
 * 白盒说明：沿用 AudioService.watchdog.test.ts 的 mock 口径，直接读写私有字段。
 */

jest.mock('react-native-track-player', () => {
  const State = { None: 0, Ready: 1, Playing: 2, Paused: 3, Stopped: 4, Buffering: 5, Connecting: 6, Ended: 9 };
  return {
    __esModule: true,
    State,
    Event: {
      PlaybackState: 'playback-state',
      PlaybackError: 'playback-error',
      PlaybackTrackEnded: 'playback-track-ended',
      PlaybackQueueEnded: 'playback-queue-ended',
      PlaybackTrackChanged: 'playback-track-changed',
    },
    Capability: { Play: 'play', Pause: 'pause', SeekTo: 'seek' },
    RepeatMode: { Off: 0, Track: 1, Queue: 2 },
    default: {
      addEventListener: jest.fn(),
      removeListeners: jest.fn(),
      setupPlayer: jest.fn(async () => undefined),
      getProgress: jest.fn(async () => ({ position: 0, buffered: 0, duration: 0 })),
      getPosition: jest.fn(async () => 0),
      getDuration: jest.fn(async () => 0),
      getState: jest.fn(async () => ({ state: State.Playing })),
      pause: jest.fn(async () => undefined),
      play: jest.fn(async () => undefined),
      setRepeatMode: jest.fn(async () => undefined),
      // —— 以下为本测试 switchSoundscape 链路所需 ——
      reset: jest.fn(async () => undefined),
      setVolume: jest.fn(async () => undefined),
      getVolume: jest.fn(async () => 1),
      getQueue: jest.fn(async () => []),
      getCurrentTrack: jest.fn(async () => null),
      add: jest.fn(async () => undefined),
      skip: jest.fn(async () => undefined),
      skipToNext: jest.fn(async () => undefined),
      skipToPrevious: jest.fn(async () => undefined),
      removeUpcomingTracks: jest.fn(async () => undefined),
      getActiveTrack: jest.fn(async () => null),
      updateMetadata: jest.fn(async () => undefined),
      seekTo: jest.fn(async () => undefined),
    },
  };
});

jest.mock('react-native-sound', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    play: jest.fn(), pause: jest.fn(), stop: jest.fn(), release: jest.fn(),
    setVolume: jest.fn(), numberOfChannels: jest.fn(() => 2), getDuration: jest.fn(() => 0),
    setPosition: jest.fn(), isPlaying: jest.fn(() => false),
  })),
}));

jest.mock('@dr.pogodin/react-native-fs', () => ({
  DocumentDirectoryPath: '/tmp', CachesDirectoryPath: '/tmp', LibraryDirectoryPath: '/tmp',
  MainBundlePath: '/tmp', existsSync: jest.fn(() => false), exists: jest.fn(async () => false),
  readDir: jest.fn(async () => []), readFile: jest.fn(async () => ''), writeFile: jest.fn(async () => undefined),
  mkdir: jest.fn(async () => undefined), unlink: jest.fn(async () => undefined),
  stat: jest.fn(async () => ({ size: 0 })),
  downloadFile: jest.fn(() => ({ jobId: 1, promise: Promise.resolve({ statusCode: 200, bytesWritten: 0 }) })),
  readDirIncremental: jest.fn(), unlinkAssetsTree: jest.fn(async () => undefined),
}));

import TrackPlayer, { Event as TrackEvent, State as TrackState } from 'react-native-track-player';
import AudioService from '../AudioService';
import { sceneRoamManager } from '../SceneRoamManager';

const tp = TrackPlayer as any;

type AnySvc = any;

function makeScene(id: string): AnySvc {
  return { id, title: id, filename: `${id}.mp3`, category: 'nature', isBaseScene: true, duration: 300 };
}

/** 取单例并把切换相关状态复位到干净起点（单例跨用例存活，必须显式复位）。 */
function freshService(): AnySvc {
  const svc = AudioService.getInstance() as AnySvc;
  svc.pendingSwitch = null;
  svc.isFading = false;
  svc.isSwitchingScene = false;
  svc.isActuallyPlaying = false;
  svc.currentBaseScene = null;
  svc._isReady = true;          // 白盒：跳过 setupPlayer，直接置就绪
  svc.ambientVolume = 1.0;
  svc.hasTriggeredEarlyFade = false;
  svc.preloadTriggered = false;
  svc.isPreloaded = false;
  return svc;
}

let svc: AnySvc;
let fadeOutSpy: jest.SpyInstance;
let fadeInSpy: jest.SpyInstance;
let playSceneSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  // 复位 TrackPlayer mock 上可能残留的用例自定义实现（如 T-C 的空档注入），避免跨用例污染
  (tp.setRepeatMode as jest.Mock).mockImplementation(async () => undefined);
  svc = freshService();
  // 隔离真实淡入淡出/播放实现：switchSoundscape 只关心编排逻辑，不关心音量曲线与文件 IO
  fadeOutSpy = jest.spyOn(svc, 'fadeOutVolume').mockResolvedValue(undefined);
  fadeInSpy = jest.spyOn(svc, 'fadeInVolume').mockResolvedValue(undefined);
  playSceneSpy = jest.spyOn(svc, 'playScene').mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

// —— Ended / QueueEnded 触发工具 ——
// setupListeners 是私有方法（生产代码在初始化流程中调用），测试白盒调用以注册
// PlaybackState / PlaybackError / QueueEnded / TrackChanged 四个监听器。
// 注意：beforeEach 的 clearAllMocks 会清空 addEventListener.mock.calls，
// 因此每个用例必须自行重新注册，避免跨用例污染。
function firePlaybackState(state: TrackState): Promise<void> {
  const calls = tp.addEventListener.mock.calls.filter((c: any[]) => c[0] === TrackEvent.PlaybackState);
  const handler = calls.length ? calls[calls.length - 1][1] : null;
  if (!handler) throw new Error('未注册 PlaybackState 监听');
  return handler({ state });
}

function fireQueueEnded(): Promise<void> {
  const calls = tp.addEventListener.mock.calls.filter((c: any[]) => c[0] === TrackEvent.PlaybackQueueEnded);
  const handler = calls.length ? calls[calls.length - 1][1] : null;
  if (!handler) throw new Error('未注册 PlaybackQueueEnded 监听');
  return handler({});
}

describe('switchSoundscape · 快速切换合并 v3.0', () => {
  it('连续请求 5 个场景：请求被合并，最终只播第 5 个', async () => {
    // 模拟"正在播放场景 0"，让第 1 次切换走淡出路径（isFading=true）
    svc.currentBaseScene = makeScene('scene0');
    svc.isActuallyPlaying = true;

    const scenes = [1, 2, 3, 4, 5].map(i => makeScene(`scene${i}`));
    // 同一同步块内连发 5 个请求（模拟 1 秒内连续滑动/点击 5 次）
    const p1 = svc.switchSoundscape(scenes[0]);
    const p2 = svc.switchSoundscape(scenes[1]);
    const p3 = svc.switchSoundscape(scenes[2]);
    const p4 = svc.switchSoundscape(scenes[3]);
    const p5 = svc.switchSoundscape(scenes[4]);

    await Promise.all([p1, p2, p3, p4, p5]);

    // 最终只播第 5 个：第一轮切 scene1，finally 补切 scene5 → playScene 共 2 次
    expect(svc.currentBaseScene?.id).toBe('scene5');
    expect(playSceneSpy).toHaveBeenCalledTimes(2);
    // D2 修复后 playScene 带第二参 {prevSceneId}：断言取末次调用的首参（场景对象）
    const lastPlayCall = playSceneSpy.mock.calls[playSceneSpy.mock.calls.length - 1];
    expect(lastPlayCall[0]).toEqual(scenes[4]);
    // 淡出只在"真正在播"的第一轮发生（补切轮 isActuallyPlaying 已为 false）
    expect(fadeOutSpy).toHaveBeenCalledTimes(1);
    expect(fadeOutSpy).toHaveBeenCalledWith(300);   // 默认淡出 300ms
    expect(fadeInSpy).toHaveBeenCalledTimes(2);     // 两轮各淡入一次
    expect(fadeInSpy).toHaveBeenLastCalledWith(500); // 默认淡入 500ms
    // 锁与 pending 全部归位
    expect(svc.isFading).toBe(false);
    expect(svc.isSwitchingScene).toBe(false);
    expect(svc.pendingSwitch).toBeNull();
  });

  it('pending 目标与当前场景相同时不补切（防 ImmersivePlayerNew 双 useEffect 重复触发）', async () => {
    svc.currentBaseScene = makeScene('sceneA');
    svc.isActuallyPlaying = true;

    const target = makeScene('sceneX');
    // 模拟路由 effect 与 init effect 对同一目标各触发一次
    const p1 = svc.switchSoundscape(target);
    const p2 = svc.switchSoundscape(target);

    await Promise.all([p1, p2]);

    // 同目标 → finally 判定 pending.id === current.id → 跳过补切 → 只播 1 次
    expect(playSceneSpy).toHaveBeenCalledTimes(1);
    expect(svc.currentBaseScene?.id).toBe('sceneX');
    expect(svc.isFading).toBe(false);
    expect(svc.isSwitchingScene).toBe(false);
    expect(svc.pendingSwitch).toBeNull();
  });

  it('切换异常时释放全部锁，原始错误照常抛出，且 pending 仍被补切', async () => {
    svc.currentBaseScene = makeScene('sceneA');
    svc.isActuallyPlaying = true;
    // 第一次 playScene（scene1）失败；补切（scene2）成功
    playSceneSpy.mockResolvedValue(undefined);
    playSceneSpy.mockRejectedValueOnce(new Error('mock play failure'));

    const p1 = svc.switchSoundscape(makeScene('scene1'));
    const p2 = svc.switchSoundscape(makeScene('scene2')); // 被吸收为 pending

    // 原始错误必须向外抛出（finally 中 await 补切不吞错、不覆盖）
    await expect(p1).rejects.toThrow('mock play failure');
    await p2;

    // 锁全部释放（异常路径不留死锁）
    expect(svc.isFading).toBe(false);
    expect(svc.isSwitchingScene).toBe(false);
    // 补切成功：最终停在 scene2
    expect(playSceneSpy).toHaveBeenCalledTimes(2);
    expect(svc.currentBaseScene?.id).toBe('scene2');
    expect(svc.pendingSwitch).toBeNull();
  });

  it('默认时长：淡出 300ms / 淡入 500ms，且不再产生 500ms 交叉等待', async () => {
    svc.currentBaseScene = makeScene('sceneA');
    svc.isActuallyPlaying = true;

    const t0 = Date.now();
    await svc.switchSoundscape(makeScene('sceneB'));
    const elapsed = Date.now() - t0;

    expect(fadeOutSpy).toHaveBeenCalledWith(300);
    expect(fadeInSpy).toHaveBeenCalledWith(500);
    // 旧实现固定 await 500ms 交叉等待；新默认路径无任何真实定时器，应远小于 450ms
    expect(elapsed).toBeLessThan(450);
  });

  it('options 可显式指定旧版慢速交叉时长（2000/1500 + 交叉等待）', async () => {
    svc.currentBaseScene = makeScene('sceneA');
    svc.isActuallyPlaying = true;

    const t0 = Date.now();
    await svc.switchSoundscape(makeScene('sceneB'), {
      fadeOutMs: 2000,
      fadeInMs: 1500,
      crossfadeDelayMs: 50, // 用短等待验证分支真实执行，避免拖慢测试
    });
    const elapsed = Date.now() - t0;

    expect(fadeOutSpy).toHaveBeenCalledWith(2000);
    expect(fadeInSpy).toHaveBeenCalledWith(1500);
    // crossfadeDelayMs > 0 时交叉等待分支必须真实执行
    expect(elapsed).toBeGreaterThanOrEqual(50);
  });
});

describe('switchSoundscape · 手动优先调度（持锁路径不得丢失手动切换）', () => {
  it('T-A: seamlessSwitch 持锁期间的手动切换，锁释放后必须补切（不能丢）', async () => {
    svc.currentBaseScene = makeScene('scene0');
    svc.isActuallyPlaying = true;
    jest.spyOn(sceneRoamManager, 'getNextRoamScene').mockReturnValue(makeScene('roamScene') as any);
    jest.spyOn(svc, 'buildTrackForScene').mockResolvedValue({ id: 'roamTrack', url: 'x.mp3' } as any);
    jest.spyOn(svc, 'initEqualizerIfNeeded').mockResolvedValue(undefined);
    jest.spyOn(svc, 'ensureSceneRepeatMode').mockResolvedValue(undefined);

    // 在 seamlessSwitch 淡出（持 isSwitchingScene 锁）期间注入手动切换 M → M 被吸收进 pendingSwitch
    let manualPromise: Promise<void> | null = null;
    fadeOutSpy.mockImplementation(async () => {
      manualPromise = svc.switchSoundscape(makeScene('manualScene'));
      await manualPromise;
    });

    await (svc as any).seamlessSwitch(sceneRoamManager);
    await manualPromise;

    // seamlessSwitch 本体切到 roamScene（它绕过 playScene、直接 TrackPlayer.add）
    // 修复期望：finally 消费 pending → 补切 manualScene → 最终播手动目标
    expect(svc.currentBaseScene?.id).toBe('manualScene');
    expect(playSceneSpy).toHaveBeenCalledTimes(1);
    expect(playSceneSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'manualScene' }), expect.anything());
    expect(svc.pendingSwitch).toBeNull();
  });

  it('T-B: executeRoamSwitch 持锁期间排队的手动切换优先于漫游目标', async () => {
    svc.currentBaseScene = makeScene('scene0');
    svc.isActuallyPlaying = true;
    jest.spyOn(Math, 'random').mockReturnValue(0); // jitter 取最小 → 250ms 延迟
    jest.spyOn(sceneRoamManager, 'getNextRoamScene').mockReturnValue(makeScene('roamScene') as any);

    // 在 jitter 延迟（持锁）窗口注入手动切换 M，并加速延迟本身
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    let manualPromise: Promise<void> | null = null;
    jest.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: any[]) => void, ms?: number, ...rest: any[]) => {
      if (!manualPromise && typeof ms === 'number' && ms >= 200) {
        manualPromise = svc.switchSoundscape(makeScene('manualScene'));
      }
      return realSetTimeout(fn, 0, ...rest) as unknown as ReturnType<typeof setTimeout>;
    }) as any);

    await (svc as any).executeRoamSwitch(sceneRoamManager);
    await manualPromise;

    // 修复期望：漫游让位给排队中的手动请求 → 最终播 manualScene，roamScene 从未被播放
    expect(svc.currentBaseScene?.id).toBe('manualScene');
    expect(playSceneSpy.mock.calls.some((c: any[]) => c[0]?.id === 'roamScene')).toBe(false);
    expect(playSceneSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'manualScene' }), expect.anything());
  });

  it('T-C: executeRoamSwitch setRepeatMode 空档内完成的手动切换不被漫游目标覆盖', async () => {
    svc.currentBaseScene = makeScene('scene0');
    svc.isActuallyPlaying = true;
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.spyOn(sceneRoamManager, 'getNextRoamScene').mockReturnValue(makeScene('roamScene') as any);

    // setRepeatMode 空档期间触发手动切换 M 并让其完整执行（只触发一次，避免递归）
    let gapFired = false;
    let manualDone = false;
    tp.setRepeatMode.mockImplementation(async () => {
      if (!gapFired) {
        gapFired = true;
        await svc.switchSoundscape(makeScene('manualScene'));
        manualDone = true;
      }
    });

    await (svc as any).executeRoamSwitch(sceneRoamManager);

    expect(manualDone).toBe(true);
    // 修复期望：空档内 currentBaseScene 已变化 → 漫游让位 → 最终停在 manualScene
    expect(svc.currentBaseScene?.id).toBe('manualScene');
    expect(playSceneSpy.mock.calls.some((c: any[]) => c[0]?.id === 'roamScene')).toBe(false);
  });

  it('T-D: 守卫规则 — 手动切换在途/排队时漫游请求被丢弃，手动请求不被漫游覆盖', async () => {
    // 白盒：模拟"手动切换在途"（activeSwitchOrigin 为手动优先调度新增字段）
    svc.isSwitchingScene = true;
    svc.activeSwitchOrigin = 'manual';

    await svc.switchSoundscape(makeScene('roamA'), { origin: 'roam' });
    expect(svc.pendingSwitch).toBeNull(); // 漫游请求被丢弃，不排队

    await svc.switchSoundscape(makeScene('manualC'));
    expect(svc.pendingSwitch?.scene.id).toBe('manualC'); // 手动请求正常排队

    await svc.switchSoundscape(makeScene('roamD'), { origin: 'roam' });
    expect(svc.pendingSwitch?.scene.id).toBe('manualC'); // 排队中的手动不被漫游覆盖
  });

  it('T-E: 手动切换进行中触发 Ended（漫游开启）→ 最终播手动场景，事件不得强制释放锁', async () => {
    jest.spyOn(sceneRoamManager, 'getIsRoaming').mockReturnValue(true);
    const roamSpy = jest.spyOn(sceneRoamManager, 'getNextRoamScene').mockReturnValue(makeScene('roamScene') as any);
    (svc as any).setupListeners(); // 白盒注册四个监听器

    // 白盒模拟"手动切换 M 进行中"：持双锁 + activeSwitchOrigin='manual' + 正在淡出
    svc.currentBaseScene = makeScene('manualScene');
    svc.isSwitchingScene = true;
    svc.activeSwitchOrigin = 'manual';
    svc.isFading = true;
    svc.isActuallyPlaying = true;

    await firePlaybackState(TrackState.Ended); // 让 handler 完整跑完

    // 事件应直接返回：不选漫游场景、不强制释放锁、不改播放状态
    expect(roamSpy).not.toHaveBeenCalled();
    expect(svc.isFading).toBe(true);           // 修复前：被 L436 强制释放为 false → 红
    expect(svc.isSwitchingScene).toBe(true);   // 锁仍由手动切换持有
    expect(svc.isActuallyPlaying).toBe(true);  // 修复前：被 L383 置 false → 红
    // 最终应播手动选的场景
    expect(svc.currentBaseScene?.id).toBe('manualScene');
    expect(playSceneSpy.mock.calls.some((c: any[]) => c[0]?.id === 'roamScene')).toBe(false);
  });

  it('T-F: 手动切换进行中触发 QueueEnded（漫游开启）→ 最终播手动场景，事件不得强制释放锁', async () => {
    jest.spyOn(sceneRoamManager, 'getIsRoaming').mockReturnValue(true);
    const roamSpy = jest.spyOn(sceneRoamManager, 'getNextRoamScene').mockReturnValue(makeScene('roamScene') as any);
    (svc as any).setupListeners();

    svc.currentBaseScene = makeScene('manualScene');
    svc.isSwitchingScene = true;
    svc.activeSwitchOrigin = 'manual';
    svc.isFading = true;
    svc.isActuallyPlaying = true;

    await fireQueueEnded();

    expect(roamSpy).not.toHaveBeenCalled();
    expect(svc.isFading).toBe(true);           // 修复前：被 L529 强制释放为 false → 红
    expect(svc.isSwitchingScene).toBe(true);
    expect(svc.isActuallyPlaying).toBe(true);  // 修复前：被 L496 置 false → 红
    expect(svc.currentBaseScene?.id).toBe('manualScene');
    expect(playSceneSpy.mock.calls.some((c: any[]) => c[0]?.id === 'roamScene')).toBe(false);
  });

  it('T-G: 已有手动请求排队（无在途切换）时 Ended 也直接返回，不动锁与排队请求', async () => {
    jest.spyOn(sceneRoamManager, 'getIsRoaming').mockReturnValue(true);
    const roamSpy = jest.spyOn(sceneRoamManager, 'getNextRoamScene').mockReturnValue(makeScene('roamScene') as any);
    (svc as any).setupListeners();

    // 白盒模拟：seamlessSwitch 持锁（activeSwitchOrigin=null），手动请求已排队
    svc.currentBaseScene = makeScene('scene0');
    svc.isSwitchingScene = true;
    svc.activeSwitchOrigin = null;
    svc.isFading = true;
    svc.pendingSwitch = { scene: makeScene('manualQueued'), options: undefined };

    await firePlaybackState(TrackState.Ended);

    expect(roamSpy).not.toHaveBeenCalled();               // 修复前：被调用 → 红
    expect(svc.pendingSwitch?.scene.id).toBe('manualQueued'); // 排队的手动请求原封不动
    expect(svc.isFading).toBe(true);                      // 修复前：被强制释放 → 红
    expect(svc.currentBaseScene?.id).toBe('scene0');      // 场景不被事件扰动
  });
});