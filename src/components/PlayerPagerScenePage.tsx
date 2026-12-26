/**
 * PlayerPagerScenePage — 沉浸式播放器 PagerView 单页场景页（抖音式上下滑动切场景 v1.0）。
 *
 * 从 ImmersivePlayerNew 原 renderScenePage 抽出并按 scene 参数化：
 * - 每页渲染自己场景的背景/标题/控制区；滑动过渡由 PagerView（vertical）负责，不再交叉淡化。
 * - 就绪状态以磁盘真相 isDownloaded 为唯一判据，SceneDownloadStore tick 驱动响应式复核；
 *   未就绪页只渲染背景 + 标题 + 下载按钮（不切音频、不自动下载，下载仅由用户点按触发）。
 * - 背景呼吸动画每页独立（配置由父组件按 scene.id 传入）。
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  StyleSheet,
  Text,
  TouchableOpacity,
  Animated,
  ActivityIndicator,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import Icon from 'react-native-vector-icons/Ionicons';
import { Scene, getSceneBackground } from '../constants/scenes';
import InteractiveButtons from './InteractiveButtons';
import QuickPresets from './QuickPresets';
import { subscribeSceneDownloadChanged, getSceneDownloadState } from '../utils/SceneDownloadStore';

export interface PlayerPagerScenePageProps {
  scene: Scene;
  /** 音频当前是否正播放本页场景（决定播放按钮图标与加载态归属） */
  isAudioScene: boolean;
  isPlaying: boolean;
  isLoading: boolean;
  isRoaming: boolean;
  isLooping: boolean;
  activeSmallSceneIds: string[];
  globalAmbientScenes: Scene[];
  insetsTop: number;
  insetsBottom: number;
  /** 背景呼吸动画配置（父组件 getBreathingConfig(scene.id)） */
  breathingConfig: { duration: number; maxScale: number };
  onPlayPress: (scene: Scene) => void;
  onRoamingToggle: () => void;
  onLoopToggle: () => void;
  onPickerPress: () => void;
  onBackPress: () => void;
  onDownloadPress: (scene: Scene) => void;
}

/** 场景音频就绪状态：磁盘真相（isDownloaded）为唯一判据 + store tick 响应式复核 */
function useSceneAudioReady(sceneId: string) {
  const [ready, setReady] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let mounted = true;
    const refreshFromDisk = () => {
      import('../services/DownloaderService')
        .then(({ isDownloaded }) => isDownloaded(sceneId))
        .then((ok) => {
          if (!mounted) return;
          setReady(ok);
          if (ok) {
            setDownloading(false);
            setFailed(false);
          }
        })
        .catch(() => {});
    };
    refreshFromDisk();
    const unsubscribe = subscribeSceneDownloadChanged(sceneId, () => {
      if (!mounted) return;
      const st = getSceneDownloadState(sceneId);
      if (st) {
        setDownloading(st.status === 'downloading' || st.status === 'waiting');
        setProgress(st.progress);
        setFailed(st.status === 'error');
      }
      refreshFromDisk(); // store 是内存账本，磁盘是唯一真相 → 每次 tick 复核
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [sceneId]);

  return { ready, downloading, progress, failed };
}

const PlayerPagerScenePage: React.FC<PlayerPagerScenePageProps> = ({
  scene,
  isAudioScene,
  isPlaying,
  isLoading,
  isRoaming,
  isLooping,
  activeSmallSceneIds,
  globalAmbientScenes,
  insetsTop,
  insetsBottom,
  breathingConfig,
  onPlayPress,
  onRoamingToggle,
  onLoopToggle,
  onPickerPress,
  onBackPress,
  onDownloadPress,
}) => {
  const { t } = useTranslation();
  const { ready, downloading, progress, failed } = useSceneAudioReady(scene.id);

  // 背景呼吸感缩放动画（每页独立；与原父组件实现一致，useNativeDriver）
  const bgScaleAnim = useRef(new Animated.Value(1.0)).current;
  useEffect(() => {
    bgScaleAnim.setValue(1.0);
    const breathingLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(bgScaleAnim, {
          toValue: breathingConfig.maxScale,
          duration: breathingConfig.duration,
          useNativeDriver: true,
        }),
        Animated.timing(bgScaleAnim, {
          toValue: 1.0,
          duration: breathingConfig.duration,
          useNativeDriver: true,
        }),
      ])
    );
    breathingLoop.start();
    return () => breathingLoop.stop();
  }, [scene.id, breathingConfig]);

  // 【⚡️ 重新获取背景图】确保东方/西方场景使用最新分类配置（与原 renderScenePage 一致）
  const bgSource = (scene.id.startsWith('oriental_') || scene.id.startsWith('western_church_'))
    ? (getSceneBackground(scene.id, scene.category) || scene.backgroundSource)
    : scene.backgroundSource;

  // 占位色（与原 placeholderColor 规则一致）
  const placeholderColor = (scene.id.includes('ocean') || scene.id.includes('deep_sea'))
    ? '#001a33'
    : scene.id.includes('forest')
      ? '#1a2e1a'
      : '#121212';

  const playIcon = isAudioScene && isPlaying ? 'pause' : 'play';

  return (
    <View style={[styles.page, { backgroundColor: '#000' }]}>
      {/* 背景图（单层；滑动过渡由 PagerView 负责，不再交叉淡化） */}
      <Animated.View style={[styles.backgroundImage, { opacity: 1 }]}>
        {bgSource ? (
          <Animated.Image
            key={bgSource.uri || 'placeholder'}
            source={bgSource}
            style={[
              StyleSheet.absoluteFillObject,
              { width: '100%', height: '100%', transform: [{ scale: bgScaleAnim }] },
            ]}
            fadeDuration={0}
            resizeMode="cover"
          />
        ) : (
          <View style={[StyleSheet.absoluteFillObject, { backgroundColor: placeholderColor }]} />
        )}
      </Animated.View>

      <View style={styles.backgroundOverlay} />

      <View style={[styles.mainContainer, { paddingTop: insetsTop + 10, paddingBottom: insetsBottom + 20 }]}>
        {/* Header */}
        <View style={styles.header}>
          <TouchableOpacity onPress={onBackPress} style={styles.backButton}>
            <Icon name="chevron-down" size={32} color="#FFF" />
          </TouchableOpacity>
        </View>

        <Text style={styles.sceneTitle} numberOfLines={1} adjustsFontSizeToFit>
          {t(`scenes.${scene.id}.title`, { defaultValue: scene.title })}
        </Text>

        {ready ? (
          <>
            {/* 交互按钮（全局环境音，场景无关） */}
            <InteractiveButtons
              globalAmbientScenes={globalAmbientScenes}
              activeSmallSceneIds={activeSmallSceneIds}
            />

            {/* 底部控制 */}
            <View style={styles.bottomSection}>
              <View style={styles.actionRow}>
                {/* Shuffle 按钮 */}
                <View style={styles.modeButtonWrapper}>
                  <TouchableOpacity
                    style={[styles.modeButton, isRoaming && styles.modeButtonActive]}
                    onPress={onRoamingToggle}
                    activeOpacity={0.8}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <Icon
                      name={isRoaming ? 'shuffle' : 'shuffle-outline'}
                      size={22}
                      color={isRoaming ? '#6C5DD3' : 'rgba(255,255,255,0.5)'}
                    />
                  </TouchableOpacity>
                  {isRoaming && (
                    <View style={styles.statusBadge}>
                      <Text style={styles.statusBadgeText}>●</Text>
                    </View>
                  )}
                </View>

                {/* Loop 按钮 */}
                <View style={styles.loopButtonWrapper}>
                  <TouchableOpacity
                    style={[styles.loopButton, isLooping && !isRoaming && styles.loopButtonActive]}
                    onPress={onLoopToggle}
                    activeOpacity={0.8}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    disabled={isRoaming}
                  >
                    <Icon
                      name={isLooping && !isRoaming ? 'repeat' : 'repeat-outline'}
                      size={22}
                      color={isLooping && !isRoaming ? '#6C5DD3' : isRoaming ? 'rgba(255,255,255,0.2)' : 'rgba(255,255,255,0.5)'}
                    />
                  </TouchableOpacity>
                  {!isRoaming && isLooping && (
                    <View style={styles.statusBadge}>
                      <Text style={styles.statusBadgeText}>●</Text>
                    </View>
                  )}
                </View>

                {/* 场景选择（抽屉） */}
                <TouchableOpacity
                  style={styles.scenePickerButton}
                  onPress={onPickerPress}
                  activeOpacity={0.8}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Icon name="grid-outline" size={20} color="#FFF" />
                </TouchableOpacity>
              </View>

              {/* 8-BAND EQ 快速预设（一键应用） */}
              <QuickPresets />

              {/* 播放/暂停：音频已在此场景 → 播放/暂停；否则 → 切换到此场景（自动起播） */}
              <TouchableOpacity
                style={[styles.playButton, isLoading && isAudioScene && styles.playButtonDisabled]}
                onPress={() => onPlayPress(scene)}
                activeOpacity={0.8}
                disabled={isLoading && isAudioScene}
              >
                {isLoading && isAudioScene ? (
                  <ActivityIndicator size="small" color="#ffffff" />
                ) : (
                  <Icon
                    name={playIcon}
                    size={40}
                    color="#FFF"
                    style={{ marginLeft: 5 }}
                  />
                )}
              </TouchableOpacity>
            </View>
          </>
        ) : (
          /* 【未下载】只显示背景 + 标题 + 下载按钮：不切音频、不自动下载 */
          <View style={styles.downloadSection}>
            <TouchableOpacity
              style={styles.downloadButton}
              onPress={() => onDownloadPress(scene)}
              activeOpacity={0.8}
              disabled={downloading}
            >
              {downloading ? (
                <ActivityIndicator size="small" color="#6C5DD3" />
              ) : (
                <Icon name={failed ? 'refresh-outline' : 'cloud-download-outline'} size={22} color="#FFF" />
              )}
              <Text style={styles.downloadButtonText}>
                {downloading ? `下载中 ${progress}%` : failed ? '下载失败 · 点按重试' : '下载音频'}
              </Text>
            </TouchableOpacity>
            <Text style={styles.downloadHint}>此场景尚未下载，下载后即可播放</Text>
          </View>
        )}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  page: { flex: 1, overflow: 'hidden' },
  backgroundImage: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 0,
  },
  backgroundOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.6)',
    zIndex: 1,
  },
  mainContainer: {
    flex: 1,
    justifyContent: 'space-between',
    zIndex: 2,
  },
  header: {
    minHeight: 60,
    paddingHorizontal: 20,
    justifyContent: 'center',
  },
  backButton: {
    width: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sceneTitle: {
    color: '#fff',
    fontSize: 28,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 12,
  },
  downloadSection: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 12,
  },
  downloadButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 24,
    paddingVertical: 14,
    backgroundColor: 'rgba(108,93,211,0.85)',
    borderRadius: 28,
  },
  downloadButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  downloadHint: {
    color: 'rgba(255,255,255,0.55)',
    fontSize: 13,
  },
  bottomSection: {
    paddingTop: 12,
    paddingBottom: 60,
    paddingHorizontal: 24,
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'flex-end',
    width: '100%',
    zIndex: 3,
    gap: 12,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 8,
  },
  loopButton: {
    padding: 10,
    minWidth: 44,
    minHeight: 44,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loopButtonActive: {
    backgroundColor: 'rgba(108,93,211,0.2)',
  },
  modeButton: {
    padding: 10,
    minWidth: 44,
    minHeight: 44,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeButtonActive: {
    backgroundColor: 'rgba(108,93,211,0.2)',
  },
  modeButtonWrapper: {
    position: 'relative',
  },
  loopButtonWrapper: {
    position: 'relative',
  },
  statusBadge: {
    position: 'absolute',
    top: -2,
    right: -2,
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#6C5DD3',
    justifyContent: 'center',
    alignItems: 'center',
  },
  statusBadgeText: {
    color: '#FFF',
    fontSize: 8,
    fontWeight: 'bold',
  },
  scenePickerButton: {
    padding: 12,
    backgroundColor: 'rgba(255,255,255,0.15)',
    borderRadius: 30,
  },
  playButton: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: 'rgba(255,255,255,0.15)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  playButtonDisabled: { backgroundColor: 'rgba(255,255,255,0.05)' },
});

export default PlayerPagerScenePage;