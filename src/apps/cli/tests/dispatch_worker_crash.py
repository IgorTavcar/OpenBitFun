"""Run with python3 dispatch_worker_crash.py /path/to/openbitfun on Unix."""
import argparse
import json
import os
import signal
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class FixtureModel(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        delta, finish = {"content": "fixture"}, "stop"
        if any(t["function"]["name"] == "Read" for t in body.get("tools", [])):
            self.server.turn_requests += 1
            if any(m.get("tool_call_id") == "crash-call" for m in body["messages"]):
                self.server.has_result.set()
                self.server.release.wait(45)
                return
            name, args = ("Read", {"file_path": "proof.txt"}) if self.server.pending else (
                "ExecCommand", {"cmd": "printf 'ticket\\n' >> tickets"})
            delta = {"tool_calls": [{"id": "crash-call", "index": 0, "type": "function",
                                     "function": {"name": name, "arguments": json.dumps(args)}}]}
            finish = "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for chunk, reason in [(delta, None), ({}, finish)]:
            payload = {"id": "fixture", "object": "chat.completion.chunk", "model": "fixture",
                       "choices": [{"index": 0, "delta": chunk, "finish_reason": reason}]}
            self.wfile.write(("data: " + json.dumps(payload) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def run_case(binary, root, model, pending):
    user, home, workspace = (root / part for part in ("user", "home", "workspace"))
    home.mkdir()
    config_dir = workspace / ".openbitfun" / "config"
    config_dir.mkdir(parents=True)
    (workspace / "proof.txt").write_text("unique proof")
    (config_dir / "tool_permissions.json").write_text(json.dumps(
        {"rules": [{"action": action, "resource": "*", "effect": "ask"}
                   for action in ("read", "bash")]}))
    env = dict(PATH=os.environ["PATH"], HOME=str(home), USERPROFILE=str(home),
               XDG_CONFIG_HOME=str(user), OPENBITFUN_E2E_STORAGE_GUARD="1",
               OPENBITFUN_HOME=str(home), OPENBITFUN_USER_ROOT=str(user),
               OPENBITFUN_E2E_HOME=str(home), OPENBITFUN_E2E_USER_ROOT=str(user))

    def dispatch(command, payload=None, expect_error=False):
        proc = subprocess.run([binary, "dispatch", command], cwd=workspace, env=env,
                              input=json.dumps(payload or {}), capture_output=True,
                              text=True, timeout=15)
        if expect_error:
            assert proc.returncode and "terminal" in (proc.stderr + proc.stdout).lower(), proc
            return
        if proc.returncode:
            raise RuntimeError(f"{command}: {proc.stderr[-1200:]} {proc.stdout[-600:]}")
        return json.loads(proc.stdout)

    probe = dispatch("probe")
    settings = user / "config" / "app.json"
    cfg = json.loads(settings.read_text())
    cfg["ai"]["tool_presentation_mode"] = "native"
    cfg["ai"]["enable_deferred_tool_loading"] = False
    cfg["ai"]["models"] = [dict(id="fixture", name="fixture", provider="openai",
                                model_name="fixture", api_key="fixture", enabled=True,
                                base_url=f"http://127.0.0.1:{model.server_port}/v1",
                                context_window=65536)]
    cfg["ai"]["default_models"]["primary"] = "fixture"
    settings.write_text(json.dumps(cfg))
    job, session = str(uuid.uuid4()), str(uuid.uuid4())
    request = dict(jobId=job, sessionId=session, workspacePath=str(workspace),
                   model="fixture", agentType="Standard", prompt="Run the fixture tool.",
                   approvalPolicy="remote",
                   protocolVersion=probe["protocolVersion"])
    directory = home / "dispatch" / "jobs" / job
    pid_file = directory / "job.pid"

    def stop_worker():
        pid = int(pid_file.read_text())
        args = subprocess.check_output(["ps", "-ww", "-p", str(pid), "-o", "args="], text=True)
        if pid <= 1 or args.split()[-4:] != ["dispatch", "__run", "--job", job]:
            raise RuntimeError("Unexpected worker identity: " + args)
        os.kill(pid, signal.SIGKILL)

    def observe(condition):
        deadline = time.monotonic() + 30
        while True:
            state = dispatch("status", {"jobId": job})
            if condition(state):
                return state
            if state["state"] in ("failed", "succeeded", "cancelled") or time.monotonic() > deadline:
                raise RuntimeError(f"Missed worker checkpoint: state={state['state']}, "
                                   f"error={state.get('lastError')}, model calls={model.turn_requests}")
            time.sleep(0.1)

    model.pending, model.turn_requests = pending, 0
    model.has_result, model.release = threading.Event(), threading.Event()
    try:
        accepted = dispatch("submit", request)
        assert accepted["accepted"] and accepted["sessionId"] == session
        status = observe(lambda s: s.get("pendingPermissions") or model.has_result.is_set())
        if not pending and status.get("pendingPermissions"):
            for prompt in status["pendingPermissions"]:
                answer = dispatch("answer", dict(jobId=job, requestId=prompt["requestId"], reply="once"))
                assert answer["resolved"]
            observe(lambda _: model.has_result.is_set())
        turn = json.loads((directory / "state").read_text())["turnId"]
        assert turn
        if pending:
            permission = status["pendingPermissions"][0]
            assert permission["action"] == "read" and permission["toolCallId"] == "crash-call", permission
        tickets = workspace / "tickets"
        if not pending:
            assert tickets.read_text().splitlines() == ["ticket"], "write must precede the crash"
        stop_worker()
        terminal = observe(lambda s: s["state"] == "failed")
        assert terminal["lastError"] and not terminal["pendingPermissions"], terminal
        if pending:
            dispatch("answer", dict(jobId=job, requestId=permission["requestId"], reply="once"),
                     expect_error=True)
        duplicate = dispatch("submit", request)
        assert duplicate["state"] == "failed" and duplicate["sessionId"] == session, duplicate
        assert json.loads((directory / "state").read_text())["turnId"] == turn
        assert not pid_file.exists()
        assert (tickets.read_text().splitlines() if tickets.exists() else []) == ([] if pending else ["ticket"])
        assert model.turn_requests == (1 if pending else 2), model.turn_requests
        print(f"{probe['cliVersion']} {'pending approval' if pending else 'after write'}: passed", flush=True)
    finally:
        if pid_file.exists():
            dispatch("cancel", {"jobId": job})
        model.release.set()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--case", choices=["pending", "written", "both"], default="both")
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), FixtureModel) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for case in ("written", "pending"):
                if options.case in (case, "both"):
                    with tempfile.TemporaryDirectory(prefix="dispatch-worker-") as directory:
                        run_case(options.binary.resolve(), Path(directory), server, case == "pending")
        finally:
            server.shutdown()
