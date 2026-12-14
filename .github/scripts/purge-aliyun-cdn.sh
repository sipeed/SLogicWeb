#!/usr/bin/env bash
# Refresh slogic.sipeed.com's unhashed URLs on the Alibaba Cloud CDN after the artifact
# reached the OSS origin (upload-oss.mjs), then prove an Alibaba Cloud edge serves this
# build byte-for-byte:
#   - every asset URL carries a content hash, so refreshing the unhashed paths below is
#     enough; a new unhashed file in dist/ belongs in PATHS;
#   - `/` and `/index.html` (and `/ota/`, `/ota/index.html`) are separate cache entries;
#   - the CDN ignores the query string, so the OTA pages' ?v=<hash> stamps do not bust
#     its cache; ota/ files are safe only because they are stored no-cache and the CDN
#     follows that (it must never get a rule that overrides origin cache headers there);
#   - identity and gzip variants are checked separately.
# The edge is pinned through the CDN's own CNAME, so this works before and after the
# mainland DNS line points at Alibaba Cloud.
#
# Usage: purge-aliyun-cdn.sh <dist-dir>
# Needs: the aliyun CLI with credentials in the environment
#        (aliyun/configure-aliyun-credentials-action + aliyun/setup-aliyun-cli-action).
#
# Exit status: non-zero when the refresh is rejected or fails, or no edge serves this
# build within the timeout. Pages has already been deployed by then.
set -euo pipefail

DIST=${1:?usage: purge-aliyun-cdn.sh <dist-dir>}
DOMAIN=slogic.sipeed.com
SITE=https://$DOMAIN
CDN_CNAME=slogic.sipeed.com.w.cdngslb.com
PATHS=(/ /index.html /sw.js /manifest.webmanifest /icons/icon-192.png /icons/icon-512.png /icons/icon-maskable-512.png /favicon.svg /DEPLOY.txt /LICENSE.txt /THIRD_PARTY_LICENSES.txt /ota /ota-redirect.html /ota/ /ota/index.html /ota/batch.html /ota/favicon.svg /ota/firmware.json)
TIMEOUT=600
INTERVAL=15

# The file in dist/ that a URL path serves (mirrors the CDN's origin rewrites).
local_file() {
  case $1 in
    /ota) echo "$DIST/ota-redirect.html" ;;
    */) echo "$DIST$1index.html" ;;
    *) echo "$DIST$1" ;;
  esac
}

for path in "${PATHS[@]}"; do
  [[ -f $(local_file "$path") ]] || { echo "::error::$(local_file "$path") is missing from the build"; exit 1; }
done

urls=()
for path in "${PATHS[@]}"; do urls+=("$SITE$path"); done
resp=$(aliyun cdn RefreshObjectCaches --ObjectType File --ObjectPath "$(printf '%s\n' "${urls[@]}")")
task_ids=$(jq -r '.RefreshTaskId // empty' <<<"$resp")
[[ -n $task_ids ]] || { echo "::error::refresh rejected: $(jq -c 'del(.RequestId)' <<<"$resp" 2>/dev/null || echo invalid response)"; exit 1; }
echo "refresh tasks: $task_ids"

EDGE=$(dig +short "$CDN_CNAME" A | grep -E '^[0-9.]+$' | head -n1)
[[ -n $EDGE ]] || { echo "::error::$CDN_CNAME does not resolve to an A record"; exit 1; }
echo "checking against Alibaba Cloud edge $EDGE"

# Prints the paths whose identity or gzip response from the edge differs from dist/.
stale_paths() {
  local path want got_plain got_gzip
  for path in "${PATHS[@]}"; do
    want=$(sha256sum "$(local_file "$path")" | cut -d' ' -f1)
    got_plain=$(curl -sS --max-time 60 --resolve "$DOMAIN:443:$EDGE" "$SITE$path" | sha256sum | cut -d' ' -f1) || true
    got_gzip=$(curl -sS --max-time 60 --compressed -H 'Accept-Encoding: gzip' --resolve "$DOMAIN:443:$EDGE" "$SITE$path" | sha256sum | cut -d' ' -f1) || true
    [[ $got_plain == "$want" && $got_gzip == "$want" ]] || echo "$path"
  done
}

start=$SECONDS
tasks_done=
while :; do
  sleep "$INTERVAL"
  if [[ -z $tasks_done ]]; then
    pending=0
    for id in ${task_ids//,/ }; do
      # A throttled or failed status query only means "ask again next round".
      status=$(aliyun cdn DescribeRefreshTasks --TaskId "$id" | jq -r '[(.Tasks.CDNTask // [])[].Status] | unique | join(",")') || status=
      if [[ -z $status ]]; then pending=1; continue; fi
      case $status in
        Complete) ;;
        *Failed*) echo "::error::refresh task $id failed"; exit 1 ;;
        *) pending=1 ;;
      esac
    done
    if (( pending )); then
      echo "refresh still running after $((SECONDS - start))s"
    else
      tasks_done=1
      echo "refresh tasks complete ($((SECONDS - start))s)"
    fi
  fi
  if [[ -n $tasks_done ]]; then
    mapfile -t stale < <(stale_paths)
    if (( ${#stale[@]} == 0 )); then
      echo "edge $EDGE serves this build for all ${#PATHS[@]} paths ($((SECONDS - start))s)"
      break
    fi
    echo "still stale after $((SECONDS - start))s: ${stale[*]}"
  fi
  if (( SECONDS - start >= TIMEOUT )); then
    echo "::error::Alibaba Cloud edge $EDGE does not serve this build within ${TIMEOUT}s: ${stale[*]:-refresh not complete}"
    exit 1
  fi
done

{
  echo '### CDN: Alibaba Cloud refresh'
  echo
  echo "Refreshed and verified on edge \`$EDGE\` (identity + gzip):"
  echo
  for path in "${PATHS[@]}"; do echo "- $SITE$path"; done
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
