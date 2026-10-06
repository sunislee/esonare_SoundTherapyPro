#!/usr/bin/env bash
# C4 · 无效场景 id：不跳错标题 / 日志必须报出非法 id 本身。模拟老用户带脏数据升级。
source "$(dirname "$0")/lib.sh"

require_device
assert_release_build
DIRTY_ID="life_rain_urban"   # 历史下架 id（真实为 city_rain_urban）

log "── C4 · 注入无效场景 id → 不跳错标题 + 日志点名非法 id ──"

if ! adb shell run-as "${PKG}" pwd >/dev/null 2>&1; then
  log "${_c_ylw}⛔ BLOCKED：release 包非 debuggable，run-as ${PKG} 被拒 → 无法编辑 AsyncStorage。${_c_off}"
  log "   此项【需大哥批准用 debug 包排查】或提供 root 路径后方可自动化。"
  log "   人工替代（不改装 debug）：在可调试副本上把 LAST_VIEWED_SCENE_ID 改为 ${DIRTY_ID} 后冷启，"
  log "   核对下方判据；release 侧仅能核对『升级用户不崩、标题不乱跳』的肉眼部分。"
  human "老用户升级带脏 id：首页/播放页标题与背景【不跳成无关场景】"
  human "崩溃不发生；脏 key 被清除（第二次冷启不再出现非法 id 警告）"
  finish "C4(BLOCKED:需debug)"
  exit 0
fi

force_stop
STORAGE="$(adb shell run-as "${PKG}" sh -c 'ls files | grep -i storage' | tr -d '\r' | head -1)"
note "AsyncStorage 落盘文件：${STORAGE:-<未找到>}"
pause_for_operator "手动把 ${STORAGE} 内 LAST_VIEWED_SCENE_ID 的值改为 ${DIRTY_ID}（保持 JSON 合法），完成后回车"
start_logcat
launch
wait_for '无效场景 id' 30 'TrackChanged 点名非法 id' && \
  expect_contains "无效场景 id: ${DIRTY_ID}"                    '判据① 非法 id 被点名'
expect_contains "非法 id=${DIRTY_ID}"                            '判据② null 时仍打印非法 id（不是哑巴）'
human "标题/背景不跳成无关场景；不崩；第二次冷启该警告消失（脏 key 已清）"
finish "C4"
