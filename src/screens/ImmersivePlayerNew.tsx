import React, { useMemo, useEffect, useState, useRef, useCallback } from 'react';
import {
  View,
  StyleSheet,
  Text,
  TouchableOpacity,
  Dimensions,
  Animated,
  Image,
  ActivityIndicator,
  Modal,
  BackHandler,
  DeviceEventEmitter,
} from 'react-native';
import Slider from '@react-native-community/slider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Scene, SCENES, SMALL_SCENE_IDS, getSceneBackground, findScene } from '../constants/scenes';
import { useAudio } from '../context/AudioContext';
import InteractiveButtons from '../components/InteractiveButtons';
import { SoundscapeBottomSheet } from '../components/SoundscapeBottomSheet';
import QuickPresets from '../components/QuickPresets';
import PagerView, { PagerViewOnPageSelectedEvent, PageScrollStateChangedNativeEvent } from 'react-native-pager-view';
import PlayerPagerScenePage from '../components/PlayerPagerScenePage';
import { useRoute, RouteProp, useNavigation, useFocusEffect } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/MainNavigator';
import AudioService, { stopAllAmbientOnly, getRealIsPlaying } from '../services/AudioService';
import Icon from 'react-native-vector-icons/Ionicons';
import { usePlayerState } from '../hooks/usePlayerState';
import { Event, useTrackPlayerEvents, State } from 'react-native-track-player';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import { useBackHandler } from '../hooks/useBackHandler';
import { sceneRoamManager } from '../services/SceneRoamManager';
import { RECENT_SCENES_KEY, pushRecentScenes } from '../services/RecommendationEngine';

const { width, height } = Dimensions.get('window');

// ==================== 呼吸动画配置（可按场景分类调整） ====================
interface BreathingConfig {
  duration: number;      // 单程动画时长（毫秒），完整周期 = duration * 2
  maxScale: number;      // 最大缩放值（1.0 为原始大小）
}

// 默认配置：所有场景通用
const DEFAULT_BREATHING_CONFIG: BreathingConfig = {
  duration: 7500,    // 7.5 秒放大 + 7.5 秒缩小 = 15 秒完整周期
  maxScale: 1.08,    // 放大到 108%
};

// 按场景分类的差异化配置（未来可扩展）
const BREATHING_CONFIGS: Record<string, BreathingConfig> = {
  // 自然场景：较慢节奏
  nature: { duration: 9000, maxScale: 1.06 },
  
  // 西方教会场景：中等节奏
  western_church: { duration: 7500, maxScale: 1.08 },
  
  // 生活场景：较快节奏
  life: { duration: 6000, maxScale: 1.05 },
  
  // 疗愈场景：缓慢节奏
  healing: { duration: 10000, maxScale: 1.04 },
  
  // 脑波场景：极慢节奏
  brainwave: { duration: 12000, maxScale: 1.03 },
};

/**
 * 根据场景 ID 获取对应的呼吸动画配置
 */
function getBreathingConfig(sceneId: string): BreathingConfig {
  // 匹配场景分类前缀
  for (const [prefix, config] of Object.entries(BREATHING_CONFIGS)) {
    if (sceneId.startsWith(prefix)) {
      return config;
    }
  }
  return DEFAULT_BREATHING_CONFIG;
}
// ========================================================================

const events = [
  Event.PlaybackQueueEnded,
  Event.PlaybackTrackChanged,
  Event.PlaybackState,
];

type ImmersivePlayerRouteProp = RouteProp<RootStackParamList, 'ImmersivePlayer'>;

const ImmersivePlayerNew: React.FC = () => {
  const { t } = useTranslation();
  const route = useRoute<ImmersivePlayerRouteProp>();
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const insets = useSafeAreaInsets();
  const { isPlaying: contextIsPlaying } = usePlayerState();

  const [isLoading, setIsLoading] = useState(false);
  const [isSoundscapeVisible, setIsSoundscapeVisible] = useState(false);
  const [isExitModalVisible, setIsExitModalVisible] = useState(false);
  const [isRoaming, setIsRoaming] = useState(false);
  const [isLooping, setIsLooping] = useState(true); // 【🔁 根因修复】环境音默认循环，避免播完即停
  
  // 【⚡️ 乐观更新】本地播放状态，优先于 Context 状态，实现瞬时 UI 响应
  const [optimisticIsPlaying, setOptimisticIsPlaying] = useState<boolean | null>(null); // null=未覆盖，使用 Context
  
  // 【最终播放状态】：乐观状态优先，否则使用 Context
  const isPlaying = optimisticIsPlaying ?? contextIsPlaying;

  // 【新增】使用 ref 追踪 optimisticIsPlaying，避免闭包陈旧值问题
  const optimisticIsPlayingRef = useRef(optimisticIsPlaying);
  
  // 【同步ref】保持 ref 与 state 一致
  useEffect(() => {
    optimisticIsPlayingRef.current = optimisticIsPlaying;
  }, [optimisticIsPlaying]);

  // 【新增】组件挂载时主动读取 AudioService 真实播放状态 + 持续监听 audioStateChanged 事件
  // 解决：场景已在后台播放时，usePlayerState 同步读取延迟导致 UI 图标反向的问题
  useEffect(() => {
    const syncRealPlaybackState = async () => {
      try {
        const realPlaying = await getRealIsPlaying();
        if (realPlaying) {
          console.log('[ImmersivePlayer] 🔄 [挂载同步] AudioService 正在播放，同步 optimisticIsPlaying=true');
          setOptimisticIsPlaying(true);
        }
      } catch (e) {
        console.warn('[ImmersivePlayer] ⚠️ [挂载同步] getRealIsPlaying 失败:', e);
      }
    };

    // 【补充】监听 audioStateChanged 事件，持续同步播放状态变化
    // 使用 ref 读取最新值，避免闭包陈旧问题
    const handleAudioStateChanged = (event: { isActuallyPlaying: boolean; currentBaseSceneId: string | null; timestamp: number }) => {
      const currentOptimistic = optimisticIsPlayingRef.current;
      
      if (event.isActuallyPlaying && currentOptimistic !== true) {
        console.log('[ImmersivePlayer] 🔄 [事件同步] AudioService 正在播放，同步 optimisticIsPlaying=true');
        setOptimisticIsPlaying(true);
      } else if (!event.isActuallyPlaying && currentOptimistic === true) {
        // 只有当乐观状态为 true 且实际已暂停时，才回退到 context
        console.log('[ImmersivePlayer] 🔄 [事件同步] AudioService 已暂停，清 optimisticIsPlaying');
        setOptimisticIsPlaying(null);
      }
    };

    syncRealPlaybackState();

    const subscription = DeviceEventEmitter.addListener('audioStateChanged', handleAudioStateChanged);

    return () => {
      subscription.remove();
    };
  }, []); // 只在组件挂载时执行一次
  
  // 【静默模式兜底】资源加载状态
  const [resourceLoading, setResourceLoading] = useState<{ loading: boolean; message: string }>({ loading: false, message: '' });
  const contentFadeAnim = useRef(new Animated.Value(0)).current;
  
  
  const pendingSceneIdRef = useRef<string | null>(null);
  const optimisticUpdateTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null); // 【乐观更新】timeout 引用

  const {
    currentBaseSceneId,
    toggleAmbience,
    activeSmallSceneIds,
  } = useAudio();

  const triggerHaptic = () => {
    const options = {
      enableVibrateFallback: true,
      ignoreAndroidSystemSettings: false,
    };
    ReactNativeHapticFeedback.trigger('impactLight', options);
  };

  const routeSceneId = route.params?.sceneId;
  const [displaySceneId, setDisplaySceneId] = useState<string | null>(null);
  const prevValidSceneRef = useRef<string | null>(null);
  
  useEffect(() => {
    const newId = currentBaseSceneId || routeSceneId || null;
    if (newId && newId !== displaySceneId) {
      console.log(`[ImmersivePlayer] 🎬 场景切换: ${displaySceneId} → ${newId}`);
      prevValidSceneRef.current = newId;
      setDisplaySceneId(newId);
    }
  }, [currentBaseSceneId, routeSceneId]);

  // 【UI 联动】从 sceneRoamManager 同步漫游状态（确保从 HomeScreen 进入时状态一致）
  useEffect(() => {
    const roamingState = sceneRoamManager.getIsRoaming();
    if (roamingState !== isRoaming) {
      console.log(`[ImmersivePlayer] 🔄 [UI联动] 同步漫游状态: ${isRoaming} → ${roamingState}`);
      setIsRoaming(roamingState);
    }
  }, []);

  const effectiveSceneId = displaySceneId || currentBaseSceneId || routeSceneId || prevValidSceneRef.current;
  const targetScene = useMemo(() => {
    if (!effectiveSceneId) return null;
    // 【无效 scene ID】effectiveSceneId 混合了持久化(displaySceneId/currentBaseSceneId)与
    //   route.params 三类外部来源，必须经全局索引裁决；查不到返回 null 交由下游空态处理，
    //   绝不用未知 id 渲染背景图/标题（旧行为是显示上一个场景的残留画面）。
    return findScene(effectiveSceneId);
  }, [effectiveSceneId]);
  
  // 条件分支返回逻辑
  const handleBackPress = () => {
    triggerHaptic();
    
    if (navigation.canGoBack()) {
      navigation.goBack();
      return true; // 已消费事件
    }
    // 已在主页，无页面可退 → 弹出退出确认
    setIsExitModalVisible(true);
    return true;
  };

  const confirmExit = () => {
    setIsExitModalVisible(false);
    navigation.navigate('MainTabs');
  };
  const cancelExit = () => setIsExitModalVisible(false);

  // 注册系统返回键拦截，并在卸载时移除
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', handleBackPress);
      return () => sub.remove();
    }, [handleBackPress])
  );

  // DO NOT TOUCH: Stable logic for scene switching - 路由参数变化时重新初始化播放器
  useEffect(() => {
    const sceneIdFromRoute = route.params?.sceneId;
    if (sceneIdFromRoute && sceneIdFromRoute !== currentBaseSceneId) {
      console.log(`[ImmersivePlayer] Route param changed -> ${sceneIdFromRoute}, reloading scene.`);
      const audioService = AudioService.getInstance();
      
      // 【v1.4.2 关键修复】防御性检查：确保 AudioService 已准备好，否则延迟重试（最多3秒）
      if (!audioService.isReady()) {
        console.warn('[ImmersivePlayer] ⚠️ AudioService 未准备好，延迟重试');
        let retries = 0;
        const maxRetries = 6; // 3秒超时 (500ms * 6)
        const retryTimer = setInterval(() => {
          retries++;
          if (!audioService.isReady() && retries < maxRetries) return;
          clearInterval(retryTimer);
          
          if (audioService.isReady()) {
            const targetScene = findScene(sceneIdFromRoute);
            if (targetScene) {
              console.log('[ImmersivePlayer] ✅ AudioService 已就绪，执行场景切换');
              audioService.switchSoundscape(targetScene).catch(e => 
                console.error('[ImmersivePlayer] ❌ switchSoundscape 失败:', e));
            } else {
              console.error('[ImmersivePlayer] ❌ 找不到场景:', sceneIdFromRoute);
            }
          } else {
            console.error('[ImmersivePlayer] ❌ AudioService 初始化超时（3秒），跳过场景切换');
          }
        }, 500);
        return () => clearInterval(retryTimer);
      }
      
      const targetScene = findScene(sceneIdFromRoute);
      if (!targetScene) {
        console.error('[ImmersivePlayer] ❌ 找不到场景:', sceneIdFromRoute);
        return;
      }
      
      // 【v1.4.2 关键修复】确保 targetScene 有效再切换，防止 switchSoundscape(null/undefined) → TypeError
      if (targetScene && targetScene.id) {
        console.log('[ImmersivePlayer] ✅ [路由切换] 找到场景，开始切换:', targetScene.id);
        audioService.switchSoundscape(targetScene).catch(e => 
          console.error('[ImmersivePlayer] ❌ switchSoundscape 失败:', e));
      } else {
        console.error('[ImmersivePlayer] ❌ 场景数据无效:', sceneIdFromRoute);
      }
    }
  }, [route.params?.sceneId]);

  useTrackPlayerEvents(events, (event) => {
    if (event.type === Event.PlaybackQueueEnded) {
      console.log('[ImmersivePlayer] Playback queue ended');
    }
  });

  // 页面获得焦点时刷新播控状态
  useFocusEffect(
    useCallback(() => {
      console.log('[ImmersivePlayer] Page focused, checking playback status...');
      
      if (isPlaying && targetScene) {
        console.log('[ImmersivePlayer] Refreshing notification for scene:', targetScene.id);
        import('../services/NotificationService').then(({ NotificationService }) => {
          NotificationService.updateNotification(targetScene, State.Playing);
        }).catch(error => {
          console.error('[ImmersivePlayer] Failed to refresh notification:', error);
        });
      }
      
      return () => {};
    }, [isPlaying, targetScene])
  );

  useEffect(() => {
    const audioService = AudioService.getInstance();
    
    if (!audioService.isReady()) {
      console.warn('[ImmersivePlayer] ⚠️ AudioService 未准备好，跳过加载监听器');
      return;
    }
    
    const unsubscribeLoading = (audioService as any).addLoadingListener?.(({ loading, id }: { loading: boolean; id?: string }) => {
      setIsLoading(loading);
      if (!loading && pendingSceneIdRef.current && id === pendingSceneIdRef.current) {
        setIsSoundscapeVisible(false);
        pendingSceneIdRef.current = null;
      }
    });
    return () => {
      unsubscribeLoading?.();
    };
  }, []);

  // 【静默模式兜底】监听资源加载状态
  useEffect(() => {
    const audioService = AudioService.getInstance();
    
    if (!audioService.isReady()) {
      console.warn('[ImmersivePlayer] ⚠️ AudioService 未准备好，跳过资源加载监听器');
      return;
    }
    
    const unsubscribeResourceLoading = (audioService as any).addResourceLoadingListener?.(({ loading, message }: { loading: boolean; message: string }) => {
      setResourceLoading({ loading, message });
      
      if (loading) {
        console.log(`[ImmersivePlayer] 📢 显示提示: ${message}`);
      } else {
        console.log('[ImmersivePlayer] ✅ 资源已就绪');
      }
    });
    
    return () => {
      unsubscribeResourceLoading?.();
    };
  }, []);

  // DO NOT TOUCH: Stable logic for scene switching - 页面初始化
  useEffect(() => {
    // 【v1.4.2 关键修复】增加 targetScene null 保护
    if (!targetScene) {
      console.warn('[ImmersivePlayer] ⚠️ targetScene 为 null，跳过初始化');
      return;
    }

    const audioService = AudioService.getInstance();
    
    // 【v1.4.2 关键修复】防御性检查：确保 AudioService 已准备好，使用轮询重试（最多3秒）
    if (!audioService.isReady()) {
      console.warn('[ImmersivePlayer] ⚠️ AudioService 未准备好，延迟初始化');
      let retries = 0;
      const maxRetries = 6; // 3秒超时 (500ms * 6)
      const retryTimer = setInterval(() => {
        retries++;
        if (!audioService.isReady() && retries < maxRetries) return;
        clearInterval(retryTimer);
        
        if (audioService.isReady()) {
          console.log('[ImmersivePlayer] ✅ AudioService 已就绪，初始化页面');
          initPage(audioService);
        } else {
          console.error('[ImmersivePlayer] ❌ AudioService 初始化超时（3秒），跳过页面初始化');
        }
      }, 500);
      return () => clearInterval(retryTimer);
    }

    const initPage = async (service: typeof audioService) => {
      Animated.timing(contentFadeAnim, {
        toValue: 1,
        duration: 500,
        useNativeDriver: true,
      }).start();

      const currentPlayingId = service.getCurrentScene()?.id;
      if (!targetScene) {
        console.warn('[ImmersivePlayer] ⚠️ targetScene 为 null，跳过初始化');
        return;
      }
      AsyncStorage.setItem('LAST_VIEWED_SCENE_ID', targetScene.id).catch(() => {});
      // 维护最近收听环形窗口（供首页 mood='unknown' graded recency 去重）。fire-and-forget，不影响播放主流程。
      AsyncStorage.getItem(RECENT_SCENES_KEY)
        .then((raw) => {
          const prev: string[] = raw ? (JSON.parse(raw) as unknown[]).filter((x): x is string => typeof x === 'string') : [];
          return AsyncStorage.setItem(RECENT_SCENES_KEY, JSON.stringify(pushRecentScenes(prev, targetScene.id)));
        })
        .catch(() => {});

      if (currentPlayingId === targetScene.id) {
        console.log(`[ImmersivePlayer] Scene ${targetScene.id} is already playing.`);
      } else {
        console.log(`[ImmersivePlayer] Switching to scene ${targetScene.id}.`);
        try {
          await service.switchSoundscape(targetScene);
        } catch (switchError) {
          console.error('[ImmersivePlayer] ❌ switchSoundscape 失败:', switchError);
        }
      }
    };

    initPage(audioService);

    return () => {
      console.log('[ImmersivePlayer] Cleaning up interactive sounds (保留activeSmallSceneIds).');
      // 【UI激活状态同步修复】使用 stopAllAmbientOnly 代替 stopAllAmbient
      // 防止 useEffect 依赖变化时意外清空用户正在使用的interactive按钮UI状态
      try {
        stopAllAmbientOnly();
      } catch (e) {
        console.warn('[ImmersivePlayer] ⚠️ cleanup停止交互音失败:', e);
      }
    };
  }, [targetScene?.id]);

  const togglePlayback = async () => {
    triggerHaptic();
    const audioService = AudioService.getInstance();
    
    // ⚡️【乐观更新】点击瞬间立即切换 UI 状态，不等待 AudioService！
    const targetPlayState = !isPlaying;
    setOptimisticIsPlaying(targetPlayState);
    console.log(`[ImmersivePlayer] ⚡️ [乐观更新] UI 即时响应: ${isPlaying} → ${targetPlayState}`);
    
    // 防御性检查：确保 AudioService 已准备好
    if (!audioService.isReady()) {
      console.log('[ImmersivePlayer] ⏳ AudioService 未准备好，触发初始化...');
      setIsLoading(true);
      try {
        await audioService.setupPlayer();
        let waitCount = 0;
        while (!audioService.isReady() && waitCount < 20) {
          await new Promise(resolve => setTimeout(resolve, 100));
          waitCount++;
        }
        if (!audioService.isReady()) {
          console.warn('[ImmersivePlayer] ⚠️ 初始化超时');
          setIsLoading(false);
          setOptimisticIsPlaying(null); // 回退到 Context 状态
          return;
        }
      } catch (e) {
        console.error('[ImmersivePlayer] ❌ 初始化失败:', e);
        setIsLoading(false);
        setOptimisticIsPlaying(null); // 回退到 Context 状态
        return;
      }
    }
    
    if (isPlaying) {
      try {
        await audioService.pause();
        console.log('[ImmersivePlayer] ✅ [同步] pause() 完成，Context 已更新');
      } catch (e) {
        console.error('[ImmersivePlayer] ❌ pause() 失败:', e);
        setOptimisticIsPlaying(null); // 失败时立即回退
        return;
      }
    } else {
      setIsLoading(true);
      try {
        await audioService.play();
        console.log('[ImmersivePlayer] ✅ [同步] play() 完成，Context 已更新');
      } catch (e) {
        console.error('[ImmersivePlayer] ❌ 播放失败:', e);
        setOptimisticIsPlaying(null); // 失败时立即回退
        return;
      } finally {
        setIsLoading(false);
      }
    }
    
    // 【✅ 关键修复】AudioService 完成后立即清除乐观状态
    if (optimisticUpdateTimeoutRef.current) {
      clearTimeout(optimisticUpdateTimeoutRef.current);
    }
    
    requestAnimationFrame(() => {});
  };

  const openSoundscapeSheet = () => {
    triggerHaptic();
    setIsSoundscapeVisible(true);
  };

  const closeSoundscapeSheet = () => {
    setIsSoundscapeVisible(false);
  };

  const toggleRoaming = useCallback(() => {
    triggerHaptic();
    if (isRoaming) {
      sceneRoamManager.stopRoaming();
      setIsRoaming(false);
      console.log('[ImmersivePlayer] 🎲 漫游模式已关闭');
      
      DeviceEventEmitter.emit('shuffleStateChanged', {
        isRoaming: false,
        category: null,
      });
      
      if (isLooping) {
        console.log('[ImmersivePlayer] 🔁 自动恢复循环模式');
        AudioService.getInstance().setAmbientLoop(true);
      }
    } else {
      if (!targetScene) return;
      const category = targetScene.category;
      sceneRoamManager.startRoaming(category);
      sceneRoamManager.recordPlayedScene(targetScene.id);
      setIsRoaming(true);
      console.log(`[ImmersivePlayer] 🎲 漫游模式已开启: ${category}`);
      
      DeviceEventEmitter.emit('shuffleStateChanged', {
        isRoaming: true,
        category,
      });
      
      console.log('[ImmersivePlayer] 🔁 循环按钮已灰显（漫游模式下由队列管理）');
    }
  }, [isRoaming, targetScene, isLooping]);

  const toggleLoop = useCallback(async () => {
    if (isRoaming) {
      console.log('[ImmersivePlayer] ⚠️ 漫游模式下无法单独控制循环');
      return;
    }
    
    triggerHaptic();
    const newLoopState = !isLooping;
    setIsLooping(newLoopState);
    
    const audioService = AudioService.getInstance();
    await audioService.setAmbientLoop(newLoopState);
    
    console.log(`[ImmersivePlayer] 🔁 循环模式: ${newLoopState ? '开启(Track)' : '关闭(Off)'}`);
  }, [isLooping, isRoaming]);

  // DO NOT TOUCH: Stable logic for scene switching - 场景选择处理
  const handleSelectSoundscape = async (scene: Scene) => {
    if (scene.id === currentBaseSceneId) {
      setIsSoundscapeVisible(false);
      return;
    }
    setIsSoundscapeVisible(false);
    console.log(`Target ID: ${scene.id}, Current UI ID: ${currentBaseSceneId ?? 'null'}`);
    pendingSceneIdRef.current = scene.id;
    
    if (isRoaming) {
      sceneRoamManager.stopRoaming();
      sceneRoamManager.startRoaming(scene.category);
      sceneRoamManager.recordPlayedScene(scene.id);
    }
    
    const audioService = AudioService.getInstance();
    try {
      if (!scene) return;
      await audioService.switchSoundscape(scene);
    } catch (error) {
      pendingSceneIdRef.current = null;
      throw error;
    }
  };

  // ════════════════════════════════════════════════════════
  // 【抖音式上下滑动切场景 v1.0】PagerView 编排
  // 列表 = 当前分类的 base 场景（分类跟随音频所在场景）；初始页 = 路由传入的 sceneId。
  // - 滑动停稳（onPageScrollStateChanged='idle'）且目标已下载且 ≠ 音频场景 → handleSelectSoundscape 切音频
  // - 音频场景变化（漫游 / 抽屉 / 页面播放按钮）→ 页面无动画跟随跳转（不反向触发切换）
  // - 抽屉 / 退出弹窗打开 → scrollEnabled=false 禁滑
  // - offscreenPageLimit=1 → 只渲染当前页和上下各一页
  // ════════════════════════════════════════════════════════
  const pagerRef = useRef<PagerView>(null);
  const pageIndexRef = useRef<number>(0); // 自行跟踪当前页码（PagerView ref 无 currentPage getter）

  const pagerCategory = useMemo(() => {
    const anchor = findScene(currentBaseSceneId || routeSceneId || '');
    return anchor?.category ?? null;
  }, [currentBaseSceneId, routeSceneId]);

  const pagerScenes = useMemo(
    () => (pagerCategory ? SCENES.filter(s => s.isBaseScene && s.category === pagerCategory) : []),
    [pagerCategory],
  );

  const initialPageIndex = useMemo(() => {
    const anchorId = routeSceneId || currentBaseSceneId;
    const idx = pagerScenes.findIndex(s => s.id === anchorId);
    return idx >= 0 ? idx : 0;
  }, [pagerScenes, routeSceneId, currentBaseSceneId]);

  // 页码跟随音频场景：漫游切场景 / 抽屉选场景 / 页面播放按钮 → 页面同步跳转（不反向触发切换）
  useEffect(() => {
    if (!currentBaseSceneId || pagerScenes.length === 0) return;
    const idx = pagerScenes.findIndex(s => s.id === currentBaseSceneId);
    if (idx < 0 || idx === pageIndexRef.current) return;
    console.log(`[ImmersivePlayer] 📄 [页码跟随] 音频场景变化 → 跳转页码 ${pageIndexRef.current} → ${idx}`);
    pageIndexRef.current = idx;
    pagerRef.current?.setPageWithoutAnimation(idx);
  }, [currentBaseSceneId, pagerScenes]);

  const handlePageSelected = useCallback((e: PagerViewOnPageSelectedEvent) => {
    pageIndexRef.current = e.nativeEvent.position;
  }, []);

  // 页面停稳（idle）后才考虑切音频；未下载场景不切音频、不自动下载（页面显示下载按钮）
  const handlePageSettled = useCallback(async () => {
    const idx = pageIndexRef.current;
    const scene = pagerScenes[idx];
    if (!scene) return;
    if (scene.id === currentBaseSceneId) return; // 音频已在此场景（含程序化跳转：漫游/抽屉）
    const { isDownloaded } = await import('../services/DownloaderService');
    const ok = await isDownloaded(scene.id).catch(() => false);
    if (!ok) {
      console.log(`[ImmersivePlayer] ⬇️ [滑动停稳] ${scene.id} 未下载 → 不切音频、不自动下载`);
      return;
    }
    // await 期间用户可能又滑走：页码已变则放弃本次切换（在途竞态由 switchSoundscape pending 合并兜底）
    if (pageIndexRef.current !== idx) return;
    console.log(`[ImmersivePlayer] 👆 [滑动停稳] 切音频 → ${scene.id}`);
    handleSelectSoundscape(scene);
  }, [pagerScenes, currentBaseSceneId, handleSelectSoundscape]);

  const handleScrollStateChanged = useCallback((e: PageScrollStateChangedNativeEvent) => {
    if (e.nativeEvent.pageScrollState === 'idle') {
      handlePageSettled();
    }
  }, [handlePageSettled]);

  // 页面播放按钮：音频已在此场景 → 播放/暂停；否则 → 切换到此场景（switchSoundscape 自动起播）
  const handlePagePlayPress = useCallback((scene: Scene) => {
    if (scene.id === currentBaseSceneId) {
      togglePlayback();
    } else {
      handleSelectSoundscape(scene);
    }
  }, [currentBaseSceneId, handleSelectSoundscape]);

  // 未下载场景的下载按钮：入队下载（复用 InteractiveButtons 同款机制），不自动播放
  const handleDownloadPress = useCallback((scene: Scene) => {
    triggerHaptic();
    console.log(`[ImmersivePlayer] ⬇️ [页面下载按钮] 触发下载: ${scene.id}`);
    import('../services/DownloaderService').then(({ DownloaderServiceInstance }) => {
      DownloaderServiceInstance.addTaskToQueue(scene.id);
      DownloaderServiceInstance.startDownload();
    }).catch(e => console.error('[ImmersivePlayer] ❌ 下载触发失败:', e));
  }, []);

  const displayScenes = useMemo(() => SCENES.filter(s => s.isBaseScene), []);
  const globalAmbientScenes = useMemo(() => 
    SMALL_SCENE_IDS.map(id => SCENES.find(s => s.id === id)).filter(Boolean) as Scene[]
  , []);

  console.log('[ImmersivePlayer] Rendered, activeSmallSceneIds:', activeSmallSceneIds);

  return (
    <Animated.View style={[styles.container, { opacity: contentFadeAnim }]}>
      {pagerScenes.length > 0 ? (
        <PagerView
          key={pagerCategory ?? 'init'}
          ref={pagerRef}
          style={styles.pager}
          orientation="vertical"
          initialPage={initialPageIndex}
          offscreenPageLimit={1}
          scrollEnabled={!isSoundscapeVisible && !isExitModalVisible}
          onPageSelected={handlePageSelected}
          onPageScrollStateChanged={handleScrollStateChanged}
        >
          {pagerScenes.map((scene) => (
            <View key={scene.id} style={styles.page}>
              <PlayerPagerScenePage
                scene={scene}
                isAudioScene={scene.id === currentBaseSceneId}
                isPlaying={isPlaying}
                isLoading={isLoading}
                isRoaming={isRoaming}
                isLooping={isLooping}
                activeSmallSceneIds={activeSmallSceneIds}
                globalAmbientScenes={globalAmbientScenes}
                insetsTop={insets.top}
                insetsBottom={insets.bottom}
                breathingConfig={getBreathingConfig(scene.id)}
                onPlayPress={handlePagePlayPress}
                onRoamingToggle={toggleRoaming}
                onLoopToggle={toggleLoop}
                onPickerPress={openSoundscapeSheet}
                onBackPress={handleBackPress}
                onDownloadPress={handleDownloadPress}
              />
            </View>
          ))}
        </PagerView>
      ) : (
        <View style={styles.page} />
      )}

      {/* 二次确认退出弹窗 */}
      <Modal transparent visible={isExitModalVisible} animationType="fade" onRequestClose={cancelExit}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalBox}>
            <Text style={styles.modalTitle}>确定要退出吗？</Text>
            <View style={styles.modalButtons}>
              <TouchableOpacity style={styles.modalButton} onPress={cancelExit}>
                <Text style={styles.modalButtonText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.modalButton, styles.modalButtonPrimary]} onPress={confirmExit}>
                <Text style={[styles.modalButtonText, styles.modalButtonPrimaryText]}>退出</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <SoundscapeBottomSheet
        visible={isSoundscapeVisible}
        soundscapes={displayScenes}
        selectedId={targetScene ? (currentBaseSceneId || targetScene.id) : ''}
        onClose={closeSoundscapeSheet}
        onSelect={handleSelectSoundscape}
      />

      {/* 【静默模式兜底】资源加载中提示 */}
      {resourceLoading.loading && (
        <View style={{
          position: 'absolute',
          bottom: 100,
          left: 0,
          right: 0,
          alignItems: 'center',
          zIndex: 9999,
        }}>
          <View style={{
            backgroundColor: 'rgba(0, 0, 0, 0.8)',
            paddingHorizontal: 20,
            paddingVertical: 12,
            borderRadius: 25,
            flexDirection: 'row',
            alignItems: 'center',
          }}>
            <ActivityIndicator size="small" color="#6C5DD3" />
            <Text style={{
              color: '#fff',
              marginLeft: 10,
              fontSize: 14,
            }}>
              {resourceLoading.message || '冥想资源加载中...'}
            </Text>
          </View>
        </View>
      )}
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  page: { width, minHeight: height, overflow: 'hidden' },
  pager: { flex: 1 },
  backgroundImage: {
    ...StyleSheet.absoluteFillObject,
    width,
    minHeight: height,
    resizeMode: 'cover',
    zIndex: 0,
  },
  backgroundFallback: {
    ...StyleSheet.absoluteFillObject,
    width,
    minHeight: height,
    zIndex: 0,
  },
  backgroundOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.6)',
    zIndex: 1, // 遮罩中间层
  },
  mainContainer: {
    flex: 1,
    justifyContent: 'space-between',
    zIndex: 2, // 内容层最上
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
  floatingIconsContainer: {
    flex: 1,
    position: 'relative',
    marginHorizontal: 20,
  },
  bottomSection: {
    paddingTop: 12,
    paddingBottom: 60,
    paddingHorizontal: 24,
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'flex-end',
    width: '100%',
    zIndex: 3, // 确保按钮在最上层
    gap: 12, // 按钮间距统一控制
  },
  sceneTitle: {
    color: '#fff',
    fontSize: 28,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 12,
  },
  scenePickerButton: {
    padding: 12,
    backgroundColor: 'rgba(255,255,255,0.15)',
    borderRadius: 30,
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
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusBadgeText: {
    fontSize: 8,
    color: '#FFF',
    fontWeight: 'bold',
  },
  roamCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: 'rgba(108, 93, 211, 0.3)',
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(108, 93, 211, 0.5)',
  },
  roamCapsuleActive: {
    backgroundColor: '#6C5DD3',
    borderColor: '#6C5DD3',
  },
  roamText: {
    marginLeft: 6,
    fontSize: 12,
    color: 'rgba(255,255,255,0.6)',
    fontWeight: '500',
  },
  roamTextActive: {
    color: '#FFF',
    fontWeight: '600',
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

  // 二次确认弹窗样式
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalBox: {
    backgroundColor: '#1e1e1e',
    borderRadius: 12,
    padding: 24,
    width: '80%',
    maxWidth: 300,
  },
  modalTitle: {
    color: '#fff',
    fontSize: 18,
    marginBottom: 20,
    textAlign: 'center',
  },
  modalButtons: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  modalButton: {
    flex: 1,
    paddingVertical: 12,
    marginHorizontal: 6,
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderRadius: 8,
    alignItems: 'center',
  },
  modalButtonPrimary: { backgroundColor: '#6C5DD3' },
  modalButtonText: { color: '#fff', fontSize: 16 },
  modalButtonPrimaryText: { color: '#fff', fontWeight: '600' },
});

export default ImmersivePlayerNew;