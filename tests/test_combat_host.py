import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from combat_host import ArmyControllers
from test_core_client import snapshot, DLL_PATH


class HostIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        def rpc(name, data):
            self.calls.append((name, data))
            return {'accepted': True}
        self.host = ArmyControllers(DLL_PATH, rpc, lambda *a, **k: None)
        self.addCleanup(self.host.close)

    def result(self):
        world = snapshot()
        return {'snapshot_complete': True, 'snapshot': world,
                'config': {'enabled': True, 'centerProvinceId': 1, 'radius': 5, 'revision': 1},
                'token': {'sessionId': world['session_id'], 'sequence': 1}}

    def test_native_receipt_ack_and_no_duplicate_order(self):
        r = self.result()
        self.host.step(r)
        self.assertEqual(self.calls[0][1]['destination'], 2)
        r['snapshot']['army']['destination'] = 2
        r['snapshot']['day'] += 1
        self.host.step(r)
        self.assertEqual(len(self.calls), 1)

    def test_toggle_off_cancels_only_previous_owned_order(self):
        r = self.result()
        self.host.step(r)
        r['snapshot']['army']['destination'] = 2
        r['config']['enabled'] = False
        self.host.step(r)
        self.assertEqual(self.calls[-1][1]['action'], 'stop')

    def test_manual_forget_prevents_cancel_of_user_order(self):
        r = self.result()
        self.host.step(r)
        self.host.forget(r['snapshot']['army']['key']['id'])
        r['snapshot']['army']['destination'] = 3
        r['config']['enabled'] = False
        self.host.step(r)
        self.assertEqual(len(self.calls), 1)

    def test_stale_stop_rejection_retries_on_next_day(self):
        r = self.result()
        self.host.step(r)
        r['snapshot']['army']['destination'] = 2
        r['config']['enabled'] = False
        outcomes = iter([{'accepted': False, 'mutated': False, 'reason': 'Stale combat command'},
                         {'accepted': True}])
        def rpc(name, data):
            self.calls.append((name, data))
            return next(outcomes)
        self.host.rpc = rpc
        self.host.step(r)
        r['snapshot']['day'] += 1
        self.host.step(r)
        self.assertEqual([call[1]['action'] for call in self.calls], ['move', 'stop', 'stop'])

    def test_missing_native_snapshot_cannot_issue(self):
        self.assertFalse(self.host.step({'snapshot_complete': False}))
        self.assertFalse(self.calls)

    def test_ui_center_preserved_when_army_already_moved(self):
        r = self.result()
        r['config']['centerProvinceId'] = 3
        self.host.step(r)
        core = next(iter(self.host.controllers.values()))['core']
        self.assertEqual(core.configuration().center, 3)


if __name__ == '__main__':
    unittest.main()
