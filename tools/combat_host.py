"""Single-player EU4 regional combat host; owns native hooks until confirmed cleanup.

The C++ policy remains outside the game. Native commands run only through the
verified main-thread adapter, with fresh context and installed-path acknowledgement.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import queue
import subprocess
import threading
import time

from core_client import CoreClient, CommandKind
from inspect_baseline import APPROVED_SHA256
from probe_runtime import CallTimeout, PendingCall, TargetExitWatch, cleanup_session, process_path
from settings_preview import calculate_scope
from runtime_state_store import RuntimeStateStore, PendingRestoreGuard, StartupSaveReceipt, acknowledge_event


class ArmyControllers:
    def __init__(self, dll, rpc, report):
        self.dll, self.rpc, self.report = dll, rpc, report
        self.controllers = {}

    def close(self):
        for item in self.controllers.values():
            item['core'].close()
        self.controllers.clear()

    def forget(self, army_id):
        item = self.controllers.pop(str(army_id), None)
        if item:
            item['core'].manual_command()
            item['core'].close()

    def step(self, result):
        if result.get('snapshot_complete') is not True:
            return False
        world, config, token = result['snapshot'], result['config'], result['token']
        army_id = str(world['army']['key']['id'])
        identity = (world['session_id'], str(world['army']['key']['generation']))
        item = self.controllers.get(army_id)
        if item and item['identity'] != identity:
            self.forget(army_id)
            item = None
        if not item:
            core = CoreClient(self.dll, army_id, world['army']['key']['generation'])
            try:
                core.bind_configuration(world, center=config['centerProvinceId'] or world['army']['province'],
                                        radius=config['radius'], enabled=config['enabled'])
            except BaseException:
                core.close()
                raise
            item = {'core': core, 'identity': identity}
            self.controllers[army_id] = item
        core = item['core']
        current = core.configuration()
        decision = None
        if current.enabled and not config['enabled']:
            decision = core.disable(world)
        elif config['enabled'] and not current.enabled:
            core.bind_configuration(world, center=config['centerProvinceId'], radius=config['radius'], enabled=True)
        elif current.enabled and current.center != config['centerProvinceId']:
            # A new enable cycle can arrive between host frames; discard old work.
            core.bind_configuration(world, center=config['centerProvinceId'], radius=config['radius'], enabled=True)
        if core.configuration().radius != config['radius']:
            core.begin_settings(world)
            core.set_draft_radius(config['radius'])
            core.apply_settings()
        if decision is None or decision.command is None:
            decision = core.tick(world)
        self.report('decision', armyId=army_id, day=world['day'], status=decision.status.name,
                    eligibility=result.get('evidence', {}).get('order_eligibility'),
                    timing_ms=result.get('evidence', {}).get('timing_ms'),
                    memory_queries=result.get('evidence', {}).get('memory_queries'),
                    command=None if decision.command is None else {
                        'kind': decision.command.kind.name, 'destination': decision.command.destination,
                        'sequence': decision.command.sequence})
        if decision.command:
            command = decision.command
            outcome = self.rpc('combatcommand', {'armyId': army_id, 'token': token,
                'action': 'move' if command.kind == CommandKind.MOVE else 'stop',
                'destination': command.destination})
            # Transport completion never implies the void native call succeeded.
            core.ack(command.sequence, accepted=outcome.get('accepted') is True)
            self.report('command-result', armyId=army_id, coreSequence=command.sequence, result=outcome)
        return True


def make_source(exe, single_player):
    folder = Path(__file__).resolve().parent
    config = {'path': str(exe), 'settings': True, 'combat': True,
              'singlePlayerConfirmed': single_player}
    source = 'const PROBE_CONFIG=' + json.dumps(config) + ';\n'
    for name in ('native_memory.js', 'native_geography.js', 'native_targets.js', 'native_routes_module.js',
                 'native_snapshot.js', 'native_orders.js', 'native_settings_module.js',
                 'native_save_bridge.js', 'native_combat_runtime.js', 'native_range_preview.js'):
        source += (folder / name).read_text(encoding='utf-8') + '\n'
    return source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--exe', type=Path, required=True)
    parser.add_argument('--dll', type=Path, required=True)
    parser.add_argument('--pid', type=int)
    parser.add_argument('--launch', action='store_true')
    parser.add_argument('--single-player', action='store_true', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--seconds', type=int, default=0)
    parser.add_argument('--stop-file', type=Path)
    parser.add_argument('--userdir', type=Path, required=True)
    args = parser.parse_args()
    if bool(args.pid) == args.launch:
        parser.error('Choose --pid or --launch')
    if args.seconds < 0:
        parser.error('seconds must be nonnegative')
    if args.stop_file and args.stop_file.exists():
        parser.error('Stop file must not already exist')
    exe = args.exe.resolve(strict=True)
    if not any(p in exe.as_posix().lower() for p in ('/work/game-stage/', '/regional-combat-runtime/game/')):
        parser.error('Executable must be the isolated or deployed regional-combat game')
    if hashlib.sha256(exe.read_bytes()).hexdigest() != APPROVED_SHA256:
        raise RuntimeError('Unsupported game executable; installation/version has changed')
    source = make_source(exe, args.single_player)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.with_suffix('.source.js').write_text(source, encoding='utf-8')
    with args.output.open('x', encoding='utf-8', buffering=1) as stream:
        lock, events = threading.Lock(), queue.Queue()

        def report(event, **data):
            line = json.dumps({'time': time.time(), 'event': event, **data}, default=str)
            with lock:
                stream.write(line + '\n')
            print(line, flush=True)

        if args.launch:
            game = subprocess.Popen([str(exe)], cwd=str(exe.parent))
            args.pid = game.pid
            report('game-started', pid=args.pid, exe=str(exe))
            # Let the baseline's native plugin/bootstrap initialization settle
            # before loading Frida. Early injection can race those loaders.
            time.sleep(10)
            if game.poll() is not None:
                raise RuntimeError('Game exited during startup')
        if process_path(args.pid) != exe:
            raise RuntimeError('Running process identity mismatch')
        import frida
        watch = TargetExitWatch(args.pid)
        session, script = frida.attach(args.pid), None
        controllers = None
        store = RuntimeStateStore(args.userdir / 'regional-combat')
        load_bindings = {}
        restore_guard = PendingRestoreGuard()
        current_load = None
        error_counts = {}
        try:
            script = session.create_script(source)

            def on_message(message, _):
                nonlocal current_load
                if message.get('type') == 'send':
                    payload = message.get('payload', {})
                    if payload.get('source') == 'rc-combat' and payload.get('event') == 'combat-restored':
                        restore_guard.native_restored(payload)
                    if payload.get('source') == 'rc-combat' and payload.get('event') in (
                            'combat-config', 'combat-disabled', 'combat-session-invalidated'):
                        # A completed restore or fresh user/native task decision
                        # ends startup preservation. Never apply a queued stale load.
                        restore_guard.invalidate()
                    if payload.get('source') == 'rc-native-save-bridge':
                        ok = False
                        try:
                            kind, save_id = payload.get('event'), payload.get('save_id')
                            if kind == 'save-start':
                                restore_guard.supersede_save()
                            elif kind == 'save-completed':
                                pending_restore = restore_guard.pending()
                                path = store.commit_candidate(payload, pending_restore=pending_restore)
                                if isinstance(path, StartupSaveReceipt):
                                    restore_guard.stage(path)
                                    report('sidecar-deferred', saveId=save_id, identity=path.identity,
                                           reason='startup-save-awaiting-native-roster-restore')
                                else:
                                    preserved = pending_restore is not None and not payload['snapshot']['armies']
                                    report('sidecar-preserved' if preserved else 'sidecar-saved',
                                           path=str(path), saveId=save_id,
                                           reason='awaiting-authenticated-load-restore' if preserved else None)
                                ok = True
                            elif kind == 'load-start':
                                restore_guard.invalidate()
                                for binding in load_bindings.values():
                                    binding.close()
                                load_bindings.clear()
                                current_load = save_id
                            elif kind == 'load-path' and save_id == current_load:
                                load_bindings[save_id] = store.begin_load(payload['absolute_path'], native_binding=payload.get('binding'))
                                ok = True
                            elif kind in ('load-success', 'load-failed', 'bridge-error'):
                                if kind != 'load-success' and save_id == current_load:
                                    restore_guard.invalidate()
                                binding = load_bindings.pop(save_id, None)
                                if binding:
                                    try:
                                        if kind == 'load-success' and save_id == current_load:
                                            restored = store.restore_load(binding, day=payload['day'])
                                            if restored:
                                                restore_guard.authenticated_load(binding, payload, restored)
                                                events.put({'event': 'host-restore', 'snapshot': restored,
                                                            'loadId': save_id, 'bridgeSession': payload['session_id']})
                                    finally:
                                        binding.close()
                        except Exception as error:
                            if payload.get('event') in ('load-path', 'load-success', 'load-failed'):
                                restore_guard.invalidate()
                            report('sidecar-rejected', error=str(error), operation=payload.get('event'))
                        finally:
                            if payload.get('binding'):
                                acknowledged = acknowledge_event(payload, ok)
                                if not acknowledged and payload.get('event') == 'load-path':
                                    restore_guard.invalidate()
                                    binding = load_bindings.pop(payload.get('save_id'), None)
                                    if binding:
                                        binding.close()
                    events.put(payload)
                    report('native', data=payload)
                else:
                    key = (message.get('description'), message.get('stack'))
                    count = error_counts[key] = error_counts.get(key, 0) + 1
                    if count <= 3 or count % 10000 == 0:
                        report('native-error', data=message, occurrences=count)

            script.on('message', on_message)
            PendingCall('load', script.load).result(20)

            def rpc(name, data=None):
                fn = getattr(script.exports_sync, name)
                return PendingCall(name, lambda: fn() if data is None else fn(data)).result(30)

            status = rpc('status')
            if status.get('installationReady') is not True:
                raise RuntimeError('Native runtime installation failed: ' + str(status))
            controllers = ArmyControllers(args.dll, rpc, report)
            report('ready', pid=args.pid, status=status)
            deadline = time.monotonic() + args.seconds if args.seconds else float('inf')
            last_poll, session_id = 0.0, None
            due, seen, retry_after = {}, {}, {}
            preview = None
            while not watch.exited() and time.monotonic() < deadline:
                if args.stop_file and args.stop_file.exists():
                    break
                try:
                    batch = [events.get(timeout=.1)]
                except queue.Empty:
                    batch = []
                while True:
                    try:
                        batch.append(events.get_nowait())
                    except queue.Empty:
                        break
                for event in batch:
                    kind = event.get('event')
                    if kind == 'preview-request':
                        preview = event
                    elif kind == 'combat-due':
                        due[str(event['armyId'])] = event
                    elif kind == 'combat-disabled' and event.get('reason') != 'button-off':
                        if event.get('armyId'):
                            controllers.forget(event['armyId'])
                            seen.pop(str(event['armyId']), None)
                    elif kind == 'host-restore' and event['loadId'] == current_load and restore_guard.matches(event['loadId']):
                        state = rpc('combatstate')
                        if event['loadId'] != current_load or not restore_guard.matches(event['loadId']):
                            continue
                        restore_guard.begin_restore(event['loadId'], state['sessionId'])
                        restored = rpc('combatrestore', {'sessionId': state['sessionId'],
                                                         'configs': event['snapshot']['armies']})
                        try:
                            receipt, restored_snapshot = restore_guard.validated_restore(restored)
                            if receipt is not None:
                                path = store.commit_restored_startup(receipt, restored_snapshot, restored['sessionId'],
                                                                    still_current=restore_guard.current_receipt)
                                report('sidecar-restored-startup-save', path=str(path), saveId=receipt.save_id)
                        except Exception as error:
                            report('sidecar-deferred-rejected', error=str(error))
                        finally:
                            restore_guard.invalidate()
                        controllers.close()
                        seen.clear()
                        report('sidecar-restored', result=restored)
                now = time.monotonic()
                if now - last_poll >= .5:
                    state = rpc('combatstate')
                    last_poll = now
                    if state.get('sessionId') != session_id:
                        controllers.close()
                        due.clear(); seen.clear(); retry_after.clear()
                        session_id = state.get('sessionId')
                    for config in state.get('configs', []):
                        if not config.get('enabled') and not config.get('stopPending'):
                            continue
                        key = str(config['armyId'])
                        signature = (session_id, state.get('day'), config.get('revision'), config.get('enabled'))
                        if seen.get(key) != signature:
                            due[key] = {**config, 'day': state.get('day'), 'sessionId': session_id}
                if preview is not None:
                    request, preview = preview, None
                    if request.get('intent'):
                        try:
                            guard = {'revision': request['revision'], 'armyId': request['intent']['armyId']}
                            geo = rpc('geography', guard)
                            scope = calculate_scope(args.dll, geo, request)
                            report('preview', result=rpc('enable', scope), count=len(scope['provinceIds']))
                        except CallTimeout:
                            raise
                        except Exception as error:
                            report('preview-rejected', error=str(error))
                for key in list(due):
                    if time.monotonic() < retry_after.get(key, 0):
                        continue
                    request = due.pop(key)
                    try:
                        result = rpc('combatsnapshot', {'armyId': key})
                        if controllers.step(result):
                            c = result['config']; w = result['snapshot']
                            seen[key] = (w['session_id'], w['day'], c.get('revision'), c.get('enabled'))
                        else:
                            report('snapshot-unavailable', armyId=key, result=result)
                            retry_after[key] = time.monotonic() + 1
                    except CallTimeout:
                        raise
                    except Exception as error:
                        report('combat-error', armyId=key, error=str(error))
                        retry_after[key] = time.monotonic() + 1
        finally:
            if controllers:
                controllers.close()
            for binding in load_bindings.values():
                binding.close()
            if script is not None and not watch.exited():
                try:
                    saved = PendingCall('savedispose', script.exports_sync.savedispose).result(15)
                    report('save-bridge-disposed', result=saved)
                except Exception as error:
                    report('save-bridge-cleanup-error', error=str(error))
            cleanup_session(session, script, dispose_required=True, timeout=15,
                            target_exited=watch.exited, report=report)
            watch.close()


if __name__ == '__main__':
    main()
