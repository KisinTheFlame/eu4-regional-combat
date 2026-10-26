"""Local Windows x64 ctypes client for core_bridge.dll; never injects into EU4.

Complete snapshot schema (all boolean fields must be real bool values)::

    snapshot = {
        "session_id": "campaign/load-1", "snapshot_id": 1, "day": 100,
        "complete": True, "paused": False,
        "army": {"key": {"id": "0x19d300000036", "generation": 1},
                 "province": 149, "destination": None, "in_battle": False,
                 "retreating": False, "movement_locked": False,
                 "can_accept_orders": True},
        "provinces": [{"id": 149, "owned_by_player": True,
                       "occupied_by_hostile": False}],
        "range_edges": [], "enemies": [],
        "routes": {"snapshot_id": 1, "complete": True,
                   "path_context": "actual-army-context", "steps": {"149": 0}},
    }
    with CoreClient(dll_path, "0x19d300000036", 1) as core:
        core.enable(snapshot)
        core.begin_settings(snapshot)
        core.set_draft_radius(3)
        print(core.preview(snapshot))
        core.apply_settings()
        decision = core.tick(snapshot)
        if decision.command is not None:
            accepted = adapter.submit_and_verify(decision.command)
            core.ack(decision.command.sequence, accepted=accepted)

The adapter in this example is supplied by the host, not this module. It must
verify commands before accepting them. Move/Stop are returned only after RC_OK.
Range edges are geographical land/strait edges with applicable access rights,
ignoring forts. Routes independently describe native legal movement from the
actual army position. Native selected-route hops need not be minimum hops.
Use routes=None when evidence is unavailable; previews still work. Missing
route targets mean unreachable only when routes.complete=True. No simulation
fallback is exposed. This wrapper does not read or write a game process/save.
"""
from __future__ import annotations

import ctypes as C
from dataclasses import dataclass
from enum import IntEnum
import json
from pathlib import Path
import struct
import threading
from collections.abc import Mapping

ABI_VERSION = 1
MAX_PROVINCES = 1_000_000
MAX_EDGES = 8_000_000
MAX_ENEMIES = 1_000_000
MAX_TEXT_BYTES = 4096


class Result(IntEnum):
    OK = 0
    INVALID_ARGUMENT = 1
    ABI_MISMATCH = 2
    INVALID_HANDLE = 3
    INVALID_WORLD = 4
    REJECTED = 5
    BUFFER_TOO_SMALL = 6
    OUT_OF_MEMORY = 7
    INTERNAL_ERROR = 8


class Status(IntEnum):
    DISABLED = 0
    WAITING = 1
    ATTACKING = 2
    RECOVERING = 3
    RETURNING = 4
    CANNOT_RETURN = 5
    ORDERS_BLOCKED = 6
    PAUSED = 7
    INVALID_SNAPSHOT = 8
    SESSION_CHANGED = 9
    AWAITING_COMMAND = 10
    COMMAND_REJECTED = 11
    ROUTES_UNAVAILABLE = 12


class CommandKind(IntEnum):
    MOVE = 1
    STOP = 2


@dataclass(frozen=True)
class Command:
    kind: CommandKind
    destination: int | None
    sequence: int


@dataclass(frozen=True)
class Decision:
    command: Command | None
    status: Status
    disabled_after_defeat: bool


@dataclass(frozen=True)
class Configuration:
    army_id: int
    generation: int
    center: int
    radius: int
    enabled: bool
    status: Status


class BridgeError(RuntimeError):
    def __init__(self, operation: str, result: int):
        self.operation = operation
        self.result = Result(result)
        super().__init__(f"{operation}: {self.result.name}")


class _ArmyKey(C.Structure):
    _fields_ = [("id", C.c_uint64), ("generation", C.c_uint64)]


class _Province(C.Structure):
    _fields_ = [("id", C.c_uint32), ("flags", C.c_uint32)]


class _Edge(C.Structure):
    _fields_ = [("from_id", C.c_uint32), ("to", C.c_uint32)]


class _Enemy(C.Structure):
    _fields_ = [("key", _ArmyKey), ("province", C.c_uint32), ("flags", C.c_uint32)]


class _Route(C.Structure):
    _fields_ = [("province", C.c_uint32), ("hops", C.c_int32)]


class _Create(C.Structure):
    _fields_ = [("size", C.c_uint32), ("version", C.c_uint32), ("army", _ArmyKey)]


class _World(C.Structure):
    _fields_ = [
        ("size", C.c_uint32), ("version", C.c_uint32),
        ("session_utf8", C.c_char_p), ("session_bytes", C.c_uint32), ("flags", C.c_uint32),
        ("snapshot_id", C.c_uint64), ("day", C.c_int64), ("army", _ArmyKey),
        ("province", C.c_uint32), ("destination", C.c_uint32),
        ("army_flags", C.c_uint32), ("province_count", C.c_uint32),
        ("provinces", C.POINTER(_Province)), ("range_edges", C.POINTER(_Edge)),
        ("edge_count", C.c_uint32), ("enemy_count", C.c_uint32),
        ("enemies", C.POINTER(_Enemy)), ("routes", C.POINTER(_Route)),
        ("route_count", C.c_uint32), ("route_context_bytes", C.c_uint32),
        ("route_context_utf8", C.c_char_p), ("routes_snapshot_id", C.c_uint64),
    ]


class _Decision(C.Structure):
    _fields_ = [("size", C.c_uint32), ("version", C.c_uint32),
                ("command", C.c_uint32), ("destination", C.c_uint32),
                ("sequence", C.c_uint64), ("status", C.c_uint32), ("notification", C.c_uint32)]


class _Configuration(C.Structure):
    _fields_ = [("size", C.c_uint32), ("version", C.c_uint32), ("army", _ArmyKey),
                ("center", C.c_uint32), ("radius", C.c_int32),
                ("enabled", C.c_uint32), ("status", C.c_uint32)]


def _integer(value, bits: int, *, signed=False, nonzero=False) -> int:
    if isinstance(value, str):
        try:
            value = int(value, 16 if value.lower().startswith("0x") else 10)
        except ValueError as exc:
            raise ValueError("expected a decimal or 0x-prefixed integer") from exc
    if type(value) is not int:
        raise ValueError("expected an exact integer, not bool or float")
    low, high = (-(1 << (bits - 1)), (1 << (bits - 1)) - 1) if signed else (0, (1 << bits) - 1)
    if not low <= value <= high or (nonzero and value == 0):
        raise ValueError(f"integer outside {'int' if signed else 'uint'}{bits} range")
    return value


def _flag(value) -> int:
    if type(value) is not bool:
        raise ValueError("snapshot flags must be bool")
    return int(value)


def _key(data) -> _ArmyKey:
    return _ArmyKey(_integer(data["id"], 64, nonzero=True), _integer(data["generation"], 64))


def _text(value: str, *, required=False) -> bytes:
    if not isinstance(value, str):
        raise ValueError("expected UTF-8 text")
    encoded = value.encode("utf-8", errors="strict")
    if b"\0" in encoded or len(encoded) > MAX_TEXT_BYTES or (required and not encoded):
        raise ValueError("invalid text length or embedded NUL")
    return encoded


def _rows(value, maximum: int):
    if not isinstance(value, (list, tuple)) or len(value) > maximum:
        raise ValueError("expected a bounded list or tuple")
    return value


class _Snapshot:
    """Own every byte/array referenced by the POD until the native call completes."""
    def __init__(self, value):
        if isinstance(value, (str, bytes, bytearray)):
            value = json.loads(value)
        if not isinstance(value, Mapping):
            raise ValueError("snapshot must be a mapping or JSON object")
        w = self.world = _World(size=C.sizeof(_World), version=ABI_VERSION)
        self.keepalive = []
        session = _text(value["session_id"], required=True)
        self.keepalive.append(session)
        w.session_utf8, w.session_bytes = session, len(session)
        w.snapshot_id = _integer(value["snapshot_id"], 64, nonzero=True)
        w.day = _integer(value["day"], 64, signed=True)
        w.flags = _flag(value["complete"]) | (_flag(value["paused"]) << 1)
        army = value["army"]
        w.army = _key(army["key"])
        w.province = _integer(army["province"], 32, nonzero=True)
        w.destination = 0 if army["destination"] is None else _integer(army["destination"], 32)
        w.army_flags = sum(_flag(army[name]) << index for index, name in enumerate(
            ("in_battle", "retreating", "movement_locked", "can_accept_orders")))
        provinces = _rows(value["provinces"], MAX_PROVINCES)
        self._array("provinces", "province_count", _Province, [
            _Province(_integer(p["id"], 32, nonzero=True),
                      _flag(p["owned_by_player"]) | (_flag(p["occupied_by_hostile"]) << 1)) for p in provinces])
        edges = value["range_edges"]
        if isinstance(edges, Mapping):
            count = sum(len(_rows(neighbors, MAX_PROVINCES)) for neighbors in edges.values())
            if count > MAX_EDGES:
                raise ValueError("too many range edges")
            edges = [(origin, target) for origin, neighbors in edges.items() for target in neighbors]
        edges = _rows(edges, MAX_EDGES)
        self._array("range_edges", "edge_count", _Edge, [
            _Edge(_integer(edge[0], 32, nonzero=True), _integer(edge[1], 32, nonzero=True))
            for edge in edges if self._pair(edge)])
        enemies = _rows(value["enemies"], MAX_ENEMIES)
        self._array("enemies", "enemy_count", _Enemy, [
            _Enemy(_key(e["key"]), _integer(e["province"], 32),
                   _flag(e["visible"]) | (_flag(e["legally_attackable"]) << 1)) for e in enemies])
        routes = value["routes"]
        if routes is not None:
            w.flags |= 4 | (_flag(routes["complete"]) << 3)
            w.routes_snapshot_id = _integer(routes["snapshot_id"], 64)
            context = _text(routes["path_context"])
            self.keepalive.append(context)
            w.route_context_utf8, w.route_context_bytes = context, len(context)
            steps = routes["steps"]
            if not isinstance(steps, Mapping) or len(steps) > MAX_PROVINCES:
                raise ValueError("route steps must be a bounded province-to-hop mapping")
            self._array("routes", "route_count", _Route, [
                _Route(_integer(province, 32, nonzero=True), _integer(hops, 32, signed=True))
                for province, hops in steps.items()])

    @staticmethod
    def _pair(value):
        if not isinstance(value, (list, tuple)) or len(value) != 2:
            raise ValueError("each range edge must be a [from, to] pair")
        return True

    def _array(self, field, count_field, item_type, values):
        array = (item_type * len(values))(*values)
        self.keepalive.append(array)
        setattr(self.world, field, array)
        setattr(self.world, count_field, len(values))


def _check(operation: str, result: int):
    if result != Result.OK:
        raise BridgeError(operation, result)


def _decision(out: _Decision) -> Decision:
    command = None if out.command == 0 else Command(CommandKind(out.command), out.destination or None, out.sequence)
    return Decision(command, Status(out.status), out.notification == 1)


class CoreClient:
    """One army handle. Use a new client for a newly resolved army identity.

    All methods are serialized, including the two preview calls. close() releases
    only the opaque controller; this class never issues game commands itself.
    """
    def __init__(self, dll_path, army_id, generation):
        if struct.calcsize("P") != 8:
            raise RuntimeError("core_bridge requires 64-bit Python")
        self._lock = threading.RLock()
        self._handle = 0
        self._dll = C.CDLL(str(Path(dll_path).resolve(strict=True)))
        signatures = {
            "rc_create": [C.POINTER(_Create), C.POINTER(C.c_uint64)],
            "rc_destroy": [C.c_uint64],
            "rc_world": [C.c_uint64, C.c_uint32, C.POINTER(_World), C.POINTER(_Decision)],
            "rc_ack": [C.c_uint64, C.c_uint64, C.c_uint32],
            "rc_settings": [C.c_uint64, C.c_uint32, C.c_int32],
            "rc_preview": [C.c_uint64, C.POINTER(_World), C.POINTER(C.c_uint32), C.c_uint32, C.POINTER(C.c_uint32)],
            "rc_preview_from": [C.c_uint64, C.POINTER(_World), C.c_uint32, C.c_int32,
                                C.POINTER(C.c_uint32), C.c_uint32, C.POINTER(C.c_uint32)],
            "rc_event": [C.c_uint64, C.c_uint32, C.POINTER(_Decision)],
            "rc_configuration": [C.c_uint64, C.POINTER(_Configuration)],
            "rc_bind_configuration": [C.c_uint64, C.POINTER(_World), C.POINTER(_Configuration)],
        }
        for name, arguments in signatures.items():
            function = getattr(self._dll, name)
            function.argtypes, function.restype = arguments, C.c_int32
        create = _Create(C.sizeof(_Create), ABI_VERSION,
                         _ArmyKey(_integer(army_id, 64, nonzero=True), _integer(generation, 64)))
        handle = C.c_uint64()
        _check("create", self._dll.rc_create(C.byref(create), C.byref(handle)))
        self._handle = handle.value

    def __enter__(self):
        self._active()
        return self

    def __exit__(self, *_):
        self.close()

    def _active(self):
        if not self._handle:
            raise RuntimeError("core client is closed")
        return self._handle

    def close(self):
        with self._lock:
            if self._handle:
                _check("destroy", self._dll.rc_destroy(self._handle))
                self._handle = 0

    def _world(self, operation, snapshot):
        with self._lock:
            handle = self._active()
            packed = _Snapshot(snapshot)
            out = _Decision(size=C.sizeof(_Decision), version=ABI_VERSION)
            _check("world", self._dll.rc_world(handle, operation, C.byref(packed.world), C.byref(out)))
            return _decision(out)

    def enable(self, snapshot): return self._world(1, snapshot)

    def bind_configuration(self, snapshot, *, center, radius, enabled):
        """Bind verified same-session UI state or exact-save restored state."""
        with self._lock:
            packed = _Snapshot(snapshot)
            current = self.configuration()
            saved = _Configuration(C.sizeof(_Configuration), ABI_VERSION,
                                   _ArmyKey(current.army_id, current.generation),
                                   _integer(center, 32), _integer(radius, 32, signed=True),
                                   int(_flag(enabled)), 0)
            _check("bind_configuration", self._dll.rc_bind_configuration(
                self._active(), C.byref(packed.world), C.byref(saved)))
    def disable(self, snapshot): return self._world(2, snapshot)
    def tick(self, snapshot): return self._world(3, snapshot)
    def begin_settings(self, snapshot): return self._world(4, snapshot)

    def ack(self, sequence, *, accepted: bool):
        with self._lock:
            _check("ack", self._dll.rc_ack(self._active(), _integer(sequence, 64, nonzero=True),
                                           1 if _flag(accepted) else 2))

    def _settings(self, operation, radius=0):
        with self._lock:
            _check("settings", self._dll.rc_settings(self._active(), operation, _integer(radius, 32, signed=True)))

    def set_draft_radius(self, radius): self._settings(1, radius)
    def apply_settings(self): self._settings(2)
    def cancel_settings(self): self._settings(3)

    def preview(self, snapshot) -> list[int]:
        with self._lock:
            handle = self._active()
            packed = _Snapshot(snapshot)
            needed = C.c_uint32()
            result = self._dll.rc_preview(handle, C.byref(packed.world), None, 0, C.byref(needed))
            if result not in (Result.OK, Result.BUFFER_TOO_SMALL):
                _check("preview", result)
            capacity = needed.value
            if capacity > MAX_PROVINCES or (result == Result.OK and capacity != 0):
                raise RuntimeError("invalid native preview length")
            if not capacity:
                if result != Result.OK:
                    raise RuntimeError("native preview requested an empty retry")
                return []
            buffer = (C.c_uint32 * capacity)()
            _check("preview", self._dll.rc_preview(handle, C.byref(packed.world), buffer, capacity, C.byref(needed)))
            if needed.value > capacity:
                raise RuntimeError("native preview exceeded capacity")
            return list(buffer[:needed.value])

    def _event(self, event):
        with self._lock:
            out = _Decision(size=C.sizeof(_Decision), version=ABI_VERSION)
            _check("event", self._dll.rc_event(self._active(), event, C.byref(out)))
            return _decision(out)

    def preview_from(self, snapshot, center, radius) -> list[int]:
        """Compute geographic scope without moving the army or changing its task."""
        with self._lock:
            handle = self._active()
            packed = _Snapshot(snapshot)
            center = _integer(center, 32, nonzero=True)
            radius = _integer(radius, 32, signed=True)
            needed = C.c_uint32()
            args = (handle, C.byref(packed.world), center, radius)
            result = self._dll.rc_preview_from(*args, None, 0, C.byref(needed))
            if result not in (Result.OK, Result.BUFFER_TOO_SMALL):
                _check("preview_from", result)
            capacity = needed.value
            if capacity > MAX_PROVINCES or (result == Result.OK and capacity != 0):
                raise RuntimeError("invalid native preview length")
            if not capacity:
                if result != Result.OK:
                    raise RuntimeError("native preview requested an empty retry")
                return []
            buffer = (C.c_uint32 * capacity)()
            _check("preview_from", self._dll.rc_preview_from(*args, buffer, capacity, C.byref(needed)))
            if needed.value > capacity:
                raise RuntimeError("native preview exceeded capacity")
            return list(buffer[:needed.value])

    def manual_command(self): return self._event(1)
    def defeated(self): return self._event(2)

    def configuration(self) -> Configuration:
        with self._lock:
            out = _Configuration(size=C.sizeof(_Configuration), version=ABI_VERSION)
            _check("configuration", self._dll.rc_configuration(self._active(), C.byref(out)))
            return Configuration(out.army.id, out.army.generation, out.center, out.radius,
                                 bool(out.enabled), Status(out.status))
