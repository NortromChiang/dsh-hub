import io
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import codex_activity as activity


ACCOUNT = activity.digest("codex:chatgpt", "user", "workspace")
AS_OF = datetime(2026, 12, 17, 12, tzinfo=timezone.utc)


def header(provider="openai", user="user", scoped=True):
    return {"type": "session_meta", "payload": {
        "account_scoped": scoped, "creator_user_id": user, "creator_account_id": "workspace",
        "id": "original-thread", "session_id": "original-session", "model_provider": provider,
    }}


def response(stamp, tokens, request="response", task="root-turn"):
    return {"type": "token_usage_record", "timestamp": stamp, "payload": {
        "response_id": request, "thread_id": "original-thread", "session_id": "original-session",
        "turn_id": "turn", "root_turn_id": task, "usage": {"total_tokens": tokens},
    }}


def event(stamp, **payload):
    return {"type": "event_msg", "timestamp": stamp, "payload": payload}


def lines(*items):
    return b"".join(json.dumps(item).encode() + b"\n" for item in items)


def read(*items, long_stream=False):
    return activity.read_rollout(
        io.BytesIO(lines(*items)), ACCOUNT, activity.CUTOVER, AS_OF,
        lambda: long_stream, time.monotonic() + 5,
    )[:2]


class ProfileTests(unittest.TestCase):
    def test_subscription_proxies_match_local_catalog_and_remote_registration(self):
        spec = importlib.util.spec_from_file_location("activity_source", Path(activity.__file__).with_name("source.py"))
        source = importlib.util.module_from_spec(spec)
        with patch.object(sys, "argv", [spec.origin, "0"]):
            spec.loader.exec_module(source)
        with tempfile.TemporaryDirectory() as folder:
            source.home = Path(folder).resolve()
            path = source.home / ".dsh/desktop-projects/catalog/config.json"
            path.parent.mkdir(parents=True)
            codex = dict(kind="codex", proxy="http://127.0.0.1:18001")
            agy = dict(kind="agy", proxy="http://127.0.0.1:18002")
            path.write_text(json.dumps(dict(sources=[agy, codex])))
            path.chmod(0o600)
            self.assertEqual(source.cli_env("codex")["HTTP_PROXY"], codex["proxy"])
            self.assertEqual(source.cli_env("agy")["HTTPS_PROXY"], agy["proxy"])
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                source.cli_env("codex")
            path.chmod(0o600)
            for rows in ([codex], [codex, agy, agy], [codex, dict(agy, proxy=codex["proxy"])],
                         [codex, dict(agy, proxy="http://example.invalid:1234")]):
                path.write_text(json.dumps(dict(sources=rows)))
                with self.assertRaises(ValueError):
                    source.cli_env("agy")
            source.n = 1
            with patch.dict(os.environ, codexPort="18003", agyPort="18004"):
                self.assertEqual(source.cli_env("codex")["HTTP_PROXY"], "http://127.0.0.1:18003")
                self.assertEqual(source.cli_env("agy")["HTTP_PROXY"], "http://127.0.0.1:18004")

    def test_rpc_verifies_account_even_when_profile_is_unavailable(self):
        spec = importlib.util.spec_from_file_location("activity_source", Path(activity.__file__).with_name("source.py"))
        source = importlib.util.module_from_spec(spec)
        with patch.object(sys, "argv", [spec.origin, "0"]):
            spec.loader.exec_module(source)
        mock_server = """
import json,sys
for line in sys.stdin:
    request=json.loads(line)
    method=request["method"]
    if "id" not in request:continue
    row={"id":request["id"],"result":{}}
    if method=="account/read":
        row["result"]={"account":{"type":"chatgpt"},"requiresOpenaiAuth":True,
                       "workspaceRouting":{"chatgptAccountId":"workspace"},"userId":
                       "other" if request["id"]==4 and sys.argv[1]=="switch" else "user"}
    if method=="account/usage/read":
        row={"id":request["id"],"error":{"code":-32603}}
    print(json.dumps(row),flush=True)
"""
        popen = subprocess.Popen
        for arg in ("same", "switch"):
            def start(_command, **kwargs):
                return popen([sys.executable, "-u", "-c", mock_server, arg], **kwargs)

            # source.py also runs through this path for the production quota reader.
            with patch.object(source, "cli_env", return_value=os.environ.copy()), patch.object(source.subprocess, "Popen", start):
                if arg == "same":
                    self.assertEqual(source.codex_read("account/usage/read", allow_unavailable=True), (ACCOUNT, None))
                else:
                    with self.assertRaises(ValueError):
                        source.codex_read("account/usage/read", allow_unavailable=True)

    def test_preserves_exact_values_nulls_and_sparse_dates(self):
        payload = {"account": ACCOUNT, "observedAt": AS_OF.isoformat(), "profile": {
            "summary": {"lifetimeTokens": 9_007_199_254_740_993},
            "dailyUsageBuckets": [
                {"startDate": "2026-12-17", "tokens": 0},
                {"startDate": "2026-12-15", "tokens": 11},
            ],
        }}
        parsed = activity.normalize_profile(payload)
        self.assertEqual(parsed["lifetimeTokens"], "9007199254740993")
        self.assertEqual(parsed["daily"], [
            {"date": "2026-12-15", "tokens": "11"}, {"date": "2026-12-17", "tokens": "0"},
        ])
        payload["profile"] = None
        parsed = activity.normalize_profile(payload)
        self.assertEqual(parsed["status"], "unavailable")
        self.assertIsNone(parsed["lifetimeTokens"])
        self.assertIsNone(parsed["daily"])

    def test_rejects_conflicting_duplicate_days(self):
        with self.assertRaises(ValueError):
            activity.normalize_profile({"account": ACCOUNT, "observedAt": AS_OF.isoformat(), "profile": {
                "summary": {},
                "dailyUsageBuckets": [
                    {"startDate": "2026-12-17", "tokens": 1},
                    {"startDate": "2026-12-17", "tokens": 2},
                ],
            }})


class ProvisionalTests(unittest.TestCase):
    def test_uses_utc_cutover_and_ignores_other_owner(self):
        before = response("2026-12-16T07:59:59+08:00", 100, "before")
        after = response("2026-12-16T08:00:00+08:00", 90)
        future = response("2026-12-17T12:00:01Z", 500, "future")
        found, partial = read(header(), before, after, future)
        self.assertEqual([(day, tokens) for _, day, tokens, _ in found], [("2026-12-16", 90)])
        self.assertFalse(partial)
        self.assertEqual(read(header(user="other"), after), ([], False))
        self.assertEqual(read(header(scoped=False), after), ([], True))

    def test_long_stream_requires_exact_route(self):
        entry = response("2026-12-16T09:00:00Z", 17)
        self.assertEqual(read(header(provider="openai-long-stream"), entry), ([], True))
        found, partial = read(header(provider="openai-long-stream"), entry, long_stream=True)
        self.assertEqual(found[0][2], 17)
        self.assertFalse(partial)
        self.assertEqual(read(header(provider="api-key-test"), entry), ([], False))

    def test_legacy_counter_only_marks_coverage(self):
        stamp = "2026-12-16T10:00:00Z"
        start = event(stamp, type="task_started", turn_id="turn")
        counter = event(stamp, type="token_count", info={"total_token_usage": {"total_tokens": 19}})
        self.assertEqual(read(header(), start, counter), ([], True))
        found, partial = read(header(), start, response(stamp, 19), counter)
        self.assertEqual(found[0][2], 19)
        self.assertFalse(partial)

    def test_ignores_partial_live_line_and_unrelated_body(self):
        body = {"type": "response_item", "payload": {"body": "token_usage_record"}}
        data = lines(header(), body, response("2026-12-16T10:00:00Z", 19)) + b'{"type":"token_usage'
        parsed, partial, _ = activity.read_rollout(
            io.BytesIO(data), ACCOUNT, activity.CUTOVER, AS_OF, lambda: False, time.monotonic() + 5,
        )
        self.assertEqual(parsed[0][2], 19)
        self.assertFalse(partial)

    def test_cross_host_duplicate_conflict_and_status(self):
        def snapshot(rows, status="available"):
            return {"observedAt": AS_OF.isoformat() if status == "available" else None, "status": status, "rows": rows}

        day = "2026-12-16"
        mac = snapshot([("one", day, 10, "task"), ("two", day, 20, "task"), ("bad", day, 3, "other")])
        remote = snapshot([("one", day, 10, "task"), ("bad", day, 999, "other")])
        sources = activity.provisional_sources([("Mac", mac), ("remote", remote), ("offline", snapshot([], "unavailable"))])
        self.assertEqual(sources[0]["daily"], [{"date": day, "tokens": "30", "tasks": 1}])
        self.assertEqual([s["status"] for s in sources], ["partial", "partial", "unavailable"])
        self.assertEqual([s["daily"] for s in sources[1:]], [[], []])

    def test_same_old_thread_appended_after_cutover_is_discovered(self):
        repo_tmp = Path(__file__).resolve().parents[3] / "_tmp"
        with tempfile.TemporaryDirectory(dir=repo_tmp) as folder:
            home = Path(folder)
            old = home / "sessions/2026/06/01"
            old.mkdir(parents=True)
            path = old / "rollout-2026-06-01-older-thread.jsonl"
            path.write_bytes(lines(header(), response("2026-12-16T10:00:00Z", 27)))
            stamp = AS_OF.timestamp()
            os.utime(path, (stamp, stamp))
            result = activity.scan_host(home, ACCOUNT, AS_OF)
            self.assertEqual(result["status"], "available")
            self.assertEqual(result["rows"][0][1:3], ("2026-12-16", 27))


if __name__ == "__main__":
    unittest.main()
