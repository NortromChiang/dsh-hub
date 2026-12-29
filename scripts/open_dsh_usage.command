#!/bin/zsh
# Rebuild the private registered-host report without opening any network listener.
set -eu
umask 077
cd "${0:A:h:h:h}"
root="$PWD/_tmp/dsh-runtime"
base="$root/f1"
mkdir -p "$base/tmp"
export TMPDIR="$base/tmp"
export PATH="$root/node/bin:$root/tools/bin:$PATH"
export PYTHONDONTWRITEBYTECODE=1
[[ -x "$root/node/bin/node" ]] || { print '找不到已验收的 Node 运行时。'; exit 1; }
result=0
if [[ ${1:-} != --offline ]]; then
  print '正在读取本机与已登记远端的 DSH 账本和官方额度…'
  python3 -B dsh-hub/scripts/dsh_f1/sync.py --quotas || result=$?
fi
[[ -s "$base/report.html" ]] || { print '没有可打开的快照，请检查项目连接。'; exit 1; }
scope="$(python3 -B dsh-hub/scripts/hub_config.py report-scope)"
first="$(head -n 1 "$base/report.html")"
if [[ -n "$scope" || "$first" == "<!-- project-registry "* ]]; then
  [[ "$first" == "<!-- project-registry $scope -->" ]] || { print '项目登记已变化，请先重新同步用量。'; exit 1; }
fi
if (( result )); then
  print '本次同步失败，将保留上次完整快照。请以页面上的采集时间为准。'
fi
if [[ ${1:-} != --check ]]; then
  /usr/bin/open "$base/report.html"
fi
exit $result
