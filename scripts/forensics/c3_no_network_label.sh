#!/usr/bin/env bash
# C3 · 内置卡绝不显示「需要网络 / 下载失败」（回归防线）——联网态 + 断网态各跑一次。
source "$(dirname "$0")/lib.sh"

require_device
assert_release_build

run_state() { # <label> <on|off>
  local label="$1" state="$2"
  log "── C3 · ${label} ──"
  if [ "${state}" = "off" ]; then net_off; else net_on; fi
  clear_data
  start_logcat
  launch
  note "等待首屏内置卡渲染（25s）…"
  sleep 25
  # 弱校验：控制台不得出现把内置判成 error/需要网络的字样
  expect_absent 'isBuiltin.*(error|need_network)' "[${label}] 无 isBuiltin→error/need_network 日志"
  stop_logcat
  human "[${label}] 5 张内置卡未就绪时只显示『正在准备』，已就绪的直接 Ready"
  human "[${label}] 任何时刻都不出现「需要网络」「下载失败」「Loading Images…」字样"
}

run_state "联网态" on
run_state "断网态" off

log "提示：sceneCardStatus.test.ts 已在静态层锁死『isBuiltin 不得翻成 error/need_network』不变式；"
log "      C3 真机侧主要核对肉眼可见的卡片文案。"
finish "C3"
