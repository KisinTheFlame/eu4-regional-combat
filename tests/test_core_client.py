"""Exercise ctypes against the real DLL, not a mock.

Run: python tests/test_core_client.py --dll C:\\absolute\\path\\core_bridge.dll
Or set CORE_BRIDGE_DLL. The default is build/core_bridge_test/core_bridge.dll.
"""
from __future__ import annotations

import argparse
from copy import deepcopy
import gc
import json
import os
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
from core_client import BridgeError, CommandKind, CoreClient, Result, Status

DLL_PATH = Path(os.environ.get("CORE_BRIDGE_DLL", ROOT / "build" / "core_bridge_test" / "core_bridge.dll"))
ARMY_ID = (1 << 63) + 0x19D300000036
GENERATION = (1 << 63) + 19


def snapshot():
    return {
        "session_id": "测试战局/load-1", "snapshot_id": 1, "day": 100,
        "complete": True, "paused": False,
        "army": {"key": {"id": str(ARMY_ID), "generation": hex(GENERATION)},
                 "province": 1, "destination": None, "in_battle": False,
                 "retreating": False, "movement_locked": False, "can_accept_orders": True},
        "provinces": [{"id": i, "owned_by_player": True, "occupied_by_hostile": i == 2}
                      for i in range(1, 5)],
        "range_edges": {"1": [2], "2": [1, 3], "3": [2, 4], "4": [3]},
        "enemies": [{"key": {"id": str(ARMY_ID + 1), "generation": 1}, "province": 3,
                     "visible": True, "legally_attackable": True}],
        "routes": {"snapshot_id": 1, "complete": True, "path_context": "军队当前要塞上下文",
                   "steps": {"1": 0, "2": 1}},
    }


class CoreClientIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not DLL_PATH.is_file():
            raise RuntimeError(f"Build the real DLL first or pass --dll: {DLL_PATH}")

    def client(self):
        client = CoreClient(DLL_PATH, str(ARMY_ID), hex(GENERATION))
        self.addCleanup(client.close)
        return client

    def test_real_commands_uint64_and_rejected_ack_retry(self):
        core = self.client()
        world = snapshot()
        core.enable(world)
        configuration = core.configuration()
        self.assertEqual((configuration.army_id, configuration.generation), (ARMY_ID, GENERATION))
        issued = core.tick(world)
        self.assertEqual(issued.status, Status.RECOVERING)
        self.assertEqual(issued.command.kind, CommandKind.MOVE)
        self.assertEqual(issued.command.destination, 2)
        self.assertEqual(core.tick(world).status, Status.AWAITING_COMMAND)
        core.ack(issued.command.sequence, accepted=False)
        self.assertIsNone(core.tick(world).command)
        world["day"] += 1
        retry = core.tick(world)
        self.assertGreater(retry.command.sequence, issued.command.sequence)
        with self.assertRaises(BridgeError) as caught:
            core.ack(issued.command.sequence, accepted=True)
        self.assertEqual(caught.exception.result, Result.REJECTED)
        core.ack(retry.command.sequence, accepted=True)
        self.assertEqual(core.preview(world), [1, 2, 3, 4])

    def test_bind_verified_configuration_retains_fixed_center(self):
        core = self.client()
        world = snapshot()
        core.bind_configuration(world, center=3, radius=1, enabled=True)
        self.assertEqual(core.configuration().center, 3)
        self.assertEqual(core.preview(world), [2, 3, 4])
        self.assertEqual(core.tick(world).command.destination, 2)
        with self.assertRaises(BridgeError):
            core.bind_configuration(world, center=999, radius=1, enabled=True)
        self.assertFalse(core.configuration().enabled)

    def test_preview_ignores_forts_and_needs_no_route_evidence(self):
        core = self.client()
        world = snapshot()
        world["routes"] = None
        core.enable(world)
        self.assertEqual(core.tick(world).status, Status.ROUTES_UNAVAILABLE)
        self.assertEqual(core.preview(world), [1, 2, 3, 4])
        world["paused"] = True
        core.begin_settings(world)
        core.set_draft_radius(2)
        self.assertEqual(core.preview(world), [1, 2, 3])
        self.assertEqual(core.configuration().radius, 5)
        core.apply_settings()
        self.assertEqual(core.configuration().radius, 2)
        world["routes"] = snapshot()["routes"]
        world["paused"] = False
        self.assertEqual(core.tick(world).command.destination, 2)
        # Enemy province 3 remains inside range despite being absent from legal routes.
        self.assertIn(3, core.preview(world))

    def test_json_buffers_survive_collection_and_pair_edges(self):
        core = self.client()
        world = snapshot()
        world["range_edges"] = [[1, 2], [2, 1], [2, 3], [3, 2], [3, 4], [4, 3]]
        original = core._dll.rc_world
        calls = []

        def collect_then_call(*args):
            gc.collect()
            calls.append(True)
            return original(*args)

        core._dll.rc_world = collect_then_call
        core.enable(json.dumps(world, ensure_ascii=False))
        command = core.tick(json.dumps(world).encode("utf-8")).command
        self.assertEqual(command.destination, 2)
        self.assertEqual(len(calls), 2)
        core.ack(command.sequence, accepted=True)
        self.assertEqual(core.preview(json.dumps(world)), [1, 2, 3, 4])

    def test_errors_never_return_a_command_and_invalid_world_disables(self):
        core = self.client()
        world = snapshot()
        core.enable(world)
        broken = deepcopy(world)
        broken["provinces"][1]["id"] = 1
        with self.assertRaises(BridgeError) as caught:
            core.tick(broken)
        self.assertEqual(caught.exception.result, Result.INVALID_WORLD)
        self.assertFalse(core.configuration().enabled)
        for bad_id in (float(ARMY_ID), -1, 1 << 64, True):
            broken = deepcopy(world)
            broken["army"]["key"]["id"] = bad_id
            with self.assertRaises(ValueError):
                core.enable(broken)
        broken = deepcopy(world)
        broken["complete"] = 1
        with self.assertRaises(ValueError):
            core.enable(broken)
        broken = deepcopy(world)
        broken["session_id"] = "session\0suffix"
        with self.assertRaises(ValueError):
            core.enable(broken)
        broken = deepcopy(world)
        broken["range_edges"] = [[1, 2, 3]]
        with self.assertRaises(ValueError):
            core.enable(broken)

    def test_stale_routes_and_lifecycle_events(self):
        core = self.client()
        world = snapshot()
        world["snapshot_id"] += 1
        core.enable(world)
        self.assertEqual(core.tick(world).status, Status.ROUTES_UNAVAILABLE)
        self.assertEqual(core.preview(world), [1, 2, 3, 4])
        world["routes"]["snapshot_id"] = world["snapshot_id"]
        command = core.tick(world).command
        core.manual_command()
        with self.assertRaises(BridgeError):
            core.ack(command.sequence, accepted=True)
        self.assertFalse(core.configuration().enabled)
        core.enable(world)
        self.assertTrue(core.defeated().disabled_after_defeat)
        self.assertFalse(core.defeated().disabled_after_defeat)
        core.close()
        core.close()
        with self.assertRaises(RuntimeError):
            core.tick(world)

    def test_explicit_center_preview_preserves_actual_army_and_task(self):
        core = self.client()
        world = snapshot()
        original = deepcopy(world)
        before = core.configuration()
        self.assertEqual(core.preview_from(world, 4, 1), [3, 4])
        self.assertEqual(core.preview_from(world, 4, 0), [4])
        self.assertEqual(world, original)
        self.assertEqual(core.configuration(), before)
        core.enable(world)
        before = core.configuration()
        self.assertEqual(core.preview_from(world, 4, 1), [3, 4])
        for center, radius in [(4, -1), (4, 1000001), (99, 1)]:
            with self.assertRaises(BridgeError):
                core.preview_from(world, center, radius)
        broken = deepcopy(world)
        broken['range_edges']['4'] = [99]
        with self.assertRaises(BridgeError):
            core.preview_from(broken, 4, 1)
        self.assertEqual(core.configuration(), before)

    def test_disable_and_cancel_settings(self):
        core = self.client()
        world = snapshot()
        core.enable(world)
        core.begin_settings(world)
        core.set_draft_radius(0)
        core.cancel_settings()
        self.assertEqual(core.configuration().radius, 5)
        self.assertEqual(core.preview(world), [1, 2, 3, 4])
        command = core.tick(world).command
        core.ack(command.sequence, accepted=True)
        world["army"]["destination"] = 2
        stop = core.disable(world).command
        self.assertEqual(stop.kind, CommandKind.STOP)
        self.assertIsNone(stop.destination)
        core.ack(stop.sequence, accepted=True)
        self.assertFalse(core.configuration().enabled)
        self.assertEqual(core.preview(world), [])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--dll", type=Path)
    options, remaining = parser.parse_known_args()
    if options.dll:
        DLL_PATH = options.dll.resolve()
    unittest.main(argv=[sys.argv[0], *remaining])
