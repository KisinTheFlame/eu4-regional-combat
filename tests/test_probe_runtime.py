"""Fake lifecycle tests: no Frida dependency, game process, or native calls."""
import importlib.util
from pathlib import Path
import sys
import threading
import unittest

TOOLS = Path(__file__).resolve().parents[1] / "tools"
sys.path.insert(0, str(TOOLS))
try:
    SPEC = importlib.util.spec_from_file_location("probe_runtime", TOOLS / "probe_runtime.py")
    probe = importlib.util.module_from_spec(SPEC)
    SPEC.loader.exec_module(probe)
finally:
    sys.path.pop(0)


class FakeScript:
    def __init__(self, events):
        self.events = events
        self.exports_sync = self
        self.load_error = None
        self.enable_error = None
        self.dispose_error = None
        self.dispose_result = True
        self.enable_gate = None
        self.dispose_gate = None

    def on(self, *_):
        pass

    def load(self):
        self.events.append("load")
        if self.load_error:
            raise self.load_error

    def enable(self):
        self.events.append("enable")
        if self.enable_gate:
            self.enable_gate.wait()
        if self.enable_error:
            raise self.enable_error
        return {"enabled": True}

    def cancelpending(self):
        self.events.append("cancelpending")
        if self.enable_gate:
            self.enable_gate.set()
        return {"cancelled": True}

    def dispose(self):
        self.events.append("dispose")
        if self.dispose_gate:
            self.dispose_gate.wait()
        if self.dispose_error:
            raise self.dispose_error
        return self.dispose_result

    def status(self):
        self.events.append("status")
        return {"enabled": False, "stopped": False}

    def unload(self):
        self.events.append("unload")


class FakeSession:
    def __init__(self, events):
        self.events = events
        self.script = FakeScript(events)
        self.create_error = None

    def create_script(self, source):
        self.events.append("create")
        if self.create_error:
            raise self.create_error
        return self.script

    def detach(self):
        self.events.append("detach")


class ProbeRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.records = []
        self.session = FakeSession(self.events)
        self.script = self.session.script

    def report(self, event, **details):
        self.records.append({"event": event, **details})

    def run_probe(self, *, enable=False, dispose=True, target_exited=lambda: False, timeout=0.1):
        probe.run_probe_session(
            self.session, "fake", dispose_required=dispose, enable_preview=enable,
            seconds=0, timeout=timeout, target_exited=target_exited,
            report=self.report, on_message=lambda *_: None,
        )

    def exit_after(self, count):
        checks = 0

        def target_exited():
            nonlocal checks
            checks += 1
            return checks >= count

        return target_exited

    def test_success_disposes_before_unload_and_detach(self):
        self.script.dispose_result = {"stopped": True, "restorationSuccessful": True}
        self.run_probe(enable=True)
        self.assertEqual(self.events, ["create", "load", "enable", "dispose", "unload", "detach"])

    def test_ui_boolean_disposal_supported(self):
        self.run_probe()
        self.assertEqual(self.events[-3:], ["dispose", "unload", "detach"])

    def test_enable_exception_still_disposes_then_preserves_error(self):
        failure = RuntimeError("native refresh rejected")
        self.script.enable_error = failure
        with self.assertRaises(RuntimeError) as caught:
            self.run_probe(enable=True)
        self.assertIs(caught.exception, failure)
        self.assertEqual(self.events[-3:], ["dispose", "unload", "detach"])

    def test_partial_load_exception_still_attempts_dispose(self):
        self.script.load_error = RuntimeError("partially loaded")
        with self.assertRaisesRegex(RuntimeError, "partially loaded"):
            self.run_probe()
        self.assertEqual(self.events, ["create", "load", "dispose", "unload", "detach"])

    def test_ctrl_c_also_disposes(self):
        self.script.enable_error = KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            self.run_probe(enable=True)
        self.assertEqual(self.events[-3:], ["dispose", "unload", "detach"])

    def test_failed_disposal_retains_session_until_target_exits(self):
        self.script.dispose_error = RuntimeError("UI unavailable")
        self.run_probe(target_exited=self.exit_after(4))
        self.assertNotIn("unload", self.events)
        self.assertNotIn("detach", self.events)
        self.assertIn("cleanup-wait", [r["event"] for r in self.records])
        self.assertEqual(self.records[-1]["event"], "target-exited")

    def test_false_restoration_is_not_a_disposal_proof(self):
        self.script.dispose_result = {"stopped": True, "restorationSuccessful": False}
        self.run_probe(target_exited=self.exit_after(3))
        self.assertNotIn("unload", self.events)
        self.assertNotIn("detach", self.events)

    def test_timed_out_dispose_may_finish_later_and_release_normally(self):
        gate = self.script.dispose_gate = threading.Event()
        timer = threading.Timer(0.06, gate.set)
        timer.start()
        try:
            self.run_probe(timeout=0.01)
        finally:
            gate.set()
            timer.join()
        self.assertEqual(self.events[-2:], ["unload", "detach"])
        self.assertIn("dispose-timeout", [r["event"] for r in self.records])
        self.assertIn("dispose-complete-late", [r["event"] for r in self.records])

    def test_timed_out_dispose_never_detaches_before_target_exit(self):
        gate = self.script.dispose_gate = threading.Event()
        try:
            self.run_probe(timeout=0.01, target_exited=self.exit_after(3))
            self.assertNotIn("unload", self.events)
            self.assertNotIn("detach", self.events)
        finally:
            gate.set()

    def test_enable_timeout_cancels_only_queued_work_then_disposes(self):
        self.script.enable_gate = threading.Event()
        try:
            with self.assertRaises(probe.CallTimeout):
                self.run_probe(enable=True, timeout=0.01)
        finally:
            self.script.enable_gate.set()
        self.assertEqual(self.events[-4:], ["cancelpending", "dispose", "unload", "detach"])

    def test_create_failure_detaches_without_nonexistent_script(self):
        self.session.create_error = RuntimeError("create rejected")
        with self.assertRaisesRegex(RuntimeError, "create rejected"):
            self.run_probe()
        self.assertEqual(self.events, ["create", "detach"])

    def test_nonpinned_observer_needs_no_dispose(self):
        self.run_probe(dispose=False)
        self.assertEqual(self.events, ["create", "load", "unload", "detach"])

    def test_target_exit_skips_native_cleanup_calls(self):
        self.run_probe(target_exited=lambda: True)
        self.assertEqual(self.events, ["create", "load"])


if __name__ == "__main__":
    unittest.main()
