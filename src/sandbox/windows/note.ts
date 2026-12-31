import { speechAssets } from "./speech_assets.ts";
import { spawn } from "node:child_process";
import os from "node:os";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodePath, supervisorCurrent } from "./native.ts";
const binaryHash = "05f4251bce9293c2ab492cb17ca7724a0ffd0d06c881ba2ee83b82a89c2fc740";
let active = false;
export async function convertNote(input: Buffer, encode: boolean, signal: AbortSignal) {
  return runVoice(input, encode ? "encode" : "decode", signal);
}
const decoder = `const path=require("node:path");
const {OfflineRecognizer}=require("./sherpa-onnx-node/non-streaming-asr.js");
const model=f=>path.join(__dirname,"models",f);
const recognizer=new OfflineRecognizer({
 featConfig:{sampleRate:16000,featureDim:80},
 modelConfig:{moonshine:{encoder:model("encoder_model.ort"),mergedDecoder:model("decoder_model_merged.ort")},
 tokens:model("tokens.txt"),numThreads:2,provider:"cpu",debug:0}
});
const data=[];
process.stdin.on("data",b=>data.push(b));
process.stdin.on("end",()=>{
 const raw=Buffer.concat(data);
 const samples=Float32Array.from(new Int16Array(raw.buffer,raw.byteOffset,raw.byteLength/2),n=>n/32768);
 const stream=recognizer.createStream();
 stream.acceptWaveform({sampleRate:16000,samples});
 recognizer.decode(stream);
 process.stdout.write(JSON.stringify(recognizer.getResult(stream).text));
});`;
export async function localSpeech(pcm: Buffer, signal: AbortSignal) {
  if (pcm.length < 3200 || pcm.length > 960000 || pcm.length % 2) throw Error("Invalid samples");
  const out = await runVoice(pcm, "speech", signal);
  const text = JSON.parse(out.toString("utf8"));
  if (typeof text !== "string") throw Error("Recognition failed");
  return text.trim().slice(0, 1500);
}
async function runVoice(input: Buffer, mode: "encode" | "decode" | "speech", signal: AbortSignal) {
  const encode = mode === "encode",
    speech = mode === "speech";
  signal.throwIfAborted();
  const node = nodePath(),
    base = process.env.LOCALAPPDATA;
  if (
    process.platform !== "win32" ||
    !node ||
    !base ||
    active ||
    os.freemem() < 1024 ** 3 ||
    !supervisorCurrent()
  )
    throw Error("Voice sandbox unavailable");
  const disk = fs.statfsSync(os.tmpdir());
  if (
    disk.bavail * disk.bsize < 11 * 1024 ** 3 ||
    input.length > 2000000 ||
    (!speech && input.subarray(0, 4).toString() !== (mode === "decode" ? "OggS" : "RIFF"))
  )
    throw Error("Voice input unavailable");
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-note-")));
  const runtime = path.join(root, "runtime"),
    scratch = path.join(root, "scratch");
  active = true;
  try {
    fs.mkdirSync(runtime);
    fs.mkdirSync(scratch);
    fs.copyFileSync(node, path.join(runtime, "node.exe"));
    if (speech) {
      for (const [name, digest] of Object.entries(speechAssets)) {
        const file = path.join(runtime, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.copyFileSync(
          fileURLToPath(new URL("../../../node_modules/jarvis-moonshine/" + name, import.meta.url)),
          file,
        );
        const hash = createHash("sha256");
        for await (const part of fs.createReadStream(file)) hash.update(part);
        if (hash.digest("hex") !== digest) throw Error("Unverified speech runtime");
      }
    } else {
      const binary = path.join(runtime, "codec.exe");
      fs.copyFileSync(fs.realpathSync.native(path.join(base, "Microsoft/WinGet/Links/ffmpeg.exe")), binary);
      const sum = createHash("sha256");
      for await (const part of fs.createReadStream(binary)) sum.update(part);
      if (sum.digest("hex") !== binaryHash) throw Error("Voice decoder not verified");
    }
    const args = [
      "-nostdin",
      "-loglevel",
      "error",
      "-threads",
      "1",
      "-protocol_whitelist",
      "pipe",
      "-f",
      encode ? "wav" : "ogg",
      "-i",
      "pipe:0",
      "-t",
      "30",
      "-map",
      "0:a:0",
      "-ac",
      "1",
      ...(encode
        ? ["-ar", "24000", "-c:a", "libopus", "-b:a", "32k", "-f", "ogg"]
        : ["-ar", "16000", "-f", "s16le"]),
      "pipe:1",
    ];
    fs.writeFileSync(
      path.join(runtime, "driver.cjs"),
      speech
        ? decoder
        : "const c=require('child_process').spawn(require('path').join(__dirname,'codec.exe')," +
            JSON.stringify(args) +
            ",{stdio:'inherit',windowsHide:true});c.on('error',()=>process.exit(1));c.on('close',code=>process.exit(code??1));",
    );
    signal.throwIfAborted();
    const child = spawn(
      fileURLToPath(new URL("./launch.exe", import.meta.url)),
      [root, String(process.pid)],
      {
        cwd: root,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: speech ? path.join(runtime, "sherpa-onnx-win-x64") : runtime,
          TEMP: scratch,
          TMP: scratch,
          USERPROFILE: scratch,
          HOME: scratch,
          LOCALAPPDATA: scratch,
          APPDATA: scratch,
        },
      },
    );
    const stop = () => {
      try {
        fs.writeFileSync(path.join(root, "cancel"), "", { flag: "wx" });
      } catch {}
    };
    const timer = setTimeout(stop, 15000);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const output: Buffer[] = [];
      let size = 0;
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > 960000) stop();
        else output.push(chunk);
      });
      let status = "";
      child.stderr.on("data", (b) => {
        if (status.length < 24000) status += b;
      });
      child.stdin.on("error", () => {});
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
        child.stdin.end(input);
      });
      signal.throwIfAborted();
      if (process.env.JARVIS_SYNTHETIC_BENCH === "1")
        console.log("Voice job", code, /JARVIS_PEAK_MIB=(\d+)/.exec(status)?.[1]);
      if (code !== 0 || !size || size > 960000 || fs.existsSync(path.join(root, "cancel")))
        throw Error("Voice conversion failed");
      return Buffer.concat(output);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  } finally {
    active = false;
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
