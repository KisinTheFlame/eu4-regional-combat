"""Strict sidecars for native runtime config; never modifies the EU4 save file.

The native save bridge supplies frozen configuration and final file identity.
Host file reads deny writes/deletes on Windows. Load binding is deliberately
explicit: take a binding at load-path and retain it until load-success; callers
must still correlate that event with their current runtime session/army IDs.
"""
from __future__ import annotations
import contextlib
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import time
from dataclasses import dataclass

SCHEMA = 1
MAX_SIDECAR = 4_000_000
MAX_SAVE = 512 * 1024 * 1024

class StateBindingError(ValueError):
    pass


def _binding_deadline(binding):
    if not isinstance(binding, dict) or set(binding) != {"success_event", "failure_event", "deadline_utc_ms", "timeout_ms"}:
        raise StateBindingError("Missing bounded native binding handshake")
    for field in ("success_event", "failure_event"):
        value = binding[field]
        if not isinstance(value, str) or not re.fullmatch(r"Local\\RC_[A-Za-z0-9_]+", value) or len(value) > 240:
            raise StateBindingError("Invalid binding event name")
    if binding["success_event"] == binding["failure_event"]:
        raise StateBindingError("Binding outcomes use the same event")
    _integer(binding["timeout_ms"], 100, 10000, "binding timeout")
    _integer(binding["deadline_utc_ms"], 1, 2**53-1, "binding deadline")
    if time.time_ns() // 1_000_000 >= binding["deadline_utc_ms"]:
        raise StateBindingError("Native binding deadline elapsed")
    return binding["deadline_utc_ms"]


def acknowledge_event(event, success: bool) -> bool:
    """Signal from the Frida on_message callback; never call a synchronous RPC.

    Always call in finally. A missing/closed native event means the native wait
    already ended; False is returned. Failure acknowledgement is allowed after
    deadline so a waiting native callback can still be released immediately.
    """
    if os.name != "nt" or type(success) is not bool:
        raise StateBindingError("Windows acknowledgement requires a boolean result")
    binding = event.get("binding", {})
    field = "success_event" if success else "failure_event"
    name = binding.get(field)
    if not isinstance(name, str) or not re.fullmatch(r"Local\\RC_[A-Za-z0-9_]+", name) or len(name) > 240:
        raise StateBindingError("Invalid binding event name")
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenEventW.restype = wintypes.HANDLE
    kernel.SetEvent.argtypes = [wintypes.HANDLE]
    kernel.SetEvent.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenEventW(2, False, name)
    if not handle:
        return False
    try:
        return bool(kernel.SetEvent(handle))
    finally:
        kernel.CloseHandle(handle)


def default_state_directory() -> Path:
    if os.name != "nt":
        raise StateBindingError("The default state location requires Windows Known Folders")
    class GUID(ctypes.Structure):
        _fields_ = [("a", wintypes.DWORD), ("b", wintypes.WORD), ("c", wintypes.WORD), ("d", ctypes.c_ubyte * 8)]
    guid = GUID(0xFDD39AD0, 0x238F, 0x46AF, (ctypes.c_ubyte * 8)(0xAD,0xB4,0x6C,0x85,0x48,0x03,0x69,0xC7))
    shell = ctypes.WinDLL("shell32", use_last_error=True)
    shell.SHGetKnownFolderPath.argtypes = [ctypes.POINTER(GUID), wintypes.DWORD, wintypes.HANDLE, ctypes.POINTER(ctypes.c_void_p)]
    shell.SHGetKnownFolderPath.restype = ctypes.c_long
    address = ctypes.c_void_p()
    result = shell.SHGetKnownFolderPath(ctypes.byref(guid), 0, None, ctypes.byref(address))
    if result != 0 or not address.value:
        raise StateBindingError(f"Documents folder lookup failed: {result}")
    try:
        folder = ctypes.wstring_at(address.value)
    finally:
        ole = ctypes.WinDLL("ole32")
        ole.CoTaskMemFree.argtypes = [ctypes.c_void_p]
        ole.CoTaskMemFree(address)
    return Path(folder) / "Paradox Interactive" / "Europa Universalis IV" / "regional-combat"


def _canonical(path: str | Path) -> Path:
    path = Path(path)
    if not path.is_absolute() or path.suffix.lower() != ".eu4":
        raise StateBindingError("Expected an absolute .eu4 save path")
    resolved = path.resolve(strict=True)
    if not resolved.is_file():
        raise StateBindingError("Save path is not a regular file")
    return resolved


def _slot(path: Path) -> str:
    return os.path.normcase(str(path))


def _integer(value, lo, hi, label):
    if type(value) is not int or not lo <= value <= hi:
        raise StateBindingError(f"Invalid {label}")
    return value


def _id(value):
    if not isinstance(value, str) or not re.fullmatch(r"0|[1-9][0-9]{0,19}", value) or int(value) > 2**64-1:
        raise StateBindingError("Army IDs/generations must be exact decimal uint64 strings")
    return value


def validate_snapshot(value):
    if not isinstance(value, dict) or set(value) != {"version", "armies"} or type(value["version"]) is not int or value["version"] != 1:
        raise StateBindingError("Unsupported runtime snapshot schema")
    if not isinstance(value["armies"], list) or len(value["armies"]) > 100_000:
        raise StateBindingError("Invalid armies list")
    seen = set()
    for army in value["armies"]:
        if not isinstance(army, dict) or set(army) != {"army_id", "generation", "enabled", "center", "radius"}:
            raise StateBindingError("Invalid army fields")
        key = _id(army["army_id"])
        _id(army["generation"])
        if key in seen or int(key) == 0:
            raise StateBindingError("Duplicate or zero army ID")
        seen.add(key)
        if type(army["enabled"]) is not bool:
            raise StateBindingError("Invalid enabled value")
        _integer(army["center"], 1, 1_000_000, "center")
        _integer(army["radius"], 0, 1_000_000, "radius")
    return json.loads(json.dumps(value, separators=(",", ":"), allow_nan=False))


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise StateBindingError("Duplicate JSON key")
        result[key] = value
    return result


@contextlib.contextmanager
def locked_save(path: str | Path):
    """Read handle remains open with Windows share-read only until context exit."""
    path = _canonical(path)
    if os.name == "nt":
        import msvcrt
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR,wintypes.DWORD,wintypes.DWORD,ctypes.c_void_p,wintypes.DWORD,wintypes.DWORD,wintypes.HANDLE]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.CreateFileW(str(path), 0x80000000, 1, None, 3, 0x08000000, None)
        if handle == ctypes.c_void_p(-1).value:
            raise OSError(ctypes.get_last_error(), "Cannot lock completed save", str(path))
        try:
            fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
        except BaseException:
            kernel.CloseHandle(handle)
            raise
        file = os.fdopen(fd, "rb")
    else:
        file = path.open("rb")  # Test portability; deployment is Windows only.
    with file:
        before = os.fstat(file.fileno())
        if before.st_size <= 0 or before.st_size > MAX_SAVE:
            raise StateBindingError("Save size out of bounds")
        digest = hashlib.sha256()
        total = 0
        while block := file.read(1024 * 1024):
            total += len(block)
            if total > MAX_SAVE:
                raise StateBindingError("Save grew beyond bound")
            digest.update(block)
        after = os.fstat(file.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino) or total != before.st_size:
            raise StateBindingError("Save changed during hashing")
        yield {"absolute_path": _slot(path), "sha256": digest.hexdigest(), "size": total}


@dataclass
class LoadBinding:
    context: object
    identity: dict
    closed: bool = False

    def close(self):
        if not self.closed:
            self.closed = True
            self.context.__exit__(None, None, None)


@dataclass(frozen=True)
class PendingRestore:
    """An authenticated load awaiting native configuration installation."""
    identity: dict
    snapshot: dict
    load_id: int
    session_id: str
    day: int
    expires_at: float


@dataclass(frozen=True)
class StartupSaveReceipt:
    identity: dict
    source: PendingRestore
    save_id: int
    session_id: str
    day: int



class PendingRestoreGuard:
    """Protect the short load-success -> combat-restored interval only.

    Identical bytes preserve the authenticated sidecar. Changed startup bytes
    only produce a receipt; rebinding requires a fresh successful own-roster
    restore, the same day/session and unchanged observed native save bytes.
    """
    def __init__(self, *, clock=time.monotonic, lifetime_seconds=60):
        self._clock = clock
        self._lifetime = lifetime_seconds
        self._pending = None
        self._deferred = None
        self._restore_session = None
        self._restore_observed = False
        self._validated_snapshot = None

    def invalidate(self):
        self._pending = None
        self._deferred = None
        self._restore_session = None
        self._restore_observed = False
        self._validated_snapshot = None

    def supersede_save(self):
        if self._restore_observed:
            # A save after native restoration has its own authoritative freeze.
            self.invalidate()
        else:
            self._deferred = None

    def stage(self, receipt):
        if not isinstance(receipt, StartupSaveReceipt) or receipt.source is not self.pending():
            raise StateBindingError("Startup save receipt is stale")
        self._deferred = receipt

    def begin_restore(self, load_id, native_session):
        if not self.matches(load_id):
            raise StateBindingError("Restore was superseded")
        self._restore_session = native_session
        self._restore_observed = False
        self._validated_snapshot = None

    def native_restored(self, event):
        if not self.pending() or not self._restore_session or event.get("sessionId") != self._restore_session:
            self.invalidate()
            return
        if self._restore_observed:
            self.invalidate()
            return
        self._restore_observed = True

    def current_receipt(self, receipt):
        return (self.pending() is receipt.source and self._deferred is receipt and
                self._restore_observed and self._validated_snapshot is not None)

    def validated_restore(self, result):
        self._validated_snapshot = None
        pending = self.pending()
        if not pending or not self._restore_observed or result.get("sessionId") != self._restore_session:
            raise StateBindingError("Native restore was superseded or not observed")
        if type(result.get("day")) is not int or result["day"] != pending.day:
            raise StateBindingError("Native restore day changed from observed startup save")
        configs = result.get("configs")
        if not isinstance(configs, list) or type(result.get("restored")) is not int or result["restored"] != len(configs):
            raise StateBindingError("Native restore count/configuration mismatch")
        expected = {a["army_id"]: a for a in pending.snapshot["armies"]}
        armies = []
        for config in configs:
            army = {"army_id":config.get("armyId"), "generation":"0", "enabled":config.get("enabled"),
                    "center":config.get("centerProvinceId"), "radius":config.get("radius")}
            previous = expected.get(army["army_id"])
            if previous is None or any(army[k] != previous[k] for k in ("army_id","enabled","center","radius")):
                raise StateBindingError("Restored configuration differs from authenticated load")
            armies.append(army)
        self._validated_snapshot = validate_snapshot({"version":1,"armies":armies})
        return self._deferred, self._validated_snapshot

    def authenticated_load(self, binding, event, snapshot):
        self.invalidate()
        if binding.closed or event.get("event") != "load-success":
            raise StateBindingError("Cannot preserve an unsuccessful or closed load")
        snapshot = validate_snapshot(snapshot)
        if not snapshot["armies"]:
            return
        identity = dict(binding.identity)
        if _slot(_canonical(event["absolute_path"])) != identity["absolute_path"]:
            raise StateBindingError("Loaded event does not match authenticated file")
        self._pending = PendingRestore(identity, snapshot,
            _integer(event.get("save_id"), 1, 2**53-1, "load invocation"),
            event["session_id"], _integer(event.get("day"), -2**31, 2**31-1, "loaded day"),
            self._clock() + self._lifetime)

    def pending(self):
        if self._pending is not None and self._clock() >= self._pending.expires_at:
            self.invalidate()
        return self._pending

    def matches(self, load_id):
        pending = self.pending()
        return pending is not None and pending.load_id == load_id


class RuntimeStateStore:
    def __init__(self, directory: str | Path | None = None):
        self.directory = Path(directory) if directory is not None else default_state_directory()

    def _path(self, identity):
        key = hashlib.sha256(identity["absolute_path"].encode("utf-8")).hexdigest()
        return self.directory / (key + "-" + identity["sha256"] + ".runtime.json")

    def commit_candidate(self, event, *, pending_restore: PendingRestore | None = None):
        """Accept only the qualified bridge event; no snapshot from a later tick."""
        if event.get("source") != "rc-native-save-bridge" or event.get("event") != "save-completed" or any(event.get(k) is not True for k in ("writer_close_verified", "final_move_verified", "configuration_frozen")):
            raise StateBindingError("Native save evidence incomplete")
        binding = event.get("binding")
        _binding_deadline(binding)
        snapshot = validate_snapshot(event.get("snapshot"))
        day = _integer(event.get("day"), -2**31, 2**31-1, "save day")
        session = event.get("session_id")
        if not isinstance(session, str) or not 1 <= len(session) <= 256:
            raise StateBindingError("Invalid save session")
        save_id = _integer(event.get("save_id"), 1, 2**53-1, "save invocation")
        with locked_save(event["absolute_path"]) as identity:
            _binding_deadline(binding)
            if pending_restore is not None and not snapshot["armies"]:
                # Startup ironman saving can run before the queued restore RPC.
                # Do not falsely claim its empty native config represents the
                # authenticated loaded task state. Preserve only exact bytes.
                if (identity["absolute_path"] != pending_restore.identity["absolute_path"] or
                        day != pending_restore.day or session != pending_restore.session_id):
                    raise StateBindingError("Startup save differs from pending authenticated load; no inherited sidecar")
                stored = self._restore_identity(pending_restore.identity, day)
                if stored != pending_restore.snapshot:
                    raise StateBindingError("Authenticated sidecar changed while restoration was pending")
                if identity != pending_restore.identity:
                    # Record precisely this completed startup save while its
                    # native callback is held by the bounded handshake. No write
                    # until fresh own-roster restoration has actually succeeded.
                    return StartupSaveReceipt(dict(identity), pending_restore, save_id, session, day)
                return self._path(identity)
            payload = {"schema": SCHEMA, "identity": identity, "day": day,
                       "session_id": session, "save_id": save_id, "snapshot": snapshot}
            return self._write_payload(payload, lambda: _binding_deadline(binding))

    def _write_payload(self, payload, validate_current):
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if len(data) > MAX_SIDECAR:
            raise StateBindingError("Sidecar exceeds bound")
        self.directory.mkdir(parents=True, exist_ok=True)
        target = self._path(payload["identity"])
        fd, temp_name = tempfile.mkstemp(prefix=".rc-state-", suffix=".tmp", dir=self.directory)
        try:
            with os.fdopen(fd, "wb") as file:
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
            validate_current()
            os.replace(temp_name, target)
        finally:
            if os.path.exists(temp_name):
                os.unlink(temp_name)
        return target

    def commit_restored_startup(self, receipt, snapshot, native_session, *, still_current):
        """Explicit post-restore provenance; never labels this as native freeze."""
        if not isinstance(receipt, StartupSaveReceipt):
            raise StateBindingError("Missing observed startup save receipt")
        snapshot = validate_snapshot(snapshot)
        if not isinstance(native_session, str) or not 1 <= len(native_session) <= 256:
            raise StateBindingError("Invalid validated native session")
        expected = {army["army_id"]:army for army in receipt.source.snapshot["armies"]}
        for army in snapshot["armies"]:
            original = expected.get(army["army_id"])
            if original is None or any(army[key] != original[key] for key in ("army_id","enabled","center","radius")):
                raise StateBindingError("Deferred configuration was not in the authenticated load")
        def check():
            if not still_current(receipt):
                raise StateBindingError("Deferred startup binding was superseded")
        check()
        with locked_save(receipt.identity["absolute_path"]) as identity:
            check()
            if identity != receipt.identity:
                raise StateBindingError("Startup save bytes changed before restored binding")
            original = self._restore_identity(receipt.source.identity, receipt.source.day)
            if original != receipt.source.snapshot:
                raise StateBindingError("Source sidecar changed before restored binding")
            provenance = {"kind":"validated-startup-restore", "source_identity":receipt.source.identity,
                          "source_load_id":receipt.source.load_id, "source_day":receipt.source.day,
                          "source_session_id":receipt.source.session_id,
                          "native_restore_session":native_session}
            payload = {"schema":SCHEMA,"identity":identity,"day":receipt.day,
                       "session_id":receipt.session_id,"save_id":receipt.save_id,
                       "snapshot":snapshot,"provenance":provenance}
            return self._write_payload(payload, check)

    def begin_load(self, absolute_path, *, native_binding=None):
        if native_binding is not None:
            _binding_deadline(native_binding)
        context = locked_save(absolute_path)
        identity = context.__enter__()
        try:
            if native_binding is not None:
                _binding_deadline(native_binding)
            return LoadBinding(context, identity)
        except BaseException:
            context.__exit__(None, None, None)
            raise

    def restore_load(self, binding: LoadBinding, *, day: int):
        """Caller owns session/load-event correlation and live army identity checks."""
        if binding.closed:
            raise StateBindingError("Load binding is closed")
        return self._restore_identity(binding.identity, day)

    def _restore_identity(self, identity, day):
        _integer(day, -2**31, 2**31-1, "loaded day")
        target = self._path(identity)
        if not target.exists():
            return None
        with target.open("rb") as file:
            raw = file.read(MAX_SIDECAR + 1)
        if len(raw) > MAX_SIDECAR:
            raise StateBindingError("Sidecar exceeds bound")
        try:
            payload = json.loads(raw, object_pairs_hook=_unique_object,
                                 parse_constant=lambda x: (_ for _ in ()).throw(StateBindingError("Invalid JSON constant")))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise StateBindingError("Invalid sidecar JSON") from error
        expected = {"schema", "identity", "day", "session_id", "save_id", "snapshot"}
        if not isinstance(payload, dict) or set(payload) not in (expected, expected | {"provenance"}) or type(payload["schema"]) is not int or payload["schema"] != SCHEMA:
            raise StateBindingError("Unsupported sidecar schema")
        if payload["identity"] != identity or type(payload["day"]) is not int or payload["day"] != day:
            raise StateBindingError("Sidecar content/path/day mismatch")
        if not isinstance(payload["session_id"], str) or not 1 <= len(payload["session_id"]) <= 256:
            raise StateBindingError("Invalid stored session")
        _integer(payload["identity"]["size"], 1, MAX_SAVE, "stored save size")
        _integer(payload["save_id"], 1, 2**53-1, "stored save invocation")
        if "provenance" in payload:
            provenance = payload["provenance"]
            fields = {"kind","source_identity","source_load_id","source_day","source_session_id","native_restore_session"}
            if not isinstance(provenance, dict) or set(provenance) != fields or provenance["kind"] != "validated-startup-restore":
                raise StateBindingError("Invalid startup restore provenance")
            source = provenance["source_identity"]
            if (not isinstance(source, dict) or set(source) != {"absolute_path","sha256","size"} or
                    source["absolute_path"] != identity["absolute_path"] or
                    not isinstance(source["sha256"], str) or not re.fullmatch('[0-9a-f]{64}', source["sha256"])):
                raise StateBindingError("Invalid provenance file identity")
            _integer(source["size"], 1, MAX_SAVE, "source save size")
            _integer(provenance["source_load_id"], 1, 2**53-1, "source load invocation")
            if type(provenance["source_day"]) is not int or provenance["source_day"] != day:
                raise StateBindingError("Provenance day mismatch")
            if provenance["source_session_id"] != payload["session_id"]:
                raise StateBindingError("Provenance bridge session mismatch")
            if not isinstance(provenance["native_restore_session"], str) or not 1 <= len(provenance["native_restore_session"]) <= 256:
                raise StateBindingError("Invalid native restore session")
        return validate_snapshot(payload["snapshot"])
