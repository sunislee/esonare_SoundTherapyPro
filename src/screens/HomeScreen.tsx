import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import {
  Animated,
  PanResponder,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  Dimensions,
  InteractionManager,
  Easing,
  Alert,
  findNodeHandle,
  ActivityIndicator,
  ImageBackground,
  DeviceEventEmitter,
  ScrollView,
  ToastAndroid,
  AppState,
} from 'react-native';

// 【🔥 v3】useSyncExternalStore — 订阅 DeviceEventEmitter，只在真实事件发生时触发重渲染
function useDeviceEventSubscription(eventType: string) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(eventType, () => setTick(v => v + 1));
    return () => sub.remove();
  }, [eventType]);
  return tick;
}
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect } from '@react-navigation/native';
import AudioService from '../services/AudioService';
import { RainDrop } from '../components/RainDrop';
import { SCENES, Scene, SceneCategory, getSceneBackground, isValidSceneId, SCENE_ID_SET } from '../constants/scenes';
import { assetMap } from '../constants/assetMap';
import { useNavigation } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/MainNavigator';
import { useAudio } from '../context/AudioContext';
import Icon from 'react-native-vector-icons/Ionicons';
import NoiseLabIcon from '../components/NoiseLabIcon';
import NoiseLabModal from '../screens/NoiseCancellationExperiment';
// 规则推荐引擎（纯离线打分，无网络、无后端）
import RecommendationEngine, { getSceneVisual, RECENT_SCENES_KEY } from '../services/RecommendationEngine';
// ✅ 使用 React Native 原生 ScrollView（移除 gesture-handler 依赖）
import { Typography } from '../theme/Typography';
import { useTranslation } from 'react-i18next';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { useBackHandler } from '../hooks/useBackHandler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { subscribeSceneDownloadChanged, getSceneDownloadState, tickScene } from '../utils/SceneDownloadStore';
import { sceneRoamManager } from '../services/SceneRoamManager';
import { checkSceneResourceStatus, getAllSceneStatuses, initializeResources } from '../services/ResourceStatusManager';
// 【item2 限流横幅】订阅下载引擎的熔断暂停事件（"网络较慢，稍后会自动继续"）
import { NETWORK_THROTTLE_EVENT, isAutoBatchPaused, DownloaderServiceInstance } from '../services/DownloaderService';
import { mapDownloaderStatusToSceneState } from '../utils/downloadStatusMapping';
import { resolveSceneCardStatus } from '../utils/sceneCardStatus';
import { ensureBuiltinReadyWithRetry, abortBuiltinRetry, wakeBuiltinRetries, DEFAULT_BUILTIN_RETRY_SCHEDULE } from '../utils/builtinReadiness';
import OfflineService from '../services/OfflineService';
import NetworkGateService from '../services/NetworkGateService';
import { AUDIO_MANIFEST, isBuiltinScene } from '../constants/audioAssets';
import ToastUtil from '../utils/ToastUtil';
import { checkNoiseResourcesReady, getNoiseResourceFiles } from '../services/NoiseResourceChecker';
import { downloadTargetFilesAsync } from './ResourceDownloadScreen';

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');
const ITEM_WIDTH = SCREEN_WIDTH - 40;
const BUTTON_SIZE = 80;

// 【辅助函数】Set 内容比对
const setsAreEqual = (a: Set<string>, b: Set<string>) => 
  a.size === b.size && [...a].every(x => b.has(x));

// 【状态持久化】Shuffle 模式存储 Key
const SHUFFLE_STATE_KEY = '@soundtherapy/shuffle_state';

// 【语义化 Icon 映射】
const CATEGORY_ICONS: Record<string, string> = {
  'Oriental': '🏯',
  'WesternChurch': '⛪',
  'Nature': '🌿',
  'Healing': '💜',
  'Brainwave': '🧠',
  'Life': '🏠',
  'Sleep': '🌙',
};

const getCategoryIcon = (category: string): string => {
  return CATEGORY_ICONS[category] || '🎵';
};

// 【主题色映射】
const CATEGORY_COLORS: Record<string, string> = {
  'Oriental': 'rgba(200, 180, 140, 0.12)',
  'WesternChurch': 'rgba(180, 190, 210, 0.12)',
  'Nature': 'rgba(100, 160, 120, 0.12)',
  'Healing': 'rgba(160, 130, 200, 0.12)',
  'Brainwave': 'rgba(100, 150, 200, 0.12)',
  'Life': 'rgba(200, 160, 130, 0.12)',
  'Sleep': 'rgba(120, 130, 190, 0.12)',
};

const getCategoryColor = (category: string): string => {
  return CATEGORY_COLORS[category] || 'rgba(255, 255, 255, 0.08)';
};

// 抽离 SceneItem 组件
const SceneItem = React.memo(({ 
  item, isPlaying, currentBaseSceneId, togglePlayback, navigation, 
  isFocused, scrollOffset, scrollViewRef, isResourceReady,
  globalProgress,  // { progress, status, isPriority }
  onBoostPriority,  // (sceneId) => void
  stateVersion,    // 【关键】强制刷新计数器
  lockedIds        // 【🔥🔥🔥 v8 双向锁定集合】同时锁住新旧两个场景
}: any) => {
  const scaleAnim = useRef(new Animated.Value(1)).current;

  // ════════════════════════════════════════════════════════
  // 【三态定义】
  // 1. Idle / NotStarted: progress = 0, status = 'idle' -> 显示下载按钮
  // 2. Downloading: 0 < progress < 100 -> 显示进度条 + 灰色占位图 + 禁用点击
  // 3. Ready: progress = 100 -> 显示真实缩略图 + 解锁点击
  // ════════════════════════════════════════════════════════
  // 【统一真相源 · 消灭双轨】卡片就绪的唯一判据是磁盘真相 isResourceReady(=OfflineService.readyIds.has)。
  //   globalProgress(SceneDownloadStore) 仅供 resolveSceneCardStatus 细分「未就绪副文案」(error/idle)，
  //   绝不再派生任何独立的 ready 布尔——否则又会出现「store 说 ready、磁盘说没有」的双轨背离。
  const downloadProgress = globalProgress?.progress || 0;
  const downloadStatus = globalProgress?.status || 'idle';
  /** 【单一就绪判定】卡片状态 / 点击门控 / 播放入口三处只读这一个值。 */
  const ready = isResourceReady === true;
  
  const highlightAnim = useRef(new Animated.Value(0)).current;
  const [isPressed, setIsPressed] = useState(false);
   const [itemY, setItemY] = useState<number | null>(null);
   const [hasAnimated, setHasAnimated] = useState(false);
   const viewRef = useRef<View>(null);
   const { t } = useTranslation();

    // 【🔥 v3 修复】背景图就绪事件订阅 — 替代 refreshKey interval。
    // subscribe 在 DeviceManager.subscribe() 时绑定，return unsubscribe() 移除，
    // 每次 SceneItem mount/unmount（滚动回收）安全注册/注销，无内存泄漏。
    const bgReadyTick = useDeviceEventSubscription('backgroundImagesReady');
  
  // 【单例获取播放状态】
  const directState = useMemo(() => {
    try {
      const service = AudioService.getInstance() as any;
      if (service) {
        const realIsPlaying = service.isActuallyPlaying;
        const realSceneId = service.getCurrentBaseSceneId();
        return { isPlaying: realIsPlaying, sceneId: realSceneId, success: true };
      }
    } catch (e: any) {
      console.error('[SceneItem] ❌ [状态获取失败]', e?.message || e);
    }
    return { isPlaying: null, sceneId: null, success: false };
  }, [stateVersion]);
  
  const finalPlaying = directState.success ? directState.isPlaying : isPlaying;
  const finalSceneId = directState.success ? directState.sceneId : (currentBaseSceneId ?? null);
  const isThisPlaying = finalPlaying && finalSceneId === item.id;
  
  // 【状态驱动 UI - 激活态判定】
  const isActive = (() => {
    if (lockedIds && lockedIds.has(item.id)) {
      return true;
    }
    return isThisPlaying;
  })();

  const triggerHaptic = useCallback((type: 'light' | 'heavy' = 'light') => {
    ReactNativeHapticFeedback.trigger(type === 'heavy' ? 'impactHeavy' : 'impactLight', { enableVibrateFallback: true });
  }, []);

  // 【核心】处理点击事件 - 单一真相门控：可播(磁盘真相)才进播放器，否则只加速下载。
  const handlePress = useCallback(() => {
    console.log(`[SceneItem] 👆 [handlePress] ${item.id} ready=${ready} downloadStatus=${downloadStatus}`);

    triggerHaptic();

    if (ready) {
      // 【唯一门控】磁盘真相判定可播 → 导航。内置场景图未下完亦可播（ready 只看音频落盘）。
      console.log(`[SceneItem] ✅ [handlePress] 资源就绪(磁盘真相)，导航到播放器: ${item.id}`);
      if (item.id.includes("breath")) navigation.navigate("BreathDetail", { sceneId: item.id });
      else navigation.navigate("ImmersivePlayer", { sceneId: item.id });
    } else {
      // 【未就绪 · 绝不进播放器】统一真相下 ready=false 即「磁盘无可播文件」。点击只加速准备
      //   (prioritizeScene：内置=abort 慢阶段+快阶段重入 / CDN=优先下载) + 诚实 toast。
      console.log(`[SceneItem] ⬇️ [handlePress] 未就绪 → 优先下载(不进播放器): ${item.id}`);
      if (onBoostPriority) onBoostPriority(item.id);
      // 【A · stalled 点按重试】attemptsExhausted 时诚实告知「本地准备受阻」而非误导"正在下载"——
      //   点击本身已触发快阶段重入，故文案是「正在重试」而非死局。
      ToastAndroid.show(
        globalProgress?.attemptsExhausted ? '本地准备受阻，正在重试' : '资源正在下载，请稍候',
        ToastAndroid.SHORT,
      );
      triggerHaptic("heavy");
    }
  }, [item.id, ready, downloadStatus, globalProgress, onBoostPriority, triggerHaptic, navigation]);

  useEffect(() => {
    return () => {
      if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
    };
  }, []);
  
  const progressIntervalRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (isFocused && !hasAnimated && itemY !== null) {
      const isVisible = scrollOffset + SCREEN_HEIGHT > itemY + 20 && scrollOffset < itemY + 110;
      if (isVisible) {
        setHasAnimated(true);
        Animated.sequence([
          Animated.timing(highlightAnim, { toValue: 1, duration: 800, useNativeDriver: true }),
          Animated.timing(highlightAnim, { toValue: 0, duration: 800, useNativeDriver: true }),
          Animated.timing(highlightAnim, { toValue: 1, duration: 800, useNativeDriver: true }),
          Animated.timing(highlightAnim, { toValue: 0, duration: 800, useNativeDriver: true }),
        ]).start();
      }
    }
  }, [isFocused, hasAnimated, itemY, scrollOffset]);

  const highlightScale = highlightAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 1.05] });
  const highlightOpacity = highlightAnim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.6] });
  
  // 【缩略图逻辑 - 修复版】优先使用 backgroundSource，避免空 assetMap 导致的缩略图丢失
  const getThumbnailSource = (sceneItem: any, ready: boolean): any => {
    const originalId = sceneItem.id;
    
    // 对于 oriental_ 和 western_church_ 开头的场景，重新获取最新的 backgroundSource
    if (sceneItem.id.startsWith('oriental_') || sceneItem.id.startsWith('western_church_')) {
      const freshBg = getSceneBackground(sceneItem.id, sceneItem.category);
      if (freshBg) return freshBg;
    }
    
    // 【🔥🔥🔨 关键修复】优先使用 scenes.ts 的 getSceneBackground() 返回的 backgroundSource
    if (sceneItem.backgroundSource) {
      const bgSource = sceneItem.backgroundSource;
      
      // 支持三种格式：require() 数字、file:// URI、http URL
      if (typeof bgSource === 'number') return bgSource;
      if (bgSource?.uri?.startsWith('file://')) return bgSource;
      if (bgSource?.uri?.startsWith('http')) return bgSource;
    }
    
    // fallback: 检查 assetMap（如果有的话）
    const sanitizedId = originalId.replace(/^0+/, '');
    const assetMapAny = assetMap as any;
    const lookupKey = assetMapAny[originalId] ? originalId : (assetMapAny[sanitizedId] ? sanitizedId : null);
    
    if (lookupKey && assetMapAny[lookupKey]) {
      console.log(`[SceneItem] ✅ getThumbnailSource: ${sceneItem.id} - 从 assetMap 找到`);
      return assetMapAny[lookupKey];
    }
    
    console.log(`[SceneItem]  getThumbnailSource: ${sceneItem.id} - 无可用缩略图源`);
    return null;
  };

  return (
    <View
      ref={viewRef}
      style={styles.cardWrapper}
      // 【🔥 v3】移除 refreshKey — 改用 onLayout + backgroundImagesReady 事件重建
      onLayout={() => {
        if (viewRef.current && scrollViewRef.current) {
          const scrollNode = findNodeHandle(scrollViewRef.current);
          if (scrollNode) {
            viewRef.current.measureLayout(scrollNode, (_x, y) => setItemY(y), () => {});
          }
        }
      }}
    >
      <Animated.View style={[styles.cardContainer, { transform: [{ scale: scaleAnim }] }]}>
        <View style={styles.cardClip}>
          {isFocused && (
            <Animated.View 
              pointerEvents="none" 
              style={[styles.memoryHighlight, { opacity: highlightOpacity, transform: [{ scale: highlightScale }] }]} 
            />
          )}
          <TouchableOpacity
            activeOpacity={1}
            style={[
              styles.card, 
              isPressed && styles.cardPressed,
              isActive && styles.cardActive
            ]}
            onPressIn={() => {
              setIsPressed(true);
              Animated.spring(scaleAnim, { toValue: 0.96, useNativeDriver: true }).start();
            }}
            onPressOut={() => {
              setIsPressed(false);
              Animated.spring(scaleAnim, { toValue: 1, useNativeDriver: true }).start();
            }}
            onPress={handlePress}  // 【🔥🔥🔨 关键修复】始终允许点击，不禁用！
          >
            <View style={styles.cardInner}>
              <View style={[styles.cardBg, { backgroundColor: 'rgba(30, 30, 30, 0.6)' }, isActive && styles.cardBgActive]} />
              
              {/* 【左侧缩略图 - 三态驱动】 */}
              {(() => {
                // 【统一态】无论下载中/空闲，图片未就绪时一律用语义化渐变色占位块（引擎现成 category 色）。
                //   装饰性背景图不再阻塞状态、也不再显示转圈——能否播放才是唯一标准。
                const thumbSource = getThumbnailSource(item, ready);
                const hasSource = thumbSource !== null;

                if (hasSource) {
                  return (
                    <ImageBackground
                      source={thumbSource}
                      style={styles.thumbnail}
                      resizeMode="cover"
                      imageStyle={styles.thumbnailRadius}
                      // 【🔥 v3】key 改用 bgReadyTick（useSyncExternalStore 事件计数），
               // 背景图下载完成时 ImageBackground 重建 → RN 重新统计图片尺寸
               key={`thumb-${item.id}-${ready ? 'ready' : 'pending'}-${bgReadyTick}`}
                    />
                  );
                }

                return (
                  <View style={[styles.thumbnailPlaceholder, { backgroundColor: getCategoryColor(item.category) }]}>
                    <Text style={styles.placeholderIcon}>{getCategoryIcon(item.category)}</Text>
                  </View>
                );
              })()}
              
              {/* 【中间信息区 - 三态驱动】 */}
              <View style={[styles.cardText, ready && styles.cardTextCentered]}>
                <Text
                  style={[
                    styles.cardTitle,
                    isActive && styles.cardTitleActive,
                    !isActive && styles.cardTitleInactive
                  ]}
                  numberOfLines={1}
                >
                  {t(`scenes.${item.id}.title`, { defaultValue: item.title })}
                </Text>

                {/* 【状态提示 - 以「可播」为唯一就绪标准】音频落盘即 Ready；图片/装饰资源不配挡状态。 */}
                {(() => {
                  const cardStatus = resolveSceneCardStatus({
                    audioReady: ready,
                    offline: NetworkGateService.isOffline(),
                    downloadStatus,
                    // 【护栏接线】纯函数里的「内置永不 error / 需网络」分支此前因这里漏传 isBuiltin 而
                    //   形同死代码——内置卡一旦离线或被上游打成 error，就会伪装成「需要网络·点按重试」。
                    isBuiltin: isBuiltinScene(item.id),
                    // 【A · stalled 接线】内置闭环快阶段耗尽的显式终态信号（仅内存字段）。
                    attemptsExhausted: globalProgress?.attemptsExhausted === true,
                  });
                  if (cardStatus === 'ready') {
                    return (
                      <Text style={styles.cardReadyText} numberOfLines={1}>
                        Ready to Play ✨
                      </Text>
                    );
                  }
                  if (cardStatus === 'need_network') {
                    return (
                      <Text style={[styles.cardSubtitle, { color: '#FF8A65' }]} numberOfLines={1}>
                        {t('home_card_need_network')}
                      </Text>
                    );
                  }
                  if (cardStatus === 'error') {
                    return (
                      <Text style={styles.cardSubtitle} numberOfLines={1}>
                        {t('home_card_transient_error')}
                      </Text>
                    );
                  }
                  // 【A · builtin_stalled】本地准备受阻 · 点按重试——内置闭环耗尽的独立文案，
                  //   绝不与「资源正在下载/需要网络」混同（C2b 永久静默 90% 的显式出口）。点击卡片
                  //   即 prioritizeScene → abort + 快阶段重入（handlePress 已无条件放行点击）。
                  if (cardStatus === 'stalled') {
                    return (
                      <Text style={[styles.cardSubtitle, { color: '#FFB74D' }]} numberOfLines={1}>
                        {t('home_card_stalled')}
                      </Text>
                    );
                  }
                  // 统一未就绪态：资源正在下载（含音频/图片未下完、空闲排队）
                  return (
                    <Text style={styles.cardSubtitle} numberOfLines={1}>
                      {t('home_card_downloading')}
                    </Text>
                  );
                })()}
              </View>
              
              {/* 【右侧操作区 - 三态驱动】 */}
              <View style={styles.cardRightArea}>
                {/* 【Ready】播放按钮；其余统一安静 ↓ 图标（无转圈、无 IMG、无百分比） */}
                {ready ? (
                  <TouchableOpacity 
                    style={[styles.cardPlayButton, isActive && styles.cardPauseButton]} 
                    onPress={() => { triggerHaptic(); togglePlayback(item); }}
                  >
                    <Text style={[styles.cardPlayIcon, isActive && styles.cardPauseIcon]}>{isActive ? '||' : '▶'}</Text>
                  </TouchableOpacity>
                ) : (
                  <View style={styles.queuedIconContainer}>
                    <Text style={styles.queuedIcon}>⬇</Text>
                  </View>
                )}
              </View>
            </View>
          </TouchableOpacity>
        </View>
      </Animated.View>
    </View>
  );
}, (prevProps, nextProps) => {
  const currentItemId = nextProps.item.id || prevProps.item.id;
  const prevLockedToThis = prevProps.lockedIds?.has(currentItemId) || false;
  const nextLockedToThis = nextProps.lockedIds?.has(currentItemId) || false;
  
  // 使用内容比对代替引用比对
  const lockedIdsChanged = !setsAreEqual(prevProps.lockedIds, nextProps.lockedIds);
  
  if (lockedIdsChanged && (prevLockedToThis || nextLockedToThis)) {
    console.log(`[SceneItem] 🚨 [Memo-v8-霸王条款] 强制刷新: ${currentItemId}`);
    return false;
  }
  
  const prevActive = (prevProps.lockedIds?.has(currentItemId)) || 
                     (prevProps.isPlaying && prevProps.currentBaseSceneId === currentItemId);
  const nextActive = (nextProps.lockedIds?.has(currentItemId)) || 
                     (nextProps.isPlaying && nextProps.currentBaseSceneId === currentItemId);
  
  if (prevActive !== nextActive) {
    console.log(`[SceneItem] 🔄 [Memo-v8] 激活状态变化: ${currentItemId}`);
    return false;
  }
  
  // 【统一真相源 · 刷新闭环】磁盘就绪真相(isResourceReady=OfflineService.readyIds.has)变化必须重渲染，
  //   不依赖 stateVersion 的隐式 bump —— 杜绝「recheckScene 已置 ready 但卡片不刷新」同类 bug。
  if (prevProps.isResourceReady !== nextProps.isResourceReady) {
    return false;
  }

  if (prevProps.stateVersion !== nextProps.stateVersion) {
    return false;
  }
  
  return true;
});

export const HomeScreen: React.FC = () => {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { isPlaying, currentBaseSceneId, togglePlayback } = useAudio();
  const { t, i18n } = useTranslation();
  const insets = useSafeAreaInsets();

  // 【Noise Lab Modal 状态】
  const [showNoiseLabModal, setShowNoiseLabModal] = useState(false);

  // 今日推荐（纯本地规则引擎，无网络、无后端）：读最近收听做多样性去重后打分给出当日推荐。
  // App 无情绪输入源 → mood 传 'unknown'（不注入任何 mood 加分），见 experiments/laya/README.md。
  const [activeRec, setActiveRec] = useState(() =>
    RecommendationEngine.recommend({ hour: new Date().getHours(), mood: 'unknown', listeningDuration: 0 }),
  );

  useEffect(() => {
    let mounted = true;
    (async () => {
      // 读取最近收听环形窗口（真实 key: RECENT_VIEWED_SCENE_IDS，写入方 ImmersivePlayerNew）用于
      // mood='unknown' 下的 graded recency 多样性去重，随后给出规则推荐。
      let recentScenes: string[] = [];
      try {
        const raw = await AsyncStorage.getItem(RECENT_SCENES_KEY);
        if (raw) recentScenes = (JSON.parse(raw) as unknown[]).filter((x): x is string => typeof x === 'string');
      } catch { /* ignore */ }
      if (!mounted) return;
      setActiveRec(RecommendationEngine.recommend({
        hour: new Date().getHours(),
        mood: 'unknown',
        recentScenes,
        listeningDuration: 0,
      }));
    })();
    return () => { mounted = false; };
  }, []);

  // 【关键】状态版本计数器 - 强制 SceneItem 重渲染
  const [stateVersion, setStateVersion] = useState(0);
  
  // 【🔥🔥🔥 关键修复】监听 AudioService 发射的全局事件，强制刷新列表状态
  useEffect(() => {
    console.log('[HomeScreen] 📡 [DeviceEventEmitter] 注册 audioStateChanged 监听器');
    
    const subscription = DeviceEventEmitter.addListener('audioStateChanged', (event) => {
      console.log(`[HomeScreen] ✅ [DeviceEventEmitter] 收到事件: isPlaying=${event.isActuallyPlaying}, sceneId=${event.currentBaseSceneId}, timestamp=${event.timestamp}`);
      
      // 【关键】立即递增版本号 → 强制所有 SceneItem 重新执行 useMemo
      setStateVersion(v => v + 1);
    });
    
    return () => {
      console.log('[HomeScreen] 📡 [DeviceEventEmitter] 移除 audioStateChanged 监听器');
      subscription.remove();
    };
  }, []);
  
  // 【🔥 状态版本计数器 - 已在 useState 中定义】

  // 【🔥🔥🔥 新增】监听资源加载状态变化
  const [resourceLoading, setResourceLoading] = useState<{ loading: boolean; message?: string }>({ 
    loading: false, 
    message: undefined 
  });

  useEffect(() => {
    console.log('[HomeScreen] 📡 [addResourceLoadingListener] 注册监听器...');
    
    // ✅ 使用文件顶部已导入的 AudioService
    const audioService = AudioService.getInstance() as any;
    const unsubscribe = audioService.addResourceLoadingListener?.(({ loading, message }: { loading: boolean; message?: string }) => {
      console.log(`[HomeScreen] ✅ [addResourceLoadingListener] 收到通知: loading=${loading}, message=${message}`);
      setResourceLoading({ loading, message });
      
      // 资源加载状态变化时，强制刷新列表（递增版本号）
      if (!loading) {
        setStateVersion(v => v + 1);
      }
    }) || null;
    
    return () => {
      console.log('[HomeScreen] 📡 [addResourceLoadingListener] 移除监听器');
      unsubscribe?.();
    };
  }, []);

  // 【🔥 根本性修复】直接从 AudioService 获取真实播放状态（绕过
  const [realIsPlaying, setRealIsPlaying] = useState<boolean | null>(null); // null=使用 Context
  const [realBaseSceneId, setRealBaseSceneId] = useState<string | null>(null); // null=使用 Context
  
  // 【最终使用的播放状态】：真实状态优先，否则使用 Context
  const effectiveIsPlaying = realIsPlaying ?? isPlaying;
  const effectiveBaseSceneId = realBaseSceneId ?? currentBaseSceneId;
  
  // 【监听播放状态变化 → 递增版本号 → 强制刷新所有列表项】
  useEffect(() => {
    console.log(`[HomeScreen] 🔄 [状态监控] isPlaying=${isPlaying}, currentBaseSceneId=${currentBaseSceneId}, 触发版本更新: ${stateVersion + 1}`);
    setStateVersion(v => v + 1);
  }, [isPlaying, currentBaseSceneId, realIsPlaying, realBaseSceneId]);
  
  // 【🔥 关键】页面获得焦点时，直接从 AudioService 获取真实状态
  useFocusEffect(
    useCallback(() => {
      console.log('[HomeScreen] 🎯 [焦点同步] 页面获得焦点，开始同步真实状态...');
      
      const syncRealState = () => {
        try {
          // ✅ 使用文件顶部已导入的 AudioService（避免动态 require() 问题）
          const audioService = AudioService.getInstance();
          
          if (audioService.isReady()) {
            const actualPlaying = audioService.isActuallyPlaying;
            const actualSceneId = audioService.getCurrentBaseSceneId();
            
            console.log(`[HomeScreen] ✅ [焦点同步] 真实状态: isActuallyPlaying=${actualPlaying}, sceneId=${actualSceneId}`);
            
            // 更新真实状态（触发重渲染）
            setRealIsPlaying(actualPlaying);
            setRealBaseSceneId(actualSceneId);
            setStateVersion(v => v + 1);
          } else {
            console.log('[HomeScreen] ⚠️ [焦点同步] AudioService 未准备好');
          }
        } catch (e) {
          console.error('[HomeScreen] ❌ [焦点同步] 失败:', e);
        }
      };
      
      // 立即执行一次
      syncRealState();
      
      // 延迟再执行一次（确保异步操作完成）
      const timeoutId = setTimeout(syncRealState, 300);
      
      return () => {
        clearTimeout(timeoutId);
        // 离开页面时清除真实状态，回退到 Context
        setRealIsPlaying(null);
        setRealBaseSceneId(null);
      };
    }, [])
  );

  const [userName, setUserName] = useState('');
  const [slogan, setSlogan] = useState('');
  const greetingFadeAnim = useRef(new Animated.Value(0)).current;
  const scrollViewRef = useRef<ScrollView>(null);
  const [focusedSceneId, setFocusedSceneId] = useState<string | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [downloadedSceneIds, setDownloadedSceneIds] = useState<Set<string>>(new Set());
  const [shufflingCategory, setShufflingCategory] = useState<SceneCategory | null>(null);
  const shuffleAnimRef = useRef(new Animated.Value(0)).current;
  const [isDataReady, setIsDataReady] = useState(false); // 【数据就绪标志】
  
  // ════════════════════════════════════════════════════════
  // 【阶段二 a/c】按场景独立 tick — subscribeExternalStore 风格 + 真实下载就绪计时器
  // prioritizeScene：用户点击 → 真相优先。已落盘即就绪；离线诚实回退；在线启动真实下载，
  //   并用 size 折算的封顶 180s「就绪计时器」轮询磁盘：到点仍未落盘 → 诚实 error（不再假 ready）。
  // ════════════════════════════════════════════════════════
  const DOWNLOAD_READY_CAP_MS = 180_000;   // 下载就绪计时器硬封顶
  const DOWNLOAD_MIN_BUDGET_MS = 6_000;    // 最小预算（小文件也至少给 6s）
  const DOWNLOAD_POLL_INTERVAL_MS = 2_000; // 磁盘复核轮询间隔
  // 【永久0%修复】内置闭环单轮内退避重拷次数；跨轮调度(快/慢阶段、退避、冷却)由
  //   builtinReadiness.DEFAULT_BUILTIN_RETRY_SCHEDULE 统一承载（A+C，2026-09-26）。
  const BUILTIN_MAX_COPY_ATTEMPTS = 3;
  // 保守估算吞吐：约 40 KB/s（弱网），据此由 size 折算 ETA，再夹在 [min, cap]。
  const ESTIMATED_THROUGHPUT_BPS = 40 * 1024;
  const downloadTimersRef = useRef<Map<string, { poll: ReturnType<typeof setInterval>; deadline: number }>>(new Map());

  // size → 就绪预算(ms)：ETA 折算 + 上下限夹取，封顶 180s。
  const readinessBudgetMs = useCallback((sizeBytes: number): number => {
    const eta = (sizeBytes > 0 ? sizeBytes / ESTIMATED_THROUGHPUT_BPS : 0) * 1000;
    return Math.min(DOWNLOAD_READY_CAP_MS, Math.max(DOWNLOAD_MIN_BUDGET_MS, eta));
  }, []);

  // 清理某场景的就绪计时器。
  const clearDownloadTimer = useCallback((sceneId: string) => {
    const t = downloadTimersRef.current.get(sceneId);
    if (t) { clearInterval(t.poll); downloadTimersRef.current.delete(sceneId); }
  }, []);

  // ════════════════════════════════════════════════════════════════════
  // 【永久 0% 修复 · 内置就绪闭环】（2026-09-25 根因取证，详见 builtinReadiness.ts 头注释）
  //   旧实现三处合谋致死局：① `boot.reensure(sceneId)` 的 Promise<boolean> 被整个丢弃(fire-and-forget)，
  //   拷贝成功/失败 UI 全不知情；② 失败后不再重拷，只等磁盘奇迹；③ 轮询到点仅 clearDownloadTimer。
  //   而 UI 层 sceneCardStatus.ts:51 对「内置 + 未就绪」【无条件】返回 'downloading' —— 所以给超时补
  //   error 出口根本无效（error 会被那行吃掉，用户连失败都看不见）。唯一治法：让 audioReady 必然可达。
  //   现由 ensureBuiltinReady 闭环（消费拷贝结果 + 退避重拷 + 磁盘复核），本轮未落盘则隔 30s 再来一轮。
  // ════════════════════════════════════════════════════════════════════
  // ════════════════════════════════════════════════════════════════════
  // 【永久 0% 修复 · 内置就绪闭环】（2026-09-25 根因取证；2026-09-26 A+C 升级）
  //   旧实现三处合谋致死局：① `boot.reensure` 的 Promise<boolean> 被丢弃(fire-and-forget)；
  //   ② 失败后不再重拷，只等磁盘奇迹；③ sceneCardStatus 对「内置+未就绪」无条件 downloading，
  //   给超时补 error 出口会被那行吃掉。唯一治法：让 audioReady 必然可达 + 耗尽有显式出口。
  //   A+C（详见 builtinReadiness.ts【A+C】节）：ensureBuiltinReadyWithRetry 统一编排——
  //   快阶段 3 轮(30s) → 第 3 轮未落盘写 attemptsExhausted=「本地准备受阻 · 点按重试」(A)；
  //   调度【不停】，转指数退避 60s→封顶 300s 无限轮（每轮拷贝即磁盘空间恢复探测，C）；
  //   AppState 回前台 wakeBuiltinRetries() 提前探测。全程绝不谎报「需要网络」、绝不写 error。
  // ════════════════════════════════════════════════════════════════════
  const runBuiltinEnsure = useCallback((sceneId: string) => {
    import('../services/BuiltinAssetBootstrap')
      .then(({ default: boot }) =>
        ensureBuiltinReadyWithRetry(
          sceneId,
          {
            isDiskReady: (id) => OfflineService.recheckScene(id), // 磁盘唯一真相（内部 setReady 通知 UI）
            copyOnce: (id) => boot.reensure(id),                   // 返回值交由编排器消费，不再丢弃
            tick: (id, st) => tickScene(id, st),
          },
          {
            pollMs: DOWNLOAD_POLL_INTERVAL_MS,
            capMs: DOWNLOAD_READY_CAP_MS,
            maxCopyAttempts: BUILTIN_MAX_COPY_ATTEMPTS,
          },
          DEFAULT_BUILTIN_RETRY_SCHEDULE,
          (level, msg) => console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](`[HomeScreen] ${msg}`),
        ),
      )
      .then((outcome) => {
        if (outcome === 'ready') {
          clearDownloadTimer(sceneId); // 落盘真相已写 ready/100（闭环内 tick），撤占位门控
          console.log(`[HomeScreen] ✅ [内置闭环] ${sceneId} 已落盘 → ready/100`);
        }
        // 'aborted'：被「点按重试」的新编排器顶替——计时器/状态均由新实例接管，此处【不得】清理。
      })
      .catch((e) => {
        // 极端异常（如动态 import 失败）：清占位计时器让下次点击可重试；不谎报 error/需要网络。
        clearDownloadTimer(sceneId);
        console.warn('[HomeScreen] 内置就绪闭环异常', sceneId, e);
      });
  }, [clearDownloadTimer]);

  // 【C · 信号触发】App 回前台 → 唤醒所有在途内置慢阶段重试，提前跑一轮磁盘恢复探测
  //   （ENOSPC 期间用户清出空间 → 切回前台立刻自愈，不必等最长 300s 退避尾段）。
  // 节流：wakeBuiltinRetries 内部 per-scene 冷却 60s；registry 仅内存、重启即清——无「永久屏蔽」风险。
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      const n = wakeBuiltinRetries();
      if (n > 0) console.log(`[HomeScreen] 📡 [前台恢复] 唤醒 ${n} 个内置重试场景提前探测（磁盘空间可能已恢复）`);
    });
    return () => sub.remove();
  }, []);

  const prioritizeScene = useCallback((sceneId: string) => {
    console.log(`[HomeScreen] ⚡ [prioritizeScene] ${sceneId}`);

    // 【真相优先】已真实落盘 → 直接就绪，无需下载。
    if (OfflineService.isReady(sceneId)) {
      tickScene(sceneId, { progress: 100, status: 'ready' });
      return;
    }

    // 【内置场景 · 永不 error / 绝不进 CDN】内置音频随 APK 打包，缺失只是本地 bootstrap 拷贝待重试，
    //   与网络无关。点击 → 触发安全重拷(reensure) + 轮询磁盘真相；落盘即 ready，超时仅停止轮询、卡片仍停
    //   『正在准备』(downloading)，绝不谎报「需要网络/下载失败」。杜绝大哥截图里内置卡被误标 error 的回归。
    if (isBuiltinScene(sceneId)) {
      console.log(`[HomeScreen] 🧊 [prioritizeScene] 内置未就绪 → 本地重拷闭环(不下载/不error): ${sceneId}`);
      clearDownloadTimer(sceneId);
      // 【A · 点按重试】stalled(慢阶段在途)时再点：abort 旧编排器 → 本次从快阶段 round 1 重入，
      //   用户立刻看到重新尝试（而非干等最长 300s 退避尾段）。abort 不写终态，状态由新实例接管。
      abortBuiltinRetry(sceneId);
      tickScene(sceneId, { progress: 0, status: 'downloading' }); // 全新状态对象整体替换 = 自动清除 attemptsExhausted（stalled→正在准备）
      // 占位计时器：仅维持「同场景勿重复启动」门控与超时清理语义；就绪判定改由闭环内部复核磁盘真相。
      const capDeadline = Date.now() + DOWNLOAD_READY_CAP_MS;
      const poll = setInterval(() => {
        if (Date.now() >= capDeadline) clearDownloadTimer(sceneId);
      }, DOWNLOAD_POLL_INTERVAL_MS);
      downloadTimersRef.current.set(sceneId, { poll, deadline: capDeadline });
      runBuiltinEnsure(sceneId); // 【A+C】快阶段退避重拷 + 耗尽标 stalled + 慢阶段无限轮/前台唤醒，落盘才写 ready/100
      return;
    }

    // 【离线诚实回退 · 仅非内置】无网络且未落盘 → 不启动假下载，立即标 error（UI 显示需网络）。
    if (NetworkGateService.isOffline()) {
      console.log(`[HomeScreen] 📴 [prioritizeScene] 离线且未落盘: ${sceneId} → 诚实回退(需网络)`);
      clearDownloadTimer(sceneId);
      tickScene(sceneId, { progress: 0, status: 'error' });
      return;
    }

    // 【在线】已在下载中则不重复启动。
    if (downloadTimersRef.current.has(sceneId)) return;

    const asset = AUDIO_MANIFEST.find((a) => a.id === sceneId);
    const budgetMs = readinessBudgetMs(asset?.size ?? 0);
    const deadline = Date.now() + budgetMs;
    console.log(`[HomeScreen] 🚀 [prioritizeScene] 启动真实下载: ${sceneId} (就绪预算=${Math.round(budgetMs / 1000)}s, 封顶=${DOWNLOAD_READY_CAP_MS / 1000}s)`);

    // 立即进入 downloading 态（进行中反馈），真实进度由 DownloaderService→store 更新。
    tickScene(sceneId, { progress: 0, status: 'downloading' });

    import('../services/DownloaderService').then(({ DownloaderServiceInstance }) => {
      DownloaderServiceInstance.addTaskToQueue(sceneId);
      DownloaderServiceInstance.startDownload();
    }).catch((e) => console.warn('[HomeScreen] prioritizeScene 下载启动失败', e));

    // 就绪计时器：轮询磁盘复核；落盘即 ready，超预算(≤180s)则诚实 error。
    const poll = setInterval(async () => {
      const ready = await OfflineService.recheckScene(sceneId);
      if (ready) {
        clearDownloadTimer(sceneId);
        tickScene(sceneId, { progress: 100, status: 'ready' });
        console.log(`[HomeScreen] ✅ [就绪计时器] ${sceneId} 已落盘 → ready`);
        return;
      }
      if (Date.now() >= deadline) {
        clearDownloadTimer(sceneId);
        tickScene(sceneId, { progress: 0, status: 'error' });
        console.warn(`[HomeScreen] ⏱️ [就绪计时器] ${sceneId} 超预算(${Math.round(budgetMs / 1000)}s, 封顶${DOWNLOAD_READY_CAP_MS / 1000}s)仍未落盘 → error`);
      }
    }, DOWNLOAD_POLL_INTERVAL_MS);

    downloadTimersRef.current.set(sceneId, { poll, deadline });
  }, [clearDownloadTimer, readinessBudgetMs, runBuiltinEnsure]);

  
  // ════════════════════════════════════════════════════════
  // 【🔥🔥🔨 v10】按场景独立 tick — subscribeExternalStore 风格
  // 旧实现（bug）：useResourceDownloader 全局 state，任何事件 → React setState → HomeScreen 重渲染 → 所有 SceneItem 重建。
  // 新实现：每个 SceneItem mount 时 subscribeSceneDownloadChanged(sceneId, () => setStateVersion(v=>v+1))，
  //   只有自身 tick+1 才触发重渲染；全局刷新仍靠 stateVersion（播放/焦点同步等事件驱动）。
  // ════════════════════════════════════════════════════════
  const [lockedIds, setLockedIds] = useState<Set<string>>(new Set());
  
  // Ref 存储最新值（避免闭包陷阱）
  const lockedIdsRef = useRef<Set<string>>(new Set());
  
  // 同步 state 到 ref
  useEffect(() => {
    lockedIdsRef.current = lockedIds;
  }, [lockedIds]);
  
  // 【item2 限流横幅】下载引擎连续失败熔断时置 true → 顶部一条安静全局提示，避免每卡红字刷屏。
  const [netSlowPaused, setNetSlowPaused] = useState<boolean>(() => isAutoBatchPaused());
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(NETWORK_THROTTLE_EVENT, (paused: boolean) => {
      console.log(`[HomeScreen] 🌐 [限流横幅] paused=${paused}`);
      setNetSlowPaused(paused);
    });
    return () => sub.remove();
  }, []);

  // 【静默全量自动下载 · 冷启动】组件挂载后1秒，将所有【非内置】基础场景全部入队后台静默下载。
  //   内置 5 场景由 BuiltinAssetBootstrap 离线落盘，绝不进队列。产品语义：安静、无差别地补齐资源，
  //   用户无需感知"精选/优先级"——卡片只呈现「Ready to Play / 资源正在下载」两种诚实状态。
  useEffect(() => {
    const timer = setTimeout(() => {
      SCENES.filter(s => s.isBaseScene && !isBuiltinScene(s.id)).forEach(scene => {
        console.log(`[HomeScreen] ⚡ [冷启动静默下载] 自动入队: ${scene.id}`);
        prioritizeScene(scene.id);
      });
    }, 1000);
    return () => clearTimeout(timer);
  }, [prioritizeScene]);

  // 【联网定时自愈 · 与 connectivity 跳变解耦】开机即在线时 NETWORK_RECOVERED 永不触发(无 false→true 跳变)，
  //   导致 CDN 重试烧完的终态 failed 永久卡在「下载失败/需要网络」。这里在【联网状态】下周期性主动复活终态
  //   失败场景 + 复核磁盘真相，使自愈不再依赖网络恢复事件；离线时跳过(交给真正的 NETWORK_RECOVERED)。
  useEffect(() => {
    const SELF_HEAL_MS = 25_000;
    const timer = setInterval(() => {
      if (NetworkGateService.isOffline()) return; // 离线：等真正的恢复事件，避免空转
      try {
        const n = DownloaderServiceInstance.recoverFailedOnNetworkRestore();
        if (n > 0) console.log(`[HomeScreen] ♻️ [定时自愈] 联网复活 ${n} 个终态失败场景`);
        // 【双账本背离修复】清算 store 孤儿 error：上一轮离线 prioritizeScene tickScene('error') 写入、
        //   但从未进 downloader statusMap 的场景，recoverFailedOnNetworkRestore 够不到 → 必须独立清算。
        const m = DownloaderServiceInstance.sweepOrphanStoreErrors((id) => OfflineService.isReady(id));
        if (m > 0) console.log(`[HomeScreen] 🧹 [定时自愈] 清算 ${m} 个 store 孤儿 error（联网不留「需要网络」）`);
      } catch (_e) { /* 下载服务未就绪时忽略，下个周期再试 */ }
      OfflineService.refresh().catch(() => {}); // 顺带按磁盘真相复核，落盘即翻绿(自动 Ready)
    }, SELF_HEAL_MS);
    return () => clearInterval(timer);
  }, []);

  // 【🔥 v10】每个 SceneItem mount 时订阅自己的 tick，只有自身场景变化才重渲染。
  // ref 存储所有 subscription dispose 函数，卸载时一次性清理（避免闭包陷阱）。
  const sceneSubscriptions = useRef<Map<string, () => void>>(new Map());

  useEffect(() => {
    const subs = new Map(sceneSubscriptions.current);
    SCENES.filter(s => s.isBaseScene).forEach((scene) => {
      if (!subs.has(scene.id)) {
        const dispose = subscribeSceneDownloadChanged(scene.id, () => setStateVersion(v => v + 1));
        subs.set(scene.id, dispose);
      }
    });
    sceneSubscriptions.current = subs;
    return () => {
      subs.forEach((dispose) => { try { dispose(); } catch (_e) {} });
    };
  }, []); // setStateVersion 引用稳定，空依赖 = useEffect 只在 mount/unmount 执行
  
  // 【流式就绪缓存】缓存 Key
  const CACHE_KEY = 'downloaded_scene_ids_cache';
  
  // 检查已下载的场景资源 - 带缓存优化（保留作为备用）
  // 【🔥 已禁用】此 useEffect 会覆盖 v3 终极暴力修复的状态，导致场景显示 "Queued"
  // 原因：v3 已经强制点亮所有场景，不需要再扫描文件系统

  // ════════════════════════════════════════════════════════
  // 【预下载拦截逻辑】悬浮球入口 — 检查四组资源 + 后台静默下载
  // ════════════════════════════════════════════════════════
  const NOISE_LAB_AUDIO_GROUPS = ['wind_noise', 'balanced_noise', 'crowd_noise', 'traffic_noise'] as const;

  /**
   * 检查降噪实验室四组资源是否全部就绪
   */
  const checkAllNoiseResourcesReady = useCallback(async (): Promise<boolean> => {
    try {
      const results = await Promise.all(
        NOISE_LAB_AUDIO_GROUPS.map(group => checkNoiseResourcesReady(group))
      );
      return results.every(r => r === true);
    } catch (error) {
      console.error('[HomeScreen] ❌ checkAllNoiseResourcesReady 异常:', error);
      return false;
    }
  }, []);

  /**
   * 后台静默预下载全部32个文件（四组各8个轨道）
   */
  const silentPreDownloadAll = useCallback(async () => {
    console.log('[HomeScreen] 🚀 [silentPreDownload] 开始后台静默预下载32个文件...');
    
    try {
      // 收集所有需要下载的文件路径
      const allPaths: string[] = [];
      for (const group of NOISE_LAB_AUDIO_GROUPS) {
        const files = getNoiseResourceFiles(group);
        allPaths.push(...files);
      }

      console.log(`[HomeScreen] 📥 [silentPreDownload] 共 ${allPaths.length} 个文件，启动后台下载...`);
      
      // 调用已修复的 downloadTargetFilesAsync（并发3）
      const result = await downloadTargetFilesAsync(allPaths);
      
      console.log(`[HomeScreen] ✅ [silentPreDownload] 完成：成功=${result.successCount}, 失败=${result.errors.length}`);
    } catch (error) {
      console.error('[HomeScreen] ❌ [silentPreDownload] 异常:', error);
    }
  }, []);

  // 【核心修改】初始化 Pan 坐标，设在底部中央
  const pan = useRef(new Animated.ValueXY({ 
    x: SCREEN_WIDTH / 2 - BUTTON_SIZE / 2, 
    y: SCREEN_HEIGHT - 260 
  })).current;

  useBackHandler(true, navigation);

  useFocusEffect(
    useCallback(() => {
      // 【无效 scene ID · ingress 校验】LAST_VIEWED_SCENE_ID 是跨版本持久化值：老版本残留 id、
      //   已下架场景 id 会在此被直接灌进 focusedSceneId，驱动卡片焦点/背景图指向不存在的场景
      //   （不崩但显示错误）。查不到即丢弃并清掉脏 key，一次性自愈，绝不用无效 id 驱动 UI。
      AsyncStorage.getItem('LAST_VIEWED_SCENE_ID').then((id) => {
        if (!id) return;
        if (!isValidSceneId(id)) {
          console.warn(`[HomeScreen] ⚠️ [状态恢复] 持久化场景 id 已失效: ${id} → 丢弃并清除脏 key`);
          AsyncStorage.removeItem('LAST_VIEWED_SCENE_ID').catch(() => {});
          return;
        }
        setFocusedSceneId(id);
      });
      return () => setFocusedSceneId(null);
    }, [])
  );

  const CATEGORY_PRIORITY = ['Oriental', 'WesternChurch', 'Healing', 'Nature', 'Life', 'Brainwave', 'Sleep'];
  const groupedScenes = useMemo(() => {
    return CATEGORY_PRIORITY.map(cat => ({
      title: cat,
      label: t(`categories.${cat.toLowerCase()}`),
      baseScenes: SCENES.filter(s => s.category === cat && s.isBaseScene),
    }));
  }, [t, i18n.language]);

  // 【状态持久化】严格校验并恢复 Shuffle 模式状态
  const restoreShuffleState = useCallback(async () => {
    console.log('[HomeScreen] 🔄 [持久化] 开始恢复 Shuffle 状态...');
    console.log(`[HomeScreen] 📊 [持久化] 当前状态: isDataReady=${isDataReady}, downloadedSceneIds.size=${downloadedSceneIds.size}`);
    
    try {
      // 【立即读取】不等待任何前置条件
      const savedState = await AsyncStorage.getItem(SHUFFLE_STATE_KEY);
      
      if (!savedState) {
        console.log('[HomeScreen] 📭 [持久化] 无保存的 Shuffle 状态 → 保持默认灰色');
        return;
      }

      console.log(`[HomeScreen] 📦 [持久化] 发现保存的数据: ${savedState.substring(0, 100)}...`);

      let parsedData: { category: string; timestamp: number };
      try {
        parsedData = JSON.parse(savedState);
        console.log(`[HomeScreen] ✅ [持久化] JSON 解析成功: category=${parsedData.category}, timestamp=${parsedData.timestamp}`);
      } catch (parseError) {
        console.warn('[HomeScreen] ❌ [持久化-校验1失败] JSON 解析失败 → 原因：数据格式损坏', parseError);
        await AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
        return;
      }

      // 【严格校验1】检查数据结构完整性
      if (!parsedData.category || !parsedData.timestamp || typeof parsedData.timestamp !== 'number') {
        console.warn('[HomeScreen] ❌ [持久化-校验1失败] 数据结构不完整 → 原因：缺少 category 或 timestamp 字段', parsedData);
        await AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
        return;
      }

      // 【严格校验2】检查是否过期（1小时）
      const EXPIRY_DURATION = 60 * 60 * 1000; // 1小时
      const elapsedMinutes = Math.round((Date.now() - parsedData.timestamp) / 60000);
      const isExpired = Date.now() - parsedData.timestamp > EXPIRY_DURATION;
      
      if (isExpired) {
        console.warn(`[HomeScreen] ❌ [持久化-校验2失败] 已过期 → 原因：距离上次激活已过 ${elapsedMinutes} 分钟（超过1小时限制）`);
        await AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
        return;
      }
      
      console.log(`[HomeScreen] ✅ [持久化-校验2通过] 未过期 (${elapsedMinutes} 分钟前)`);

      // 【严格校验3】验证 category 是否是合法分类名（使用实际的 CATEGORY_PRIORITY）
            const validCategories = CATEGORY_PRIORITY;
            
            if (!validCategories.includes(parsedData.category)) {
              console.warn(`[HomeScreen] ❌ [持久化-校验3失败] 分类名无效 → 原因："${parsedData.category}" 不在合法列表 [${validCategories.join(', ')}] 中`);
              await AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
              return;
            }
      
      console.log(`[HomeScreen] ✅ [持久化-校验3通过] 分类名有效: ${parsedData.category}`);

      // 【宽松校验4】检查该分类下是否有基础场景定义（不强制要求已下载）
      const hasScenesInCategory = SCENES.some(s => 
        s.category === parsedData.category && s.isBaseScene
      );

      if (!hasScenesInCategory) {
        console.warn(`[HomeScreen] ❌ [持久化-校验4失败] 场景不存在 → 原因：分类 "${parsedData.category}" 下无任何基础场景定义`);
        await AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
        return;
      }
      
      console.log(`[HomeScreen] ✅ [持久化-校验4通过] 该分类下有场景定义`);

      // ✅ 所有校验通过，安全恢复状态
      console.log(`[HomeScreen] 🎉 [持久化] 全部校验通过！开始恢复 Shuffle 状态: ${parsedData.category}`);
      
      const category = parsedData.category as SceneCategory;
      
      sceneRoamManager.startRoaming(category);
      setShufflingCategory(category);
      Animated.timing(shuffleAnimRef, { toValue: 1, duration: 300, useNativeDriver: true }).start();
      
      // 【关键】自动选择一个场景并开始播放（与 handleShuffle 逻辑一致）
      const scenesInCategory = SCENES.filter(s => s.isBaseScene && s.category === category);
      const readyScenes = scenesInCategory.filter(s => downloadedSceneIds.has(s.id));
      
      if (readyScenes.length > 0) {
        const randomScene = readyScenes[Math.floor(Math.random() * readyScenes.length)];
        
        console.log(`[HomeScreen] 🎵 [持久化-自动播放] 恢复后自动开始播放: ${randomScene.id}`);
        console.log(`[HomeScreen] 🎵 [持久化-自动播放] 该分类可用场景数: ${readyScenes.length}`);
        
        sceneRoamManager.recordPlayedScene(randomScene.id);
        
        const audioService = AudioService.getInstance();
        audioService.applyLoopMode(true); // 🔁 Loop 实验：关闭循环
        
        audioService.switchSoundscape(randomScene).catch(e => {
          console.error('[HomeScreen] ❌ [持久化-自动播放] 恢复播放失败:', e);
          sceneRoamManager.stopRoaming();
          setShufflingCategory(null);
          AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
        });
      } else {
        console.warn('[HomeScreen] ⚠️ [持久化-自动播放] 该分类下没有已下载场景，仅恢复 UI 状态');
      }
      
    } catch (error) {
      console.error('[HomeScreen] ❌ [持久化] 恢复 Shuffle 状态异常:', error);
      await AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
    }
  }, [isDataReady, downloadedSceneIds]); // 依赖数据就绪状态

  useEffect(() => {
    console.log('[HomeScreen] 🚀 [初始化] HomeScreen 组件挂载，开始初始化...');
    
    AsyncStorage.getItem('USER_NAME').then(name => setUserName(name || ''));
    const slogans = [t('slogans.journey'), t('slogans.peace'), t('slogans.silence')];
    setSlogan(slogans[Math.floor(Math.random() * slogans.length)]);
    Animated.timing(greetingFadeAnim, { toValue: 1, duration: 800, useNativeDriver: true }).start();
    
    // 【阶段二 a】不再无条件置就绪：以磁盘真相为准，触发一次全量扫描刷新。
    // downloadedSceneIds 改由下方 OfflineService 订阅同步（只含真实落盘场景）。
    OfflineService.refresh().catch((e) => console.warn('[HomeScreen] OfflineService.refresh 失败', e));
    
    // 【关键改进】不使用 setTimeout！改为监听 isDataReady 变化
    // 原因：冷启动时 downloadedSceneIds 加载时间不确定（可能 100ms-2000ms）
    // 使用 isDataReady 标志确保数据真正就绪后才恢复
    console.log('[HomeScreen] ⏳ [持久化] 等待 isDataReady=true 后触发恢复逻辑...');
  }, [t]); // 只在 t 变化时执行（语言切换）

  // 【阶段二 a】就绪真相订阅：downloadedSceneIds 只反映 OfflineService(磁盘落盘)结果。
  // 冷启动/下载完成/删除后都会经此同步 → "两次冷启动就绪态与落盘一致"、"Ready 落盘前不出现"。
  useEffect(() => {
    const sync = () => {
      setDownloadedSceneIds(new Set(OfflineService.getReadyIds()));
      setStateVersion((v) => v + 1); // 让已 mount 的 SceneItem 重新读取 isResourceReady
    };
    sync(); // 立即同步一次（含首帧）
    return OfflineService.subscribe(sync);
  }, []);

  // 【bugfix · 2026-09 永久「准备中 0%」】下载器终态权威回写首页 store。
  //   根因：HomeScreen 此前不消费 DownloaderService 事件，下载失败(404/超时/重试耗尽/熔断)时
  //   store 停在 prioritizeScene 写入的 'downloading' → SceneItem 永久 spinner；唯一兜底 watchdog
  //   会被反复选中重置而永不超时。这里把 failed→error / completed→ready / downloading→进度 直接落地，
  //   失败即清 watchdog 并标 error（UI「需要网络 · 点按重试」），彻底离开 preparing-0%。
  useEffect(() => {
    // 【无效 scene ID】复用全局唯一 id 集合（scenes.ts 与 SCENES 同一过滤口径），不再本地重建 Set。
    return DownloaderServiceInstance.subscribe((status) => {
      if (!SCENE_ID_SET.has(status.resourceId)) return; // 仅处理场景音频，忽略背景图/多轨素材等
      const mapped = mapDownloaderStatusToSceneState(status);
      if (!mapped) return;
      if (status.status === 'failed') clearDownloadTimer(status.resourceId); // 停 watchdog，避免与 error 态打架
      tickScene(status.resourceId, mapped);
      // 【bugfix · 2026-09「显示下载中却能播放」】静默全量下载完成时，store 仅更新了 isReady/图片，
      //   但卡片 Ready 唯一开关 downloadedSceneIds(=OfflineService.readyIds) 只在 prioritizeScene 轮询 /
      //   bootstrap 时被刷新，后台批量下载完成【没有】任何 recheckScene 触发点 → 音频已落盘可播、背景图已显示，
      //   卡片却永远停「资源正在下载」。这里在 completed 时按磁盘真相复核单场景：recheckScene 内部走
      //   exists+size≥95% 严格校验（绝不乐观置位），落盘即 notify→sync→downloadedSceneIds 更新→卡片转 Ready。
      if (status.status === 'completed') {
        OfflineService.recheckScene(status.resourceId).catch((e) =>
          console.warn('[HomeScreen] completed 后 recheckScene 失败', status.resourceId, e),
        );
      }
    });
  }, [clearDownloadTimer]);

  // 【核心】当数据就绪后立即触发 Shuffle 状态恢复
  useEffect(() => {
    if (isDataReady) {
      console.log(`[HomeScreen] ✅ [数据就绪触发] isDataReady=${isDataReady}，开始执行 restoreShuffleState()`);
      restoreShuffleState();
    }
  }, [isDataReady, restoreShuffleState]);

  // 【统一清理函数】彻底清空 Shuffle 状态（供多处调用）
  const clearShuffleState = useCallback(async () => {
    console.log('[HomeScreen] 🧹 [彻底清理] 开始清除所有 Shuffle 相关状态...');
    
    try {
      // 1. 停止漫游引擎
      sceneRoamManager.stopRoaming();
      
      // 2. 清空本地状态
      setShufflingCategory(null);
      
      // 3. 重置动画到默认值
      Animated.timing(shuffleAnimRef, { toValue: 0, duration: 200, useNativeDriver: true }).start();
      
      // 4. 清除持久化存储
      await AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
      
      // 5. 恢复循环模式
      const audioService = AudioService.getInstance();
      audioService.applyLoopMode(false);
      
      console.log('[HomeScreen] ✅ [彻底清理] 所有 Shuffle 状态已清除');
    } catch (error) {
      console.error('[HomeScreen] ❌ [彻底清理] 清除状态异常:', error);
    }
  }, []);

  // ══════════════════════════════════════════════════════════
  // 【方案 A 完美收官 v5】全项状态锁 - 支持手动+自动切换
  // ══════════════════════════════════════════════════════════

  // ══════════════════════════════════════════════════════════
  // 【🔥🔥🔥 v8 双向锁定函数】同时锁住新旧两个场景
  // ══════════════════════════════════════════════════════════
  const lockTimeoutRef = useRef<NodeJS.Timeout | null>(null); // 锁定时器引用
  
  const lockSceneForTransition = useCallback(
    (newSceneId: string, source: 'manual' | 'auto' | 'trackChanged') => {
      
      console.log(`[HomeScreen] 🔒🔒🔒 [切换锁v8] ${source === 'manual' ? '用户点击' : source === 'auto' ? 'AudioService信号' : 'TrackPlayer事件'} 切换到: ${newSceneId}`);
      
      // 清除之前的定时器（防止快速连续触发）
      if (lockTimeoutRef.current) {
        clearTimeout(lockTimeoutRef.current);
        lockTimeoutRef.current = null;
      }
      
      // 获取当前正在播放的场景（旧场景）
      const currentPlayingId = effectiveBaseSceneId || currentBaseSceneId;
      
      // 构建新的锁定集合：包含新场景 + 旧场景（如果存在且不同）
      const newLockedSet = new Set<string>();
      newLockedSet.add(newSceneId); // 新场景：提前变紫
      
      if (currentPlayingId && currentPlayingId !== newSceneId) {
        newLockedSet.add(currentPlayingId); // 旧场景：保持紫色不熄灭！
      }
      
  console.log(`[HomeScreen] 🔒 [切换锁v8] ⚡ 双向锁定：`, Array.from(newLockedSet));
  
// React Native 不支持 flushSync，直接使用 setState
setLockedIds(newLockedSet);
lockedIdsRef.current = newLockedSet;

console.log(`[HomeScreen] ✅ [切换锁v8] 🚀 状态更新完成！`);
    
    // 统一延时释放（4000ms，覆盖全过程）
      lockTimeoutRef.current = setTimeout(() => {
        console.log(`[HomeScreen] 🔓 [切换锁v8] 4000ms 结束，释放所有锁`);
        setLockedIds(new Set());
        lockedIdsRef.current = new Set();
        lockTimeoutRef.current = null;
      }, 4000);
    },
    [effectiveBaseSceneId, currentBaseSceneId]
  );
  
  // 【包装函数】在切换时立即锁定 UI 状态
  const handleTogglePlayback = useCallback(async (scene: Scene) => {
    lockSceneForTransition(scene.id, 'manual');
    
    try {
      await togglePlayback(scene);
    } catch (error) {
      console.error('[AudioService] ❌ [切换锁v8] togglePlayback 失败:', error);
      setLockedIds(new Set());
      lockedIdsRef.current = new Set();
    }
  }, [togglePlayback, lockSceneForTransition]);

  // 【组件卸载时清理定时器】
  useEffect(() => {
    return () => {
      if (lockTimeoutRef.current) {
        clearTimeout(lockTimeoutRef.current);
      }
    };
  }, []);

  // ══════════════════════════════════════════════════════════
  // 【🔥🔥🔥 v8 双向锁定监听】自动漫游切换时立即锁定 UI（只注册一次！）
  // ══════════════════════════════════════════════════════════
  // useRef 是 hook，只能声明在组件体顶层；放在 effect 回调内会触发 Invalid hook call
  const trackSubscriptionRef = useRef<any>(null);

  useEffect(() => {
    
    // ════════════════════════════════════════
    // 监听 1: TrackPlayer PlaybackActiveTrackChanged
    // ════════════════════════════════════════
    let isMounted = true;

    const setupTrackListener = async () => {
      if (!isMounted) return;
      try {
        const TrackPlayer = (await import('react-native-track-player')).default;
        
        trackSubscriptionRef.current = await TrackPlayer.addEventListener(
          'PlaybackActiveTrackChanged',
          (data: any) => {
            console.log(`[HomeScreen] 🎵 [TrackPlayer事件] 活跃轨道变更:`, data);
            
            if (data?.track?.id || data?.nextTrack?.id) {
              const newSceneId = data.track?.id || data.nextTrack?.id;
              
              // 使用 ref 检查当前锁定状态（避免闭包陷阱）
              if (newSceneId && !lockedIdsRef.current.has(newSceneId)) {
                console.log(`[HomeScreen] 🔒 [TrackPlayer事件] 检测到新轨道: ${newSceneId}，立即锁定！`);
                lockSceneForTransition(newSceneId, 'trackChanged');
              } else if (lockedIdsRef.current.has(newSceneId)) {
                console.log(`[HomeScreen] ⏭️ [TrackPlayer事件] 新轨道=${newSceneId} 已在锁定中，跳过重复锁定`);
              }
            }
          }
        );
        
        console.log('[HomeScreen] 👂 [v8 双重监听] 已注册 PlaybackActiveTrackChanged（只注册一次）');
      } catch (error) {
        console.error('[HomeScreen] ❌ [v8 双重监听] 注册 TrackPlayer 监听失败:', error);
      }
    };
    
    setupTrackListener();
    
    // ════════════════════════════════════════
    // 监听 2: AudioService sceneSwitchStart 信号（⚠️ 最高优先级！）
    // ════════════════════════════════════════
    const switchStartSubscription = DeviceEventEmitter.addListener(
      'sceneSwitchStart',
      (data: { nextSceneId: string; source: string }) => {
        console.log(`[HomeScreen] 📡 [AudioService信号] 收到切换开始通知: ${data.nextSceneId}, 来源=${data.source}`);
        
        // 使用 ref 检查当前锁定状态（避免闭包陷阱）
        if (data.nextSceneId && !lockedIdsRef.current.has(data.nextSceneId)) {
          console.log(`[HomeScreen] 🔒 [AudioService信号] 立即锁定新场景: ${data.nextSceneId}`);
          lockSceneForTransition(data.nextSceneId, 'auto');
        } else if (lockedIdsRef.current.has(data.nextSceneId)) {
          console.log(`[HomeScreen] ⏭️ [AudioService信号] 场景=${data.nextSceneId} 已在锁定中，跳过重复锁定`);
        }
      }
    );
    
    console.log('[HomeScreen] 👂 [v8 双重监听] 已注册 sceneSwitchStart（只注册一次）');
    
    // 内存安全：组件卸载时移除所有监听器（只执行一次！）
    return () => {
      isMounted = false;
      if (trackSubscriptionRef.current) {
        trackSubscriptionRef.current.remove();
        console.log("[HomeScreen] 🧹 [v8 双重监听] 已移除 PlaybackActiveTrackChanged");
      }
      
      switchStartSubscription.remove();
      console.log('[HomeScreen] 🧹 [v8 双重监听] 已移除 sceneSwitchStart');
    };
  }, []);  // ← 空依赖项！只在挂载/卸载时执行一次！

  // 【跨页面同步】监听播放页 Shuffle 状态变化
  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener(
      'shuffleStateChanged',
      (data: { isRoaming: boolean; category: SceneCategory | null }) => {
        console.log(`[HomeScreen] 📡 [跨页同步] 收到播放页通知: isRoaming=${data.isRoaming}, category=${data.category}`);
        
        if (data.isRoaming && data.category) {
          // 播放页开启了漫游 → 同步点亮 HomeScreen 的图标
          setShufflingCategory(data.category);
          Animated.timing(shuffleAnimRef, { toValue: 1, duration: 300, useNativeDriver: true }).start();
          console.log(`[HomeScreen] ✅ [跨页同步] 已更新为激活状态: ${data.category}`);
        } else {
          // 播放页关闭了漫游 → 彻底清空状态（包括 AsyncStorage）
          clearShuffleState();
          console.log('[HomeScreen] ✅ [跨页同步] 已彻底清空 Shuffle 状态');
        }
      }
    );

    console.log('[HomeScreen] 👂 [跨页同步] 已注册 shuffleStateChanged 监听器');
    
    // 【内存安全】组件卸载时移除监听器
    return () => {
      subscription.remove();
      console.log('[HomeScreen] 🧹 [跨页同步] 已移除 shuffleStateChanged 监听器');
    };
  }, [clearShuffleState]);

  const handleShuffle = useCallback((category: SceneCategory) => {
    console.log(`[HomeScreen] 🔘 [handleShuffle] 按钮被点击! category=${category}, shufflingCategory=${shufflingCategory}`);
    ReactNativeHapticFeedback.trigger('impactLight', { enableVibrateFallback: true });
    
    if (shufflingCategory === category) {
      console.log(`[HomeScreen] 🛑 停止分类漫游: ${category}`);
      // 使用统一清理函数彻底清空所有状态
      clearShuffleState();
      return;
    }

    const scenesInCategory = SCENES.filter(s => s.isBaseScene && s.category === category);
    const readyScenes = scenesInCategory.filter(s => downloadedSceneIds.has(s.id));

    if (readyScenes.length === 0) {
      console.warn(`[HomeScreen] ⚠️ 分类 ${category} 没有已下载场景`);
      return;
    }

    const randomScene = readyScenes[Math.floor(Math.random() * readyScenes.length)];
    
    console.log(`[HomeScreen] 🎲 启动分类漫游: ${category} -> ${randomScene.id}`);
    
    sceneRoamManager.startRoaming(category);
    sceneRoamManager.recordPlayedScene(randomScene.id);
    setShufflingCategory(category);
    
    Animated.timing(shuffleAnimRef, { toValue: 1, duration: 300, useNativeDriver: true }).start();
    
    // 【状态持久化】保存 Shuffle 状态（带时间戳，1小时后过期）
    const stateToSave = {
      category,
      timestamp: Date.now(),
    };
    
    console.log(`[HomeScreen] 💾 [持久化-保存] 准备保存数据: ${JSON.stringify(stateToSave)}`);
    console.log(`[HomeScreen] 💾 [持久化-保存] 使用 Key: ${SHUFFLE_STATE_KEY}`);
    
    AsyncStorage.setItem(SHUFFLE_STATE_KEY, JSON.stringify(stateToSave)).then(async () => {
      console.log(`[HomeScreen] ✅ [持久化-保存] AsyncStorage.setItem() Promise 已 resolve`);
      
      // 【立即验证】确认数据真的写入了
      try {
        const verifyData = await AsyncStorage.getItem(SHUFFLE_STATE_KEY);
        if (verifyData) {
          const parsed = JSON.parse(verifyData);
          console.log(`[HomeScreen] ✅ [持久化-验证] 保存成功！读取到的数据: category=${parsed.category}, timestamp=${parsed.timestamp}`);
        } else {
          console.error('[HomeScreen] ❌ [持久化-验证] 严重错误：setItem 成功但 getItem 返回 null！');
        }
      } catch (verifyError) {
        console.error('[HomeScreen] ❌ [持久化-验证] 验证读取失败:', verifyError);
      }
    }).catch((saveError) => {
      console.error('[HomeScreen] ❌ [持久化-保存] AsyncStorage.setItem() 失败:', saveError);
    });
    
    const audioService = AudioService.getInstance();
    
    // 【🔁 Loop 实验】启动漫游 → 关闭循环 (RepeatMode.Off)
    audioService.applyLoopMode(true);
    
    audioService.switchSoundscape(randomScene).catch(e => {
      console.error('[HomeScreen] ❌ 切换场景失败:', e);
      sceneRoamManager.stopRoaming();
      setShufflingCategory(null);
      // 【状态持久化】失败时也清除
      AsyncStorage.removeItem(SHUFFLE_STATE_KEY);
    });
  }, [shufflingCategory, downloadedSceneIds, shuffleAnimRef]);

  const handleShufflePress = useCallback((title: string) => {
    console.log(`[HomeScreen] 🔥🔥🔴 [DEBUG] Shuffle 按钮被点击！！！ group.title=${title}, group.label=`);
    console.log(`[HomeScreen] 🔥 [DEBUG] shufflingCategory 当前值: ${shufflingCategory}`);
    handleShuffle(title as SceneCategory);
  }, [handleShuffle, shufflingCategory]);

  const handleNavigateToDownload = useCallback((audioGroupId: string, targetFiles: string[]) => {
    console.log('[HomeScreen] 📥 NoiseLab 资源未就绪，跳转下载页:', audioGroupId);
    setShowNoiseLabModal(false); // 先关闭 Modal
    navigation.navigate('ResourceDownloadScreen', { targetFiles });
  }, [navigation]);

  // 【核心修改】PanResponder 逻辑：去掉了回弹跳变，增加 flattenOffset + 预下载拦截
  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        pan.extractOffset(); // 锁定当前位置为起点
      },
      onPanResponderMove: Animated.event([null, { dx: pan.x, dy: pan.y }], { useNativeDriver: false }),
      onPanResponderRelease: async (e, gestureState) => {
        pan.flattenOffset(); // 合并偏移量

        // 如果是点击（移动距离极小）→ 预下载拦截 + 打开毛玻璃 Modal
        if (Math.abs(gestureState.dx) < 5 && Math.abs(gestureState.dy) < 5) {
          console.log('[HomeScreen] 🎯 [悬浮球点击] 开始检查降噪实验室资源...');
          
          const allReady = await checkAllNoiseResourcesReady();
          
          if (allReady) {
            // 四组全部就绪 → 正常打开 Modal
            console.log('[HomeScreen] ✅ [悬浮球点击] 四组资源全部就绪，正常打开 Modal');
            setShowNoiseLabModal(true);
          } else {
            // 有任何未就绪 → Toast + 后台静默预下载
            console.warn('[HomeScreen] ⚠️ [悬浮球点击] 资源未全部就绪，触发后台静默预下载');
            ToastUtil.info('资源准备中，稍后再试');
            
            // 不打开 Modal，同时在后台静默下载全部32个文件
            silentPreDownloadAll();
          }
          return;
        }

        // 计算吸附目标
        const targetX = pan.x._value < (SCREEN_WIDTH / 2 - BUTTON_SIZE / 2) ? 20 : (SCREEN_WIDTH - BUTTON_SIZE - 20);
        const minY = insets.top + 20;
        const maxY = SCREEN_HEIGHT - BUTTON_SIZE - 120;
        const targetY = Math.min(Math.max(pan.y._value, minY), maxY);

        // 丝滑吸附动画，不回弹
        Animated.spring(pan, {
          toValue: { x: targetX, y: targetY },
          useNativeDriver: false,
          friction: 7,
          tension: 40,
        }).start();
      },
    })
  ).current;

  return (
    <View style={styles.container}>
      <View style={styles.gradientBackground}>
        <ScrollView 
          ref={scrollViewRef}
          contentContainerStyle={[styles.scrollContent, { paddingTop: insets.top + 20 }]}
          showsVerticalScrollIndicator={false}
          onScroll={(e) => setScrollOffset(e.nativeEvent.contentOffset.y)}
          scrollEventThrottle={16}
        >
          <View style={styles.header}>
            <Icon name="leaf-outline" size={40} color="rgba(255,255,255,0.4)" style={styles.headerIcon} />
            <Text style={styles.title}>{t('appTitle')}</Text>
            <Animated.View style={{ opacity: greetingFadeAnim }}>
              <Text style={styles.subtitle}>
                {t('greetings.hello')}{userName ? `, ${userName}` : ''}. {slogan}
              </Text>
            </Animated.View>
          </View>

          {/* 今日推荐卡片（纯本地规则引擎，无网络）：点击播放对应场景。 */}
          {(() => {
            const visual = getSceneVisual(activeRec.sceneId);
            // activeRec.sceneName / visual.title 实为 i18n key（SCENES 的 title 字段存的是 'scenes.<id>.title'，非中文），
            // 直接渲染会显示原始 key。取法与分组列表 SceneItem 完全一致：过 t() 由 id→中文；缺失时回退到本地化标题。
            const title = t(`scenes.${activeRec.sceneId}.title`, { defaultValue: t('recommend.title') });
            const color = visual.color;
            const thumb = visual.thumb;
            return (
              <TouchableOpacity
                activeOpacity={0.9}
                onPress={() => navigation.navigate('ImmersivePlayer', { sceneId: activeRec.sceneId })}
                style={{
                  alignSelf: 'stretch', // scrollContent 有 alignItems:'center' 会让本卡 shrink-wrap；显式拉伸回全宽（保留 marginHorizontal），否则内部 flex:1 文字列宽度塌成 0
                  marginHorizontal: 16,
                  marginBottom: 14,
                  borderRadius: 18,
                  overflow: 'hidden',
                  borderWidth: 1,
                  borderColor: 'rgba(150,150,160,0.30)',
                  backgroundColor: 'rgba(255,255,255,0.06)',
                }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', padding: 14 }}>
                  {thumb ? (
                    <ImageBackground
                      source={thumb}
                      borderRadius={12}
                      style={{ width: 56, height: 56, backgroundColor: color }}
                    />
                  ) : (
                    <View style={{ width: 56, height: 56, borderRadius: 12, backgroundColor: color }} />
                  )}
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Text style={{ color: 'rgba(255,255,255,0.6)', fontSize: 12, fontWeight: '700' }}>
                      {t('recommend.title')}
                    </Text>
                    <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', marginTop: 2 }}>{title}</Text>
                    <Text style={{ color: 'rgba(255,255,255,0.6)', fontSize: 12, marginTop: 4 }} numberOfLines={2}>
                      {t(activeRec.reasonKey, { ...(activeRec.reasonParams || {}), defaultValue: t('recommend.title') })}
                    </Text>
                  </View>
                </View>
              </TouchableOpacity>
            );
          })()}

          {/* 【item2 限流横幅】连续失败熔断时一条安静的全局提示；不每卡红字刷屏，措辞归因于网络而非用户。 */}
          {netSlowPaused && (
            <View
              style={{
                marginHorizontal: 16,
                marginBottom: 8,
                paddingVertical: 8,
                paddingHorizontal: 12,
                borderRadius: 10,
                backgroundColor: 'rgba(255,255,255,0.06)',
              }}
            >
              <Text style={{ color: 'rgba(255,255,255,0.5)', fontSize: 13, textAlign: 'center' }}>
                {t('home_net_slow_banner')}
              </Text>
            </View>
          )}

          {groupedScenes.map((group) => {
            const isShuffling = shufflingCategory === group.title;
            return (
            <View key={group.title} style={styles.section}>
              <View style={styles.sectionHeaderRow}>
                <Text style={styles.sectionTitle}>{group.label}</Text>
                {/* 🔴🔴🔴 调试版本 Shuffle 按钮 - 已优化样式 */}
                <TouchableOpacity
                  onPress={() => handleShufflePress(group.title)}
                  activeOpacity={0.7}
                  hitSlop={{ top: 20, bottom: 20, left: 20, right: 20 }}
                  style={{
                    padding: 8,
                  }}
                >
                  <Animated.View style={{ transform: [{ rotate: shuffleAnimRef.interpolate({
                    inputRange: [0, 1],
                    outputRange: ['0deg', '180deg']
                  }) }] }}>
                    <Icon 
                      name={isShuffling ? "shuffle" : "shuffle-outline"} 
                      size={24} 
                      color={isShuffling ? "#6C5DD3" : "rgba(255,255,255,0.6)"} 
                    />
                  </Animated.View>
                </TouchableOpacity>
              </View>
              {group.baseScenes.map((scene: Scene) => (
                <SceneItem 
                  key={scene.id} item={scene} isPlaying={effectiveIsPlaying} 
                  currentBaseSceneId={effectiveBaseSceneId} togglePlayback={handleTogglePlayback} 
                  navigation={navigation} isFocused={focusedSceneId === scene.id}
                  scrollOffset={scrollOffset} scrollViewRef={scrollViewRef}
                  isResourceReady={downloadedSceneIds.has(scene.id)}
                          globalProgress={getSceneDownloadState(scene.id)}
                  onBoostPriority={prioritizeScene}
                  stateVersion={stateVersion}  // 【关键】强制刷新
                  lockedIds={lockedIds}  // 【🔥🔥🔥 v8 双向锁定集合】
                />
              ))}
            </View>
            );
          })}
        </ScrollView>
        
        {/* 【核心修改】简化的悬浮按钮：只用 Transform 控制 */}
        <Animated.View
          style={[styles.noiseContainer, { transform: pan.getTranslateTransform() }]}
          {...panResponder.panHandlers}
        >
          <TouchableOpacity 
            style={styles.noiseCancelHexagon} 
            activeOpacity={0.8}
            onPress={async () => {
              console.log('[HomeScreen] 🔥🔥🔥 [悬浮球按钮点击] 开始检查降噪实验室资源...');
              
              const allReady = await checkAllNoiseResourcesReady();
              
              if (allReady) {
                // 四组全部就绪 → 正常打开 Modal
                console.log('[HomeScreen] ✅ [悬浮球按钮点击] 四组资源全部就绪，正常打开 Modal');
                setShowNoiseLabModal(true);
              } else {
                // 有任何未就绪 → Toast + 后台静默预下载
                console.warn('[HomeScreen] ⚠️ [悬浮球按钮点击] 资源未全部就绪，触发后台静默预下载');
                ToastUtil.info('资源准备中，稍后再试');
                
                // 不打开 Modal，同时在后台静默下载全部32个文件
                silentPreDownloadAll();
              }
            }}
          >
            <NoiseLabIcon size={40} />
          </TouchableOpacity>
          <Text style={styles.noiseCancelLabel}>{t('home_noise_lab')}</Text>
          <Text style={styles.noiseCancelDesc}>{t('home_noise_desc')}</Text>
        </Animated.View>
      </View>

      {/* 🎨 Noise Lab 毛玻璃 Modal */}
      <NoiseLabModal
        visible={showNoiseLabModal}
        onClose={() => setShowNoiseLabModal(false)}
        /**
         * 资源未就绪时，跳转到下载页面
         * @param audioGroupId 音频组 ID
         * @param targetFiles 8个轨道文件的本地路径数组
         */
        onNavigateToDownload={handleNavigateToDownload}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#080912' },
  gradientBackground: { ...StyleSheet.absoluteFillObject, backgroundColor: '#080912' },
  scrollContent: { paddingBottom: 120, alignItems: 'center' },
  header: { alignItems: 'center', marginBottom: 40 },
  headerIcon: { marginBottom: 10 },
  title: { fontSize: 32, color: '#fff', fontWeight: '700', letterSpacing: 1 },
  subtitle: { fontSize: 14, color: 'rgba(255, 255, 255, 0.6)', marginTop: 8 },
  section: { width: '100%', alignItems: 'center', marginBottom: 40 },
  sectionHeaderRow: {
    width: ITEM_WIDTH,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 20,
  },
  sectionTitle: { fontSize: 22, color: '#fff', fontWeight: '700' },
  cardWrapper: { width: ITEM_WIDTH, height: 100, marginBottom: 16 },
  cardContainer: { width: ITEM_WIDTH, height: 100 },
  cardClip: { width: ITEM_WIDTH, height: 100, overflow: 'hidden', borderRadius: 16 },
  memoryHighlight: { position: 'absolute', top: 8, bottom: 8, left: 8, right: 8, backgroundColor: 'rgba(255,255,255,0.12)', borderRadius: 50, borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.3)', zIndex: 3 },
  card: { width: ITEM_WIDTH, height: 100, borderRadius: 16, justifyContent: 'center', backgroundColor: 'rgba(30, 30, 30, 0.6)', borderWidth: 1, borderColor: 'rgba(255, 255, 255, 0.08)' },
  cardPressed: { borderColor: 'rgba(255,255,255,0.25)', backgroundColor: 'rgba(40, 40, 40, 0.7)' },
  cardActive: { borderColor: '#6C5DD3', backgroundColor: 'rgba(108, 93, 211, 0.12)' },  // 【v3】激活态：紫色边框+微背景
  cardInner: { flex: 1, borderRadius: 16, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16 },
  cardBg: { ...StyleSheet.absoluteFillObject, borderRadius: 16 },
  cardBgActive: { backgroundColor: 'rgba(108, 93, 211, 0.08)' },  // 【v3】激活态：微紫背景

  // 【左侧缩略图】
  thumbnail: { width: 64, height: 64, borderRadius: 12, marginRight: 14, overflow: 'hidden' },
  thumbnailRadius: { borderRadius: 12 },
  
  // 【语义化占位块 - 磨砂质感 + Icon】
  thumbnailPlaceholder: {
    width: 64,
    height: 64,
    borderRadius: 12,
    marginRight: 14,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  placeholderIcon: {
    fontSize: 26,
    opacity: 0.5,
  },

  // 【中间信息】
  cardText: { flex: 1, marginRight: 10 },
  cardTextCentered: { justifyContent: 'center' },
  cardTitle: { fontSize: 18, color: '#fff', fontWeight: '700', letterSpacing: 0.3 },
  cardTitleDownloading: { color: 'rgba(255,255,255,0.4)' },
  cardSubtitle: { fontSize: 12, color: 'rgba(255,255,255,0.45)', marginTop: 3 },
  cardDownloadingBadge: { width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.1)', justifyContent: 'center', alignItems: 'center' },
  cardDownloadingText: { fontSize: 20 },

  // 【右侧操作区】
  cardRightArea: { justifyContent: 'center', alignItems: 'center' },
  cardPlayButton: { width: 42, height: 42, borderRadius: 21, backgroundColor: '#FFFFFF', justifyContent: 'center', alignItems: 'center' },
  cardPlayIcon: { fontSize: 18, color: '#333', marginLeft: 2 },
  cardPauseButton: { backgroundColor: '#6C5DD3' },
  cardPauseIcon: { color: '#FFF', fontSize: 15, fontWeight: 'bold' },
  
  // 悬浮按钮容器
  noiseContainer: {
    position: 'absolute',
    left: 0, // 初始偏移靠 pan 控制
    top: 0,
    width: BUTTON_SIZE,
    alignItems: 'center',
    zIndex: 10000,
  },
  noiseCancelHexagon: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: '#4A90E2',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 3,
    borderColor: 'rgba(255,255,255,0.3)',
    elevation: 8,
    shadowColor: '#4A90E2',
    shadowRadius: 10,
    shadowOpacity: 0.6,
  },
  noiseCancelLabel: { marginTop: 8, fontSize: 11, color: '#fff', fontWeight: '600', textAlign: 'center' },
  noiseCancelDesc: { marginTop: 4, fontSize: 10, color: 'rgba(255,255,255,0.6)', textAlign: 'center', paddingHorizontal: 8 },

  // 【重构】卡片内嵌式下载状态样式
  priorityBadge: {
    position: 'absolute',
    top: -2,
    right: -2,
    backgroundColor: '#FFD700',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    zIndex: 10,
    shadowColor: '#FFD700',
    shadowRadius: 4,
    shadowOpacity: 0.5,
    elevation: 5,
  },
  priorityBadgeText: {
    fontSize: 9,
    fontWeight: '900',
    color: '#000',
    letterSpacing: 1,
  },
  cardStatusText: {
    fontSize: 12,
    color: 'rgba(255,255,255,0.5)',
    marginTop: 4,
    fontWeight: '500',
  },
  cardTitleActive: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
  cardTitleInactive: {
    color: 'rgba(255, 255, 255, 0.45)',
    fontWeight: '600',
  },
  cardReadyText: {
    fontSize: 12,
    color: '#4CAF50',
    marginTop: 4,
    fontWeight: '600',
  },
  
  // 【优先下载按钮】
  boostButton: {
    backgroundColor: '#6C5DD3',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 16,
    alignItems: 'center',
    flexDirection: 'row',
    shadowColor: '#6C5DD3',
    shadowRadius: 6,
    shadowOpacity: 0.4,
    elevation: 6,
  },
  boostButtonText: {
    fontSize: 16,
    marginRight: 4,
  },
  boostButtonLabel: {
    fontSize: 11,
    color: '#fff',
    fontWeight: '600',
  },
  
  // 【下载中图标】
  downloadingIconContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(108,93,211,0.15)',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 14,
  },
  downloadingPercent: {
    fontSize: 11,
    color: '#6C5DD3',
    marginLeft: 6,
    fontWeight: '700',
  },
  
  // 【等待图标】
  queuedIconContainer: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.08)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  queuedIcon: {
    fontSize: 16,
    color: 'rgba(255,255,255,0.3)',
  },
  
  // 【卡片底部进度条】
  cardProgressBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    height: 3,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    overflow: 'hidden',
  },
  progressBarBg: {
    flex: 1,
    height: '100%',
    backgroundColor: 'rgba(255,255,255,0.12)',
  },
  progressBarFill: {
    height: '100%',
    backgroundColor: '#6C5DD3',
  },
});
