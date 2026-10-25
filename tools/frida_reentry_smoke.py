"""Reproduce listener suppression and validate replacement reentry in an owned dummy.

Requires Python package frida. Does not attach to EU4 or any existing process.
"""
import json
import subprocess
import sys

import frida

SOURCE = r'''
const cm = new CModule('int target(int a) { return a+1; } int trigger(int a) { return a+2; }');
let count = 0;
const targetDefault = new NativeFunction(cm.target, 'int', ['int']);
const targetAll = new NativeFunction(cm.target, 'int', ['int'], { traps: 'all' });
const trigger = new NativeFunction(cm.trigger, 'int', ['int']);
Interceptor.attach(cm.target, { onEnter() { count++; } });
rpc.exports.run = function () {
  const listener = Interceptor.attach(cm.trigger, {
    onLeave() { targetDefault(5); targetAll(5); }
  });
  Interceptor.flush();
  trigger(1);
  const listenerHits = count;
  listener.detach();
  const replacement = new NativeCallback(function (a) {
    const result = trigger(a);
    targetDefault(5); targetAll(5);
    return result;
  }, 'int', ['int']);
  Interceptor.replace(cm.trigger, replacement);
  Interceptor.flush();
  const result = trigger(1);
  const replacementHits = count - listenerHits;
  Interceptor.revert(cm.trigger);
  Interceptor.detachAll();
  return { listenerHits, replacementHits, result };
};
'''


def main():
    flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    child = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(120)"], creationflags=flags
    )
    session = None
    try:
        session = frida.attach(child.pid)
        script = session.create_script(SOURCE)
        script.load()
        result = script.exports_sync.run()
        print(json.dumps({"frida": frida.__version__, **result}))
        assert result == {"listenerHits": 0, "replacementHits": 2, "result": 3}, result
        script.unload()
        session.detach()
        session = None
    finally:
        child.terminate()
        child.wait()
        if session is not None:
            try:
                session.detach()
            except frida.InvalidOperationError:
                pass


if __name__ == "__main__":
    main()
