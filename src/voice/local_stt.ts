import { localSpeech } from "../sandbox/windows/note.ts";
import { existsSync } from "node:fs";

const commands = new Set([
  "open missions",
  "open inbox",
  "show usage",
  "morning report",
  "open projects",
  "show settings",
  "pause all",
  "stop all",
  "new mission",
  "mute microphone",
]);
export function normalizeCommand(text: string) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[.!?,]+$/, "");
}

export async function transcribe(pcm: Buffer, signal: AbortSignal) {
  if (existsSync(new URL("../../node_modules/jarvis-moonshine", import.meta.url))) {
    const text = await localSpeech(pcm, signal);
    const recognized = commands.has(normalizeCommand(text));
    // A disagreement can offer a known shortcut, never run it without confirmation.
    if (!recognized && pcm.length <= 8 * 32000 && text.trim().split(/\s+/).length <= 5) {
      try {
        const other = await windowsSpeech(pcm, signal);
        if (commands.has(normalizeCommand(other.text)))
          return { text: other.text, confidence: 0, alternate: text, provider: "Windows command · confirm" };
      } catch {
        signal.throwIfAborted();
      }
    }
    return { text, confidence: 0, provider: "Moonshine · Windows sandbox" };
  }
  return { ...(await windowsSpeech(pcm, signal)), provider: "Windows Speech" };
}
import { spawn } from "node:child_process";
import path from "node:path";

// Fixed local recognizer. Only signed 16-bit mono samples cross stdin.
const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Speech
$rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine ([Globalization.CultureInfo]::GetCultureInfo('en-GB'))
$stream=New-Object IO.MemoryStream
try {
 [Console]::OpenStandardInput().CopyTo($stream)
 $stream.Position=0
 $format=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo (16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)
 $rec.SetInputToAudioStream($stream,$format)
 $choices=New-Object System.Speech.Recognition.Choices
 $choices.Add([string[]]@('open missions','open inbox','show usage','morning report','open projects','show settings','pause all','stop all','new mission','mute microphone'))
 $builder=New-Object System.Speech.Recognition.GrammarBuilder
 $builder.Culture=$rec.RecognizerInfo.Culture
 $builder.Append($choices)
 $grammar=New-Object System.Speech.Recognition.Grammar $builder
 $rec.LoadGrammar($grammar)
 $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
 $result=$rec.Recognize([TimeSpan]::FromSeconds(5))
 if ($result) {
 [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
 [Console]::Write((@{text=$result.Text;confidence=$result.Confidence}|ConvertTo-Json -Compress))
 }
} finally {$rec.Dispose();$stream.Dispose()}
`;
let busy = false;
export async function windowsSpeech(pcm: Buffer, signal: AbortSignal) {
  if (process.platform !== "win32" || busy || pcm.length < 3200 || pcm.length > 960000 || pcm.length % 2)
    throw Error("Speech unavailable");
  signal.throwIfAborted();
  busy = true;
  try {
    const root = process.env.SystemRoot!;
    const child = spawn(
      path.join(root, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        windowsHide: true,
        env: {
          SystemRoot: root,
          WINDIR: root,
          SYSTEMDRIVE: path.parse(root).root.slice(0, 2),
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          USERPROFILE: process.env.USERPROFILE,
          LOCALAPPDATA: process.env.LOCALAPPDATA,
          APPDATA: process.env.APPDATA,
        },
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 12000,
        signal,
      },
    );
    const result = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (s) => {
        out += s;
        if (out.length > 8192) child.kill();
      });
      child.once("error", reject);
      child.once("close", (code) => (code === 0 ? resolve(out) : reject(Error("Recognizer failed"))));
      child.stdin.on("error", () => {});
      child.stdin.end(pcm);
    });
    if (!result) return { text: "", confidence: 0 };
    const data = JSON.parse(result);
    if (typeof data.text !== "string" || !Number.isFinite(data.confidence)) throw Error();
    return { text: data.text.slice(0, 1500), confidence: data.confidence };
  } finally {
    busy = false;
  }
}
