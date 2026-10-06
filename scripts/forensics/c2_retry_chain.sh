#!/usr/bin/env bash
# C2 · 多轮重试链路：制造残缺文件 + 点按内置卡，观察自动重试而非永久静默。
#   ⚠️ release 非 debuggable → run-as 被禁；脚本检测后停止并标注需 debug。
source "$(dirname "$0")/lib.sh"

require_device
assert_release_build

log "── C2 · 多轮重试链路（制造拷贝失败 → 观察有界自愈）──"

# run-as 可用性探测（release 通常不可用）
if ! adb shell run-as "${PKG}" pwd >/dev/null 2>&1; then
  log "${_c_ylw}⛔ BLOCKED：release 包非 debuggable，run-as ${PKG} 被系统拒绝 →${_c_off}"
  log "   无法注入残缺文件制造拷贝失败。此项【需大哥批准用 debug 包排查】后方可自动化。"
  log "   人工替代（不改装 debug）：真机上让 /data 接近占满后冷启，观察 [内置闭环] 快阶段→stalled 日志链，"
  log "   即等价触发本链路——参见 c7_enospc_stalled_selfheal.sh。"
  finish "C2(BLOCKED:需debug或ENOSPC等效)"
  exit 0
fi

net_off
clear_data
start_logcat
launch
sleep 8
# 定位实际落盘目录并制造残缺文件（zen_bowl）
RES_DIR="$(adb shell run-as "${PKG}" sh -c 'ls files/audio_resources 2>/dev/null' | tr -d '\r')"
note "run-as 可见 audio_resources: ${RES_DIR:-<空>}"
adb shell run-as "${PKG}" sh -c 'mkdir -p files/audio_resources/fx && echo broken > files/audio_resources/fx/zen_bowl.m4a' >/dev/null 2>&1 || true
pause_for_operator "在设备上点内置卡 healing_zen_bowl，观察是否进入自动重试而非永久静默"
wait_for '第 1/3 轮未落盘' 60 '快阶段第 1 轮失败日志' && expect_contains '第 1/3 轮未落盘' '判据① 第 1/3 轮未落盘 → 自动重试'
wait_for '连续 3 轮仍未落盘|标记「本地准备受阻」' 300 '快阶段耗尽转 stalled（stalled 非秒出，给足时间窗）' && \
  expect_contains '连续 3 轮仍未落盘|标记「本地准备受阻」' '判据② 3 轮耗尽 → 保持正在准备/本地准备受阻不谎报网络'
expect_absent '\[内置闭环\].*(需要网络|下载失败)' '重试链全程不谎报「需要网络/下载失败」'
human "卡片停在『正在准备』→（快阶段耗尽后）『本地准备受阻 · 点按重试』，非永久死局"
finish "C2"
