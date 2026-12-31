import { convertNote } from "./sandbox/windows/note.ts";
import { transcribe } from "./voice/local_stt.ts";

export async function noteCommand(token: string, file: string, signal: AbortSignal) {
  if (!/^\d+:[\w-]{20,}$/.test(token) || !/^voice\/file_[0-9]+\.(oga|ogg)$/.test(file)) throw Error();
  const r = await fetch("https://api.telegram.org/file/bot" + token + "/" + file, {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!r.ok || !r.body) throw Error();
  const reader = r.body.getReader(),
    chunks: Buffer[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.length) > 1000000) throw Error();
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  const pcm = await convertNote(Buffer.concat(chunks), false, signal);
  const result = await transcribe(pcm, signal);
  return result.text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "");
}

export async function voiceStatus(
  text: string,
  chat: number,
  speak: (line: string) => Promise<Buffer>,
  signal: AbortSignal,
) {
  const wav = await speak(text);
  const audio = await convertNote(wav, true, signal);
  const form = new FormData();
  form.set("chat_id", String(chat));
  form.set("protect_content", "true");
  form.set("voice", new Blob([new Uint8Array(audio)], { type: "audio/ogg" }), "status.ogg");
  return form;
}
