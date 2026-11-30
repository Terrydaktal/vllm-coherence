"""Maintain an authenticated SSH connection without blocking Pi history restore."""

import argparse
import json
import os
import selectors
import signal
import stat
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

SCHEMA = "coherence.pi.backend-connection.v1"
MODEL = "qwen3.8-27b-uncensored-mxfp4-public-snapshot-candidate"
STAGES = {
    "authenticate": "Authenticate deployed backend",
    "readiness": "Check backend readiness",
    "tunnel": "Connect local SSH tunnel",
    "warmup": "Warm backend kernels",
}


def process_start(pid):
    try:
        value = Path(f"/proc/{pid}/stat").read_text()
        fields = value[value.rfind(")") + 2 :].split()
        return None if fields[0] == "Z" else fields[19]
    except (OSError, IndexError):
        return None


def publish(path, record):
    parent = path.parent.lstat()
    if (
        not stat.S_ISDIR(parent.st_mode)
        or parent.st_uid != os.getuid()
        or stat.S_IMODE(parent.st_mode) != 0o700
    ):
        raise ValueError("unsafe connection state directory")
    if path.exists() or path.is_symlink():
        existing = path.lstat()
        if (
            not stat.S_ISREG(existing.st_mode)
            or existing.st_uid != os.getuid()
            or existing.st_nlink != 1
        ):
            raise ValueError("unsafe connection state file")
    descriptor, temporary = tempfile.mkstemp(prefix=".status-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w") as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(record, stream, separators=(",", ":"))
            stream.write("\n")
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def endpoint_ready(port, context_window=None):
    # No redirects, proxies, conversation data, authentication headers or model
    # requests. The connection worker already authenticated the remote release.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *_args, **_kwargs):
            return None

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    header = "x-qwen-verify-readiness"
    for route in ("/v1/models", "/health"):
        try:
            url = f"http://127.0.0.1:{port}{route}"
            headers = {header: "1"} if route == "/v1/models" else {}
            request = urllib.request.Request(url, headers=headers)
            with opener.open(request, timeout=0.8) as response:
                if response.status != 200 or response.url != url:
                    return False
                data = response.read(65537)
                if len(data) > 65536:
                    return False
                if route == "/v1/models":
                    value = json.loads(data)
                    models = value.get("data") if isinstance(value, dict) else None
                    if (
                        not isinstance(models, list)
                        or len(models) != 1
                        or not isinstance(models[0], dict)
                        or models[0].get("id") != MODEL
                        or (
                            context_window is not None
                            and models[0].get("max_model_len")
                            not in (None, context_window)
                        )
                    ):
                        return False
                    if response.headers.get(header) == "1":
                        return True
        except (OSError, ValueError, urllib.error.URLError):
            return False
    return True


def failure_kind(output):
    """Classify observed transport failures without recording arbitrary output."""
    if b"hash mismatch" in output or b"missing or unsafe" in output:
        return "release_mismatch"
    if b"container differs" in output or b"unowned endpoint" in output:
        return "lane_mismatch"
    if b"not running" in output:
        return "backend_stopped"
    if b"Permission denied" in output or b"Host key verification failed" in output:
        return "authentication_failed"
    if b"ssh:" in output and any(
        value in output
        for value in (
            b"Connection timed out",
            b"Connection refused",
            b"No route to host",
            b"Could not resolve hostname",
            b"Network is unreachable",
        )
    ):
        return "host_unreachable"
    if (
        b"SSH tunnel" in output
        or b"forwarding failed" in output
        or b"local Radiance endpoint is unavailable" in output
    ):
        return "tunnel_failed"
    if b"warmup" in output:
        return "warmup_failed"
    return "connection_unavailable"


def failure_text(output):
    return {
        "release_mismatch": "Backend authentication failed: deployed release files differ. Use /backend status.",
        "lane_mismatch": "Backend authentication failed: the running lane is incompatible. Use /backend status.",
        "backend_stopped": "Backend offline. Use /backend start, then retry the request.",
        "authentication_failed": "SSH authentication failed. Check host access and /backend status.",
        "host_unreachable": "The backend host could not be reached. Check host access and /backend status.",
        "tunnel_failed": "The local SSH tunnel failed. The backend's state is unconfirmed; use /backend status.",
        "warmup_failed": "Backend warmup could not complete. Use /backend status before retrying.",
        "connection_unavailable": "Backend connection is unavailable. Use /backend status, then retry the request.",
    }[failure_kind(output)]


def terminate(child):
    if child is None:
        return
    # The helper and tunnel each have a private process group.
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        child.wait(timeout=3)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait(timeout=3)


def transport_process_group(interactive):
    if interactive:
        return {"process_group": 0}
    return {"start_new_session": True}


def start_tunnel(args, *, interactive=False):
    descriptor, path = tempfile.mkstemp(
        prefix=f"tunnel-{args.local_port}-", suffix=".log", dir=args.log_directory
    )
    with os.fdopen(descriptor, "wb") as log:
        child = subprocess.Popen(
            [
                "ssh", "-N", "-T",
                *([] if interactive else ["-o", "BatchMode=yes"]),
                "-o", "ConnectTimeout=5",
                "-o", "ServerAliveInterval=5",
                "-o", "ServerAliveCountMax=2",
                "-o", "ExitOnForwardFailure=yes",
                "-o", "ControlPath=none",
                "-o", "ControlMaster=no",
                "-o", "ForkAfterAuthentication=no",
                "-L", f"127.0.0.1:{args.local_port}:127.0.0.1:{args.remote_port}",
                "--", args.remote,
            ],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            **transport_process_group(interactive),
        )
    return child, Path(path)


def owns_listener(pid, port):
    # Wait for this SSH process to bind the port before allowing the helper to
    # send any requests through it.
    address = f"0100007F:{port:04X}"
    try:
        with open("/proc/net/tcp") as sockets:
            for line in sockets:
                fields = line.split()
                if len(fields) >= 10 and fields[1] == address and fields[3] == "0A":
                    target = f"socket:[{fields[9]}]"
                    break
            else:
                return False
        for descriptor in Path(f"/proc/{pid}/fd").iterdir():
            try:
                if os.readlink(descriptor) == target:
                    return True
            except FileNotFoundError:
                continue
    except OSError:
        pass
    return False


def close_worker(worker, selector):
    try:
        selector.unregister(worker.stdout)
    except KeyError:
        pass
    worker.stdin.close()
    worker.stdout.close()


class Connection:
    """Advance the authenticated tunnel lifecycle without owning the Pi process."""

    def __init__(self, args, foreground=None):
        own_start = process_start(os.getpid())
        if not own_start:
            raise ValueError("connection process identity is unavailable")
        self.args = args
        self.foreground = foreground
        self.allow_start = getattr(args, "allow_start", False)
        self.interactive = False
        self.foreground_pid = None
        self.closed = False
        self.worker = self.tunnel = self.tunnel_log = None
        self.next_attempt = self.next_health = self.next_update = 0
        self.attempt_started = self.listener_deadline = 0
        self.failures = self.health_failures = 0
        self.authenticated = self.listener_confirmed = False
        self.output = self.pending = b""
        self.record = {
            "schema": SCHEMA,
            "local_port": args.local_port,
            "supervisor_pid": os.getpid(),
            "supervisor_start_ticks": own_start,
            "state": "offline",
            "stage": "Backend offline",
            "connection_attempt": 0,
        }
        self._publish()  # Publish before starting network activity.
        self.selector = selectors.DefaultSelector()

    def _publish(self):
        self.record["updated_at_unix_ms"] = int(time.time() * 1000)
        publish(self.args.state, self.record)

    def _take_foreground(self, child):
        if not self.interactive or child.poll() is not None:
            return
        self.foreground_pid = child.pid
        self.foreground(child.pid)
        # The child can reach its first terminal read before tcsetpgrp returns.
        # Resume it in case the terminal stopped it while it was in the background.
        try:
            os.killpg(child.pid, signal.SIGCONT)
        except ProcessLookupError:
            pass

    def _restore_foreground(self):
        if self.foreground_pid is not None:
            self.foreground_pid = None
            self.foreground(None)

    def _start_attempt(self, now):
        args = self.args
        allow_start = self.allow_start and self.record["connection_attempt"] == 0
        self.interactive = allow_start and self.foreground is not None
        self.authenticated = self.listener_confirmed = False
        self.attempt_started = now
        self.output = self.pending = b""
        self.record.update(
            state="checking",
            stage=STAGES["authenticate"],
            connection_attempt=self.record["connection_attempt"] + 1,
            attempt_started_at_unix_ms=int(time.time() * 1000),
        )
        self.record.pop("next_retry_at_unix_ms", None)
        self.record.pop("error", None)
        self._publish()
        command = [str(args.launcher), "--supervised-backend-connection", "--no-install"]
        if not allow_start:
            command.append("--reuse-existing")
        command += ["--remote", args.remote, "--local-port", str(args.local_port)]
        try:
            self.worker = subprocess.Popen(
                command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                close_fds=True,
                **transport_process_group(self.interactive),
            )
        except OSError:
            self._fail(now)
            return
        os.set_blocking(self.worker.stdout.fileno(), False)
        self.selector.register(self.worker.stdout, selectors.EVENT_READ)
        self._take_foreground(self.worker)

    def _read_handshake(self, timeout):
        for key, _events in self.selector.select(timeout):
            chunk = os.read(key.fd, 65536)
            if not chunk:
                self.selector.unregister(key.fileobj)
                continue
            self.output = (self.output + chunk)[-65536:]
            self.pending = (self.pending + chunk)[-65536:]
            while b"\n" in self.pending:
                line, self.pending = self.pending.split(b"\n", 1)
                if not line.startswith(b"COHERENCE_PI_CONNECTION_STAGE "):
                    continue
                phase = line.split(b" ", 1)[1].decode("ascii", errors="ignore")
                if phase in STAGES:
                    self.record.update(state="checking", stage=STAGES[phase])
                if phase == "tunnel" and self.tunnel is None:
                    try:
                        self.tunnel, self.tunnel_log = start_tunnel(
                            self.args, interactive=self.interactive
                        )
                    except OSError:
                        self.output += b"\nSSH tunnel could not start"
                        return False
                    self.listener_deadline = time.monotonic() + 20
                    self._take_foreground(self.tunnel)
        return True

    def _confirm_listener(self, now):
        if self.tunnel is None or self.listener_confirmed:
            return True
        if owns_listener(self.tunnel.pid, self.args.local_port):
            self._take_foreground(self.worker)
            try:
                self.worker.stdin.write(b"ready\n")
                self.worker.stdin.close()
            except BrokenPipeError:
                return False
            self.listener_confirmed = True
        elif now >= self.listener_deadline:
            self.output += b"\nSSH tunnel did not acquire the local listener"
            return False
        return True

    def _check_helper(self, now):
        if self.worker is None:
            return True
        if now - self.attempt_started > 16 * 60:
            return False
        if self.worker.poll() is None:
            return True
        if (
            self.worker.returncode != 0
            or not self.listener_confirmed
            or self.tunnel.poll() is not None
        ):
            return False
        close_worker(self.worker, self.selector)
        self.worker = None
        self._restore_foreground()
        self.interactive = False
        self.authenticated = True
        self.record.pop("error", None)
        self.record.pop("next_retry_at_unix_ms", None)
        self.failures = self.health_failures = 0
        self.next_health = self.next_update = 0
        return True

    def _probe_health(self, now):
        if not self.authenticated or now < self.next_health:
            return
        healthy = endpoint_ready(self.args.local_port, self.args.context_window)
        self.health_failures = 0 if healthy else self.health_failures + 1
        # API failures block new requests and leave the SSH process available
        # for any response already in progress.
        if self.health_failures >= 3:
            if self.record["state"] != "offline":
                self.record["last_failure_at_unix_ms"] = int(time.time() * 1000)
            self.record.update(
                state="offline",
                stage="Backend offline",
                error=failure_text(b""),
                failure_kind="health_failed",
            )
        elif healthy:
            self.record.update(
                state="ready",
                stage="Backend ready",
                last_ready_at_unix_ms=int(time.time() * 1000),
            )
            self.record.pop("error", None)
        self.next_health = now + 0.5

    def _stop_attempt(self):
        try:
            try:
                terminate(self.tunnel)
            finally:
                self.tunnel = self.tunnel_log = None
                if self.worker is not None:
                    try:
                        terminate(self.worker)
                    finally:
                        close_worker(self.worker, self.selector)
                        self.worker = None
        finally:
            self._restore_foreground()
            self.interactive = False
            self.authenticated = False

    def _fail(self, now):
        if self.tunnel_log is not None:
            try:
                with self.tunnel_log.open("rb") as log:
                    log.seek(max(0, os.fstat(log.fileno()).st_size - 65536))
                    self.output += log.read(65536)
            except OSError:
                pass
        self.failures += 1
        delay = min(10, self.failures)
        self.next_attempt = now + delay
        self.record.update(
            state="offline",
            stage="Backend offline",
            error=failure_text(self.output),
            failure_kind=failure_kind(self.output),
            last_failure_at_unix_ms=int(time.time() * 1000),
            next_retry_at_unix_ms=int(time.time() * 1000) + delay * 1000,
        )
        try:
            self._publish()
        finally:
            self._stop_attempt()

    def step(self, timeout=0.1):
        if self.closed:
            raise RuntimeError("connection is closed")
        now = time.monotonic()
        if self.worker is None and self.tunnel is None and now >= self.next_attempt:
            self._start_attempt(now)
        continuing = self._read_handshake(timeout)
        now = time.monotonic()
        if self.tunnel is not None and self.tunnel.poll() is not None:
            self.output += b"\nSSH tunnel exited"
            continuing = False
        if continuing and self._confirm_listener(now) and self._check_helper(now):
            self._probe_health(now)
        else:
            self._fail(now)
        if now >= self.next_update:
            self._publish()
            self.next_update = now + 0.5

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.record.update(state="offline", stage="Backend offline")
        self.record.pop("next_retry_at_unix_ms", None)
        try:
            self._publish()
        finally:
            try:
                self._stop_attempt()
            finally:
                self.selector.close()


def supervise(args):
    parent_start = process_start(args.parent_pid)
    if not parent_start:
        raise ValueError("connection process identity is unavailable")
    stopped = False

    def stop(_number, _frame):
        nonlocal stopped
        stopped = True

    handled = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    previous_handlers = {number: signal.signal(number, stop) for number in handled}
    try:
        connection = Connection(args)
        try:
            while not stopped and process_start(args.parent_pid) == parent_start:
                connection.step()
        finally:
            connection.close()
    finally:
        for number, handler in previous_handlers.items():
            signal.signal(number, handler)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--parent-pid", type=int, required=True)
    parser.add_argument("--launcher", type=Path, required=True)
    parser.add_argument("--remote", required=True)
    parser.add_argument("--local-port", type=int, required=True)
    parser.add_argument("--remote-port", type=int, default=8080)
    parser.add_argument("--log-directory", type=Path)
    parser.add_argument("--context-window", type=int)
    args = parser.parse_args()
    if (
        not args.state.is_absolute()
        or not args.launcher.is_absolute()
        or not 1 <= args.local_port <= 65535
        or not 1 <= args.remote_port <= 65535
    ):
        parser.error("absolute paths and a valid local port are required")
    if args.context_window is not None and args.context_window < 1:
        parser.error("context window must be positive")
    if args.log_directory is None:
        args.log_directory = args.state.parent
    supervise(args)


if __name__ == "__main__":
    main()
