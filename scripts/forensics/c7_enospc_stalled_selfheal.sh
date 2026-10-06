#!/usr/bin/env bash
# C7 · A/C 终态 stalled + 低频自愈 · ENOSPC 等效占满真机验收（需 release 包）。
#   ⚠️ 需 FORCE_ENOSPC=1 显式开启；EXIT trap 无条件清理 filler。
source "$(dirname "$0")/lib.sh"

FILL_MB="${FILL_MB:-256}"          # 每个 filler 文件 MB
THRESHOLD="${THRESHOLD:-95}"       # df /data 使用率达到该值即停止填充（留余量防假死）
MAX_FILES="${MAX_FILES:-48}"       # filler 数量硬上限
FILL_DIR="/data/local/tmp"
LOCAL_FILLER="/tmp/forensics/_filler.bin"
FILLED=0

df_used_pct() {
  adb shell df "${FILL_DIR}" 2>/dev/null | tr -d '\r' | awk 'NR>1{gsub("%","",$5); print $5}' | tail -1
}
cleanup_filler() {
  if [ "${FILLED:-0}" -gt 0 ]; then
    log "${_c_ylw}[清理] 删除全部 filler（EXIT trap 无条件执行）…${_c_off}"
    adb shell rm -f "${FILL_DIR}"/forensics_filler_*.bin >/dev/null 2>&1 || true
    rm -f "${LOCAL_FILLER}" >/dev/null 2>&1 || true
    log "  清理后 df /data = $(df_used_pct)%（应回落至填充前水平）"
  fi
}

require_device
assert_release_build

if [ "${FORCE_ENOSPC:-0}" != "1" ]; then
  log "${_c_ylw}C7 需要显式开启：FORCE_ENOSPC=1 ./c7_enospc_stalled_selfheal.sh${_c_off}"
  log "   （占满 /data 有设备假死风险；脚本会留余量并在退出时自动清理 filler。）"
  exit 0
fi

trap cleanup_filler EXIT
log "── C7 · ENOSPC 等效占满 → stalled → 自愈收敛 ──"

# 1) 造 ENOSPC 等效条件
dd if=/dev/zero of="${LOCAL_FILLER}" bs=1m count="${FILL_MB}" >/dev/null 2>&1
note "本地 filler ${FILL_MB}MB 就绪；开始填充（阈值 ${THRESHOLD}%，硬上限 ${MAX_FILES} 个）…"
i=0
while [ "${i}" -lt "${MAX_FILES}" ]; do
  pct="$(df_used_pct)"; pct="${pct:-0}"
  [ "${pct}" -ge "${THRESHOLD}" ] && { note "已达使用率 ${pct}% >= ${THRESHOLD}%，停止填充"; break; }
  adb push "${LOCAL_FILLER}" "${FILL_DIR}/forensics_filler_${i}.bin" >/dev/null 2>&1 || { note "push 失败（可能已近满），停止"; break; }
  FILLED=$((FILLED+1)); i=$((i+1))
done
note "填充完成：共 ${FILLED} 个 filler，当前 df /data = $(df_used_pct)%"

# 2) 清数据 + 冷启 → 内置拷贝失败(ENOSPC) → 快阶段 → stalled
net_off
clear_data
start_logcat
launch
note "等待 bootstrap 失败 + D-C7-1 探针（最多 90s）…"
# 【D-C7-1 结案关键探针】bootstrap 收尾移交编排器的专属日志
if wait_for '自动进入编排式重试' 90 'D-C7-1 探针：bootstrap→编排器接线运行时生效'; then
  expect_contains '自动进入编排式重试' '[D-C7-1] 命中探针行 → 接线运行时生效（结案关键）'
else
  note "⚠️ 未命中 D-C7-1 探针行：若只见单轮失败而无编排重试 → 接线未生效，D-C7-1 视为未修"
fi
note "等待快阶段耗尽转 stalled（stalled 非秒出，最多 ~360s）…"
wait_for '标记.本地准备受阻.|连续 3 轮仍未落盘' 360 '快阶段耗尽 → stalled 终态' && \
  expect_contains '标记.本地准备受阻.|attemptsExhausted' '判据① ENOSPC 冷启后内置卡进入 stalled'
expect_absent '\[Builtin\].*(需要网络|下载失败)|\[内置闭环\].*需要网络' '判据② stalled 全程绝不出现「需要网络/下载失败」'
human "3 轮快阶段（约 1.5-6 分钟）后内置卡显示『本地准备受阻 · 点按重试』，无红色 error"

# 3) ENOSPC 解除 → 低频轮 / 前台唤醒自动收敛 Ready
log "${_c_ylw}[释放空间] 删除 filler 模拟磁盘恢复…${_c_off}"
adb shell rm -f "${FILL_DIR}"/forensics_filler_*.bin >/dev/null 2>&1 || true
FILLED=0
note "释放后 df /data = $(df_used_pct)%"
# 触发 AppState→active：切后台再回前台，命中 HomeScreen wakeBuiltinRetries() 立即探测
adb shell input keyevent KEYCODE_HOME >/dev/null 2>&1; sleep 3
adb shell am start -n "${ACTIVITY}" >/dev/null 2>&1 || true
note "已模拟切后台→回前台触发 wakeBuiltinRetries；等待自动收敛 Ready（最多 ~330s）…"
wait_for '拷贝完成并已就绪|就绪 5/5|已落盘 → ready' 330 'ENOSPC 解除后自愈转 Ready' && \
  expect_contains '拷贝完成并已就绪|就绪 5/5|已落盘 → ready' '判据③ ENOSPC 解除 → 低频轮/前台唤醒自动收敛 Ready'
human "释放空间+切后台回前台后卡片自动转 Ready（或等下一低频轮 ≤5 分钟）"
human "全程内置卡任何状态不出现 CDN/网络文案；CDN 场景卡不受影响（绝不显示本地准备受阻）"
finish "C7"
