import copy
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
from runtime_state_store import RuntimeStateStore, StateBindingError, PendingRestoreGuard, StartupSaveReceipt, validate_snapshot, default_state_directory

class RuntimeStateStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.root=Path(self.temp.name)
        self.save=self.root/'campaign.eu4'
        self.save.write_bytes(b'EU4bin exact saved world')
        self.store=RuntimeStateStore(self.root/'state')
        self.snapshot={'version':1,'armies':[{'army_id':'28394028793910','generation':'0','enabled':True,'center':159,'radius':5}]}
        self.event={'source':'rc-native-save-bridge','event':'save-completed','writer_close_verified':True,
                    'final_move_verified':True,'configuration_frozen':True,'absolute_path':str(self.save),
                    'binding':{'success_event':'Local\\RC_test_ok','failure_event':'Local\\RC_test_fail','deadline_utc_ms':time.time_ns()//1_000_000+10000,'timeout_ms':10000},
                    'snapshot':self.snapshot,'day':56680320,'session_id':'process/load/1','save_id':123}
    def tearDown(self):self.temp.cleanup()
    def restore(self,day=56680320):
        binding=self.store.begin_load(self.save)
        try:return self.store.restore_load(binding,day=day)
        finally:binding.close()
    def test_commit_restore_exact(self):
        original=self.save.read_bytes()
        sidecar=self.store.commit_candidate(self.event)
        self.assertEqual(self.restore(),self.snapshot)
        self.assertEqual(self.save.read_bytes(),original)
        self.assertTrue(sidecar.name.endswith('.runtime.json'))
        self.assertFalse(list(self.store.directory.glob('*.tmp')))
    def test_missing_and_wrong_content(self):
        self.assertIsNone(self.restore())
        self.store.commit_candidate(self.event)
        self.save.write_bytes(b'EU4bin changed')
        self.assertIsNone(self.restore())
    def test_same_bytes_different_slot_do_not_restore(self):
        self.store.commit_candidate(self.event)
        second=self.root/'copy.eu4';second.write_bytes(self.save.read_bytes())
        binding=self.store.begin_load(second)
        try:self.assertIsNone(self.store.restore_load(binding,day=56680320))
        finally:binding.close()
    def test_day_mismatch(self):
        self.store.commit_candidate(self.event)
        with self.assertRaises(StateBindingError):self.restore(56680344)
    def test_expired_binding(self):
        self.event["binding"]["deadline_utc_ms"] = 1
        with self.assertRaises(StateBindingError):self.store.commit_candidate(self.event)
        self.assertFalse(self.store.directory.exists())
    def test_invalid_native_proof(self):
        for field in ['writer_close_verified','final_move_verified','configuration_frozen']:
            event=copy.deepcopy(self.event);event[field]=1
            with self.assertRaises(StateBindingError):self.store.commit_candidate(event)
        self.assertFalse(self.store.directory.exists())
    def test_strict_ids_and_schema(self):
        for field,value in [('army_id',2**54),('army_id','01'),('army_id',str(2**64)),('generation','-1'),('enabled',1),('radius',True),('center',0)]:
            bad=copy.deepcopy(self.snapshot);bad['armies'][0][field]=value
            with self.assertRaises(StateBindingError):validate_snapshot(bad)
        bad=copy.deepcopy(self.snapshot);bad['armies'].append(bad['armies'][0])
        with self.assertRaises(StateBindingError):validate_snapshot(bad)
    def test_duplicate_json_and_unknown_keys(self):
        sidecar=self.store.commit_candidate(self.event)
        raw=sidecar.read_text();sidecar.write_text(raw.replace('"schema":1','"schema":1,"schema":1'))
        with self.assertRaises(StateBindingError):self.restore()
        sidecar=self.store.commit_candidate(self.event)
        data=json.loads(sidecar.read_text());data['unexpected']=True;sidecar.write_text(json.dumps(data))
        with self.assertRaises(StateBindingError):self.restore()
    def test_closed_binding(self):
        binding=self.store.begin_load(self.save);binding.close();binding.close()
        with self.assertRaises(StateBindingError):self.store.restore_load(binding,day=56680320)
    def authenticated_pending(self, clock=None):
        self.store.commit_candidate(self.event)
        binding = self.store.begin_load(self.save)
        guard = PendingRestoreGuard(**({"clock":clock} if clock else {}))
        loaded = {"event":"load-success", "save_id":99, "session_id":"process/load/2",
                  "absolute_path":str(self.save), "day":56680320}
        try:
            snapshot = self.store.restore_load(binding, day=loaded["day"])
            guard.authenticated_load(binding, loaded, snapshot)
        finally:binding.close()
        startup = copy.deepcopy(self.event)
        startup.update(session_id="process/load/2", save_id=124, snapshot={"version":1,"armies":[]})
        return guard, startup
    def test_startup_empty_save_preserves_exact_authenticated_sidecar(self):
        guard, startup = self.authenticated_pending()
        sidecar = next(self.store.directory.glob('*.runtime.json'))
        original_sidecar = sidecar.read_bytes()
        self.assertTrue(guard.matches(99))
        self.store.commit_candidate(startup, pending_restore=guard.pending())
        self.assertEqual(sidecar.read_bytes(), original_sidecar)
        self.assertEqual(self.restore(), self.snapshot)
    def test_pending_startup_does_not_inherit_wrong_slot_or_content(self):
        guard, startup = self.authenticated_pending()
        copy_path = self.root/'other.eu4';copy_path.write_bytes(self.save.read_bytes())
        startup['absolute_path'] = str(copy_path)
        with self.assertRaises(StateBindingError):
            self.store.commit_candidate(startup, pending_restore=guard.pending())
        self.assertEqual(len(list(self.store.directory.glob('*.runtime.json'))),1)
        startup['absolute_path'] = str(self.save)
        self.save.write_bytes(b'EU4bin different startup save')
        receipt=self.store.commit_candidate(startup, pending_restore=guard.pending())
        self.assertIsInstance(receipt, StartupSaveReceipt)
        self.assertEqual(len(list(self.store.directory.glob('*.runtime.json'))),1)
    def test_pending_startup_wrong_session_or_day_rejected(self):
        guard, startup = self.authenticated_pending()
        for changes in ({'session_id':'other/load/3'},{'day':56680344}):
            event=copy.deepcopy(startup);event.update(changes)
            with self.assertRaises(StateBindingError):self.store.commit_candidate(event,pending_restore=guard.pending())
        self.assertEqual(self.restore(),self.snapshot)
    def test_pending_load_failure_or_user_change_clears_preservation(self):
        guard, startup = self.authenticated_pending()
        guard.invalidate()
        self.assertFalse(guard.matches(99))
        self.assertIsNone(guard.pending())
        self.store.commit_candidate(startup,pending_restore=guard.pending())
        self.assertEqual(self.restore()['armies'],[])
    def test_pending_restore_expiry_cannot_carry_forward(self):
        now=[1.0]
        guard, startup = self.authenticated_pending(clock=lambda:now[0])
        now[0]=62.0
        self.assertIsNone(guard.pending())
        self.assertFalse(guard.matches(99))
    def test_pending_sidecar_tampering_rejected(self):
        guard, startup = self.authenticated_pending()
        sidecar=next(self.store.directory.glob('*.runtime.json'))
        altered=json.loads(sidecar.read_text());altered['snapshot']['armies']=[];sidecar.write_text(json.dumps(altered))
        with self.assertRaises(StateBindingError):self.store.commit_candidate(startup,pending_restore=guard.pending())
    def test_restored_config_save_replaces_normally(self):
        guard, startup = self.authenticated_pending()
        guard.invalidate() # native combat-restored event
        startup['snapshot']=copy.deepcopy(self.snapshot)
        startup['snapshot']['armies'][0]['radius']=8
        self.store.commit_candidate(startup,pending_restore=guard.pending())
        self.assertEqual(self.restore()['armies'][0]['radius'],8)
    def deferred_startup(self):
        self.save.write_bytes(b'EU4bin exact saved world')
        guard,startup=self.authenticated_pending()
        self.save.write_bytes(b'EU4bin ironman startup metadata changed')
        receipt=self.store.commit_candidate(startup,pending_restore=guard.pending())
        self.assertIsInstance(receipt,StartupSaveReceipt)
        guard.stage(receipt)
        guard.begin_restore(99,'native/load/2')
        guard.native_restored({'sessionId':'native/load/2','count':1})
        result={'sessionId':'native/load/2','day':56680320,'restored':1,'configs':[{'armyId':'28394028793910',
                'enabled':True,'centerProvinceId':159,'radius':5}]}
        return guard,receipt,result
    def test_changed_startup_hash_bound_after_validated_native_restore(self):
        guard,receipt,result=self.deferred_startup()
        self.assertIsNone(self.restore())
        current,snapshot=guard.validated_restore(result)
        self.assertIs(current,receipt)
        target=self.store.commit_restored_startup(receipt,snapshot,result['sessionId'],still_current=guard.current_receipt)
        self.assertEqual(self.restore(),self.snapshot)
        payload=json.loads(target.read_text())
        self.assertEqual(payload['provenance']['kind'],'validated-startup-restore')
        self.assertNotEqual(payload['provenance']['source_identity']['sha256'],payload['identity']['sha256'])
        self.assertEqual(len(list(self.store.directory.glob('*.runtime.json'))),2)
    def test_deferred_receipt_rejects_file_change_before_commit(self):
        guard,receipt,result=self.deferred_startup()
        _,snapshot=guard.validated_restore(result)
        self.save.write_bytes(b'EU4bin another later save')
        with self.assertRaises(StateBindingError):self.store.commit_restored_startup(receipt,snapshot,result['sessionId'],still_current=guard.current_receipt)
        self.assertIsNone(self.restore())
    def test_deferred_receipt_rejects_intervening_save_or_user_change(self):
        for reason in ('save','user'):
            guard,receipt,result=self.deferred_startup()
            _,snapshot=guard.validated_restore(result)
            if reason=='save':guard.supersede_save()
            else:guard.invalidate()
            with self.assertRaises(StateBindingError):self.store.commit_restored_startup(receipt,snapshot,result['sessionId'],still_current=guard.current_receipt)
            self.assertIsNone(self.restore())
    def test_deferred_rejects_unobserved_wrong_session_or_config_restore(self):
        guard,receipt,result=self.deferred_startup()
        for changes in ({'sessionId':'wrong/session'},{'restored':2},{'day':56680344},
                        {'configs':[{'armyId':'28394028793910','enabled':True,'centerProvinceId':159,'radius':99}]}):
            bad=copy.deepcopy(result);bad.update(changes)
            with self.assertRaises(StateBindingError):guard.validated_restore(bad)
        guard.begin_restore(99,'native/load/2')
        with self.assertRaises(StateBindingError):guard.validated_restore(result)
    def test_deferred_provenance_strict_validation(self):
        guard,receipt,result=self.deferred_startup()
        _,snapshot=guard.validated_restore(result)
        target=self.store.commit_restored_startup(receipt,snapshot,result['sessionId'],still_current=guard.current_receipt)
        data=json.loads(target.read_text());data['provenance']['kind']='pretend-native-freeze';target.write_text(json.dumps(data))
        with self.assertRaises(StateBindingError):self.restore()
    @unittest.skipUnless(os.name=='nt','Windows deny-write/delete semantics')
    def test_windows_binding_prevents_save_write(self):
        binding=self.store.begin_load(self.save)
        try:
            with self.assertRaises(OSError):self.save.write_bytes(b'overwrite')
            with self.assertRaises(OSError):self.save.unlink()
        finally:binding.close()
        self.save.write_bytes(b'allowed after close')
    @unittest.skipUnless(os.name=='nt','Windows Known Folders')
    def test_default_folder(self):
        path=default_state_directory()
        self.assertTrue(path.is_absolute())
        self.assertEqual(path.parts[-3:],('Paradox Interactive','Europa Universalis IV','regional-combat'))

if __name__=='__main__':unittest.main()

