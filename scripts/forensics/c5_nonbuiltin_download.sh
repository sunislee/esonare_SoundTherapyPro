#!/usr/bin/env bash
# C5 · 非内置下载路径未被本轮改动带崩（回归面）。联网态点一张【非内置】未下载场景。
source "$(dirname "$0")/lib.sh"

require_device
assert_release_build

log "── C5 · 非内置下载路径回归 ──"
net_on
clear_data
start_logcat
launch
note "等待首屏（15s）…"
sleep 15

pause_for_operator "在设备上点一张【非内置】且未下载的场景卡（任意 CDN 场景）"
if wait_for '启动真实下载' 25 'prioritizeScene 启动真实下载'; then
  expect_contains '启动真实下载'                          '判据① 非内置走真实下载通道（进度未被破坏）'
  wait_for '已落盘 → ready|就绪计时器.*ready' 180 '非内置场景落盘 ready' && \
    expect_contains '已落盘 → ready|就绪计时器.*ready'      '判据① 非内置落盘后 ready'
fi

human "进度条从 0 真实爬升（不是恒 0）"
human "落盘后卡片 Ready 且能播放"
human "中途手动断网时该非内置卡显示「需要网络·点按重试」（非内置允许 error，与内置策略相反）"
human "恢复联网后孤儿清算把它恢复（logcat 见 recoverFailedOnNetworkRestore / sweep）"
finish "C5"
