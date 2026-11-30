#!/usr/bin/env python3
"""Генератор кандидатов штатного контроллера и deployer для TASK-BILLOK-013.

Ничего не устанавливает. Только точные исходные SHA256, ровно одна замена
каждого якоря. Разрешение привязывается к явно указанному SHA main после
согласованного слияния; штатные CI/main/HTTPS/rollback остаются обязательными.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

BASE_SHA = "e345df6b7adf5109e396ab96a1779fb5394001a8"
CTL_HASH = "cb7219cfeed5d95ecd78aabb8e2921450aa56a9c013504fc2cccabca83423fa7"
DEPLOY_HASH = "06d104466e727315ddbc64b619ab71dd33d865f110fcd4a081fb7752b175ba3d"
OLD_SCHEMA = "a6887d59b26757511fe60fb5f11a8e0e0fe0a34c3a5e37929bc2f5789d0e0bb5"
NEW_SCHEMA = "7051157b393570f30b522b7c50a93351a8112bc6aac258dd88db94c6816bd08f"
OVERLAY_HASH = "467bd5234d6814f632ed07afa79ec8142a1ce593cf41d7c40169852e285512e9"
OLD_DOCKER = {
    "Dockerfile": "e6ffdebe80bef24e657b04344b056ca66974de6c2e65cee2fee07d963b7eac43",
    "docker-compose.yml": "c22a2d33b119a68fe021ad2b15a8eb6e6c78562d766d916700ee4982d76b3140",
    "entrypoint.sh": "5fe81446ccbbf045782748c692757de7e1cc6642e59312f0d69e9b315cc2b779",
    "load-secrets.sh": "bdef6371ab61bdea7286ec95d9cefe66dc0866a19015b171e2a25bd8a5409ea8",
}
NEW_DOCKER = {**OLD_DOCKER,
    "Dockerfile": "0d25c41323a9f615e2a1bd15d0a8dba857434a7328d0d0bdafa1fef9f18fbd2b",
    "entrypoint.sh": "1200adbb1ae3c8bac554a27b821d478af8ad019cd5d02088d33de2736b73ece8",
    "docker-compose.upstream.yml": OVERLAY_HASH,
}
ADD_MIGRATIONS = {
    "upstream_review.sql": "8819c57f997a655e144dc1de5b57c087cbda31f6f6b632deb25f916f9446a7f6",
    "upstream_review_crypto.sql": "69e5293201ad4e55ace7f03d95ca93774f895bdcd3f5d9a6080b424f86964b41",
}
MOUNTS = {
    "/run/billok-upstream": "/var/lib/billok-upstream-exchange",
    "/run/billok-upstream-generation": "/var/lib/billok-crypto-control",
    **{"/run/billok-crypto-" + r: "/run/billok-crypto-" + r for r in ("inspect", "sign", "decrypt")},
    "/run/billok-import/incoming": "/var/lib/billok-import/incoming",
    "/run/billok-inbox-cleanup": "/run/billok-inbox-cleanup",
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def replace_once(text, old, new):
    require(text.count(old) == 1, "unexpected patch anchor")
    return text.replace(old, new, 1)


def patch_controller(data):
    require(digest(data) == CTL_HASH, "unexpected installed billokctl SHA256")
    s = data.decode()
    s = replace_once(s, 'compose="$app_root/docker/docker-compose.yml"', '''compose="$app_root/docker/docker-compose.yml"
compose_args=(-f "$compose")
overlay="$app_root/docker/docker-compose.upstream.yml"''')
    s = replace_once(s, '  local config="$compose"\n', '''  compose_args=(-f "$compose")
  unset BILLOK_UPSTREAM_SNAPSHOT_UID BILLOK_UPSTREAM_SNAPSHOT_GID BILLOK_UPSTREAM_CRYPTO_GID BILLOK_UPSTREAM_INBOX_GID
  if [[ -e "$overlay" || -L "$overlay" ]]; then
    [[ -f "$overlay" && ! -L "$overlay" && "$(stat -c '%u' "$overlay")" == 0 ]] || fail 'unsafe upstream overlay'
    [[ "$(sha256sum "$overlay" | cut -d' ' -f1)" == "'''+OVERLAY_HASH+'''" ]] || fail 'unapproved upstream overlay'
    export BILLOK_UPSTREAM_SNAPSHOT_UID="$(id -u billok-upstream-review)"
    export BILLOK_UPSTREAM_SNAPSHOT_GID="$(getent group billok-upstream-read | cut -d: -f3)"
    export BILLOK_UPSTREAM_CRYPTO_GID="$(getent group billok-crypto-clients | cut -d: -f3)"
    export BILLOK_UPSTREAM_INBOX_GID="$(getent group billok-import-read | cut -d: -f3)"
    mountpoint -q /var/lib/billok-import || fail 'upstream inbox not mounted'
    [[ "$(findmnt -rn -M /var/lib/billok-import -o FSTYPE)" == tmpfs ]] || fail 'wrong inbox filesystem'
    [[ ",$(findmnt -rn -M /var/lib/billok-import -o OPTIONS)," == *,noswap,* ]] || fail 'inbox swap not disabled'
    compose_args+=(-f "$overlay")
  fi
''')
    s = replace_once(s, '/usr/bin/python3 - "$app_root" "$config" <<\'PY\'', '/usr/bin/python3 - "$app_root" "${compose_args[@]}" <<\'PY\'')
    s = replace_once(s, "import json,subprocess,sys,pathlib\napp=pathlib.Path(sys.argv[1]); config=sys.argv[2]", "import json,subprocess,sys,pathlib,os\napp=pathlib.Path(sys.argv[1]); config=sys.argv[2:]")
    s = replace_once(s, "['docker','compose','-p','billok','-f',config,'config','--format','json']", "['docker','compose','-p','billok',*config,'config','--format','json']")
    s = replace_once(s, "    assert set(mounts) == {'/app/uploads','/run/billok-secrets'}, 'unexpected mount'", '''    exchange = '''+repr(MOUNTS)+''' if len(config)==4 else {}
    assert len(config) in (2,4), 'unexpected compose arguments'
    assert set(mounts) == {'/app/uploads','/run/billok-secrets'} | set(exchange), 'unexpected mount'
    for target, source in exchange.items():
        m=mounts[target]
        assert m['type']=='bind' and m['source']==source and m['read_only'] is True, 'unsafe upstream bind'
        assert m.get('bind',{}).get('create_host_path') is False, 'upstream auto-created path'
    if exchange:
        groups=[os.environ[k] for k in ('BILLOK_UPSTREAM_SNAPSHOT_GID','BILLOK_UPSTREAM_CRYPTO_GID','BILLOK_UPSTREAM_INBOX_GID')]
        assert all(g.isdecimal() and 0<int(g)<4294967295 for g in groups) and len(set(groups))==3, 'unsafe upstream groups'
        assert s['environment']['BILLOK_UPSTREAM_GROUPS']==','.join(groups), 'upstream groups remapped'
        assert s['environment']['BILLOK_UPSTREAM_SNAPSHOT_UID']==os.environ['BILLOK_UPSTREAM_SNAPSHOT_UID'], 'snapshot UID remapped'
        for key in ('BILLOK_UPSTREAM_CRYPTO_ENABLED','BILLOK_UPSTREAM_INBOX_ENABLED','BILLOK_UPSTREAM_INBOX_CLEANUP_ENABLED'):
            assert s['environment'][key]=='1', 'upstream disabled'
        for key in ('BILLOK_UPSTREAM_INBOX_DIR_UID','BILLOK_UPSTREAM_INBOX_UID'):
            assert s['environment'][key]=='0', 'inbox UID remapped'
    else:
        assert not any(k.startswith('BILLOK_UPSTREAM_') for k in s['environment']), 'unexpected upstream environment' ''')
    s = replace_once(s, 'app_compose() { docker compose -p billok -f "$compose" "$@"; }', 'app_compose() { docker compose -p billok "${compose_args[@]}" "$@"; }')
    s = replace_once(s, 'pg_dump -U billok_prod -d billok_prod --format=custom --no-owner --no-acl > "$tmp"', '''pg_dump -U billok_prod -d billok_prod --format=custom --no-owner --no-acl --exclude-table-data='public."UpstreamCryptoOperation"' > "$tmp"''')
    s = replace_once(s, '    docker exec -i billok_pg_prod pg_restore --list < "$tmp" >/dev/null', '''    /usr/bin/python3 - "$tmp" <<'PYBACKUP'
import re, subprocess, sys
with open(sys.argv[1], 'rb') as f:
    toc=subprocess.run(['/usr/bin/docker','exec','-i','billok_pg_prod','pg_restore','--list'], stdin=f, capture_output=True,text=True,check=True,timeout=60).stdout
if any(re.search(r'\\bTABLE DATA\\s+.*\\bUpstreamCryptoOperation\\b', line) for line in toc.splitlines() if not line.lstrip().startswith(';')):
    raise SystemExit('BILLOK_BACKUP_TRANSIENT_DATA=FAIL')
print('BILLOK_BACKUP_TRANSIENT_DATA_EXCLUDED=PASS')
PYBACKUP''')
    return s


def patch_deployer(data, approved_sha, module_hash):
    require(digest(data) == DEPLOY_HASH, "unexpected installed deployer SHA256")
    require(re.fullmatch(r"[a-f0-9]{40}", approved_sha) and approved_sha != BASE_SHA, "invalid approved merge SHA")
    require(re.fullmatch(r"[a-f0-9]{64}", module_hash), "invalid migration module hash")
    s = data.decode()
    block = f'''
# TASK-BILLOK-013: exact approved transition; later incompatible changes
# continue to be rejected by the ordinary pinned-tree rules.
UPSTREAM_SHA = {approved_sha!r}
UPSTREAM_PREV_SHA = {BASE_SHA!r}
UPSTREAM_OLD_SCHEMA = {OLD_SCHEMA!r}
UPSTREAM_NEW_SCHEMA = {NEW_SCHEMA!r}
UPSTREAM_OLD_DOCKER = {OLD_DOCKER!r}
UPSTREAM_NEW_DOCKER = {NEW_DOCKER!r}
UPSTREAM_ADD_MIGRATIONS = {ADD_MIGRATIONS!r}
UPSTREAM_MODULE_HASH = {module_hash!r}


def upstream_transition_allowed(new, sha):
    if sha != UPSTREAM_SHA:
        return False
    for root in (APP, new):
        trusted_file(root / 'prisma/schema.prisma')
    require(digest(APP / 'prisma/schema.prisma') == UPSTREAM_OLD_SCHEMA, 'upstream previous schema mismatch')
    require(digest(new / 'prisma/schema.prisma') == UPSTREAM_NEW_SCHEMA, 'upstream new schema mismatch')
    require(tree_hashes(APP / 'docker', exclude_local=True) == UPSTREAM_OLD_DOCKER, 'upstream previous Docker tree mismatch')
    require(tree_hashes(new / 'docker', exclude_local=True) == UPSTREAM_NEW_DOCKER, 'upstream Docker tree mismatch')
    before = tree_hashes(APP / 'prisma/migrations')
    after = tree_hashes(new / 'prisma/migrations')
    require(isinstance(before, dict) and not set(before) & set(UPSTREAM_ADD_MIGRATIONS)
            and after == {{**before, **UPSTREAM_ADD_MIGRATIONS}}, 'upstream migration tree mismatch')
    require(tree_hashes(APP / 'prisma/after-push') == tree_hashes(new / 'prisma/after-push'), 'existing DB guards changed')
    return True


def apply_upstream(new, sha, old_sha, log):
    require(sha == UPSTREAM_SHA and old_sha == UPSTREAM_PREV_SHA, 'upstream release identity mismatch')
    require(digest(new / 'prisma/schema.prisma') == UPSTREAM_NEW_SCHEMA, 'upstream schema mismatch')
    module_path = BASE / 'upstream_release_migration.py'
    trusted_file(module_path)
    require(digest(module_path) == UPSTREAM_MODULE_HASH, 'upstream migration wrapper hash mismatch')
    import runpy
    wrapper = runpy.run_path(str(module_path))
    for name in UPSTREAM_ADD_MIGRATIONS:
        trusted_file(new / 'prisma/migrations' / name)
    program = wrapper['migration_program'](new / 'prisma/migrations')
    cp = subprocess.run([DOCKER, 'exec', '-i', 'billok_pg_prod', 'psql', '-X', '-q',
                         '-v', 'ON_ERROR_STOP=1', '-U', 'billok_prod', '-d', 'billok_prod'],
                        input=program, text=True, env=ENV, stdout=log.fd,
                        stderr=log.fd, timeout=220, check=False)
    log.fd.flush()
    require(cp.returncode == 0, 'upstream migration failed; see deployment log')
    log.say('BILLOK_UPSTREAM_MIGRATION=PASS sha=' + sha)


'''
    s = replace_once(s, 'def compare_and_prepare(new, sha):\n    schema_transition = False', block+'def compare_and_prepare(new, sha):\n    upstream_transition = upstream_transition_allowed(new, sha)\n    schema_transition = False')
    s = replace_once(s, "        if rel == 'prisma/schema.prisma' and email_change_schema_allowed(sha, before, after):", """        if rel == 'prisma/schema.prisma' and upstream_transition:
            schema_transition = 'upstream'
            continue
        if rel == 'prisma/schema.prisma' and email_change_schema_allowed(sha, before, after):""")
    s = replace_once(s, "        if rel == 'prisma/migrations' and schema_transition:", """        if upstream_transition and rel in ('docker', 'prisma/migrations'):
            # Both exact Docker trees and the additive migration delta
            # were validated before entering this loop.
            continue
        if rel == 'prisma/migrations' and schema_transition:""")
    s = replace_once(s, "        if sha == EMAIL_CHANGE_SHA:\n", """        if sha == UPSTREAM_SHA:
            require(schema_transition == 'upstream' and old_sha == UPSTREAM_PREV_SHA,
                    'approved upstream transition requires exact previous release')
        if sha == EMAIL_CHANGE_SHA:
""")
    s = replace_once(s, "            apply_email_change(APP, sha, old_sha, log)", """            if schema_transition == 'upstream':
                apply_upstream(APP, sha, old_sha, log)
            else:
                apply_email_change(APP, sha, old_sha, log)""")
    return s


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--approved-sha", required=True)
    parser.add_argument("--controller", type=Path, default=Path("/usr/local/sbin/billokctl"))
    parser.add_argument("--deployer", type=Path, default=Path("/var/lib/billok-deploy/billok-deploy.py"))
    parser.add_argument("--output", type=Path, required=True, help="new directory, never install in place")
    args = parser.parse_args()
    module = Path(__file__).with_name("upstream_release_migration.py").read_bytes()
    ctl = patch_controller(args.controller.read_bytes())
    deployer = patch_deployer(args.deployer.read_bytes(), args.approved_sha, digest(module))
    compile(deployer, "billok-deploy.py", "exec")
    args.output.mkdir(mode=0o700)
    for name, data in {"billokctl": ctl.encode(), "billok-deploy.py": deployer.encode(), "upstream_release_migration.py": module}.items():
        target = args.output / name
        target.write_bytes(data)
        target.chmod(0o600)
    subprocess.run(["bash", "-n", str(args.output / "billokctl")], check=True, timeout=10)
    print("CANDIDATE_PATCH=PASS (not installed)")
    print(json.dumps({p.name:digest(p.read_bytes()) for p in sorted(args.output.iterdir())}, sort_keys=True))


if __name__ == "__main__":
    main()
