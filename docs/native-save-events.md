# Native save/load event adapter: deliberately limited to load/session observation

Target: unrestricted EU4 SHA256 `97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e`.
All addresses are RVAs. This change used existing frozen-binary evidence and mocked lifecycle tests; no live attach was performed.

## Delivered capability

`tools/native_save_events.js` exports `createNativeSaveEvents(base, options)` without installing hooks or changing `rpc.exports`. The host verifies the entire executable hash before constructing it. A 16-byte prefix additionally guards the single observed function at `0x5CDC60`:

```
48 89 5c 24 18 55 56 57 48 8b ec 48 81 ec 80 00
```

Example composition (the host must keep the observer reachable and await disposal):

```js
const lifecycle = createNativeSaveEvents(module.base, {
  sessionPrefix: uniqueHostRunId,
  emit: event => send(event)
});
lifecycle.start();
// Later: await lifecycle.dispose(); then unload the owning Frida script.
```

The sink executes synchronously on the observed native thread. Keep it small; marshal events to the adapter thread before interacting with `CombatSession`. It must not call native save/load functions. Session prefixes must be unique across host runs, and the host must designate one canonical session source if composing this observer with other probes. Their independently generated session IDs are not interchangeable.

`session-load-start` is emitted at entry, after incrementing the session epoch even when the arguments cannot be read. This event means invalidate old tasks, tickets, target/FOW proofs and runtime pointers immediately. A failed load does not restore the old session.

`session-load-success` is emitted only after the native return has all of these properties:

- The saved RDX success pointer equals the returned pointer, and its byte is exactly 1.
- The saved R8 world is the current global world at `base + 0x233FE78`.
- The return is on the entry thread; no overlapping or superseding load was observed.
- The world has `dailyUpdating` at `+0x1E10` equal to zero; all read memory spans are readable.

Any failed check emits `session-load-failed` and no success. Every observed invocation advances the epoch, including repeated loads with the same world address and day. Overlapping invocations conservatively reject all overlapping completions. Callback exceptions are contained. Disposal suppresses further completions, waits for active native invocations to return, detaches only this listener, flushes and unpins. A cleanup error retains the pin and permits retry. A native invocation that never returns intentionally prevents normal disposal rather than pretending cleanup succeeded.

The success event has `save_path: null`, `loaded_content_sha256: null`, `restore_ready: false`, `ui_ready: false`, `fow_ready: false` and `orders_permitted: false`. It establishes a new native-loaded session candidate, not a verified `CombatSession::LoadCompletedEvent`. Exact loaded bytes/slot and a complete coherent world snapshot are still required by `restore_loaded`. Do not substitute the current on-disk digest for a digest of the bytes actually loaded.

## Native evidence and limits

The existing `work/native-save/pseudocode3.txt`, function `0x5CDC60`, shows RCX reader, RDX success byte output, R8 world and R9 auxiliary progress parameter. It writes success zero, constructs `{world, reader, successPointer}`, and calls `0x5CF740` synchronously at `0x5CDD58`. That body parses and initializes the world and writes success one only at its successful end (`work/native-save/pseudocode2-annotated.txt`, function `0x5CF740`). The wrapper then performs auxiliary `SaveSessionUpdateThread` cleanup before returning the original success pointer.

The wrapper attempts a thread join, retries if the thread handle remains nonzero, and has a detach fallback. Observing the wrapper return therefore does **not** prove an OS thread join succeeded. The event explicitly reports `auxiliary_thread_join_verified: false`. It does prove the synchronous parsing/initialization call has returned through the wrapper's normal cleanup path with its success byte preserved. Full UI readiness and fresh FOW require their own boundaries.

## Why verified local-save events remain unavailable

The API advertises `verified_local_save_completed: false` and never emits `verified-local-save-completed`. There are no save hooks, filesystem calls, generic I/O hooks or synthetic success events.

The reviewed normal and ironman paths establish the following, but do not close the required contract:

| Boundary | Ordinary local | Ironman local | Evidence/remaining issue |
| --- | --- | --- | --- |
| Dispatcher branch | `0x5C6500` | `0x5C7AC0` | From `0x5CBDE0`; request `+0x20/+0x21` selects paths. Other combinations may use cloud/network `0x5C8BA0`. |
| World serialization call | `0x5C68E6 -> 0x74BA20` | `0x5C7EA4 -> 0x74BA20` | Candidate capture points; exact immutable task configuration/world binding and all save modes have not been validated. |
| File close | `PHYSFS_close` before final move | `PHYSFS_close` before final move | Native caller discards the close return; a successful close must not be inferred from dispatcher result alone. |
| Final move call | `0x5C7888 -> 0x1715BB0` | `0x5C88EF -> 0x1715BB0` | Return addresses `0x5C788D` and `0x5C88F4` distinguish final moves. The same helper at `0x5C76AB` handles a backup and is not completion. |
| Move outcome | Helper AL 1 on underlying result 0 | Same | Rename failure logs an error without changing the earlier serialization success result. Dispatcher result 0 alone is insufficient. |
| Exact slot | Not captured | Not captured | Helper RCX/RDX are UTF8 virtual paths. Resolved absolute UTF16 paths exist only after PHYSFS mapping, conversion and `GetFullPathNameW`, before internal `0x1A5ED40`. A request name is not an absolute slot. |

Evidence: `docs/native-save-findings.txt`, `work/native-save/pseudocode1.txt` (`0x5CBDE0`), `pseudocode2-annotated.txt` (normal/ironman local routines), `pseudocode3.txt` (`0x1715BB0`) and `save-io-call-candidates.json`. This review does not claim runtime success/failure coverage, exact absolute path extraction, or complete autosave coverage.

To enable future save completion, first prove narrow instruction boundaries that capture final resolved source/destination and the final move result for those two callers; prove writer-close outcome and the immutable snapshot/configuration association; reject cloud, failed, incomplete and superseded operations. Then hash the exact completed local file under the StateStore's read sharing rules and pass the original capture identity to `complete_save`. A queued request, menu wrapper result, serialization result, basename, mtime or a newly computed hash alone is never that proof. The present observer cannot mint a `SaveCompletedEvent`, `CompletedSaveTicket` or `WorldSaveMatch::Confirmed`.

## Validation

`node tests/test_native_save_events.cjs` passed. Tests cover explicit installation, prefix rejection, successful native return, same-pointer/day reload epoch changes, unsuccessful/malformed success bytes, wrong returned pointer, invalid memory, changed world, daily update, wrong thread, nested loads, no save-completion capability, pending-load disposal, cleanup failure/retry, unstarted disposal and event sink exceptions. They validate observer lifecycle and fail-closed semantics, not real ABI execution or real disk operations.
