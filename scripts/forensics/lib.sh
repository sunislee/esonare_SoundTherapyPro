#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════════════════
# forensics/lib.sh — 真机取证脚本共享库（C1/C2/C3/C4/C5/C7 通用）
#
# 【第七铁律】本套脚本一律针对 release 包取证。启动前强制校验已安装包为
#   versionCode=148 / versionName=1.4.5 且非 debuggable；不满足即 FAIL 退出，
#   绝不自动退回 debug 包。
#
# 【变量插值规范】所有 $VAR 一律写成 ${VAR} 花括号形式——防止紧跟全角/多字节
#   字符时 bash 解析歧义导致 set -u unbound variable 崩溃。
#
# 用法（各 case 脚本内）：
#   source "$(dirname "$0")/lib.sh"
#   require_device; assert_release_build; ... ; finish "C1"
# ════════════════════════════════════════════════════════════════════════════
set -uo pipefail

PKG="com.anonymous.soundtherapyapp"
ACTIVITY="${PKG}/.MainActivity"
EXPECT_VC="148"
EXPECT_VN="1.4.5"
LOGCAT_TAG="ReactNativeJS:V *:S"

PASS_N=0
FAIL_N=0
HUMAN_N=0
FAILED_ITEMS=()
HUMAN_ITEMS=()
CASE_NAME="${CASE_NAME:-UNNAMED}"
RUN_DIR="${RUN_DIR:-/tmp/forensics/${CASE_NAME}}"

_c_red=$'\033[31m'; _c_grn=$'\033[32m'; _c_ylw=$'\033[33m'; _c_dim=$'\033[2m'; _c_off=$'\033[0m'

log()  { printf '%s\n' "$*"; }
note() { printf '%s• %s%s\n' "${_c_dim}" "$*" "${_c_off}"; }

require_device() {
  local n
  n="$(adb devices | awk 'NR>1 && $2=="device"' | wc -l | tr -d ' ')"
  if [ "${n:-0}" -lt 1 ]; then
    log "${_c_red}✗ 无可用 adb 设备（需 1 台 status=device，非 offline/unauthorized）${_c_off}"
    exit 2
  fi
  note "adb 设备在线：$(adb devices | awk 'NR>1 && $2=="device"{print $1}' | head -1)"
}

assert_release_build() {
  local dump vc vn dbg
  dump="$(adb shell dumpsys package "${PKG}" 2>/dev/null)"
  if [ -z "${dump}" ]; then
    log "${_c_red}✗ 未安装 ${PKG} —— 请先执行：npm run release:android:install（release 包）${_c_off}"
    exit 2
  fi
  vc="$(printf '%s' "${dump}" | grep -o 'versionCode=[0-9]*' | head -1 | cut -d= -f2)"
  vn="$(printf '%s' "${dump}" | grep -o 'versionName=[^ ]*' | head -1 | cut -d= -f2)"
  dbg="$(printf '%s' "${dump}" | grep -o 'DEBUGGABLE' | head -1)"
  if [ "${vc:-}" != "${EXPECT_VC}" ] || [ "${vn:-}" != "${EXPECT_VN}" ]; then
    log "${_c_red}✗ 已安装包非预期 release 版本：versionCode=${vc:-?} versionName=${vn:-?}（期望 ${EXPECT_VC} / ${EXPECT_VN}）${_c_off}"
    log "  → 请构建并安装 release：npm run release:android:install"
    exit 2
  fi
  if [ -n "${dbg:-}" ]; then
    log "${_c_red}✗ 检测到 DEBUGGABLE 标志 —— 疑似 debug 包，违反第七铁律。请改装 release 包后重试。${_c_off}"
    exit 2
  fi
  note "release 包校验通过：vc${vc} / v${vn}（非 debuggable）"
}

net_off() { adb shell svc wifi disable >/dev/null 2>&1; adb shell svc data disable >/dev/null 2>&1; note "已下发真实断网：svc wifi/data disable"; }
net_on()  { adb shell svc wifi enable  >/dev/null 2>&1; adb shell svc data enable  >/dev/null 2>&1; note "已下发联网：svc wifi/data enable"; }

clear_data() { adb shell pm clear "${PKG}" >/dev/null 2>&1 && note "pm clear（清数据）"; }
force_stop() { adb shell am force-stop "${PKG}" >/dev/null 2>&1; note "am force-stop ${PKG}"; }
launch()     { adb logcat -c >/dev/null 2>&1; adb shell am start -n "${ACTIVITY}" >/dev/null 2>&1 && note "am start（已先清 logcat 缓冲）"; }

LOG_FILE=""
_LOGCAT_PID=""
start_logcat() {
  mkdir -p "${RUN_DIR}"
  LOG_FILE="${RUN_DIR}/logcat.log"
  : > "${LOG_FILE}"
  adb logcat -c >/dev/null 2>&1 || true
  # shellcheck disable=SC2086
  ( adb logcat -v time ${LOGCAT_TAG} >> "${LOG_FILE}" 2>/dev/null ) &
  _LOGCAT_PID=$!
  note "开始采集 logcat → ${LOG_FILE} (pid=${_LOGCAT_PID})"
}
stop_logcat() {
  if [ -n "${_LOGCAT_PID:-}" ]; then
    kill "${_LOGCAT_PID}" >/dev/null 2>&1 || true
    wait "${_LOGCAT_PID}" 2>/dev/null || true
    _LOGCAT_PID=""
    note "停止采集 logcat"
  fi
}

expect_contains() { # <ERE pattern> <描述>
  local pat="$1" desc="${2:-$1}"
  if [ -n "${LOG_FILE}" ] && grep -qE -- "${pat}" "${LOG_FILE}"; then
    PASS_N=$((PASS_N+1)); log "${_c_grn}✓ PASS${_c_off} [日志存在] ${desc}"
  else
    FAIL_N=$((FAIL_N+1)); FAILED_ITEMS+=("${desc}"); log "${_c_red}✗ FAIL${_c_off} [日志缺失] ${desc}  (pattern: ${pat})"
  fi
}
expect_absent() { # <ERE pattern> <描述>
  local pat="$1" desc="${2:-$1}"
  if [ -n "${LOG_FILE}" ] && grep -qE -- "${pat}" "${LOG_FILE}"; then
    FAIL_N=$((FAIL_N+1)); FAILED_ITEMS+=("${desc}"); log "${_c_red}✗ FAIL${_c_off} [禁止出现却出现] ${desc}  (命中: $(grep -m1 -E -- "${pat}" "${LOG_FILE}" | cut -c1-160))"
  else
    PASS_N=$((PASS_N+1)); log "${_c_grn}✓ PASS${_c_off} [禁止项未出现] ${desc}"
  fi
}

wait_for() { # <ERE pattern> <timeout_s> <描述>
  local pat="$1" to="${2:-30}" desc="${3:-$1}" i=0
  while [ "${i}" -lt "${to}" ]; do
    if [ -n "${LOG_FILE}" ] && grep -qE -- "${pat}" "${LOG_FILE}"; then return 0; fi
    sleep 1; i=$((i+1))
  done
  note "超时 ${to}s 未等到：${desc}"
  return 1
}

human() { # <描述>
  HUMAN_N=$((HUMAN_N+1)); HUMAN_ITEMS+=("$*"); log "${_c_ylw}👁 需人眼确认${_c_off}: $*"
}

pause_for_operator() { # <提示>
  printf '%s>>> %s%s\n' "${_c_ylw}" "$*" "${_c_off}"
  printf '    （完成设备侧操作后回车继续；非交互环境将自动等待 8s）\n'
  if [ -t 0 ]; then read -r _; else sleep 8; fi
}

finish() { # <case_id>
  CASE_NAME="${1:-${CASE_NAME}}"
  stop_logcat
  echo
  log "═══════════ [${CASE_NAME}] 取证汇总 ═══════════"
  log "  断言 PASS=${PASS_N}  FAIL=${FAIL_N}   人眼待确认=${HUMAN_N}"
  if [ "${FAIL_N}" -gt 0 ]; then log "${_c_red}  失败项：${_c_off}"; for x in "${FAILED_ITEMS[@]}"; do log "    - ${x}"; done; fi
  if [ "${HUMAN_N}" -gt 0 ]; then log "${_c_ylw}  必须人眼确认（脚本无法判定）：${_c_off}"; for x in "${HUMAN_ITEMS[@]}"; do log "    - ${x}"; done; fi
  log "  日志文件：${LOG_FILE:-（未采集）}"
  if [ "${FAIL_N}" -eq 0 ]; then
    log "${_c_grn}结论：自动断言全部 PASS；最终判定 = 待上述『人眼确认』项在真机核对后由大哥勾 CHECKLIST。${_c_off}"
    return 0
  else
    log "${_c_red}结论：存在 FAIL，需按 §6/§7 手册定位（勿伪造 ✅）。${_c_off}"
    return 1
  fi
}

