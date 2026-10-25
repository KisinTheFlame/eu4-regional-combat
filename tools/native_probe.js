'use strict';
// Diagnostic observations only. Offsets below remain candidates until checked
// against the test game's selected army and observed actions.
function norm(s) { return s.replace(/\\/g, '/').toLowerCase(); }
const matches = Process.enumerateModules().filter(m => norm(m.path) === norm(PROBE_CONFIG.path));
if (matches.length !== 1) throw new Error('No unique exact-path game module');
const mod = matches[0];
for (const span of PROBE_CONFIG.spans) {
    const bytes = new Uint8Array(mod.base.add(span.rva).readByteArray(span.bytes.length / 2));
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    if (hex !== span.bytes) throw new Error('Native code mismatch at RVA ' + span.rva.toString(16));
}
let events = 0;
function emit(kind, data) { if (++events <= 500) send({kind, ...data}); }
function army(p) {
    if (p.isNull()) return null;
    try {
        const province = p.add(0xe8).readPointer();
        return {pointer: p.toString(), key_candidate: p.add(0x20).readU64().toString(),
            owner_candidate: p.add(0xd0).readU64().toString(),
            province_candidate: province.isNull() ? null : province.add(0x20).readS32(),
            path_count_candidate: p.add(0x110).readS32(),
            mission_candidate: p.add(0x1f8).readPointer().toString()};
    } catch (e) { return {pointer: p.toString(), error: String(e)}; }
}
function hook(rva, callbacks) { Interceptor.attach(mod.base.add(rva), callbacks); }
hook(0x144fb00, {
    onEnter(args) { this.panel = args[0]; },
    onLeave() { try { emit('panel_bound', {panel: this.panel.toString(), army: army(this.panel.add(0x40).readPointer())}); } catch (e) { emit('error', {message: String(e)}); } }
});
hook(0x144f560, {onEnter(args) { emit('panel_destroy', {panel: args[0].toString()}); }});
hook(0x147e670, {onEnter(args) { emit('legacy_rebel_button', {action: args[0].toString()}); }});
hook(0x1c9d30, {onEnter(args) { emit('legacy_mission_tick', {army: army(args[1]), thread: this.threadId}); }});
hook(0xd50340, {onEnter(args) {
    let path = null;
    try { const head = args[1].readPointer(); path = {count: args[1].add(0x10).readS32(), first: head.isNull() ? null : head.readS32()}; } catch (_) {}
    emit('move_path', {army: army(args[0]), path, flag3: args[2].toInt32() & 255, flag4: args[3].toInt32() & 255, thread: this.threadId});
}});
hook(0xd4fcb0, {onEnter(args) { emit('clear_path', {army: army(args[0]), thread: this.threadId}); }});
send({kind: 'probe_ready', base: mod.base.toString(), functions: 6, maximum_events: 500});
