# Passive save-path observer

`tools/native_save_observer.js` is a standalone staged Frida script with `rpc.status()` and asynchronous `rpc.dispose()`. It attaches passive listeners only. No native save calls, filesystem calls, global file-I/O hooks or game writes are performed. The host must first verify the approved full EXE SHA256 (`97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e`). The script additionally requires exactly one x64 module under `work/game-stage` named `eu4.exe`, optional exact `PROBE_CONFIG.path`, and matching prefixes for all four functions.

All events have `source: rc-native-save-observer` and **`production_completed: false`**. These events collect evidence to associate virtual paths with files actually created in the isolated user directory. They must not be passed to StateStore as verified save completion.

## Observed boundaries

| Hook | Events | Captured facts |
| --- | --- | --- |
| `5CBDE0` | `save-dispatch-enter/leave` | Invocation ID, thread, caller, request, world/day/daily flag, raw int32 result. |
| `5C6500` | `save-normal-enter/leave` | Local branch invocation ID, enclosing dispatcher ID, same request pointer match, raw result. |
| `5C7AC0` | `save-ironman-enter/leave` | Same fields for ironman local branch. |
| `1715BB0` | `final-move-enter/leave` | Only return addresses `5C788D` (normal) or `5C88F4` (ironman), original source/destination UTF8 strings, pointer addresses, caller, nested IDs and low-byte result. |

The request is RCX for dispatcher and both local branches. Its name uses the statically recovered MSVC string layout: inline data or pointer at `+0`, size at `+10`, capacity at `+18`; capacity at most 15 selects inline storage. UTF8 decoding checks bounded length, capacity, readable spans and terminating NUL. Invalid data becomes `{error: ...}` rather than a guessed filename. The raw flag array `flags20to26` preserves bytes `+20..+26` in order. Their complete business names remain unknown. Only the observed dispatcher branch relation is established: `+21==0` with `+20==0` selects normal, with `+20!=0` selects ironman; other combinations may use cloud/network. `errorNotification40` is the raw byte consumed by dispatcher error-notification logic. Request `+28` path components are explicitly **not decoded** because their element ABI is not closed.

The final-move helper's RCX/RDX are bounded NUL-terminated UTF8 original path arguments, not std::strings or resolved absolute paths. They are labelled `sourceVirtualUtf8`/`destinationVirtualUtf8`; the helper later performs PHYSFS mapping and absolute-path conversion internally. Nonfinal helper invocations, including the backup move return `5C76B0`, increment a suppressed counter and do not dereference or log their path arguments. No general OS/file API is intercepted.

`correlated: true` requires a same-thread enclosing local save of the expected kind, an enclosing dispatcher, and an identical request pointer between them. The script records uncorrelated final callers as such; it never manufactures a dispatcher association. A dispatcher/local result is `reportedResult32`, with `resultIsFinalMoveProof: false`. `helperSuccessAL` reports only the low byte of the final helper's native return. A failed final move can coexist with dispatcher result zero, so those fields remain separate.

Even a correlated helper success has `absoluteSlotVerified: false`, `writerCloseVerified: false`, `snapshotBindingVerified: false`. The script never emits `verified-local-save-completed`. Matching observed virtual path text to the isolated user directory and an actual new file is a parent-run experiment, not a general virtual-to-disk mapping or exact world/configuration capture proof.

## Bounds and disposal

Logging caps are 32 dispatcher invocations, 64 local invocations combined, and 64 final moves. Each logged invocation can emit enter and leave, so ordinary capped output is at most 321 records including `ready`. Status counters continue after caps; decoding and full event reads cease for capped invocations. Engine string length and C-string terminator search are limited to 4096 bytes. Failed decoding is recorded without changing native arguments or return values.

The script pins before installation, tracks every in-flight hooked invocation (including suppressed helper calls), and maintains per-thread nesting. `dispose()` first suppresses subsequent event output, then waits for native returns before detaching, flushing and unpinning. Await `stopped: true` before unloading. Cleanup failure retains the pin and remaining listeners and can be retried with `dispose()`. Partial installation failure emits `install-failed` and initiates safe cleanup; status/cleanup RPCs remain available. If a hooked native function never returns, normal disposal deliberately remains pending.

## Evidence and validation

The prefixes were extracted again from the frozen EXE with `work/native-save/observer-prefix.py`. Argument and return interpretation comes from `work/native-save/pseudocode1.txt` (`5CBDE0`), `pseudocode2-annotated.txt` (`5C6500`, `5C7AC0`) and `pseudocode3.txt` (`1715BB0`), detailed in `native-save-findings.txt`.

`node --check tools/native_save_observer.js` and `node tests/test_native_save_observer.cjs` passed. Mock tests cover normal/ironman same-thread correlation, cross-thread rejection, inline and heap UTF8 strings, corrupted string bounds, backup suppression without path reads, unbound final callers, AL versus upper RAX bits, dispatcher success plus final-move failure, cloud-like dispatcher-only failure, logging caps, in-flight disposal, cleanup failure/retry and partial installation rollback. No live attach or actual save was performed by this subtask. The earlier `native_save_events.js` load observer is unchanged.
