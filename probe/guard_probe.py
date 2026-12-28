#!/usr/bin/env python3
"""One Astra incident per process. Requires Python 3.10+, magpie and npm with Node.js 22+."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, suppress
from datetime import datetime, timezone
from http.client import HTTPConnection, HTTPException
import io
import json
import math
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import struct
import subprocess
import tempfile
import threading
import time
from urllib.parse import urlsplit
import wave

MODEL = "gpt-6.3-astra"
ROUTE = f"codex/{MODEL}"
DETECTOR = "lmfpd@0.0.1797840568792"
EXPECTED = {MODEL, "gpt-6.2-astra"}
MISMATCH = {"gpt-6-luna", "gpt-5.6-luna"}
LIMITS = {"luna_min": 0.90, "astra_max": 0.05, "expected_min": 0.70}
GUARD_CACHE = Path.home() / ".magpie-model-guard" / "npm-cache"
UNROUTABLE = re.compile(
    r"not allowed to use the accounts behind|quarantin|not[ _]routable|"
    r"no (?:eligible |available |matching )?(?:codex )?accounts?\b|account[ _](?:disabled|isolated)", re.I
)


class Failure(Exception):
    """Only locally defined reason codes may reach the incident log."""


def invoke(argv, *, cwd=None, env=None, timeout=12):
    with subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, start_new_session=os.name == "posix") as child:
        try:
            out, err = child.communicate(timeout=timeout)
        except BaseException:
            if os.name == "posix":
                with suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)
            else:
                child.kill()
            child.communicate()
            raise
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, argv, output=out, stderr=err)
        return out


def magpie(*args):
    try:
        return json.loads(invoke(["magpie", *args, "--json"], timeout=30 if args[0] == "accounts" else 12))
    except subprocess.CalledProcessError as exc:
        if UNROUTABLE.search((exc.stderr or exc.output).decode(errors="replace")):
            raise Failure("account_not_routable") from None
        raise Failure("key_issue_failed" if args[0] == "gateway-key" else "gateway_unavailable") from None
    except (OSError, ValueError):
        raise Failure("magpie_unavailable") from None


def endpoint():
    status = magpie("status")
    if not status.get("running"):
        raise Failure("gateway_unavailable")
    try:
        url = urlsplit(status["url"])
        port = url.port
    except (KeyError, ValueError):
        raise Failure("invalid_gateway_url") from None
    if (url.scheme != "http" or url.hostname not in ("localhost", "127.0.0.1", "::1")
            or url.username is not None or url.query or url.fragment or url.path not in ("", "/") or port == 0):
        raise Failure("invalid_gateway_url")
    return ("::1" if url.hostname == "::1" else "127.0.0.1"), port or 80


@contextmanager
def scoped_key(accounts, email, stages):
    matches = [a for a in accounts if str(a.get("user", "")).lower() == email]
    if not matches:
        raise Failure("account_not_found")
    account = matches[0]
    if (len(matches) != 1 or account.get("on") is not True or account.get("routable") is False
            or account.get("quarantined") or account.get("isolated")):
        raise Failure("account_not_routable")
    grant = magpie("gateway-key", "issue", "--name", "guard-" + secrets.token_hex(5),
                   "--ttl", "5m", "--models", ROUTE, "--accounts", "codex/" + email)
    key_id = grant.get("id") or grant.get("keyId")
    if not key_id:
        raise Failure("key_issue_failed")
    try:
        token = grant.get("key") or grant.get("secret") or grant.get("token")
        if not isinstance(token, str) or not token:
            raise Failure("key_issue_failed")
        yield token
    finally:
        try:
            invoke(["magpie", "gateway-key", "remove", str(key_id)])
        except (OSError, subprocess.SubprocessError):
            stages[-1]["cleanup_error"] = "key_removal_failed"
    if "cleanup_error" in stages[-1]:
        raise Failure("key_removal_failed")


def failure_code(status, error, audio):
    message = str(error)
    if "model_guard" in message:
        return "model_guard_blocked"
    if re.search(r"invalid prompt|usage policy|content[_ ](?:policy|filter)|prompt[_ ]blocked", message, re.I):
        return "provider_rejected"
    if status == 403 or UNROUTABLE.search(message):
        return "account_not_routable"
    if status in (408, 504) or re.search(r"timeout|timed out", message, re.I):
        return "timeout"
    if status == 429:
        return "rate_limited"
    if audio and status in (400, 415, 422) and re.search("audio|modality", message, re.I):
        return "audio_rejected"
    return "request_failed"


def events(response):
    if response.headers.get_content_type() != "text/event-stream":
        yield {"type": "response.completed", "response": json.load(response)}
        return
    for line in response:
        if not line.startswith(b"data:"):
            continue
        raw = line[5:].strip()
        if raw == b"[DONE]":
            break
        if raw:
            yield json.loads(raw)


def receive(response, row):
    status = row["http_status"] = response.status
    if 300 <= status < 400:
        raise Failure("redirect_refused")
    if status != 200:
        body = response.read(4096).decode(errors="replace")
        raise Failure(failure_code(status, body, "audio_url" in row))

    started = False
    for event in events(response):
        kind = event["type"]
        data = event.get("response") or {}
        if kind in ("error", "response.failed") or data.get("error"):
            raise Failure(failure_code(status, event, False))
        if kind == "response.incomplete":
            break
        if kind == "response.output_text.delta":
            row["reply"] += event["delta"]
        elif kind == "response.output_text.done":
            row["reply"] = event["text"]
        elif kind in ("response.created", "response.completed"):
            phase = kind.split(".")[1]
            value = data.get("top_p")
            if type(value) in (float, int) and math.isfinite(value):
                row[phase] = value
            temp = data.get("temperature")
            if type(temp) in (int, float) and math.isfinite(temp):
                row["temperature"] = temp
            if data.get("service_tier") in ("default", "auto", "flex", "priority", "scale"):
                row["service_tier"] = data["service_tier"]
            served = data.get("model")
            if served is not None:
                if re.fullmatch(r"(?:codex/)?gpt-[a-z0-9.-]{1,64}", served):
                    row["model_" + phase] = served
                if served not in (MODEL, ROUTE):
                    raise Failure("unexpected_model")
            if phase == "created":
                if started:
                    raise Failure("invalid_stream")
                started = True
                continue
            if data.get("status", "completed") != "completed":
                break
            parts = [p["text"] for item in data.get("output", []) if item.get("type") == "message"
                     for p in item.get("content", []) if p.get("type") in ("output_text", "text")]
            row["reply"] = data.get("output_text") or "\n".join(parts) or row["reply"]
            if not row["reply"].strip():
                raise Failure("empty_reply")
            if row["created"] is None or row["completed"] is None:
                raise Failure("missing_top_p")
            tokens = (data.get("usage") or {}).get("output_tokens")
            if type(tokens) is int:
                row["output_tokens"] = tokens
            return
        if len(row["reply"]) > 8192:
            raise Failure("oversized_reply")
    raise Failure("incomplete_response")


def request(address, token, question):
    start = time.monotonic()
    row = dict(question, created=None, completed=None, reply="")
    numeric = "expected_count" in question
    limit = 90 if numeric else 30
    payload = {"model": ROUTE, "stream": True, "store": False, "input": question["prompt"],
               "reasoning": {"effort": "high" if numeric else "low"}}
    if not numeric:
        parts = [{"type": "input_text", "text": question["prompt"]}]
        if "audio_url" in question:
            parts.append({"type": "input_audio", "audio_url": question["audio_url"]})
        payload.update(instructions=question["instructions"],
                       input=[{"type": "message", "role": "user", "content": parts}])
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json",
               "Accept": "text/event-stream"}
    try:
        with closing(HTTPConnection(*address, timeout=limit)) as conn:
            conn.connect()
            # Socket timeouts alone do not bound a stream with continuous keepalives.
            sock = conn.sock

            def interrupt():
                with suppress(OSError):
                    sock.shutdown(socket.SHUT_RDWR)

            timer = threading.Timer(limit, interrupt)
            timer.start()
            try:
                conn.request("POST", "/v1/responses", json.dumps(payload), headers)
                with conn.getresponse() as response:
                    receive(response, row)
            finally:
                timer.cancel()
    except Failure as exc:
        row["error"] = str(exc)
    except TimeoutError:
        row["error"] = "timeout"
    except (OSError, HTTPException):
        row["error"] = "request_failed"
    except (ValueError, TypeError, KeyError, AttributeError):
        row["error"] = "invalid_stream"
    row["ms"] = round(1000 * (time.monotonic() - start))
    if row["ms"] >= limit * 1000:
        row["error"] = "timeout"
    reply = row["reply"]
    if isinstance(reply, str) and len(reply) > 8192:
        row.update(reply="", error="oversized_reply")
    elif (not isinstance(reply, str) or token in reply
            or re.search(r"@|://|\bbearer\b|\b(?:sk-|mpk-|authorization|password|api[_ -]?key)", reply, re.I)):
        row.update(reply="", error="unsafe_reply")
    return row


def signals():
    buf = io.BytesIO()
    with wave.open(buf, "wb") as audio:
        audio.setparams((1, 2, 16000, 0, "NONE", ""))
        for freq in (440, 880):
            samples = (int(12000 * math.sin(math.tau * freq * i / 16000)) for i in range(4000))
            audio.writeframes(struct.pack("<4000h", *samples))
    return [
        {"instructions": "Answer with just OK.", "prompt": "hi"},
        {"instructions": "Describe the clip in fewer than 12 words.", "prompt": "What do you hear?",
         "audio_url": "data:audio/wav;base64," + base64.b64encode(buf.getvalue()).decode()},
    ]


def challenges():
    for start in range(265, 316, 25):
        count = start + secrets.randbelow(20)
        yield {"expected_count": count, "prompt": (
            f"Choose {count} integers from 1 to 355 inclusive. Make each choice independently "
            "and intuitively. Duplicates are fine. Do not sort or use patterns, tools, code or a "
            "random generator. Reply with only the numbers separated by spaces."
        )}


def check_signal(stage, rows):
    text, audio = rows
    if not re.fullmatch(r"\s*ok[.!]?\s*", text["reply"], re.I):
        raise Failure("unexpected_text_reply")
    reply = audio["reply"].lower().replace("’", "'")
    reason = audio.get("error")
    if not reason and re.search(
        r"no (?:audio|sound)|(?:cannot|can't|unable|don't|didn't|not able|do not|did not) "
        r"(?:to )?(?:listen|hear|access|receive|process|play|see|detect|have access)|not (?:provided|attached)|"
        r"听不到|没有(?:收到)?音频|无法(?:听|访问|播放|读取|处理)|未收到音频", reply
    ):
        reason = "audio_ignored_in_reply"
    elif not reason and not re.search(
        r"beep|tone|pitch|chime|sine|hz|sound|buzz|chirp|whistle|note|hum|pulse|rising|"
        r"higher|frequency|音调|声音|哔|滴|蜂鸣|频率|提示音", reply
    ):
        reason = "ambiguous_audio_reply"
    stage["audio_status"] = "uncertain" if reason == "ambiguous_audio_reply" else "degraded" if reason else "ok"
    stage["reasons"] = [reason] if reason else []
    if stage["top_p_status"] == "degraded":
        stage["reasons"].append("top_p_deviated")
    if "degraded" in (stage["audio_status"], stage["top_p_status"]):
        return "degraded_signal"
    return "uncertain" if reason else "signal_ok"


def score(stage, rows):
    samples = [{"expected_count": r["expected_count"], "text": r["reply"]} for r in rows]
    if len(samples) != 3 or any(not re.fullmatch(r"[0-9,，;、\s]+", s["text"]) for s in samples):
        raise Failure("invalid_number_sample")
    if len({tuple(re.findall(r"\d+", s["text"])) for s in samples}) != 3:
        raise Failure("duplicate_samples")
    env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "SystemRoot", "USERPROFILE") if k in os.environ}
    env.update(FPD_NO_UPDATE_CHECK="1", NO_UPDATE_NOTIFIER="1")
    if GUARD_CACHE.is_dir():
        env["npm_config_cache"] = str(GUARD_CACHE)
    stage["detector_cache"] = "guard" if "npm_config_cache" in env else "default"
    failed = False
    with tempfile.TemporaryDirectory() as folder:
        Path(folder, "answers.json").write_text(json.dumps(samples), encoding="utf-8")
        try:
            output = invoke(["npm", "exec", "--offline", "--ignore-scripts", "--yes",
                             "--package=" + DETECTOR, "--", "fpd", "--input", "answers.json",
                             "--no-update-check", "--json"], cwd=folder, env=env, timeout=20)
        except subprocess.TimeoutExpired:
            raise Failure("detector_timeout") from None
        except subprocess.CalledProcessError as exc:
            if b"ENOTCACHED" in exc.stderr:
                stage["cache_miss"] = True
            # fpd exits 1 with a complete diagnostic report for unscorable samples.
            if exc.returncode != 1 or not exc.output:
                raise Failure("detector_unavailable") from None
            output, failed = exc.output, True
        except OSError:
            raise Failure("detector_unavailable") from None
    try:
        report = json.loads(output)
    except ValueError:
        raise Failure("invalid_fingerprint") from None
    analysis, bank = report["analysis"], report["bank"]
    if type(bank["models"]) is not int or not re.fullmatch(r"[0-9a-f]{64}", bank["reference_sha256"]):
        raise Failure("invalid_fingerprint")
    stage.update(bank_version=bank["reference_sha256"], bank_size=bank["models"])
    diagnostics = analysis["diagnostics"]
    if (failed or report.get("cancelled") or report.get("scored_rounds", 1) != 1
            or analysis["used_outputs"] != 3 or len(diagnostics) != 3 or
            any(not r["accepted"] or r["raw_out_of_range_count"] > r["parsed_numbers"] * 0.02
                for r in diagnostics)):
        raise Failure("insufficient_fingerprint")
    ranking = analysis["results"]
    if not ranking or any(not re.fullmatch(r"[a-zA-Z0-9._/+:\-]{1,100}", r["model"])
                          or not 0 <= r["probability"] <= 1 for r in ranking):
        raise Failure("invalid_fingerprint")
    leader = ranking[0]
    support = sum(r["probability"] for r in ranking if r["model"] in EXPECTED)
    stage.update(valid=3,
                 top=[[r["model"], round(100 * r["probability"], 2)] for r in ranking[:3]],
                 expected_group_pct=round(100 * support, 2),
                 requested_rank=next((i for i, r in enumerate(ranking, 1) if r["model"] == MODEL), None))
    if (leader["model"] in MISMATCH and leader["probability"] >= LIMITS["luna_min"]
            and support <= LIMITS["astra_max"]):
        return "switch_recommended"
    if leader["model"] in EXPECTED and support >= LIMITS["expected_min"]:
        return "consistent"
    return "uncertain"


class Incident:
    def __init__(self):
        self.stages = []
        self.begin("L1")

    def finish(self):
        self.stages[-1]["elapsed_ms"] = round((time.monotonic() - self.start) * 1000)

    def begin(self, level):
        if self.stages:
            self.finish()
        self.start = time.monotonic()
        stage = {"level": level, "started_at": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                 "requested": MODEL, "threshold_version": "astra-guard-v1", "decision": "inconclusive",
                 "effort": "low" if level == "L1" else "high"}
        if level != "L1":
            stage.update(detector=DETECTOR, bank_version=DETECTOR, thresholds=LIMITS)
        self.stages.append(stage)
        return stage

    def collect(self, key, questions):
        stage = self.stages[-1]
        first = stage["level"] == "L1"
        with ThreadPoolExecutor(max_workers=len(questions)) as pool:
            rows = list(pool.map(lambda q: request(self.address, key, q), questions))
        if first:
            stage["probes"] = dict(zip(("text", "audio"), rows))
        else:
            stage["samples"] = rows
        errors = [r["error"] for r in rows if "error" in r and r["error"] != "audio_rejected"]
        if errors:
            raise Failure("account_not_routable" if "account_not_routable" in errors else errors[0])
        abnormal = any(r[k] not in (None, 1) for r in rows for k in ("created", "completed"))
        stage["top_p_status"] = "degraded" if abnormal else "ok"
        stage["decision"] = check_signal(stage, rows) if first else score(stage, rows)
        if any(key in name for name, _ in stage.get("top", [])):
            del stage["top"]
            raise Failure("invalid_fingerprint")
        return stage["decision"]

    def probe(self, account, control):
        self.address = endpoint()
        accounts = magpie("accounts", "codex")
        with scoped_key(accounts, account, self.stages) as token:
            signal_result = self.collect(token, signals())
            second = self.begin("L2")
            questions = list(challenges())
            match = self.collect(token, questions)
        bad = signal_result == "degraded_signal"
        normal = signal_result == "signal_ok"
        mismatch = match == "switch_recommended"
        anomalous = bad or second["top_p_status"] == "degraded"
        if bad and mismatch:
            return "confirmed"
        if normal and match == "consistent" and not anomalous:
            return "clear"
        conflict = (normal and mismatch) or (anomalous and match == "consistent")
        if not conflict:
            return "suspect" if mismatch or anomalous else "inconclusive"

        third = self.begin("L3")
        if not control or control == account:
            third.update(decision="skipped", reason="same_account" if control else "control_not_provided")
            return "suspect"
        with scoped_key(accounts, control, self.stages) as token:
            baseline = self.collect(token, questions)
        if second["bank_version"] != third["bank_version"]:
            raise Failure("bank_mismatch")
        answers = [{tuple(re.findall(r"\d+", r["reply"])) for r in s["samples"]} for s in (second, third)]
        if answers[0] & answers[1]:
            raise Failure("shared_answer")
        if baseline != "consistent" or third["top_p_status"] != "ok":
            third["reason"] = "control_not_healthy"
            return "suspect"
        return "confirmed" if mismatch else "suspect"


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        raise Failure("invalid_arguments")


def main():
    parser = Arguments(add_help=False, allow_abbrev=False)
    parser.add_argument("--model", choices=[MODEL], required=True, action="append")
    parser.add_argument("--account", required=True, action="append", type=str.lower)
    parser.add_argument("--control", action="append", type=str.lower, default=[])
    result = Incident()
    verdict = "inconclusive"
    try:
        args = parser.parse_args()
        if (len(args.model) != 1 or len(args.account) != 1 or len(args.control) > 1 or
                any(not re.fullmatch(r"[a-z0-9+_.%-]+@[a-z0-9.-]+", x) for x in args.account + args.control)):
            raise Failure("invalid_arguments")
        verdict = result.probe(args.account[0], next(iter(args.control), None))
    except Failure as exc:
        result.stages[-1].update(decision="inconclusive", reason=str(exc))
    except KeyboardInterrupt:
        result.stages[-1].update(decision="inconclusive", reason="interrupted")
    except subprocess.TimeoutExpired:
        result.stages[-1].update(decision="inconclusive", reason="timeout")
    except Exception:
        result.stages[-1].update(decision="inconclusive", reason="invalid_response")
    result.finish()
    print(json.dumps({"version": 1, "verdict": verdict, "stages": result.stages}, allow_nan=False))


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    main()
