import * as RNFS from '@dr.pogodin/react-native-fs';
import SFXPlayer from './SFXPlayer';
import { AUDIO_MAP, AMBIENT_RESOURCES, getDownloadUrl } from '../constants/audioAssets';

const getValidUrl = (path: string): string => {
  if (!path) return '';
  if (path.startsWith('http')) return path;
  const cleanPath = path.replace('file://', '').replace(/^\/+/, '');
  return `file:///${cleanPath}`;
};

export type RecordShopLayer = 'rain' | 'vinyl' | 'sfx';

export interface RecordShopVolumes {
  rain: number;
  vinyl: number;
  sfx: number;
}

const DEFAULT_VOLUMES: RecordShopVolumes = {
  rain: 0.8,
  vinyl: 0.3,
  sfx: 0.6,
};

const VINYL_CRACKLE_SOUND_ID = 'record_shop_vinyl_crackle';

const RANDOM_SFX_POOL: string[] = [
  AMBIENT_RESOURCES.RECORD_SHOP_DOOR_CHIME,
  AMBIENT_RESOURCES.RECORD_SHOP_FOOTSTEPS,
  AMBIENT_RESOURCES.RECORD_SHOP_RADIO_TUNING,
  AMBIENT_RESOURCES.RECORD_SHOP_VINYL_POP,
];

const SFX_INTERVALS_MS: number[] = [10000, 15000, 20000, 25000, 30000, 35000];

class RecordShopAudioManager {
  private static instance: RecordShopAudioManager;
  private sfxPlayer: SFXPlayer;
  private volumes: RecordShopVolumes = { ...DEFAULT_VOLUMES };
  private isActive: boolean = false;
  private randomSFXTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor() {
    this.sfxPlayer = SFXPlayer.getInstance();
  }

  static getInstance(): RecordShopAudioManager {
    if (!RecordShopAudioManager.instance) {
      RecordShopAudioManager.instance = new RecordShopAudioManager();
    }
    return RecordShopAudioManager.instance;
  }

  getVolumes(): RecordShopVolumes {
    return { ...this.volumes };
  }

  setLayerVolume(layer: RecordShopLayer, volume: number): void {
    this.volumes[layer] = Math.max(0, Math.min(1, volume));

    if (layer === 'vinyl' && this.isActive) {
      this.sfxPlayer.setVolume(VINYL_CRACKLE_SOUND_ID, this.volumes.vinyl);
    }
  }

  getLayerVolume(layer: RecordShopLayer): number {
    return this.volumes[layer];
  }

  async start(): Promise<void> {
    if (this.isActive) return;
    this.isActive = true;

    console.log('[RecordShopAudioManager] 🎵 启动老唱片店场景音频');

    try {
      const crackleFilename = AMBIENT_RESOURCES.RECORD_SHOP_CRACKLE;
      const crackleLocalPath = AUDIO_MAP[crackleFilename] || '';

      let cracklePath = crackleLocalPath;
      if (crackleLocalPath) {
        const cleanPath = crackleLocalPath.replace('file://', '');
        const exists = await RNFS.exists(cleanPath);
        if (!exists) {
          console.warn('[RecordShopAudioManager] ⚠️ Vinyl crackle 本地文件不存在，使用远程 URL');
          cracklePath = getDownloadUrl('life_record_shop_vinyl_crackle')[0];
        } else {
          cracklePath = getValidUrl(crackleLocalPath);
        }
      } else {
        cracklePath = getDownloadUrl('life_record_shop_vinyl_crackle')[0];
      }

      // 【D2 修复】exists await 回包后复查 isActive：若 stop() 在 await 窗口到达
      // （start 未完成用户已离开 record_shop），不再起播，避免 crackle 泄漏在播
      if (!this.isActive) {
        console.log('[RecordShopAudioManager] ⚠️ start 被 stop 中断（exists 窗口），放弃起播');
        return;
      }

      if (!cracklePath) {
        console.error('[RecordShopAudioManager] ❌ 无法获取 vinyl crackle 音频路径');
        return;
      }

      await this.sfxPlayer.play(cracklePath, VINYL_CRACKLE_SOUND_ID);
      this.sfxPlayer.setVolume(VINYL_CRACKLE_SOUND_ID, this.volumes.vinyl);
      console.log('[RecordShopAudioManager] ✅ Vinyl crackle 循环播放已启动');

      // 【D2 修复】play await 回包后复查 isActive：若 stop() 在起播窗口到达，
      // crackle 已实际起播 → 必须补停，避免离开后残留声音
      if (!this.isActive) {
        console.log('[RecordShopAudioManager] ⚠️ start 被 stop 中断（play 窗口），补停 crackle');
        try {
          this.sfxPlayer.stop(VINYL_CRACKLE_SOUND_ID);
        } catch (e) {
          console.error('[RecordShopAudioManager] ❌ 补停 vinyl crackle 失败:', e);
        }
        return;
      }

      this.scheduleRandomSFX();
      console.log('[RecordShopAudioManager] ✅ 随机 SFX 定时器已启动');
    } catch (error) {
      console.error('[RecordShopAudioManager] ❌ 启动失败:', error);
    }
  }

  async stop(): Promise<void> {
    if (!this.isActive) return;
    this.isActive = false;

    console.log('[RecordShopAudioManager] 🛑 停止老唱片店场景音频');

    try {
      // 【🔑 修复 #3】await 确保 SFXPlayer.stop() 完全完成
      // vinyl crackle 是循环播放（setNumberOfLoops(-1)），stop() 后播放完成回调不会触发，
      // 所以必须手动释放资源，防止内存泄漏
      this.sfxPlayer.stop(VINYL_CRACKLE_SOUND_ID);
      console.log('[RecordShopAudioManager] ✅ Vinyl crackle 已停止');
    } catch (e) {
      console.error('[RecordShopAudioManager] ❌ 停止 vinyl crackle 失败:', e);
    }

    if (this.randomSFXTimer) {
      clearTimeout(this.randomSFXTimer);
      this.randomSFXTimer = null;
    }
    console.log('[RecordShopAudioManager] ✅ 随机 SFX 定时器已取消');
  }

  private scheduleRandomSFX(): void {
    if (!this.isActive) return;

    const randomInterval =
      SFX_INTERVALS_MS[Math.floor(Math.random() * SFX_INTERVALS_MS.length)];

    this.randomSFXTimer = setTimeout(() => {
      if (!this.isActive) return;
      this.playRandomSFX();
      this.scheduleRandomSFX();
    }, randomInterval);
  }

  private async resolveSFXPath(filename: string): Promise<string> {
    const localPath = AUDIO_MAP[filename] || '';
    if (localPath) {
      const cleanPath = localPath.replace('file://', '');
      const exists = await RNFS.exists(cleanPath);
      if (exists) {
        return getValidUrl(localPath);
      }
    }
    return getDownloadUrl(this.getSFXSceneId(filename))[0];
  }

  private getSFXSceneId(filename: string): string {
    const map: Record<string, string> = {
      [AMBIENT_RESOURCES.RECORD_SHOP_DOOR_CHIME]: 'life_record_shop_door_chime',
      [AMBIENT_RESOURCES.RECORD_SHOP_FOOTSTEPS]: 'life_record_shop_footsteps',
      [AMBIENT_RESOURCES.RECORD_SHOP_VINYL_POP]: 'life_record_shop_vinyl_pop',
      [AMBIENT_RESOURCES.RECORD_SHOP_RADIO_TUNING]: 'life_record_shop_radio_tuning',
    };
    return map[filename] || '';
  }

  private async playRandomSFX(): Promise<void> {
    const randomFilename =
      RANDOM_SFX_POOL[Math.floor(Math.random() * RANDOM_SFX_POOL.length)];

    try {
      const sfxPath = await this.resolveSFXPath(randomFilename);
      if (!sfxPath) {
        console.warn('[RecordShopAudioManager] ⚠️ 无法获取随机 SFX 路径');
        return;
      }

      const sfxId = `record_shop_sfx_${Date.now()}`;
      await this.sfxPlayer.playOneShot(sfxPath, sfxId, this.volumes.sfx);
      console.log('[RecordShopAudioManager] ✅ 随机 SFX 播放:', sfxId);
    } catch (error) {
      console.error('[RecordShopAudioManager] ❌ 随机 SFX 播放失败:', error);
    }
  }
}

export const recordShopAudioManager = RecordShopAudioManager.getInstance();
