/* eslint-env jest */
/**
 * 【D4 加固 · 行为规格】NetworkGateService.allowCellular 必须发出 WIFI_PROMPT_RESOLVED
 *
 * 背景：弹窗组件 WifiDownloadPrompt 的 visible 仅由 RESOLVED 事件（或本地关闭）驱动。
 * 旧实现 allowCellular() 把 RESOLVED 门控在 hasPending（`if (hasPending) resumeAll()`），
 * 无挂起任务时不发事件 → 组件侧若缺本地关闭则弹窗永久卡死。
 * 规格：hasPending=false / true 两种状态都必须恰好发出一次 RESOLVED（不双发）。
 */
import { DeviceEventEmitter } from 'react-native';
import NetworkGateService, { WIFI_PROMPT_RESOLVED } from '../NetworkGateService';

describe('NetworkGateService.allowCellular · RESOLVED 必发', () => {
  let resolvedSpy: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    resolvedSpy = jest.fn();
    DeviceEventEmitter.addListener(WIFI_PROMPT_RESOLVED, resolvedSpy);
    // 单例跨用例复位（白盒：私有字段）
    (NetworkGateService as any).cellularAllowed = false;
    (NetworkGateService as any).hasPending = false;
    (NetworkGateService as any).promptDismissed = false;
  });

  afterEach(() => {
    DeviceEventEmitter.removeAllListeners(WIFI_PROMPT_RESOLVED);
  });

  it('无挂起任务（hasPending=false）时也发 RESOLVED（加固点）', () => {
    NetworkGateService.allowCellular();
    expect(resolvedSpy).toHaveBeenCalledTimes(1);
    expect((NetworkGateService as any).cellularAllowed).toBe(true);
  });

  it('有挂起任务（hasPending=true）走 resumeAll：发一次 RESOLVED 且清空 hasPending（不双发）', () => {
    (NetworkGateService as any).hasPending = true;
    NetworkGateService.allowCellular();
    expect(resolvedSpy).toHaveBeenCalledTimes(1);
    expect((NetworkGateService as any).hasPending).toBe(false);
    expect((NetworkGateService as any).cellularAllowed).toBe(true);
  });
});