/* Windows x64 readable-region query. Uses only kernel32!VirtualQuery and a
 * private 48-byte buffer. No hooks, page-protection changes or game functions.
 * This helper deliberately has no memory-map cache: callers own bounded
 * per-operation caches and invalidate them at native mutation boundaries.
 */
function createNativeMemoryQuery() {
  'use strict';
  if (Process.platform !== 'windows' || Process.arch !== 'x64' || Process.pointerSize !== 8)
    throw Error('Native memory query requires Windows x64');
  const query = new NativeFunction(Process.getModuleByName('kernel32.dll').getExportByName('VirtualQuery'),
    'uint64', ['pointer', 'pointer', 'uint64'],
    { abi: 'win64', scheduling: 'exclusive', exceptions: 'steal' });
  // MEMORY_BASIC_INFORMATION64: Base=0, AllocationBase=8,
  // AllocationProtect=16, padding/PartitionId=20, RegionSize=24,
  // State=32, Protect=36, Type=40, trailing alignment=44. Size=48.
  const buffer = Memory.alloc(0x30);
  let busy = false, calls = 0, rejected = 0;
  function findReadableRange(address) {
    if (busy) { rejected++; return null; }
    busy = true; calls++;
    try {
      if (!address || address.isNull()) { rejected++; return null; }
      if (Number(query(address, buffer, 0x30).toString()) !== 0x30) { rejected++; return null; }
      // Protect is undefined for free/reserved regions. Do not consult it
      // until MEM_COMMIT has been established from this exact query result.
      if (buffer.add(0x20).readU32() !== 0x1000) { rejected++; return null; }
      const protect = buffer.add(0x24).readU32(), basic = protect & 0xff;
      if ((protect & 0x100) !== 0 || ![0x02, 0x04, 0x08, 0x20, 0x40, 0x80].includes(basic)) { rejected++; return null; }
      const base = buffer.readPointer(), size = Number(buffer.add(0x18).readU64().toString());
      if (base.isNull() || !Number.isSafeInteger(size) || size <= 0) { rejected++; return null; }
      const end = base.add(size);
      if (end.compare(base) <= 0 || address.compare(base) < 0 || address.compare(end) >= 0) { rejected++; return null; }
      const write = [0x04, 0x08, 0x40, 0x80].includes(basic), execute = [0x20, 0x40, 0x80].includes(basic);
      return { base, size, protection: 'r' + (write ? 'w' : '-') + (execute ? 'x' : '-'),
        source: 'VirtualQuery', nativeProtection: protect, type: buffer.add(0x28).readU32() };
    } catch (_) {
      // An OS query failure is unreadable. Never retry through the slower
      // Frida map enumerator, which may describe a different map generation.
      rejected++; return null;
    } finally { busy = false; }
  }
  findReadableRange.status = () => ({ source: 'VirtualQuery', calls, rejected, busy });
  return Object.freeze(findReadableRange);
}
