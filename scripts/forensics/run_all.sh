#!/usr/bin/env bash
# run_all.sh — 顺序跑 C1/C3/C5（可全自动项）；C2/C4 在 release 下会 BLOCKED；
#   C7 需 RUN_C7=1 显式开启。前置：连上设备 + 已装 release vc148。
source "$(dirname "$0")/lib.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"

require_device
assert_release_build

for s in c1_builtin_ready.sh c3_no_network_label.sh c5_nonbuiltin_download.sh \
         c2_retry_chain.sh c4_invalid_scene_id.sh; do
  echo; echo "################ ${s} ################"
  bash "${HERE}/${s}" || log "${_c_ylw}（${s} 以非零码退出，继续下一条）${_c_off}"
done

echo; echo "################ C7（ENOSPC，需显式开启）################"
if [ "${RUN_C7:-0}" = "1" ]; then
  FORCE_ENOSPC=1 bash "${HERE}/c7_enospc_stalled_selfheal.sh" || true
else
  log "跳过 C7：如需执行 → RUN_C7=1 ./run_all.sh（会占满 /data，脚本内已含自动清理）"
fi

log ""
log "全部完成。逐条把 PASS/FAIL + 人眼确认项写回 docs/CHECKLIST.md（只允许 ⏳ 待真机 / 大哥手勾 ✅）。"
