#!/usr/bin/env python3
"""Offline tests of the read-only collector (never executes upstream code)."""
import copy
import datetime
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("upstream_review", Path(__file__).with_name("upstream_review.py"))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)

B, R, N, L = "1" * 40, "2" * 40, "3" * 40, "4" * 40
A, C = "5" * 40, "6" * 40


def ledger():
    return {
        "schemaVersion": 1, "upstream": r.UPSTREAM, "billok": r.BILLOK,
        "commonBase": B, "reviewedThrough": R, "billokReviewedAt": L,
        "entries": [{"sha": R, "status": "excluded", "subject": "Пароль",
                     "evidence": "Passkey-only", "files": ["src/auth.ts"], "adoptedInBillok": None}],
    }


def comparison(base, keys):
    return {"status": "ahead", "behind_by": 0, "ahead_by": len(keys),
            "total_commits": len(keys), "merge_base_commit": {"sha": base},
            "commits": [{"sha": k} for k in keys]}


def detail(key):
    return {"sha": key, "commit": {"message": "fix: data (#123)", "committer": {"date": "2026-11-27T21:00:00Z"}},
            "files": [{"filename": "src/auth.ts", "status": "modified", "patch": "+not executable"},
                      {"filename": "prisma/schema.prisma", "status": "modified"},
                      {"filename": "src/new.ts", "previous_filename": "src/old.ts", "status": "renamed"}]}


def tree(file_sha):
    return {"truncated": False, "tree": [{"path": "src/auth.ts", "type": "blob", "mode": "100644", "sha": file_sha}]}


class Api:
    def __init__(self, head=N):
        self.head = head
        self.calls = []
        self.failure = None

    def __call__(self, endpoint):
        self.calls.append(endpoint)
        if self.failure and self.failure in endpoint:
            raise r.ReviewError("network")
        u, b = "repos/" + r.UPSTREAM, "repos/" + r.BILLOK
        if endpoint == u + "/branches/main":
            return {"commit": {"sha": self.head}}
        if endpoint == b + "/branches/main":
            return {"commit": {"sha": L}}
        if endpoint.startswith(b + "/issues?state=all"):
            return []
        if endpoint.startswith(u + "/compare/" + B + "..." + R):
            return comparison(B, [R])
        if endpoint.startswith(u + "/compare/" + R + "..." + N):
            return comparison(R, [N])
        if endpoint.startswith(u + "/commits/" + N):
            return detail(N)
        if endpoint.startswith(u + "/git/trees/" + B):
            return tree(A)
        if endpoint.startswith(b + "/git/trees/" + L):
            return tree(C)
        raise AssertionError(endpoint)


class ReviewTests(unittest.TestCase):
    def test_initial_no_updates(self):
        state, report = r.collect(Api(R), ledger())
        self.assertEqual(report["newCount"], 0)
        self.assertEqual(report["pendingCount"], 0)
        self.assertEqual(state["upstreamHead"], R)

    def test_first_discovery_and_repeat_without_duplicate(self):
        api = Api()
        state, report = r.collect(api, ledger())
        self.assertEqual(report["newShas"], [N])
        self.assertEqual(report["pending"][0]["status"], "analyze")
        self.assertEqual(report["pending"][0]["overlapWithBillok"], ["src/auth.ts"])
        self.assertEqual(report["pending"][0]["protectedFiles"], ["prisma/schema.prisma"])
        self.assertEqual(report["pending"][0]["upstreamPr"], 123)
        again = Api()
        state2, report2 = r.collect(again, ledger(), state)
        self.assertEqual(state, state2)
        self.assertEqual(report2["newCount"], 0)
        self.assertEqual(report2["pendingCount"], 1)
        self.assertFalse(any("/commits/" in c for c in again.calls))

    def test_network_failure_preserves_state_bytes(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            lp = root / "ledger.json"
            lp.write_text(json.dumps(ledger()))
            state_dir = root / "state"
            r.run(lp, state_dir, Api(R))
            f = state_dir / "state.json"
            before = f.read_bytes()
            api = Api()
            api.failure = "/commits/"
            with self.assertRaises(r.ReviewError):
                r.run(lp, state_dir, api)
            self.assertEqual(f.read_bytes(), before)

    def test_history_rewrite_not_empty_report(self):
        api = Api()
        state, _ = r.collect(api, ledger())
        with self.assertRaises(r.ReviewError):
            r.collect(Api(R), ledger(), state)

    def test_ledger_missing_revision(self):
        bad = ledger()
        bad["entries"].insert(0, {**bad["entries"][0], "sha": A})
        with self.assertRaises(r.ReviewError):
            r.collect(Api(R), bad)

    def test_duplicate_ledger_rejected(self):
        bad = ledger()
        bad["entries"].append(copy.deepcopy(bad["entries"][0]))
        with self.assertRaises(r.ReviewError):
            r.load_ledger(bad)

    def test_moved_branch_rejected(self):
        api = Api()
        calls = 0
        def moved(endpoint):
            nonlocal calls
            if endpoint.endswith(r.UPSTREAM + "/branches/main"):
                calls += 1
                if calls > 1:
                    return {"commit": {"sha": A}}
            return api(endpoint)
        with self.assertRaises(r.ReviewError):
            r.collect(moved, ledger())

    def test_compare_pagination_and_duplicate(self):
        keys = [f"{i:040x}" for i in range(1000, 1101)]
        def paged(endpoint):
            data = comparison(R, keys)
            data["commits"] = data["commits"][:100] if endpoint.endswith("page=1") else data["commits"][100:]
            return data
        self.assertEqual(r.compare(paged, R, keys[-1]), keys)
        with self.assertRaises(r.ReviewError):
            r.compare(lambda _: comparison(R, [N, N]), R, N)

    def test_compare_rejects_diverged(self):
        with self.assertRaises(r.ReviewError):
            r.compare(lambda _: {**comparison(R, [N]), "behind_by": 1}, R, N)

    def test_patch_is_data_and_missing_patch_explicit(self):
        row = r.commit_details(Api(), N, include_patch=True)
        self.assertEqual(row["files"][0]["patch"], "+not executable")
        self.assertIsNone(row["files"][1]["patch"])
        self.assertEqual(row["files"][2]["previousPath"], "src/old.ts")
        self.assertNotIn("patch", r.commit_details(Api(), N)["files"][0])

    def test_truncated_tree_rejected(self):
        with self.assertRaises(r.ReviewError):
            r.tree(lambda _: {"truncated": True, "tree": []}, r.UPSTREAM, B)

    def test_unknown_sha_cannot_be_argument(self):
        with self.assertRaises(r.ReviewError):
            r.commit_details(Api(), "--method POST")

    def test_api_is_get_only_and_errors_do_not_echo_secret(self):
        with patch.object(r.subprocess, "run") as call:
            call.return_value.returncode = 1
            call.return_value.stderr = b"SECRET"
            with self.assertRaises(r.ReviewError) as err:
                r.api_get("repos/" + r.UPSTREAM + "/branches/main")
            self.assertNotIn("SECRET", str(err.exception))
            self.assertEqual(call.call_args.args[0][:6], ["gh", "api", "--hostname", "github.com", "--method", "GET"])
            with self.assertRaises(r.ReviewError):
                r.api_get("user")

    def test_public_api_fixed_get_without_authentication(self):
        with patch.object(r.urllib.request, "build_opener") as build:
            stream = build.return_value.open.return_value.__enter__.return_value
            stream.read.return_value = b'{"ok":true}'
            self.assertEqual(r.public_api_get("repos/" + r.UPSTREAM + "/branches/main"), {"ok": True})
            request = build.return_value.open.call_args.args[0]
            self.assertEqual(request.get_method(), "GET")
            self.assertEqual(request.full_url, "https://api.github.com/repos/" + r.UPSTREAM + "/branches/main")
            self.assertNotIn("Authorization", request.headers)
            self.assertEqual(build.return_value.open.call_args.kwargs["timeout"], 20)
        with self.assertRaises(r.ReviewError):
            r.public_api_get("user")
        with self.assertRaises(r.ReviewError):
            r.NoRedirect().redirect_request()

    def test_successful_report_persisted(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            lp = root / "ledger.json"
            lp.write_text(json.dumps(ledger()))
            state_dir = root / "state"
            report = r.run(lp, state_dir, Api())
            state = json.loads((state_dir / "state.json").read_text())
            self.assertEqual(state["latestReport"], report)
            self.assertEqual(state["upstreamHead"], N)
            self.assertIn("lastSuccessfulCheck", state)
            self.assertEqual((state_dir / "state.json").stat().st_mode & 0o777, 0o600)

    def test_week_boundaries_and_repeat(self):
        now = datetime.datetime.fromisoformat("2026-12-05T05:00:00+00:00")
        self.assertEqual(r.week_start(r.parse_timestamp("2026-12-04T20:59:59Z")).isoformat(), "2026-11-28")
        self.assertEqual(r.week_start(r.parse_timestamp("2026-12-04T21:00:00Z")).isoformat(), "2026-12-05")
        _, report = r.collect(Api(), ledger())
        weeks = r.weekly_releases(None, report, now)
        self.assertEqual(weeks[0]["releaseId"], "2026-11-28")
        self.assertEqual(weeks[0]["endDate"], "2026-12-04")
        self.assertEqual(len(weeks[0]["items"]), 1)
        self.assertFalse(weeks[0]["items"][0]["late"])
        self.assertEqual(r.weekly_releases({"weeklyReleases": weeks}, report, now), weeks)

    def test_empty_week_and_preserve_earlier_items(self):
        now = r.parse_timestamp("2026-12-12T05:00:00Z")
        _, report = r.collect(Api(), ledger())
        weeks = r.weekly_releases(None, report, now)
        self.assertEqual(weeks[0]["releaseId"], "2026-12-05")
        self.assertEqual(weeks[0]["items"], [])
        self.assertTrue(weeks[1]["items"][0]["late"])
        self.assertIsNone(weeks[1]["checkedAt"])
        result = r.weekly_releases({"weeklyReleases": weeks}, {"pending": []}, now)
        self.assertEqual(result, weeks)

    def test_current_saturday_not_in_previous_week(self):
        now = r.parse_timestamp("2026-12-05T05:00:00Z")
        _, report = r.collect(Api(), ledger())
        report["pending"][0]["committedAt"] = "2026-12-05T00:00:00Z"
        weeks = r.weekly_releases(None, report, now)
        self.assertEqual(weeks[0]["releaseId"], "2026-12-05")
        self.assertIsNone(weeks[0]["checkedAt"])
        self.assertEqual(weeks[1]["items"], [])

    def test_snapshot_publication_has_only_discovery_metadata(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            lp = root / "ledger.json"
            lp.write_text(json.dumps(ledger()))
            exchange = root / "exchange"
            exchange.mkdir(mode=0o750)
            state_dir = root / "state"
            r.run(lp, state_dir, Api(), exchange)
            f = exchange / "snapshot.json"
            raw = f.read_bytes()
            parsed = json.loads(raw)
            self.assertEqual(set(parsed), {"schemaVersion", "documentType", "checkedAt", "upstreamSha", "billokSha", "weeks"})
            self.assertEqual(f.stat().st_mode & 0o777, 0o640)
            api = Api()
            api.failure = "/compare/"
            with self.assertRaises(r.ReviewError):
                r.run(lp, state_dir, api, exchange)
            self.assertEqual(f.read_bytes(), raw)

    def test_state_symlink_rejected(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            lp = root / "ledger.json"
            lp.write_text(json.dumps(ledger()))
            target = root / "target"
            target.mkdir(mode=0o700)
            link = root / "state"
            link.symlink_to(target, target_is_directory=True)
            with self.assertRaises(r.ReviewError):
                r.run(lp, link, Api(R))
            self.assertEqual(list(target.iterdir()), [])


def link_declaration():
    return {
        "schemaVersion": 1, "documentType": "billok-upstream-link", "repository": r.BILLOK,
        "taskId": "TASK-BILLOK-019", "issueNumber": 55, "releaseId": "initial",
        "cardId": r.hashlib.sha256(("initial:" + A + "," + C).encode()).hexdigest(),
        "upstreamShas": [A, C], "selectedShas": [A], "mode": "partial",
        "units": [{"unitId": r.digest(["billok-upstream-unit-v2", [A], "typescript"]),
                   "definitionHash": "d" * 64, "componentKey": "typescript", "upstreamShas": [A]}],
    }


class ImplementationApi:
    def __init__(self, merged=False):
        self.calls = []
        self.failure = None
        self.issue = {"id": 1001, "number": 55, "state": "open", "title": "TASK-BILLOK-019: Проверка",
                      "repository_url": "https://api.github.com/repos/" + r.BILLOK,
                      "updated_at": "2026-12-01T10:00:00Z",
                      "body": "Обычное описание\n" + r.ISSUE_LINK_MARKER + "\n" +
                              r.canonical_json([link_declaration()]) + "\n-->\n"}
        self.pr = {
            "id": 1002, "number": 56, "state": "closed" if merged else "open",
            "title": "TASK-BILLOK-019: Реализация", "body": r.PR_LINK_MARKER,
            "updated_at": "2026-12-01T10:00:00Z", "merged": merged, "draft": False,
            "merge_commit_sha": L if merged else N,
            "head": {"sha": N, "repo": {"full_name": r.BILLOK}, "ref": "billok/issue55"},
            "base": {"sha": B, "repo": {"full_name": r.BILLOK}, "ref": "main"},
        }
        self.manifest = {"schemaVersion": 1, "documentType": "billok-upstream-pr-implementation",
                         "repository": r.BILLOK, "taskId": "TASK-BILLOK-019", "pullRequest": 56,
                         "declarations": [link_declaration()]}
        self.merge_manifest = None
        self.run = {"id": 1234, "head_sha": L, "head_branch": "main", "path": ".github/workflows/billok-ci.yml",
                    "repository": {"full_name": r.BILLOK}, "head_repository": {"full_name": r.BILLOK},
                    "status": "completed", "conclusion": "success", "event": "push", "run_attempt": 1,
                    "updated_at": "2026-12-01T11:00:00Z"}
        self.jobs = [{"id": 3000 + i, "run_id": 1234, "head_sha": L, "name": name,
                      "status": "completed", "conclusion": "success"} for i, name in enumerate(r.IMPLEMENTATION_CI_JOBS)]
        self.main = L
        self.changed_issue = False

    def __call__(self, endpoint):
        self.calls.append(endpoint)
        if self.failure and self.failure in endpoint:
            raise r.ReviewError("network")
        prefix = "repos/" + r.BILLOK
        if endpoint.startswith(prefix + "/issues?"):
            return [copy.deepcopy(self.issue)]
        if endpoint == prefix + "/issues/55":
            result = copy.deepcopy(self.issue)
            if self.changed_issue:
                result["state"] = "closed"
            return result
        if endpoint.startswith(prefix + "/pulls?"):
            return [copy.deepcopy(self.pr)]
        if endpoint == prefix + "/pulls/56":
            return copy.deepcopy(self.pr)
        if endpoint.startswith(prefix + "/contents/" + r.IMPLEMENTATION_MANIFEST + "?ref="):
            value = self.merge_manifest if endpoint.endswith(L) and self.merge_manifest is not None else self.manifest
            raw = r.canonical_json(value).encode("utf-8")
            return {"type": "file", "path": r.IMPLEMENTATION_MANIFEST, "size": len(raw), "encoding": "base64",
                    "content": r.base64.b64encode(raw).decode(),
                    "sha": r.hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()}
        if endpoint.startswith(prefix + "/actions/workflows/billok-ci.yml/runs?"):
            return {"total_count": 1, "workflow_runs": [copy.deepcopy(self.run)]}
        if endpoint.startswith(prefix + "/actions/runs/1234/jobs?"):
            return {"total_count": len(self.jobs), "jobs": copy.deepcopy(self.jobs)}
        if endpoint == prefix + "/actions/runs/1234":
            return copy.deepcopy(self.run)
        if endpoint == prefix + "/branches/main":
            return {"commit": {"sha": self.main}}
        if endpoint.startswith(prefix + "/compare/" + L + "..."):
            return {"status": "ahead", "behind_by": 0, "merge_base_commit": {"sha": L}}
        raise AssertionError(endpoint)


class ImplementationTests(unittest.TestCase):
    def test_cross_language_declaration_digest(self):
        self.assertEqual(r.digest(r.declaration(link_declaration())),
                         "f5eea40cfd9147b0f97c7d4daba9069e30b95154d6731616608e5d6311039e1e")

    def collect(self, api):
        return r.collect_implementation(api, api.main, r.parse_timestamp("2026-12-01T12:00:00Z"))

    def test_explicit_partial_declaration_and_immutable_pr(self):
        api = ImplementationApi()
        row = self.collect(api)["observations"][0]
        self.assertEqual(row["declaration"], link_declaration())
        self.assertEqual(row["issueStatus"], "issue_open")
        self.assertEqual(row["pullRequests"][0]["status"], "pr_open")
        self.assertIsNone(row["pullRequests"][0]["mergedSha"])
        self.assertIsNone(row["pullRequests"][0]["mainCi"])
        self.assertNotIn("deployedSha", row["pullRequests"][0])
        self.assertIn("repos/" + r.BILLOK + "/contents/" + r.IMPLEMENTATION_MANIFEST + "?ref=" + N, api.calls)
        api.pr["draft"] = True
        self.assertEqual(self.collect(api)["observations"][0]["pullRequests"][0]["status"], "pr_draft")
        api.pr["state"] = "closed"
        self.assertEqual(self.collect(api)["observations"][0]["pullRequests"][0]["status"], "pr_closed")
        api.pr["state"], api.pr["draft"] = "open", False
        api.issue["state"] = "closed"
        self.assertEqual(self.collect(api)["observations"][0]["issueStatus"], "issue_closed")

    def test_merged_and_main_ci_are_not_deployment(self):
        api = ImplementationApi(merged=True)
        row = self.collect(api)["observations"][0]["pullRequests"][0]
        self.assertEqual(row["status"], "pr_merged")
        self.assertEqual(row["mergedSha"], L)
        self.assertEqual(row["mainCi"]["headSha"], L)
        self.assertEqual(len(row["mainCi"]["jobs"]), 5)
        self.assertNotIn("deployedSha", row)
        self.assertIn("repos/" + r.BILLOK + "/contents/" + r.IMPLEMENTATION_MANIFEST + "?ref=" + L, api.calls)
        api.run["conclusion"] = "failure"
        self.assertIsNone(self.collect(api)["observations"][0]["pullRequests"][0]["mainCi"])

    def test_rejects_foreign_pr_or_changed_manifest(self):
        for modify in [
            lambda a: a.pr["head"]["repo"].update(full_name="foreign/repo"),
            lambda a: a.pr["base"].update(ref="develop"),
            lambda a: a.manifest.update(pullRequest=57),
            lambda a: a.manifest["declarations"][0].update(mode="full"),
            lambda a: a.manifest["declarations"][0].update(ownerComment="secret"),
            lambda a: setattr(a, "merge_manifest", {**a.manifest, "declarations": []}),
        ]:
            api = ImplementationApi(merged=True)
            modify(api)
            with self.assertRaises(r.ReviewError):
                self.collect(api)

    def test_rejects_false_ci_and_incomplete_pages(self):
        for modify in [
            lambda a: a.run.update(head_sha=N),
            lambda a: a.run.update(head_branch="billok/issue55"),
            lambda a: a.jobs[0].update(head_sha=N),
            lambda a: a.jobs[0].update(conclusion="failure"),
            lambda a: a.jobs[0].update(name=a.jobs[1]["name"]),
            lambda a: a.jobs.pop(),
        ]:
            api = ImplementationApi(merged=True)
            modify(api)
            with self.assertRaises(r.ReviewError):
                self.collect(api)
        with self.assertRaises(r.ReviewError):
            r.pages(lambda _: {"total_count": 2, "jobs": [{"id": 1}]}, "fixed", "jobs")

    def test_ignores_free_text_and_rejects_invalid_issue(self):
        api = ImplementationApi()
        api.pr["body"] = "Closes #55; задача TASK-BILLOK-019"
        self.assertEqual(self.collect(api)["observations"][0]["pullRequests"], [])
        api.issue["body"] = "Карточка, Issue #55 и PR #56"
        self.assertEqual(self.collect(api)["observations"], [])
        for body in [
            r.ISSUE_LINK_MARKER + "\n" + r.canonical_json([link_declaration()]).replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1') + "\n-->",
            r.ISSUE_LINK_MARKER + "\n" + r.canonical_json([{**link_declaration(), "issueNumber": 99}]) + "\n-->",
            r.ISSUE_LINK_MARKER + "\n" + r.canonical_json([{**link_declaration(), "cardId": "0"*64}]) + "\n-->",
        ]:
            api = ImplementationApi()
            api.issue["body"] = body
            with self.assertRaises(r.ReviewError):
                self.collect(api)
        api = ImplementationApi()
        api.changed_issue = True
        with self.assertRaises(r.ReviewError):
            self.collect(api)

    def test_snapshot_failure_leaves_previous_bytes_and_discovery(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            lp = root / "ledger.json"
            lp.write_text(json.dumps(ledger()))
            exchange = root / "exchange"
            exchange.mkdir(mode=0o750)
            state_dir = root / "state"
            impl = ImplementationApi()
            discover = Api()
            def combined(endpoint):
                if endpoint.startswith("repos/" + r.BILLOK + "/issues") or endpoint.startswith("repos/" + r.BILLOK + "/pulls") or "/contents/" in endpoint:
                    return impl(endpoint)
                return discover(endpoint)
            r.run(lp, state_dir, combined, exchange)
            f = exchange / "implementation.json"
            before = f.read_bytes()
            self.assertEqual(before, (r.canonical_json(json.loads(before)) + "\n").encode())
            self.assertEqual(f.stat().st_mode & 0o777, 0o640)
            impl.failure = "/contents/"
            self.assertEqual(r.run(lp, state_dir, combined, exchange)["result"], "PASS")
            self.assertEqual(f.read_bytes(), before)
            self.assertEqual(json.loads((exchange / "snapshot.json").read_bytes())["documentType"],
                             "billok-upstream-discovery")


if __name__ == "__main__":
    unittest.main()
