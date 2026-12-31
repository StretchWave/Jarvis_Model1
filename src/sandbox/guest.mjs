// Trusted worker bootstrap. Guest source ONLY enters QuickJS bytecode inside Wasm.
// No WASI, native modules, filesystem bridge, event loop, callbacks or host handles.
import { parentPort, workerData } from "node:worker_threads";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-wasmfile-release-sync";

async function evaluate() {
  const { files, source, write, deadline } = workerData;
  const wasm = await newQuickJSWASMModuleFromVariant(variant);
  const vm = wasm.newContext();
  vm.runtime.setMemoryLimit(16 * 1024 * 1024);
  vm.runtime.setMaxStackSize(256 * 1024);
  vm.runtime.setInterruptHandler(() => Date.now() >= deadline);
  // Compile separately so guest syntax cannot reach the bootstrap's lexical scope.
  const bootstrap = `
    (() => {
      const files = new Map(${JSON.stringify(files)});
      const allowed = new Set(${JSON.stringify(write)});
      const changes = new Map();
      const scratch = new Map();
      const project = Object.freeze({
        list: () => Array.from(files.keys()),
        read(path) {
          if (!files.has(path)) throw Error("File outside manifest");
          return files.get(path);
        },
        write(path, text) {
          if (!allowed.has(path) || typeof text !== "string") throw Error("Write denied");
          files.set(path,text);
          changes.set(path,text);
        },
        scratch
      });
      const run = Function("project", '"use strict";\\n' + ${JSON.stringify(source)});
      const result = run(project);
      if (typeof result !== "string") throw Error("Expected a synchronous string result");
      if (${write.length === 0}) return result;
      return JSON.stringify({note:result, changes:Array.from(changes)});
    })()
  `;
  try {
    const r = vm.evalCode(bootstrap, "job.js", { type: "global" });
    if (r.error) {
      r.error.dispose();
      throw Error("Guest execution denied, interrupted or invalid");
    }
    try {
      if (vm.typeof(r.value) !== "string") throw Error("Invalid guest response");
      const output = vm.getString(r.value);
      if (output.length > 524288) throw Error("Response too large");
      // In a read-only guest, serialize the primitive on the trusted side.
      // A repository script can replace JSON.stringify or Object.prototype.toJSON.
      return write.length === 0 ? JSON.stringify({ note: output, changes: [] }) : output;
    } finally {
      r.value.dispose();
    }
  } finally {
    vm.dispose();
  }
}
try {
  parentPort.postMessage(await evaluate());
} catch {
  parentPort.postMessage(null);
}
