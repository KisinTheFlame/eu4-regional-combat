"""Isolated EU4 geographic range preview; never enables automatic orders.

Requires a loaded, paused, copied single-player save and one selected player army.
Reads native geographic/access information, computes draft scope using the actual
C++ core DLL in this host, and displays that explicit set with the native preview.
The DLL is not loaded into EU4. No save or executable files are modified.
"""
import argparse
import hashlib
import json
from pathlib import Path
import threading
import time

from core_client import CoreClient
from inspect_baseline import APPROVED_SHA256
from probe_runtime import PendingCall, TargetExitWatch, cleanup_session, process_path


def preview_world(geography, revision):
    """Create a range-only paused DTO, with orders blocked and no route evidence."""
    if (geography.get("geography_complete") is not True
            or geography.get("targets_complete") is not False
            or geography.get("orders_permitted") is not False):
        raise ValueError("Expected explicitly range-only native data")
    return {
        "session_id": "range-demo/" + geography["world"],
        "snapshot_id": revision, "day": geography["day"],
        "complete": True, "paused": True,
        "army": {"key": {"id": geography["armyId"], "generation": 0},
                 "province": geography["origin"], "destination": None,
                 "in_battle": False, "retreating": False,
                 "movement_locked": False, "can_accept_orders": False},
        "provinces": geography["provinces"],
        "range_edges": geography["range_edges"], "enemies": [], "routes": None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--dll", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--radii", type=int, nargs="+", default=[3, 5, 7])
    parser.add_argument("--hold", type=float, default=8)
    args = parser.parse_args()
    if len(args.radii) > 16 or any(r < 0 or r > 100 for r in args.radii):
        parser.error("Provide 1..16 radii, each within 0..100")
    if not 1 <= args.hold <= 60:
        parser.error("hold must be within 1..60 seconds")
    exe = args.exe.resolve(strict=True)
    if "/work/game-stage/" not in exe.as_posix().lower():
        parser.error("This development demo only accepts the isolated work/game-stage")
    if process_path(args.pid) != exe or hashlib.sha256(exe.read_bytes()).hexdigest() != APPROVED_SHA256:
        raise RuntimeError("Selected process/executable identity mismatch")
    script_root = Path(__file__).resolve().parent
    source = "const PROBE_CONFIG=" + json.dumps({"path": str(exe)}) + ";\n"
    source += (script_root / "native_geography.js").read_text(encoding="utf-8") + "\n"
    source += (script_root / "native_range_preview.js").read_text(encoding="utf-8")
    import frida
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x", encoding="utf-8", buffering=1) as stream:
        lock = threading.Lock()

        def report(event, **details):
            line = json.dumps({"event": event, **details}, default=str)
            with lock:
                if not stream.closed:
                    stream.write(line + "\n")
            if event != "native":
                print(line, flush=True)

        watch = TargetExitWatch(args.pid)
        session = frida.attach(args.pid)
        script = None
        try:
            report("identity", pid=args.pid, exe=str(exe), sha256=APPROVED_SHA256)
            script = session.create_script(source)
            script.on("message", lambda message, _: report("native", data=message))
            PendingCall("load", script.load).result(15)
            geography = PendingCall("geography", script.exports_sync.geography).result(30)
            world = preview_world(geography, 1)
            report("geography", army=geography["armyId"], origin=geography["origin"],
                   provinces=len(world["provinces"]), edges=len(world["range_edges"]),
                   metrics=geography.get("count"))
            with CoreClient(args.dll, geography["armyId"], 0) as core:
                core.begin_settings(world)
                for radius in args.radii:
                    core.set_draft_radius(radius)
                    ids = core.preview(world)
                    result = PendingCall("enable", lambda: script.exports_sync.enable({
                        "centerProvinceId": geography["origin"], "provinceIds": ids,
                        "radius": radius})).result(15)
                    report("preview", radius=radius, count=len(ids), provinceIds=ids, native=result)
                    end = time.monotonic() + args.hold
                    while time.monotonic() < end and not watch.exited():
                        time.sleep(min(0.25, max(0, end-time.monotonic())))
                core.cancel_settings()
                assert not core.configuration().enabled
                report("core-remained-disabled", value=True)
        finally:
            cleanup_session(session, script, dispose_required=True, timeout=15,
                            target_exited=watch.exited, report=report)
            watch.close()


if __name__ == "__main__":
    main()
