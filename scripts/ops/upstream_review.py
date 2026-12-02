#!/usr/bin/env python3
"""Read-only ShareTab review collector. No checkout, patch, merge or deployment."""
import argparse
import base64
import hashlib
import datetime
import fcntl
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

UPSTREAM = "sw-carlos-cristobal/sharetab"
BILLOK = "kurt525/billok"
SHA = re.compile(r"[0-9a-f]{40}")
STATUSES = {"implemented", "excluded", "candidate", "analyze"}
MAX_BYTES = 16 * 1024 * 1024
MAX_COMMITS = 1000
PAGE = 100
MSK = datetime.timezone(datetime.timedelta(hours=3))
MAX_WEEKS = 520


class ReviewError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise ReviewError(message)


def sha(value):
    require(isinstance(value, str) and SHA.fullmatch(value), "Некорректный SHA")
    return value


def path_name(value):
    require(isinstance(value, str) and 0 < len(value) <= 4096
            and not value.startswith("/") and "\x00" not in value
            and all(part not in ("", ".", "..") for part in value.split("/")),
            "Некорректный путь в ответе GitHub")
    return value


def protected(path):
    return path.startswith((".github/", "prisma/", "docker/", "deploy/", "ops/")) or path in {
        "package.json", "package-lock.json", ".env.example", ".dockerignore", "Dockerfile",
    }


def api_get(endpoint):
    # Fixed host and repositories; all endpoints are built from validated SHA.
    require(endpoint.startswith(("repos/" + UPSTREAM + "/", "repos/" + BILLOK + "/")),
            "Запрещённый endpoint")
    try:
        result = subprocess.run(
            ["gh", "api", "--hostname", "github.com", "--method", "GET", endpoint],
            capture_output=True, timeout=40, check=False,
        )
        require(result.returncode == 0, "Ошибка запроса GitHub; предыдущий реестр сохранён")
        require(len(result.stdout) <= MAX_BYTES, "Ответ GitHub слишком велик")
        return json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        raise ReviewError("Не удалось получить или разобрать ответ GitHub") from exc


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ReviewError("GitHub вернул перенаправление; проверка остановлена")


def public_api_get(endpoint):
    # Anonymous public API; no GitHub credentials or write permissions on VPS.
    require(endpoint.startswith(("repos/" + UPSTREAM + "/", "repos/" + BILLOK + "/")),
            "Запрещённый endpoint")
    request = urllib.request.Request(
        "https://api.github.com/" + endpoint,
        headers={"Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28",
                 "User-Agent": "BillOK-upstream-review"},
        method="GET",
    )
    try:
        # No proxy inherited from an operator shell, no redirects.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        with opener.open(request, timeout=20) as response:
            raw = response.read(MAX_BYTES + 1)
        require(len(raw) <= MAX_BYTES, "Ответ GitHub слишком велик")
        return json.loads(raw)
    except urllib.error.HTTPError as exc:
        raise ReviewError("Публичный GitHub API: HTTP " + str(exc.code) + "; состояние сохранено") from exc
    except (OSError, ValueError) as exc:
        raise ReviewError("Публичный GitHub API недоступен или вернул неверные данные") from exc


def branch_sha(api, repo):
    return sha(api(f"repos/{repo}/branches/main")["commit"]["sha"])


def load_ledger(data):
    require(isinstance(data, dict) and data.get("schemaVersion") == 1
            and data.get("upstream") == UPSTREAM and data.get("billok") == BILLOK,
            "Неверная схема реестра")
    sha(data["commonBase"])
    sha(data["billokReviewedAt"])
    head = sha(data["reviewedThrough"])
    entries = data["entries"]
    require(isinstance(entries, list) and len(entries) <= MAX_COMMITS,
            "Некорректный список рассмотренных коммитов")
    reviewed = {}
    for entry in entries:
        key = sha(entry["sha"])
        require(key not in reviewed and entry["status"] in STATUSES
                and isinstance(entry["evidence"], str) and entry["evidence"].strip()
                and isinstance(entry["subject"], str) and entry["subject"].strip(),
                "Неполная или повторная запись реестра")
        require(isinstance(entry["files"], list), "Нет списка файлов рассмотренного коммита")
        for path in entry["files"]:
            path_name(path)
        # Adoption is separately recorded, never inferred from review status.
        adopted = entry.get("adoptedInBillok")
        if adopted is not None:
            require(isinstance(adopted, dict) and isinstance(adopted.get("pullRequest"), int)
                    and adopted["pullRequest"] > 0, "Неверная ссылка на принятый PR")
            sha(adopted["sha"])
        reviewed[key] = entry
    require((entries and entries[-1]["sha"] == head)
            or (not entries and head == data["commonBase"]), "Реестр не соответствует последней ревизии")
    return reviewed


def compare(api, base, head):
    sha(base)
    sha(head)
    if base == head:
        return []
    found = []
    total = None
    for page in range(1, MAX_COMMITS // PAGE + 2):
        data = api(f"repos/{UPSTREAM}/compare/{base}...{head}?per_page={PAGE}&page={page}")
        require(data.get("status") == "ahead" and data.get("behind_by") == 0
                and data.get("merge_base_commit", {}).get("sha") == base,
                "История upstream изменилась: требуется ручная проверка")
        count = data.get("total_commits")
        require(type(count) is int and 0 < count <= MAX_COMMITS
                and data.get("ahead_by") == count and (total is None or total == count),
                "Неполный или слишком большой диапазон upstream")
        total = count
        rows = data.get("commits")
        require(isinstance(rows, list) and 0 < len(rows) <= PAGE, "Неполная страница коммитов")
        for row in rows:
            found.append(sha(row["sha"]))
        if len(found) >= total:
            break
    require(total == len(found) == len(set(found)) and found[-1] == head,
            "Не удалось получить полный диапазон upstream")
    return found


def parse_timestamp(value):
    require(isinstance(value, str) and len(value) <= 40, "Некорректная дата коммита")
    try:
        date = datetime.datetime.fromisoformat(value)
        require(date.tzinfo is not None, "Дата без часового пояса")
        return date.astimezone(datetime.timezone.utc)
    except ValueError as exc:
        raise ReviewError("Некорректная дата коммита") from exc


def week_start(date):
    local = date.astimezone(MSK).date()
    return local - datetime.timedelta(days=(local.weekday() - 5) % 7)


def weekly_releases(prior, report, checked_at):
    """Calendar weeks, independent of check time or analysis status.

    Only store discovery metadata, never owner decisions or SMTP credentials.
    No successful empty report is fabricated for an unobserved week.
    """
    now_week = week_start(checked_at)
    closed = now_week - datetime.timedelta(days=7)
    rows = (prior or {}).get("weeklyReleases", [])
    require(isinstance(rows, list) and len(rows) <= MAX_WEEKS, "Повреждена история выпусков")
    weeks = {}
    seen = set()
    for row in rows:
        day = datetime.date.fromisoformat(row["releaseId"])
        require(day.weekday() == 5 and day.isoformat() == row["releaseId"]
                and day not in weeks and row["endDate"] == (day + datetime.timedelta(days=6)).isoformat()
                and isinstance(row["items"], list), "Некорректный выпуск")
        if row["checkedAt"] is not None:
            parse_timestamp(row["checkedAt"])
        for item in row["items"]:
            key = sha(item["sha"])
            require(key not in seen and week_start(parse_timestamp(item["committedAt"])) == day
                    and isinstance(item["upstreamSubject"], str)
                    and type(item["late"]) is bool, "Некорректная запись выпуска")
            parse_timestamp(item["discoveredAt"])
            seen.add(key)
        weeks[day] = {**row, "items": list(row["items"])}

    def release(day):
        if day not in weeks:
            require(len(weeks) < MAX_WEEKS, "Превышен лимит истории выпусков")
            weeks[day] = {"releaseId": day.isoformat(),
                          "endDate": (day + datetime.timedelta(days=6)).isoformat(),
                          "checkedAt": None, "items": []}
        return weeks[day]

    # Backfill records from still-pending rows if the pre-weekly collector
    # already observed them. Preserve historical rows after ledger updates.
    for item in report["pending"]:
        key = sha(item["sha"])
        if key in seen:
            continue
        day = week_start(parse_timestamp(item["committedAt"]))
        target = release(day)
        target["items"].append({"sha": key, "upstreamPr": item["upstreamPr"],
                                "upstreamSubject": item["upstreamSubject"],
                                "committedAt": item["committedAt"],
                                "discoveredAt": checked_at.isoformat(),
                                "late": day < closed})
        seen.add(key)
    release(closed)["checkedAt"] = checked_at.isoformat()
    return [weeks[day] for day in sorted(weeks, reverse=True)]


def commit_details(api, commit_sha, include_patch=False):
    key = sha(commit_sha)
    files = []
    original = None
    committed = None
    for page in range(1, 31):
        data = api(f"repos/{UPSTREAM}/commits/{key}?per_page={PAGE}&page={page}")
        require(data.get("sha") == key, "GitHub вернул другую ревизию")
        if original is None:
            message = data["commit"]["message"]
            require(isinstance(message, str), "Некорректное сообщение коммита")
            original = (message.splitlines() or [""])[0][:1000]
            committed = parse_timestamp(data["commit"]["committer"]["date"]).isoformat()
        rows = data.get("files")
        require(isinstance(rows, list) and len(rows) <= PAGE, "Не получен список файлов коммита")
        for row in rows:
            item = {"path": path_name(row["filename"]), "status": row["status"]}
            if "previous_filename" in row:
                item["previousPath"] = path_name(row["previous_filename"])
            if include_patch:
                # A missing patch can mean binary data or an API truncation.
                # Never interpret missing patch as proof of no code change.
                item["patch"] = row.get("patch")
            files.append(item)
        if len(rows) < PAGE:
            break
    else:
        raise ReviewError("Список файлов может быть обрезан GitHub")
    require(original is not None and len({f["path"] for f in files}) == len(files),
            "Неполные или повторяющиеся файлы коммита")
    numbers = re.findall(r"\(#(\d+)\)", original)
    return {
        "sha": key, "upstreamPr": int(numbers[-1]) if numbers else None,
        "upstreamSubject": original, "committedAt": committed, "files": files,
    }


def tree(api, repo, commit):
    data = api(f"repos/{repo}/git/trees/{sha(commit)}?recursive=1")
    require(data.get("truncated") is False and isinstance(data.get("tree"), list),
            "Дерево файлов GitHub обрезано")
    result = {}
    for entry in data["tree"]:
        if entry["type"] not in ("blob", "commit"):
            continue
        p = path_name(entry["path"])
        require(p not in result, "Повторяющийся путь в дереве GitHub")
        result[p] = (sha(entry["sha"]), entry["mode"])
    return result


def read_state(data):
    if data is None:
        return None, {}
    require(isinstance(data, dict) and data.get("schemaVersion") == 1
            and data.get("upstream") == UPSTREAM and data.get("billok") == BILLOK,
            "Повреждённое состояние проверки")
    previous = sha(data["upstreamHead"])
    rows = data["observed"]
    require(isinstance(rows, list) and len(rows) <= MAX_COMMITS, "Повреждённый список наблюдений")
    seen = {}
    for row in rows:
        key = sha(row["sha"])
        require(key not in seen and isinstance(row["files"], list)
                and isinstance(row["upstreamSubject"], str), "Повреждённая запись наблюдения")
        for f in row["files"]:
            path_name(f["path"])
            if "previousPath" in f:
                path_name(f["previousPath"])
        seen[key] = row
    return previous, seen


def collect(api, ledger, prior=None):
    reviewed = load_ledger(ledger)
    previous, seen = read_state(prior)
    head = branch_sha(api, UPSTREAM)
    billok_head = branch_sha(api, BILLOK)
    history = compare(api, ledger["commonBase"], ledger["reviewedThrough"])
    require(set(history) == set(reviewed), "Реестр не охватывает все рассмотренные SHA")
    keys = compare(api, ledger["reviewedThrough"], head)
    require(not (set(keys) & set(reviewed)), "История review и upstream пересекаются")
    valid = set(keys) | set(reviewed) | {ledger["commonBase"], ledger["reviewedThrough"]}
    require(previous is None or previous in valid, "Ранее наблюдавшаяся ревизия исчезла из истории upstream")
    require(set(seen) <= valid, "Ранее наблюдавшийся коммит исчез из истории upstream")
    new_keys = [key for key in keys if key not in seen]
    current = {key: seen[key] for key in keys if key in seen}
    for key in keys:
        if key not in current or "committedAt" not in current[key]:
            current[key] = commit_details(api, key)
    pending = []
    if keys:
        original = tree(api, UPSTREAM, ledger["commonBase"])
        local = tree(api, BILLOK, billok_head)
        for key in keys:
            row = current[key]
            names = {path_name(f["path"]) for f in row["files"]}
            names.update(path_name(f["previousPath"]) for f in row["files"] if "previousPath" in f)
            pending.append({
                **row, "status": "analyze",
                "reason": "Не рассмотрено: требуется проверка актуального кода, тестов и прошлых задач BillOK",
                "overlapWithBillok": sorted(p for p in names if original.get(p) != local.get(p)),
                "protectedFiles": sorted(p for p in names if protected(p)),
            })
    # Recheck both immutable branch heads before any state is committed.
    require(branch_sha(api, UPSTREAM) == head and branch_sha(api, BILLOK) == billok_head,
            "Ветка изменилась во время проверки: повторить проверку")
    state = {
        "schemaVersion": 1, "upstream": UPSTREAM, "billok": BILLOK,
        "upstreamHead": head, "observed": [current[k] for k in keys],
    }
    report = {
        "result": "PASS", "upstreamHead": head, "billokHead": billok_head,
        "reviewedThrough": ledger["reviewedThrough"], "reviewedCount": len(reviewed),
        "newCount": len(new_keys), "newShas": new_keys, "pendingCount": len(keys),
        "pending": pending,
        "message": "Нет новых коммитов" if not new_keys else "Обнаружены новые коммиты для ручного анализа",
    }
    return state, report


# Implementation exchange v1 is independent of discovery v1. Only explicit
# machine-readable declarations are interpreted. No arbitrary text, URL, path
# or command from GitHub can become a request or an implementation decision.
ISSUE_LINK_MARKER = "<!-- billok-upstream-links-v1"
PR_LINK_MARKER = "<!-- billok-upstream-implementation-v1 -->"
IMPLEMENTATION_MANIFEST = "src/server/lib/billok-upstream-implementation.json"
IMPLEMENTATION_CI_JOBS = (
    "Code quality and types", "Unit tests (Vitest)", "Mobile Chromium (320–720 px)",
    "BillOK mobile PWA tests", "Coverage regression (%)",
)
HASH = re.compile(r"[0-9a-f]{64}")
TASK = re.compile(r"TASK-BILLOK-[0-9]{3,}")
COMPONENT = re.compile(r"[a-z0-9][a-z0-9._:/@-]*")


def canonical_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def strict_json(raw):
    def pairs(items):
        result = {}
        for key, value in items:
            require(key not in result, "Повтор ключа декларации")
            result[key] = value
        return result
    require(len(raw) <= MAX_BYTES, "Декларация слишком велика")
    return json.loads(raw, object_pairs_hook=pairs, parse_constant=lambda _: require(False, "Неверное число"))


def exact_keys(obj, keys):
    require(isinstance(obj, dict) and set(obj) == set(keys.split()), "Неверные поля декларации")


def positive(value):
    require(type(value) is int and 0 < value <= 2147483647, "Неверный номер Issue/PR")
    return value


def task_id(value):
    require(isinstance(value, str) and len(value) <= 40 and TASK.fullmatch(value), "Неверная задача")
    return value


def task_title(title, task):
    require(isinstance(title, str) and re.match(re.escape(task) + r"(?=[:\s—-]|$)", title),
            "Задача не совпадает с заголовком")


def digest(value):
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def sha_set(values):
    require(isinstance(values, list) and 1 <= len(values) <= MAX_COMMITS, "Неверный набор SHA")
    for value in values:
        sha(value)
    require(values == sorted(set(values)), "Набор SHA неканонический")
    return values


def declaration(value):
    exact_keys(value, "schemaVersion documentType repository taskId issueNumber releaseId cardId upstreamShas selectedShas mode units")
    require(type(value["schemaVersion"]) is int and value["schemaVersion"] == 1
            and value["documentType"] == "billok-upstream-link" and value["repository"] == BILLOK,
            "Неверный тип декларации")
    task_id(value["taskId"])
    positive(value["issueNumber"])
    release = value["releaseId"]
    require(isinstance(release, str), "Неверный выпуск")
    if release != "initial":
        day = datetime.date.fromisoformat(release)
        require(day.isoformat() == release and day.weekday() == 5, "Неверный выпуск")
    shas = sha_set(value["upstreamShas"])
    selected = sha_set(value["selectedShas"])
    require(value["cardId"] == hashlib.sha256((release + ":" + ",".join(shas)).encode()).hexdigest()
            and value["mode"] in ("full", "partial"), "Неверная карточка")
    units = value["units"]
    require(isinstance(units, list) and 1 <= len(units) <= 100, "Неверный список компонентов")
    ids, used = [], set()
    for unit in units:
        exact_keys(unit, "unitId definitionHash componentKey upstreamShas")
        key = unit["componentKey"]
        sources = sha_set(unit["upstreamShas"])
        require(isinstance(key, str) and len(key) <= 120 and COMPONENT.fullmatch(key)
                and isinstance(unit["definitionHash"], str) and HASH.fullmatch(unit["definitionHash"]),
                "Неверный компонент")
        # Same compact JSON array as the TypeScript V2 unitId contract.
        require(unit["unitId"] == digest(["billok-upstream-unit-v2", sources, key]), "Неверный unitId")
        ids.append(unit["unitId"])
        used.update(sources)
    require(ids == sorted(set(ids)) and selected == sorted(used) and used <= set(shas),
            "Неверный объём декларации")
    return value


def marker_payload(body):
    require(body is None or isinstance(body, str), "Неверное тело Issue")
    body = body or ""
    if ISSUE_LINK_MARKER not in body:
        return None
    require(body.count(ISSUE_LINK_MARKER) == 1, "Неоднозначная декларация Issue")
    match = re.search(r"(?m)^<!-- billok-upstream-links-v1\r?\n([\s\S]*?)\r?\n-->[ \t]*$", body)
    require(match is not None, "Неверный блок декларации Issue")
    value = strict_json(match.group(1).encode("utf-8"))
    require(isinstance(value, list) and 1 <= len(value) <= MAX_COMMITS, "Неверный список деклараций")
    return [declaration(row) for row in value]


def pages(api, endpoint, field=None, limit=MAX_COMMITS):
    # Exhaustive bounded pagination, including an empty page after an exact
    # multiple of PAGE. A truncated page or inconsistent total is not success.
    rows, seen, total = [], set(), None
    for page in range(1, limit // PAGE + 2):
        data = api(endpoint + ("&" if "?" in endpoint else "?") + f"per_page={PAGE}&page={page}")
        if field:
            require(isinstance(data, dict) and type(data.get("total_count")) is int
                    and 0 <= data["total_count"] <= limit
                    and (total is None or total == data["total_count"]), "Неполная пагинация GitHub")
            total = data["total_count"]
            data = data.get(field)
        require(isinstance(data, list) and len(data) <= PAGE, "Неверная страница GitHub")
        for row in data:
            require(isinstance(row, dict) and type(row.get("id")) is int and row["id"] > 0
                    and row["id"] not in seen, "Повтор объекта GitHub")
            seen.add(row["id"])
            rows.append(row)
        require(len(rows) <= limit, "Превышен лимит пагинации")
        if len(data) < PAGE:
            require(total is None or len(rows) == total, "Неполная выборка GitHub")
            return rows
    raise ReviewError("Не получены все страницы GitHub")


def read_pr_manifest(api, commit, number, task):
    path = IMPLEMENTATION_MANIFEST
    row = api(f"repos/{BILLOK}/contents/{path}?ref={sha(commit)}")
    require(isinstance(row, dict) and row.get("type") == "file" and row.get("path") == path
            and row.get("encoding") == "base64" and type(row.get("size")) is int
            and 0 < row["size"] <= 1024 * 1024, "Неверный файл декларации PR")
    encoded = row.get("content")
    require(isinstance(encoded, str) and len(encoded) <= 2 * 1024 * 1024, "Неверное содержимое PR")
    raw = base64.b64decode(encoded.replace("\n", ""), validate=True)
    require(len(raw) == row["size"] and hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()
            == sha(row.get("sha")), "Неверный Git blob декларации")
    value = strict_json(raw)
    exact_keys(value, "schemaVersion documentType repository taskId pullRequest declarations")
    require(type(value["schemaVersion"]) is int and value["schemaVersion"] == 1
            and value["documentType"] == "billok-upstream-pr-implementation" and value["repository"] == BILLOK
            and value["taskId"] == task and positive(value["pullRequest"]) == number,
            "Декларация PR не совпадает с задачей")
    rows = value["declarations"]
    require(isinstance(rows, list) and 1 <= len(rows) <= MAX_COMMITS, "Неверный список деклараций PR")
    result = {}
    for d in rows:
        d = declaration(d)
        key = digest(d)
        require(d["taskId"] == task and key not in result, "Неоднозначная декларация PR")
        result[key] = d
    return result


def confirmed_main_ci(api, merged):
    # Never use PR-head checks or a successful job from another SHA.
    rows = pages(api, f"repos/{BILLOK}/actions/workflows/billok-ci.yml/runs?branch=main&head_sha={sha(merged)}&status=completed",
                 "workflow_runs")
    for run in sorted(rows, key=lambda x: x["id"], reverse=True):
        require(run.get("head_sha") == merged and run.get("head_branch") == "main"
                and run.get("path") == ".github/workflows/billok-ci.yml"
                and run.get("repository", {}).get("full_name") == BILLOK
                and run.get("head_repository", {}).get("full_name") == BILLOK
                and run.get("status") == "completed" and run.get("event") in ("push", "workflow_dispatch"),
                "Несовпадение CI и main")
        if run.get("conclusion") != "success":
            continue
        run_id = run["id"]
        jobs = pages(api, f"repos/{BILLOK}/actions/runs/{run_id}/jobs?filter=latest", "jobs")
        require(len(jobs) == len(IMPLEMENTATION_CI_JOBS) and {j.get("name") for j in jobs} == set(IMPLEMENTATION_CI_JOBS)
                and all(j.get("head_sha") == merged and j.get("run_id") == run_id
                        and j.get("status") == "completed" and j.get("conclusion") == "success" for j in jobs),
                "CI не подтверждён пятью заданиями на одном SHA")
        # Check the run again to exclude a rerun starting mid-collection.
        current = api(f"repos/{BILLOK}/actions/runs/{run_id}")
        require(all(current.get(k) == run.get(k) for k in
                    ("id", "head_sha", "head_branch", "status", "conclusion", "run_attempt", "updated_at")),
                "CI изменился во время проверки")
        return {"runId": str(run_id), "headSha": merged,
                "jobs": [{"name": name, "conclusion": "success"} for name in IMPLEMENTATION_CI_JOBS]}
    return None


def collect_implementation(api, main, checked_at):
    sha(main)
    # Bound additional GitHub requests independently of discovery. A timeout,
    # exhausted budget or rate limit leaves the last implementation snapshot.
    original_api = api
    started, calls = time.monotonic(), 0

    def bounded_api(endpoint):
        nonlocal calls
        calls += 1
        require(calls <= 100 and time.monotonic() - started <= 90, "Лимит проверки связей")
        return original_api(endpoint)

    api = bounded_api
    prefix = f"repos/{BILLOK}"
    observations, issues = {}, {}
    for issue in pages(api, prefix + "/issues?state=all&sort=created&direction=asc"):
        if "pull_request" in issue:
            continue
        rows = marker_payload(issue.get("body"))
        if rows is None:
            continue
        number = positive(issue.get("number"))
        require(number not in issues and issue.get("repository_url") == "https://api.github.com/" + prefix
                and issue.get("state") in ("open", "closed"), "Неверный Issue BillOK")
        issues[number] = issue
        for d in rows:
            task_title(issue.get("title"), d["taskId"])
            key = digest(d)
            require(d["issueNumber"] == number and key not in observations
                    and len(observations) < MAX_COMMITS, "Неоднозначная связь Issue")
            observations[key] = {"declaration": d, "issueStatus": "issue_" + issue["state"], "pullRequests": []}
    # Explicitly opted-in PRs only; never infer links from an arbitrary title
    # or Closes text. Each immutable manifest must match an Issue declaration.
    seen_prs, total = set(), 0
    for listed in (pages(api, prefix + "/pulls?state=all&sort=created&direction=asc") if observations else []):
        body = listed.get("body") or ""
        require(isinstance(body, str), "Неверное тело PR")
        if PR_LINK_MARKER not in body:
            continue
        require(body.count(PR_LINK_MARKER) == 1 and PR_LINK_MARKER in body.splitlines(), "Неоднозначный маркер PR")
        number = positive(listed.get("number"))
        require(number not in seen_prs, "Повтор PR")
        seen_prs.add(number)
        pr = api(prefix + f"/pulls/{number}")
        require(pr.get("number") == number and pr.get("id") == listed["id"]
                and pr.get("body") == listed.get("body") and pr.get("updated_at") == listed.get("updated_at")
                and pr.get("state") == listed.get("state") and pr.get("state") in ("open", "closed")
                and type(pr.get("merged")) is bool and type(pr.get("draft")) is bool,
                "PR изменился во время проверки")
        head, base = pr["head"], pr["base"]
        require(head.get("repo", {}).get("full_name") == BILLOK and base.get("repo", {}).get("full_name") == BILLOK
                and base.get("ref") == "main" and head.get("sha") == listed["head"]["sha"]
                and base.get("sha") == listed["base"]["sha"], "Чужой репозиторий или ветка PR")
        head_sha, base_sha = sha(head["sha"]), sha(base["sha"])
        title = pr.get("title")
        match = TASK.match(title) if isinstance(title, str) else None
        require(match is not None, "Нет задачи в заголовке PR")
        task = task_id(match.group())
        task_title(title, task)
        declared = read_pr_manifest(api, head_sha, number, task)
        require(set(declared) <= set(observations), "PR не подтверждён декларацией Issue")
        merged = None
        ci = None
        if pr["merged"]:
            require(pr["state"] == "closed", "Неверное состояние merge")
            merged = sha(pr.get("merge_commit_sha"))
            if merged != main:
                compare_main = api(prefix + f"/compare/{merged}...{main}?per_page=1&page=1")
                require(compare_main.get("status") == "ahead" and compare_main.get("behind_by") == 0
                        and compare_main.get("merge_base_commit", {}).get("sha") == merged,
                        "Merge SHA не подтверждён в main")
            require(read_pr_manifest(api, merged, number, task) == declared,
                    "Декларация изменена при merge")
            ci = confirmed_main_ci(api, merged)
            status = "pr_merged"
        else:
            status = "pr_closed" if pr["state"] == "closed" else ("pr_draft" if pr["draft"] else "pr_open")
        for key in sorted(declared):
            total += 1
            require(total <= MAX_COMMITS, "Слишком много связей PR")
            observations[key]["pullRequests"].append({
                "number": number, "repository": BILLOK, "baseRef": "main",
                "headSha": head_sha, "baseSha": base_sha, "status": status, "mergedSha": merged,
                "declarationHash": key, "mainCi": ci,
            })
        after = api(prefix + f"/pulls/{number}")
        require(all(after.get(k) == pr.get(k) for k in
                    ("id", "head", "base", "state", "merged", "draft", "merge_commit_sha", "body", "updated_at")),
                "PR изменился во время проверки")
    for number, issue in issues.items():
        current = api(prefix + f"/issues/{number}")
        require(all(current.get(k) == issue.get(k) for k in
                    ("id", "number", "repository_url", "title", "body", "state", "updated_at")),
                "Issue изменился во время проверки")
    require(branch_sha(api, BILLOK) == main, "main изменился во время проверки связей")
    for row in observations.values():
        row["pullRequests"].sort(key=lambda pr: pr["number"])
    return {"schemaVersion": 1, "documentType": "billok-upstream-implementation",
            "repository": BILLOK, "checkedAt": checked_at.isoformat(), "billokSha": main,
            "observations": [observations[key] for key in sorted(observations)]}


def publish_implementation_snapshot(api, main, snapshot_dir):
    st = snapshot_dir.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid()
            and st.st_mode & 0o027 == 0, "Недоверенный каталог обмена")
    checked_at = datetime.datetime.now(datetime.timezone.utc)
    snapshot = collect_implementation(api, main, checked_at)
    atomic_json(snapshot_dir / "implementation.json", snapshot, mode=0o640, canonical=True)


def read_json(path):
    with path.open("rb") as stream:
        raw = stream.read(MAX_BYTES + 1)
    require(len(raw) <= MAX_BYTES, "Файл реестра или состояния слишком велик")
    return json.loads(raw)


def atomic_json(path, data, mode=0o600, canonical=False):
    raw = (canonical_json(data) if canonical else json.dumps(data, ensure_ascii=True, indent=2)) + "\n"
    require(len(raw.encode("utf-8")) <= MAX_BYTES, "Новое состояние слишком велико")
    fd, name = tempfile.mkstemp(prefix=".upstream-review-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def publish_snapshot(state, snapshot_dir):
    """Only discovery metadata crosses the trust boundary, never instructions."""
    st = snapshot_dir.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid()
            and st.st_mode & 0o027 == 0, "Недоверенный каталог обмена")
    report = state["latestReport"]
    snapshot = {
        "schemaVersion": 1, "documentType": "billok-upstream-discovery",
        "checkedAt": state["lastSuccessfulCheck"],
        "upstreamSha": report["upstreamHead"], "billokSha": report["billokHead"],
        "weeks": state["weeklyReleases"],
    }
    # The caller configures a dedicated exchange directory and read-only
    # consumer access separately. No app, DB or SMTP credentials here.
    atomic_json(snapshot_dir / "snapshot.json", snapshot, mode=0o640)


def run(ledger_path, state_dir, api=api_get, snapshot_dir=None):
    ledger = read_json(ledger_path)
    load_ledger(ledger)
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = state_dir.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid()
            and st.st_mode & 0o077 == 0, "Каталог состояния должен принадлежать оператору и иметь права 0700")
    lock_path = state_dir / "review.lock"
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "r+") as lock:
        st = os.fstat(lock.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid()
                and st.st_mode & 0o077 == 0, "Недоверенный файл блокировки")
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ReviewError("Проверка уже выполняется") from exc
        state_path = state_dir / "state.json"
        if state_path.exists() or state_path.is_symlink():
            st = state_path.lstat()
            require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid()
                    and st.st_mode & 0o077 == 0, "Недоверенный файл состояния")
            prior = read_json(state_path)
        else:
            prior = None
        state, report = collect(api, ledger, prior)
        # One atomic file preserves both cursor and observed metadata. Failed
        # requests, incomplete pages, concurrent heads leave it untouched.
        checked_at = datetime.datetime.now(datetime.timezone.utc)
        state["weeklyReleases"] = weekly_releases(prior, report, checked_at)
        state["lastSuccessfulCheck"] = checked_at.isoformat()
        state["latestReport"] = report
        atomic_json(state_path, state)
        if snapshot_dir is not None:
            require(snapshot_dir.resolve() != state_dir.resolve(), "Каталоги состояния и обмена должны различаться")
            publish_snapshot(state, snapshot_dir)
            # Independent result: implementation API failure cannot suppress
            # discovery or overwrite the last successful implementation file.
            try:
                publish_implementation_snapshot(api, report["billokHead"], snapshot_dir)
            except (ReviewError, KeyError, IndexError, AttributeError, TypeError, ValueError, OSError, RecursionError):
                print("BILLOK_UPSTREAM_IMPLEMENTATION=FAIL: предыдущий снимок сохранён", file=sys.stderr)
        return report


def main():
    parser = argparse.ArgumentParser(description="Проверка ShareTab без изменения GitHub и production")
    parser.add_argument("--ledger", type=Path, default=Path(__file__).resolve().parents[2] / "docs/upstream-review.json")
    parser.add_argument("--state-dir", type=Path)
    parser.add_argument("--snapshot-dir", type=Path, help="Отдельный подготовленный каталог обмена")
    parser.add_argument("--public", action="store_true", help="Публичный HTTPS API без авторизации")
    parser.add_argument("--diff", metavar="SHA", help="Получить JSON diff одного коммита только для анализа")
    args = parser.parse_args()
    try:
        api = public_api_get if args.public else api_get
        if args.diff:
            require(args.state_dir is None and args.snapshot_dir is None, "--diff не изменяет состояние; --state-dir не нужен")
            report = commit_details(api, args.diff, include_patch=True)
        else:
            require(args.state_dir is not None, "Укажите отдельный каталог состояния --state-dir")
            report = run(args.ledger, args.state_dir, api, args.snapshot_dir)
        print(json.dumps(report, ensure_ascii=False, indent=2))
    except (ReviewError, KeyError, IndexError, AttributeError, TypeError, ValueError, OSError) as exc:
        # Never log the body of untrusted API responses or authentication data.
        message = str(exc) if isinstance(exc, ReviewError) else "Ошибка данных или состояния проверки"
        print("BILLOK_UPSTREAM_REVIEW=FAIL: " + message, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
