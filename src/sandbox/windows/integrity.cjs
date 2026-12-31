// Hash the installed files as well as the downloaded archive. A partial
// extraction or a stale chunk from an older install must stop admission.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

function fileHash(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 ** 2)
    throw Error("Unsafe sandbox runtime file");
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function bundleHash(root) {
  const hash = createHash("sha256");
  let count = 0;
  function walk(dir, relative) {
    if (!fs.lstatSync(dir).isDirectory()) throw Error("Linked runtime directory");
    for (const name of fs.readdirSync(dir).sort()) {
      if (++count > 128) throw Error("Unexpected runtime entries");
      const full = path.join(dir, name);
      const key = relative + name;
      if (fs.lstatSync(full).isDirectory()) walk(full, key + "/");
      else hash.update(JSON.stringify([key, fileHash(full)]));
    }
  }
  walk(root, "");
  return hash.digest("hex");
}

function supervisorHash() {
  return ["launch.cpp", "launch.exe", "driver.cjs"]
    .map((name) => fileHash(path.join(__dirname, name)))
    .join(".");
}

function verifyBundle(dir) {
  if (bundleHash(dir) !== "1f1fe1d064665683b69398feb3de0798d7915646b1fcd21899a4f64f55ebd172")
    throw Error("Incomplete or altered Pi runtime. Reinstall the pinned bundle.");
}

module.exports = { verifyBundle, supervisorHash };
