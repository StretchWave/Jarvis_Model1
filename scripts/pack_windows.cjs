// Include only the pinned runtime files. Never collect user profiles, projects or bot credentials.
const fs = require("node:fs");
const path = require("node:path");
const integrity = require("../src/sandbox/windows/integrity.cjs");
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== "win32") throw Error("Only Windows has been validated");
  const root = path.resolve(__dirname, "..");
  const app = path.join(context.appOutDir, "resources", "app");
  const copy = (name) => {
    const src = path.join(root, name),
      dest = path.join(app, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  };
  const pi = "node_modules/jarvis-pi";
  if (fs.readFileSync(path.join(root, pi, "supervisor.build"), "utf8") !== integrity.supervisorHash())
    throw Error("Run npm run sandbox:setup first");
  integrity.verifyBundle(path.join(root, pi, "package"));
  copy(pi + "/supervisor.build");
  fs.cpSync(path.join(root, pi, "package"), path.join(app, pi, "package"), { recursive: true });
  integrity.verifyBundle(path.join(app, pi, "package"));
  for (const name of ["test_coordinator", "test_self_budget", "test_adaptive_routing", "test_owner_desk"])
    copy("tests/" + name + ".ts");
  const speech = fs.readFileSync(path.join(root, "src/sandbox/windows/speech_assets.ts"), "utf8");
  const manifest = JSON.parse(
    speech.slice(speech.indexOf("{"), speech.lastIndexOf("}") + 1).replace(/,\s*}/g, "}"),
  );
  for (const [file, hash] of Object.entries(manifest)) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(file) || file.includes("..")) throw Error("Invalid speech manifest");
    const name = "node_modules/jarvis-moonshine/" + file;
    copy(name);
    if (
      require("node:crypto")
        .createHash("sha256")
        .update(fs.readFileSync(path.join(app, name)))
        .digest("hex") !== hash
    )
      throw Error("Unverified local speech bundle");
  }
  copy("node_modules/jarvis-moonshine/models/LICENSE");
  for (const name of [
    "src/sandbox/windows/launch.exe",
    "src/service.ts",
    "public/desk.js",
    "scripts/kokoro_worker.py",
    "electron/backend-entry.cjs",
  ]) {
    if (!fs.existsSync(path.join(app, name))) throw Error("Missing runtime file " + name);
  }
};
