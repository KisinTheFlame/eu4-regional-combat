'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/native_memory.js'), 'utf8');
function fixture(options = {}) {
  const bytes = Buffer.alloc(48), scratch = 0x500000n;
  const state = { base: 0x100000n, size: 0x1000n, protect: 4, allocationProtect: 1, state: 0x1000,
    type: 0x20000, returned: 48, calls: 0, ...options };
  const n = v => v instanceof Pointer ? v.value : BigInt(v);
  class Pointer {
    constructor(value) { this.value = BigInt.asUintN(64, n(value)); }
    add(v) { return new Pointer(this.value + n(v)); }
    isNull() { return this.value === 0n; }
    compare(v) { const rhs = n(v); return this.value < rhs ? -1 : this.value > rhs ? 1 : 0; }
    readPointer() { return new Pointer(bytes.readBigUInt64LE(Number(this.value - scratch))); }
    readU64() { const value = bytes.readBigUInt64LE(Number(this.value - scratch)); return { toString: () => value.toString() }; }
    readU32() {
      const offset = Number(this.value - scratch);
      if (state.state !== 0x1000 && offset === 36) assert.fail('Protect of uncommitted memory must not be read');
      return bytes.readUInt32LE(offset);
    }
    toString() { return '0x' + this.value.toString(16); }
  }
  const Process = { arch: 'x64', platform: 'windows', pointerSize: 8,
    findRangeByAddress() { assert.fail('OS query failure must never fall back to Frida'); },
    getModuleByName(name) { assert.equal(name, 'kernel32.dll'); return { getExportByName(symbol) { assert.equal(symbol, 'VirtualQuery'); return new Pointer(0x700000); } }; } };
  const Memory = { alloc(size) { assert.equal(size, 48); return new Pointer(scratch); } };
  function NativeFunction(address, result, args, opts) {
    assert.equal(address.toString(), '0x700000'); assert.equal(result, 'uint64'); assert.deepEqual(Array.from(args), ['pointer', 'pointer', 'uint64']);
    assert.equal(opts.abi, 'win64'); assert.equal(opts.scheduling, 'exclusive');
    return (queried, output, length) => {
      state.calls++; assert.equal(output.value, scratch); assert.equal(length, 48);
      if (state.throw) throw Error('Simulated OS exception');
      if (state.reenter) { const nested = state.reenter; state.reenter = null; nested(); }
      bytes.writeBigUInt64LE(BigInt.asUintN(64, state.base), 0); bytes.writeBigUInt64LE(0x80000n, 8);
      bytes.writeUInt32LE(state.allocationProtect, 16); bytes.writeBigUInt64LE(BigInt.asUintN(64, state.size), 24);
      bytes.writeUInt32LE(state.state, 32); bytes.writeUInt32LE(state.protect, 36); bytes.writeUInt32LE(state.type, 40);
      return { toString: () => String(state.returned) };
    };
  }
  const sandbox = { Process, Memory, NativeFunction }; vm.createContext(sandbox); vm.runInContext(source, sandbox);
  return { query: sandbox.createNativeMemoryQuery(), state, Pointer, factory: sandbox.createNativeMemoryQuery, Process };
}
let count = 0;
function test(name, fn) { fn(); count++; process.stdout.write('ok ' + name + '\n'); }
test('Win64 MBI layout and current protection are interpreted correctly', () => {
  const f = fixture(), r = f.query(new f.Pointer(0x100123));
  assert.equal(r.base.toString(), '0x100000'); assert.equal(r.size, 4096); assert.equal(r.protection, 'rw-');
  assert.equal(r.type, 0x20000); assert.equal(r.source, 'VirtualQuery'); assert.equal(f.state.calls, 1);
});
test('every documented readable protection accepts and preserves execution/write flags', () => {
  for (const [protect, text] of [[2, 'r--'], [4, 'rw-'], [8, 'rw-'], [0x20, 'r-x'], [0x40, 'rwx'], [0x80, 'rwx'], [0x204, 'rw-'], [0x404, 'rw-']]) {
    const f = fixture({ protect }); assert.equal(f.query(new f.Pointer(0x100123)).protection, text);
  }
});
test('uncommitted, free and reserved spans reject without reading undefined Protect', () => {
  for (const state of [0, 0x2000, 0x10000]) { const f = fixture({ state }); assert.equal(f.query(new f.Pointer(0x100123)), null); }
});
test('guard, noaccess, execute-only and unknown protections reject', () => {
  for (const protect of [0, 1, 0x10, 0x104, 0x140, 3, 0xff]) { const f = fixture({ protect }); assert.equal(f.query(new f.Pointer(0x100123)), null); }
});
test('failure, partial result and exceptions reject without alternate query', () => {
  for (const options of [{ returned: 0 }, { returned: 28 }, { returned: 47 }, { throw: true }]) {
    const f = fixture(options); assert.equal(f.query(new f.Pointer(0x100123)), null); assert.equal(f.state.calls, 1);
  }
});
test('bounds reject zero/unsafe size, wrong base, null base and address outside span', () => {
  for (const options of [{ size: 0n }, { size: 0x20000000000000n }, { base: 0x100124n }, { base: 0n }, { size: 0x100n }]) {
    const f = fixture(options); assert.equal(f.query(new f.Pointer(0x100123)), null);
  }
});
test('pointer addition wrap is rejected', () => {
  const f = fixture({ base: 0xfffffffffffff000n, size: 0x2000n }); assert.equal(f.query(new f.Pointer(0xfffffffffffff123n)), null);
});
test('null address avoids OS call entirely', () => {
  const f = fixture(); assert.equal(f.query(new f.Pointer(0)), null); assert.equal(f.state.calls, 0); assert.equal(f.query.status().busy, false);
});
test('query has no cross-call map cache and does not reuse stale scratch result', () => {
  const f = fixture(), p = new f.Pointer(0x100123); assert(f.query(p)); f.state.returned = 0;
  assert.equal(f.query(p), null); assert.equal(f.state.calls, 2); f.state.returned = 48; f.state.protect = 1;
  assert.equal(f.query(p), null); assert.equal(f.state.calls, 3);
});
test('reentrancy rejects nested access without corrupting outer scratch or busy state', () => {
  const f = fixture(), p = new f.Pointer(0x100123); f.state.reenter = () => assert.equal(f.query(p), null);
  assert(f.query(p)); assert.equal(f.state.calls, 1); assert.equal(f.query.status().busy, false); assert.equal(f.query.status().rejected, 1);
});
test('wrong platform or pointer width refuses helper initialization', () => {
  for (const change of [{ platform: 'linux' }, { arch: 'ia32' }, { pointerSize: 4 }]) { const f = fixture(); Object.assign(f.Process, change); assert.throws(() => f.factory(), /Windows x64/); }
});
process.stdout.write(count + ' native-memory tests passed\n');
