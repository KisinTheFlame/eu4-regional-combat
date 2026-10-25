"""Bounded, opt-in instrumentation of the approved isolated EU4 executable.

Requires the development-only Python frida package. Never launches the game or
writes its executable/save files. Read-only probes instrument native code;
the explicitly selected UI prototype can register native callbacks, and
--enable-preview invokes the declared native map-mode/color prototype.
Pinned prototypes require --dispose-rpc. Cleanup must be confirmed before
unload/detach. If cleanup cannot be proved, this host retains its connection
and visibly waits for the owned target to exit; it never terminates the game.
"""
import argparse
import ctypes
from ctypes import wintypes
import hashlib
import json
from pathlib import Path
import threading
import time

from inspect_baseline import APPROVED_SHA256, parse_pe


class CallTimeout(TimeoutError):
    def __init__(self, call):
        super().__init__(f"{call.label} timed out; the underlying call is still pending")
        self.call = call


class PendingCall:
    """Bound host waiting without pretending to cancel a native/RPC operation."""
    def __init__(self, label, operation):
        self.label = label
        self.done = threading.Event()
        self.value = None
        self.error = None

        def invoke():
            try:
                self.value = operation()
            except BaseException as error:
                self.error = error
            finally:
                self.done.set()

        self.thread = threading.Thread(target=invoke, name=f"probe-{label}", daemon=True)
        self.thread.start()

    def result(self, timeout):
        if not self.done.wait(timeout):
            raise CallTimeout(self)
        if self.error is not None:
            raise self.error
        return self.value


def disposal_confirmed(result):
    # UI probe returns true; range preview returns its stopped/restoration proof.
    return result is True or (
        isinstance(result, dict) and result.get("stopped") is True
        and result.get("restorationSuccessful") is not False
    )


def wait_for_target_exit(target_exited, report, pending_dispose=None, poll_seconds=0.25):
    """Keep the session owned while a timed-out dispose finishes or target exits."""
    report("cleanup-wait", message="Cleanup is unconfirmed. Keeping the connection open; "
           "restore UI updates for a pending dispose, or close the owned isolated game. "
           "No unload/detach will be attempted without proof.")
    next_notice = time.monotonic() + 10
    while not target_exited():
        if pending_dispose is not None and pending_dispose.done.is_set():
            try:
                result = pending_dispose.result(0)
                if disposal_confirmed(result):
                    report("dispose-complete-late", result=result)
                    return True
                report("dispose-unconfirmed-late", result=result)
            except BaseException as error:
                report("dispose-failed-late", error=str(error))
            pending_dispose = None
        try:
            time.sleep(poll_seconds)
        except KeyboardInterrupt:
            report("cleanup-interrupt", message="Cannot safely abandon live callbacks; "
                   "connection retained until confirmed cleanup or target exit.")
        if time.monotonic() >= next_notice:
            report("cleanup-waiting", message="Target is still running; connection retained.")
            next_notice = time.monotonic() + 10
    report("target-exited", message="Target exited; no explicit unload/detach is needed.")
    return False


def cleanup_session(session, script, *, dispose_required, timeout, target_exited, report):
    if target_exited():
        report("target-exited", message="Target already exited before cleanup.")
        return
    if script is not None and dispose_required:
        report("dispose-start", message="Waiting for declared native/UI cleanup RPC")
        pending = None
        confirmed = False
        try:
            pending = PendingCall("dispose", lambda: script.exports_sync.dispose())
            result = pending.result(timeout)
            confirmed = disposal_confirmed(result)
            report("dispose-result", result=result, confirmed=confirmed)
            pending = None
        except CallTimeout as error:
            report("dispose-timeout", error=str(error))
        except BaseException as error:
            report("dispose-error", error=str(error))
            pending = None
        if not confirmed:
            try:
                status = PendingCall("status", lambda: script.exports_sync.status()).result(min(timeout, 3))
                report("cleanup-status", status=status)
            except BaseException as error:
                report("cleanup-status-error", error=str(error))
            if not wait_for_target_exit(target_exited, report, pending):
                return
    # Reached only after disposal proof, or for explicitly non-pinned probes.
    for label, operation in ([('unload', script.unload)] if script is not None else []) + [('detach', session.detach)]:
        if target_exited():
            report("target-exited", message=f"Target exited before {label}.")
            return
        try:
            PendingCall(label, operation).result(timeout)
            report(label + "-complete")
        except BaseException as error:
            report(label + "-error", error=str(error))
            wait_for_target_exit(target_exited, report)
            return


def run_probe_session(session, source, *, dispose_required, enable_preview, seconds,
                      timeout, target_exited, report, on_message):
    """Own script lifetime, including partially failed loads and enable failures."""
    script = None
    failure = None
    try:
        script = session.create_script(source)
        script.on("message", on_message)
        PendingCall("load", script.load).result(timeout)
        report("loaded")
        if enable_preview:
            try:
                result = PendingCall("enable", lambda: script.exports_sync.enable()).result(timeout)
                report("enabled", result=result)
            except CallTimeout:
                # This RPC only cancels queued work; it never interrupts a native call.
                try:
                    result = PendingCall("cancelpending", lambda: script.exports_sync.cancelpending()).result(min(timeout, 3))
                    report("cancel-pending-result", result=result)
                except BaseException as error:
                    report("cancel-pending-error", error=str(error))
                raise
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline and not target_exited():
            time.sleep(min(0.25, max(0, deadline - time.monotonic())))
    except BaseException as error:
        failure = error
        report("probe-error", error=str(error), errorType=type(error).__name__)
    finally:
        cleanup_session(session, script, dispose_required=dispose_required,
                        timeout=timeout, target_exited=target_exited, report=report)
    if failure is not None:
        raise failure


class TargetExitWatch:
    """A retained Windows process handle avoids PID reuse during cleanup waits."""
    def __init__(self, pid):
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        self.kernel.OpenProcess.restype = wintypes.HANDLE
        self.kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        self.kernel.WaitForSingleObject.restype = wintypes.DWORD
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.handle = self.kernel.OpenProcess(0x100000, False, pid)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())

    def exited(self):
        result = self.kernel.WaitForSingleObject(self.handle, 0)
        if result == 0xFFFFFFFF:
            raise ctypes.WinError(ctypes.get_last_error())
        return result == 0

    def close(self):
        self.kernel.CloseHandle(self.handle)


def process_path(pid):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD,
                                               wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x1000, False, pid)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        buffer = ctypes.create_unicode_buffer(32768)
        length = wintypes.DWORD(len(buffer))
        if not kernel.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(length)):
            raise ctypes.WinError(ctypes.get_last_error())
        return Path(buffer.value).resolve()
    finally:
        kernel.CloseHandle(handle)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--script", type=Path, default=Path(__file__).with_name("native_probe.js"))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--seconds", type=int, default=60)
    parser.add_argument("--dispose-rpc", action="store_true",
                        help="Require successful declared native/UI disposal before unload/detach")
    parser.add_argument("--enable-preview", action="store_true",
                        help="Enable the explicitly selected two-province rendering prototype")
    parser.add_argument("--rpc-timeout", type=float, default=15,
                        help="Seconds to wait per lifecycle call before reporting/holding the connection")
    args = parser.parse_args()
    if not 1 <= args.seconds <= 600:
        parser.error("seconds must be 1..600")
    if not 0 < args.rpc_timeout <= 120:
        parser.error("rpc-timeout must be greater than 0 and at most 120")
    if args.script.name in ('native_ui_probe.js', 'native_range_preview.js',
                            'native_settings_probe.js', 'native_route_probe.js') and not args.dispose_rpc:
        parser.error("Pinned native UI/preview prototypes require --dispose-rpc")
    if args.enable_preview and (not args.dispose_rpc or args.script.name != 'native_range_preview.js'):
        parser.error("Preview requires native_range_preview.js and --dispose-rpc")
    expected = args.exe.resolve(strict=True)
    if process_path(args.pid) != expected:
        raise RuntimeError("PID does not name the explicitly selected executable")
    data = expected.read_bytes()
    if hashlib.sha256(data).hexdigest() != APPROVED_SHA256:
        raise RuntimeError("Unapproved executable: refusing instrumentation")
    layout = parse_pe(data)
    # Compare each probe entry before Interceptor modifies anything. These first
    # 16 bytes contain no image-base relocation in this exact approved build.
    locations = [0x144fb00, 0x144f560, 0x147e670, 0x1c9d30, 0xd50340, 0xd4fcb0]
    spans = []
    for rva in locations:
        section = next(s for s in layout["sections"]
                       if int(s["rva"], 16) <= rva and rva + 16 <= int(s["rva"], 16) + s["raw_size"])
        offset = section["raw_offset"] + rva - int(section["rva"], 16)
        spans.append({"rva": rva, "bytes": data[offset:offset+16].hex()})
    output = args.output.resolve()
    if output in (expected, args.script.resolve()):
        raise RuntimeError("Output overlaps an input")
    source = "const PROBE_CONFIG = " + json.dumps({"path": str(expected), "spans": spans}) + ";\n"
    source += args.script.read_text(encoding="utf-8")
    import frida
    output.parent.mkdir(parents=True, exist_ok=True)
    # CREATE_NEW protects any existing trace or accidentally selected save file.
    with output.open("x", encoding="utf-8", buffering=1) as stream:
        stream.write(json.dumps({"kind": "identity", "pid": args.pid, "exe": str(expected),
                                 "sha256": APPROVED_SHA256, "frida": frida.__version__}) + "\n")
        log_lock = threading.Lock()

        def write_record(record):
            with log_lock:
                if not stream.closed:
                    stream.write(json.dumps(record, default=str) + "\n")

        def report(event, **details):
            record = {"kind": "lifecycle", "event": event, **details}
            write_record(record)
            print(json.dumps(record, default=str), flush=True)

        watch = TargetExitWatch(args.pid)
        try:
            session = frida.attach(args.pid)
            print(f"Attached PID {args.pid}; trace: {output}", flush=True)
            run_probe_session(session, source, dispose_required=args.dispose_rpc,
                              enable_preview=args.enable_preview, seconds=args.seconds,
                              timeout=args.rpc_timeout, target_exited=watch.exited,
                              report=report, on_message=lambda message, _: write_record(message))
            print("Target exited" if watch.exited() else "Detached; game left running", flush=True)
        finally:
            watch.close()


if __name__ == "__main__":
    main()
