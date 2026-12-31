const { execFileSync, spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { createHash, randomUUID } = require("node:crypto");

function dpapiEncrypt(plaintext) {
  if (process.platform !== "win32") return null;
  try {
    const script =
      "Add-Type -AssemblyName System.Security; " +
      "$raw = [Console]::In.ReadToEnd(); " +
      "$bytes = [System.Text.Encoding]::UTF8.GetBytes($raw); " +
      "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
      "[Convert]::ToBase64String($enc)";
    const ps = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    return execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
      input: plaintext,
      encoding: "utf-8",
      windowsHide: true,
      timeout: 8000,
    }).trim();
  } catch {
    return null;
  }
}

function dpapiDecrypt(b64) {
  if (process.platform !== "win32") return null;
  try {
    const script =
      "Add-Type -AssemblyName System.Security; " +
      "$b64 = [Console]::In.ReadToEnd().Trim(); " +
      "$enc = [Convert]::FromBase64String($b64); " +
      "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
      "[System.Text.Encoding]::UTF8.GetString($dec)";
    const ps = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    return execFileSync(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
      input: b64,
      encoding: "utf-8",
      windowsHide: true,
      timeout: 8000,
    });
  } catch {
    return null;
  }
}

const windows = process.platform === "win32";
const stateHome = windows
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Jarvis")
  : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "jarvis");
const secretDir = path.join(stateHome, "secrets");
function profile(cwd = process.cwd()) {
  const real = fs.realpathSync(cwd);
  const id = createHash("sha256")
    .update(windows ? real.toLowerCase() : real)
    .digest("hex");
  return path.join(stateHome, "runtime", id + ".json");
}

function publish(cwd, port, key) {
  const file = profile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // A transient PowerShell startup failure must never publish a plaintext key.
  const sealed = windows ? (dpapiEncrypt(key) || dpapiEncrypt(key)) : key;
  if (!sealed) throw new Error("Could not protect local service credentials");
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify({ port, sealed }), { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
  return () => fs.rmSync(file, { force: true });
}
function credentials(cwd) {
  const file = profile(cwd);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (!windows && (stat.uid !== process.getuid() || stat.mode & 0o077)))
    throw new Error("Unsafe service credential permissions");
  const { port, sealed } = JSON.parse(fs.readFileSync(file, "utf8"));
  const key = windows ? dpapiDecrypt(sealed)?.trim() : sealed;
  if (!/^[a-f0-9]{64}$/.test(key || "") || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid local service profile");
  return { port, key };
}
function startDetached(entry, cwd, env) {
  const child = spawn(process.execPath, ["--experimental-strip-types", entry], {
    cwd,
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return child;
}
function powerEvents(report) {
  // A timer gap also covers headless suspend/resume with no Electron client.
  let last = Date.now(),
    previous = "";
  const timer = setInterval(() => {
    const now = Date.now();
    if (now - last > 60000) report("resume");
    last = now;
    if (!windows) {
      try {
        const base = "/sys/class/power_supply";
        const battery = fs.readdirSync(base).find((name) => name.startsWith("BAT"));
        if (!battery) return;
        const state = fs.readFileSync(path.join(base, battery, "status"), "utf8").trim();
        if (state !== previous) report(state === "Discharging" ? "battery" : "ac");
        previous = state;
      } catch {
        /* Battery telemetry is optional on servers. */
      }
    }
  }, 15000);
  timer.unref();
  return () => clearInterval(timer);
}
module.exports = {
  secretDir,
  dpapiEncrypt,
  dpapiDecrypt,
  credentials,
  publish,
  startDetached,
  powerEvents,
};
