"""Collect official Codex Profile totals and verified provisional response usage."""
import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shlex
import stat
import subprocess
import sys
import time
from collections import defaultdict
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
CUTOVER = date(2026, 12, 16)
ACCOUNT = re.compile(r"[0-9a-f]{64}\Z")
ROLLOUT = re.compile(r"rollout-.+\.jsonl(?:\.zst)?\Z")
LONG_STREAM_FIELDS = {
    "name", "wire_api", "requires_openai_auth", "supports_websockets",
    "supports_standalone_web_search", "stream_idle_timeout_ms",
}


def now():
    return datetime.now(timezone.utc)


def digest(*parts):
    data = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()
    return hashlib.sha256(data).hexdigest()


def token_count(value):
    if type(value) is not int or value < 0:
        raise ValueError("Invalid token count")
    return value


def parse_day(value):
    day = date.fromisoformat(value)
    if day.isoformat() != value:
        raise ValueError("Invalid usage day")
    return day


def parse_time(value):
    if not isinstance(value, str) or "T" not in value:
        raise ValueError("Invalid usage timestamp")
    stamp = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
    if stamp.utcoffset() is None:
        raise ValueError("Missing usage timezone")
    return stamp.astimezone(timezone.utc)


def normalize_profile(payload):
    account, observed = payload["account"], payload["observedAt"]
    if not ACCOUNT.fullmatch(account):
        raise ValueError("Unverified Profile scope")
    parse_time(observed)
    raw = payload["profile"]
    base = dict(account=account, observedAt=observed)
    if raw is None:
        return dict(base, status="unavailable", lifetimeTokens=None, daily=None)
    lifetime = raw["summary"].get("lifetimeTokens")
    buckets = raw.get("dailyUsageBuckets")
    daily = {}
    if buckets is not None:
        if not isinstance(buckets, list):
            raise ValueError("Invalid Profile buckets")
        for bucket in buckets:
            day = parse_day(bucket["startDate"]).isoformat()
            tokens = token_count(bucket["tokens"])
            if day in daily and daily[day] != tokens:
                raise ValueError("Conflicting Profile bucket")
            daily[day] = tokens
    return dict(
        base, status="available",
        lifetimeTokens=None if lifetime is None else str(token_count(lifetime)),
        daily=None if buckets is None else [
            dict(date=day, tokens=str(tokens)) for day, tokens in sorted(daily.items())
        ],
    )


def profile():
    repo = HERE.parents[2]
    env = dict(os.environ, TMPDIR=str(repo / "_tmp"))
    result = subprocess.run(
        [sys.executable, "-B", str(HERE / "source.py"), "0", "--profile-tokens"],
        cwd=repo, env=env, capture_output=True, check=True, timeout=30,
    )
    return normalize_profile(json.loads(result.stdout))


@contextmanager
def verified_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        meta = os.fstat(file.fileno())
        if meta.st_uid != os.getuid() or not stat.S_ISREG(meta.st_mode):
            raise ValueError("Unverified local file")
        yield file


def long_stream_verified(home):
    try:
        import tomllib
        with verified_file(home / "config.toml") as file:
            config = tomllib.load(file)
        provider = config["model_providers"]["openai-long-stream"]
        return (provider.get("wire_api") == "responses"
                and provider.get("requires_openai_auth") is True
                and provider.get("supports_websockets") is True
                and provider.get("stream_idle_timeout_ms") == 900_000
                and set(provider) <= LONG_STREAM_FIELDS)
    except (ImportError, OSError, ValueError, KeyError, TypeError, AttributeError):
        return False


def zstd_node():
    if sys.platform == "darwin":
        return HERE.parents[2] / "_tmp/dsh-runtime/node/bin/node"
    return Path(os.environ["base"]) / "runtime/node-v24.22.3-linux-x64/bin/node"


@contextmanager
def rollout_lines(path):
    with verified_file(path) as file:
        if path.suffix != ".zst":
            yield file, None
            return
        command = ("import {createZstdDecompress} from 'node:zlib';"
                   "import {pipeline} from 'node:stream/promises';"
                   "await pipeline(process.stdin,createZstdDecompress(),process.stdout)")
        with subprocess.Popen(
            [str(zstd_node()), "--input-type=module", "-e", command],
            stdin=file, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as worker:
            try:
                yield worker.stdout, worker
            finally:
                if worker.poll() is None:
                    worker.kill()


def owner_matches(header, account):
    creator = header.get("creator_user_id")
    workspace = header.get("creator_account_id")
    if not isinstance(creator, str) or not creator or not isinstance(workspace, str) or not workspace:
        return None
    return digest("codex:chatgpt", creator, workspace) == account


def read_rollout(file, account, first_day, as_of, allow_long_stream, deadline):
    header = json.loads(file.readline(4 * 1024 * 1024))
    if header.get("type") != "session_meta" or not isinstance(header.get("payload"), dict):
        raise ValueError("Unexpected rollout header")
    header = header["payload"]
    matches = owner_matches(header, account)
    if matches is False or header.get("model_provider") not in ("openai", "openai-long-stream"):
        return [], False, False
    eligible = (matches and header.get("account_scoped") is True
                and (header["model_provider"] == "openai" or allow_long_stream()))
    rows, legacy, recorded = [], set(), set()
    partial = False
    current_turn = None
    previous_total = None
    for line in file:
        if time.monotonic() > deadline:
            return rows, True, False
        if not line.endswith(b"\n"):
            break
        prefix = line[:192]
        if b'"token_usage_record"' not in prefix and b'"event_msg"' not in prefix:
            continue
        kind = None
        try:
            event = json.loads(line)
            if event["type"] not in ("event_msg", "token_usage_record"):
                continue
            item = event["payload"]
            kind = item.get("type") if event["type"] == "event_msg" else "token_usage_record"
            if kind == "task_started":
                current_turn = item.get("turn_id")
            if kind in ("task_complete", "turn_aborted"):
                current_turn = None
            if kind not in ("token_usage_record", "token_count"):
                continue
            if kind == "token_count":
                info = item.get("info")
                if not isinstance(info, dict):
                    continue
                total = token_count(info["total_token_usage"]["total_tokens"])
                changed = total > 0 and previous_total != total
                previous_total = total
                if changed:
                    stamp = parse_time(event["timestamp"])
                    if first_day <= stamp.date() and stamp <= as_of:
                        legacy.add((stamp.date().isoformat(), current_turn))
                continue
            stamp = parse_time(event["timestamp"])
            if stamp.date() < first_day or stamp > as_of:
                continue
            day = stamp.date().isoformat()
            if not eligible or item["thread_id"] != header["id"] or item["session_id"] != header["session_id"]:
                partial = True
                continue
            response, turn = item["response_id"], item["turn_id"]
            root_turn = item.get("root_turn_id") or turn
            if not all(isinstance(key, str) and key and len(key) <= 256 for key in (response, turn, root_turn)):
                raise ValueError("Missing native response identity")
            tokens = token_count(item["usage"]["total_tokens"])
            rows.append((digest(account, response), day, tokens, digest(account, root_turn)))
            recorded.add((day, turn))
        except (ValueError, TypeError, KeyError, AttributeError):
            if kind in (None, "token_usage_record", "token_count"):
                partial = True
    return rows, partial or bool(legacy - recorded), True


def scan_host(home, account, as_of):
    first_day = max(CUTOVER, as_of.date() - timedelta(days=366))
    if as_of.date() < first_day:
        return dict(observedAt=now().isoformat(), status="available", rows=[])
    home = home.resolve()
    roots = [home / "sessions", home / "archived_sessions"]
    if not roots[0].is_dir() or any(root.is_symlink() for root in roots):
        raise ValueError("Missing trusted Codex sessions")
    earliest_mtime = datetime.combine(first_day, datetime.min.time(), timezone.utc).timestamp()
    candidates = []
    for root in roots:
        for path in root.rglob("rollout-*.jsonl*"):
            if ROLLOUT.fullmatch(path.name) and path.is_file() and not path.is_symlink():
                try:
                    modified = path.stat().st_mtime
                except FileNotFoundError:
                    continue
                if modified >= earliest_mtime and path.resolve().is_relative_to(root):
                    candidates.append((modified, path))
    rows = []
    partial = False
    deadline = time.monotonic() + 8
    allow_long_stream = None

    def verified_route():
        nonlocal allow_long_stream
        if allow_long_stream is None:
            allow_long_stream = long_stream_verified(home)
        return allow_long_stream

    for _, path in sorted(candidates, reverse=True):
        if time.monotonic() > deadline:
            partial = True
            break
        try:
            with rollout_lines(path) as (lines, decoder):
                found, incomplete, exhausted = read_rollout(lines, account, first_day, as_of, verified_route, deadline)
                if exhausted and decoder and decoder.wait(timeout=2):
                    incomplete = True
                rows.extend(found)
                partial = partial or incomplete
        except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
            partial = True
    return dict(observedAt=now().isoformat(), status="partial" if partial else "available", rows=rows)


def provisional_sources(snapshots):
    sources = [dict(host=host, observedAt=snapshot["observedAt"], status=snapshot["status"])
               for host, snapshot in snapshots]
    totals = [defaultdict(int) for _ in snapshots]
    tasks = [defaultdict(set) for _ in snapshots]
    by_response = {}
    conflicts = set()
    for index, (_, snapshot) in enumerate(snapshots):
        for response, day, tokens, task in snapshot["rows"]:
            if response in by_response:
                first, previous_day, previous_tokens, _ = by_response[response]
                if (previous_day, previous_tokens) != (day, tokens):
                    conflicts.add(response)
                    sources[first]["status"] = sources[index]["status"] = "partial"
            else:
                by_response[response] = (index, day, tokens, task)
    for response, (index, day, tokens, task) in by_response.items():
        if response not in conflicts:
            totals[index][day] += tokens
            tasks[index][day].add(task)
    for source, daily, day_tasks in zip(sources, totals, tasks):
        source["daily"] = [dict(date=day, tokens=str(tokens), tasks=len(day_tasks[day]))
                           for day, tokens in sorted(daily.items())]
    return sources


def checked_host_payload(payload, as_of):
    parse_time(payload["observedAt"])
    if payload["status"] not in ("available", "partial") or not isinstance(payload["rows"], list):
        raise ValueError("Invalid host usage snapshot")
    for response, day, tokens, task in payload["rows"]:
        if not ACCOUNT.fullmatch(response) or not ACCOUNT.fullmatch(task):
            raise ValueError("Missing response or task scope")
        if not CUTOVER <= parse_day(day) <= as_of.date():
            raise ValueError("Usage date out of range")
        token_count(tokens)
    return payload


def provisional(account, local_only):
    as_of = now()
    sys.path.insert(0, str(HERE.parent))
    from dsh_remote import Remote, names, config

    def collect(index):
        host = names[index] if index else "Mac"
        try:
            if not index:
                snapshot = scan_host(Path.home() / ".codex", account, as_of)
            else:
                command = shlex.join(["python3", "-B", "-", "_host", "--account", account,
                                      "--as-of", as_of.isoformat()]) + "\n"
                result = Remote(index).run(command, input=Path(__file__).read_bytes(), capture_output=True, timeout=17)
                snapshot = json.loads(result.stdout)
            return host, checked_host_payload(snapshot, as_of)
        except (ValueError, TypeError, KeyError, RuntimeError, OSError, subprocess.SubprocessError):
            return host, dict(observedAt=None, status="unavailable", rows=[])

    targets = [config["desktop"], *([] if local_only else config["remote"])]
    enabled = [i for i, target in enumerate(targets)
               if target.get("providers", {}).get("codex") != "disabled"]
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(8, len(enabled)))) as pool:
        completed = list(pool.map(collect, enabled))
    return dict(account=account, observedAt=now().isoformat(), sources=provisional_sources(completed))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("profile", "provisional", "_host"))
    parser.add_argument("--account")
    parser.add_argument("--local-only", action="store_true")
    parser.add_argument("--as-of")
    args = parser.parse_args()
    try:
        if args.action == "profile":
            result = profile()
        elif args.account is None or not ACCOUNT.fullmatch(args.account):
            parser.error("A verified opaque account fingerprint is required")
        elif args.action == "_host":
            result = scan_host(Path.home() / ".codex", args.account, parse_time(args.as_of))
        else:
            result = provisional(args.account, args.local_only)
    except (ValueError, TypeError, KeyError, OSError, subprocess.SubprocessError):
        raise SystemExit("Codex activity source unavailable") from None
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
