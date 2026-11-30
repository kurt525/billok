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


if __name__ == "__main__":
    unittest.main()
