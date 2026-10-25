"""Drive the staged EU4 range editor with the real C++ geographic BFS.

Development UI validation only: no army orders, save writes or task persistence.
Left click changes prototype UI state; right click edits and previews a draft.
Only the copied executable under work/game-stage is accepted.
"""
import argparse
import hashlib
import json
from pathlib import Path
import queue
import threading
import time

from core_client import CoreClient
from inspect_baseline import APPROVED_SHA256
from probe_runtime import PendingCall, TargetExitWatch, cleanup_session, process_path
from range_demo import preview_world


def calculate_scope(dll, geography, request):
    intent = request["intent"]
    if int(geography["armyId"], 16) != int(intent["armyId"], 16):
        raise ValueError("Selected army changed during preview")
    world = preview_world(geography, request["revision"])
    with CoreClient(dll, geography["armyId"], 0) as core:
        province_ids = core.preview_from(world, intent["centerProvinceId"], intent["radius"])
        if not province_ids or core.configuration().enabled:
            raise RuntimeError("Range-only preview returned invalid scope/state")
    return {"revision": request["revision"], "armyId": intent["armyId"],
            "centerProvinceId": intent["centerProvinceId"], "radius": intent["radius"],
            "provinceIds": province_ids}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--dll", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--seconds", type=int, default=300)
    parser.add_argument("--stop-file", type=Path)
    args = parser.parse_args()
    if not 1 <= args.seconds <= 1800:
        parser.error("seconds must be within 1..1800")
    exe = args.exe.resolve(strict=True)
    if "/work/game-stage/" not in exe.as_posix().lower():
        parser.error("Only the isolated work/game-stage is supported")
    if process_path(args.pid) != exe or hashlib.sha256(exe.read_bytes()).hexdigest() != APPROVED_SHA256:
        raise RuntimeError("Process/executable identity mismatch")
    if args.stop_file and args.stop_file.exists():
        parser.error("Stop file already exists; choose a fresh path")
    source = "const PROBE_CONFIG=" + json.dumps({"path": str(exe), "settings": True}) + ";\n"
    folder = Path(__file__).resolve().parent
    for name in ("native_geography.js", "native_settings_module.js", "native_range_preview.js"):
        source += (folder / name).read_text(encoding="utf-8") + "\n"
    import frida
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x", encoding="utf-8", buffering=1) as stream:
        lock = threading.Lock()
        requests = queue.Queue()

        def report(event, **details):
            line = json.dumps({"event": event, **details}, default=str)
            with lock:
                if not stream.closed:
                    stream.write(line + "\n")
            if event != "native":
                print(line, flush=True)

        def on_message(message, _):
            report("native", data=message)
            payload = message.get("payload", {}) if message.get("type") == "send" else {}
            if payload.get("event") == "preview-request":
                requests.put(payload)

        watch = TargetExitWatch(args.pid)
        session = frida.attach(args.pid)
        script = None
        try:
            script = session.create_script(source)
            script.on("message", on_message)
            PendingCall("load", script.load).result(15)
            installed = PendingCall("status", script.exports_sync.status).result(5)
            if installed.get("installationReady") is not True:
                raise RuntimeError("Native preview installation failed: " + str(installed.get("installationError")))
            report("ready", pid=args.pid, sha256=APPROVED_SHA256, orders_permitted=False)
            deadline = time.monotonic() + args.seconds
            while time.monotonic() < deadline and not watch.exited():
                if args.stop_file and args.stop_file.exists():
                    break
                try:
                    request = requests.get(timeout=.25)
                except queue.Empty:
                    continue
                # Only the newest intent matters. Native revision validation also
                # rejects changes arriving while geography/BFS/render are running.
                while True:
                    try:
                        request = requests.get_nowait()
                    except queue.Empty:
                        break
                if request.get("intent") is None:
                    report("preview-cleared", revision=request["revision"])
                    continue
                try:
                    guard = {"revision": request["revision"], "armyId": request["intent"]["armyId"]}
                    geography = PendingCall("geography", lambda: script.exports_sync.geography(guard)).result(30)
                    scope = calculate_scope(args.dll, geography, request)
                    result = PendingCall("enable", lambda: script.exports_sync.enable(scope)).result(15)
                    report("preview", revision=request["revision"], center=scope["centerProvinceId"],
                           radius=scope["radius"], count=len(scope["provinceIds"]), native=result)
                except Exception as error:
                    report("preview-rejected", revision=request["revision"], error=str(error))
        finally:
            cleanup_session(session, script, dispose_required=True, timeout=15,
                            target_exited=watch.exited, report=report)
            watch.close()


if __name__ == "__main__":
    main()
