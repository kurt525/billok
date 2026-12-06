#!/usr/bin/env bash
# Explicit isolated QA only. No production service or database is contacted.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
[[ "${BILLOK_QA_FIXTURES:-}" == 1 && "$(id -u)" != 0 ]]
[[ "$(node --version)" == v22.23.4 ]]
node_home=$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")
image=mcr.microsoft.com/playwright:v1.64.1-noble
qa=$(mktemp -d /tmp/billok-private-proxy-run.XXXXXXXX)
trap 'rm -rf -- "$qa"' EXIT
uid=$(id -u); gid=$(id -g)
[[ $# == 0 ]]
task="${BILLOK_TASK_ID:?Set BILLOK_TASK_ID=TASK-BILLOK-XXX}"
[[ "$task" =~ ^TASK-BILLOK-[0-9]{3}$ ]]
sha=$(git rev-parse HEAD)
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
prefix="billok-${task,,}-proxy-$(basename "$qa" | sed 's/.*\.//')"
labels=(--label ru.billok.project=billok --label ru.billok.component=private-proxy-qa
  --label "ru.billok.task=$task" --label billok.ci.ephemeral=true
  --label "org.opencontainers.image.revision=$sha")

  env -i PATH="$PATH" HOME="$HOME" DOCKER_BUILD=1 NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 \
    AUTH_URL=https://billok.ru NEXTAUTH_URL=https://billok.ru BILLOK_WEBAUTHN_ORIGIN=https://billok.ru BILLOK_WEBAUTHN_RP_ID=billok.ru \
    AUTH_SECRET=qa-only-synthetic-qa-only-synthetic-qa-only-synthetic DATABASE_URL=postgresql://billokqa:disposable@127.0.0.1:65432/billokqa \
    node_modules/.bin/next build > "$qa/build.log" 2>&1 || { tail -45 "$qa/build.log"; exit 1; }
  echo QA_STANDALONE_BUILD=PASS
  mkdir -p .next/standalone/.next/static .next/standalone/public
  cp -a .next/static/. .next/standalone/.next/static/
  cp -a public/. .next/standalone/public/
test -f .next/standalone/server.js
test -f .next/standalone/public/billok-push-sw.js
sudo -n docker run --rm --name "$prefix-passwd" "${labels[@]}" --pull=never --network none --read-only "$image" cat /etc/passwd > "$qa/passwd"
sudo -n docker run --rm --name "$prefix-group" "${labels[@]}" --pull=never --network none --read-only "$image" cat /etc/group > "$qa/group"
if ! awk -F: -v u="$uid" '$3==u {found=1} END{exit !found}' "$qa/passwd"; then
  printf 'billokqa:x:%s:%s:Disposable QA:/tmp:/bin/false\n' "$uid" "$gid" >> "$qa/passwd"
fi
if ! awk -F: -v g="$gid" '$3==g {found=1} END{exit !found}' "$qa/group"; then
  printf 'billokqa:x:%s:\n' "$gid" >> "$qa/group"
fi
nginx_args=()
qa_address=127.0.0.1
if [[ -n "${BILLOK_QA_NGINX_BIN:-}" ]]; then
  test -x "$BILLOK_QA_NGINX_BIN"
  nginx_args=(-e BILLOK_QA_NGINX=1 -v "$(readlink -f "$BILLOK_QA_NGINX_BIN"):/qa-nginx:ro")
  qa_address=127.0.0.3
fi
sudo -n docker run --rm --name "$prefix-test" "${labels[@]}" --pull=never --network none --add-host "billok.ru:$qa_address" "${nginx_args[@]}" \
  --memory 3g --cpus 2 --pids-limit 256 --shm-size 512m --user "$uid:$gid" --cap-drop ALL \
  --security-opt no-new-privileges --read-only --tmpfs /tmp:rw,nosuid,nodev,size=1024m,mode=1777 \
  -e HOME=/tmp -e BILLOK_QA_FIXTURES=1 -e PATH=/qa-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  -v "$node_home:/qa-node:ro" -v "$qa/passwd:/etc/passwd:ro" -v "$qa/group:/etc/group:ro" \
  -v "$PWD:/work:ro" -w /work "$image" node_modules/.bin/tsx scripts/qa-private-proxy-smoke.mts 2>&1 | tee "$qa/result"
for marker in QA_ISOLATED_PG_PASSKEY QA_CANONICAL_HTTPS_LOGIN QA_LEGACY_REDIRECT_AND_ORIGIN_GUARD QA_HTTPS_REAL_PASSKEY_AND_OWNER_QUERIES QA_OWNER_USERS_8_WIDTHS_FONT_125 QA_HTTPS_SERVER_REVOCATION_AND_TWO_TAB_LOGOUT QA_HTTPS_RELOGIN_NO_EXTERNAL_REWRITE QA_PRIVATE_PROXY_SMOKE; do
  grep -Fxq "$marker=PASS" "$qa/result"
done
echo ISSUE62_PRODUCTION_PROXY_SMOKE=PASS
if [[ -n "${BILLOK_QA_NGINX_BIN:-}" ]]; then
  grep -Fxq 'QA_NGINX_BOTH_ACCESS_MODES=PASS' "$qa/result"
  grep -Fxq 'QA_NGINX_GUEST_SSE_ISOLATION_8_WIDTHS=PASS' "$qa/result"
  echo ISSUE57_NGINX_PRODUCTION_PROXY_SMOKE=PASS
fi
