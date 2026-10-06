#!/usr/bin/env bash
# C1 ★主判据 · 清数据 + 真断网冷启，内置卡必须走到 Ready/100%
source "$(dirname "$0")/lib.sh"

require_device
assert_release_build

log "── C1 · 清数据 + 真断网冷启，内置卡走到 Ready ──"
net_off
clear_data
start_logcat
launch

note "等待 bootstrap 落盘（最多 40s）…"
wait_for '内置场景落盘完成' 40 'bootstrap 收尾日志出现' || true

# 判据①：5 个内置全部就绪
expect_contains '内置场景落盘开始，共 5 个'      'bootstrap 启动、识别到 5 个内置场景'
expect_contains '就绪 5/5'                        '判据① 内置落盘完成 = 就绪 5/5'
# 回归防线：断网冷启全程，内置绝不谎报网络/下载失败
expect_absent '\[Builtin\].*(需要网络|下载失败)'   '内置 bootstrap 全程不出现「需要网络/下载失败」'

# —— 点按闭环（需操作员点一张内置卡）——
pause_for_operator "在设备上点一张【内置】卡（建议 nature_deep_sea 深海），观察是否秒 Ready"
if wait_for '\[prioritizeScene\] nature_deep_sea' 20 '点按内置卡 prioritizeScene'; then
  expect_contains '已落盘 → ready'                '判据② 点按内置卡 → 本地重拷闭环 ready/100'
fi

human "首页内置卡显示 Ready（✨/可播放态），非『正在准备』"
human "断网状态下点该内置卡能真的出声（TrackPlayer 走 file:// 落盘路径）"
finish "C1"
