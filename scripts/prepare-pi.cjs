// Fetch only the pinned CLI bundle, without installing dependencies or running package scripts.
const fs = require("node:fs"),
  path = require("node:path"),
  { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const dir = path.resolve("node_modules/jarvis-pi");
const archive = path.join(dir, "earendil-works-pi-coding-agent-1.11.0.tgz");
fs.mkdirSync(dir, { recursive: true });
execFileSync(
  process.execPath,
  [
    process.env.npm_execpath,
    "pack",
    "@earendil-works/pi-coding-agent@1.11.0",
    "--ignore-scripts",
    "--silent",
    "--pack-destination",
    dir,
  ],
  { stdio: "inherit" },
);
if (
  createHash("sha512").update(fs.readFileSync(archive)).digest("base64") !==
  "fbrXgetaUwe5gn6rU4KUe5kzqZOzuupjmerbTNCa+0KPtkdJpVUkQEMC1WF93T1zT6qC+oOk961uUFKv24WbPA=="
)
  throw Error("Unexpected CLI archive");
execFileSync(path.join(process.env.SystemRoot, "System32", "tar.exe"), [
  "-xf",
  archive,
  "-C",
  dir,
  "package/dist/bundle",
  "package/package.json",
]);

const integrity = require("../src/sandbox/windows/integrity.cjs");
integrity.verifyBundle(path.join(dir, "package"));
fs.writeFileSync(path.join(dir, "supervisor.build"), integrity.supervisorHash());
