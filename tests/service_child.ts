// Test-only IPC driver. Never expose executor acknowledgements on the HTTP API.
import { startService } from "../src/service.ts";
const service = await startService();
const store = service.core.db.missions;
process.on("message", (m: any) => {
  try {
    const result =
      m.op === "read"
        ? store.read(m.id)
        : m.op === "events"
          ? store.events(m.id)
          : m.op === "tick"
            ? store.tick(m.now)
            : m.op === "claim"
              ? store.claim(m.id, m.job)
              : store.command(m);
    process.send!({ result });
  } catch (e) {
    process.send!({ error: String(e) });
  }
});
process.send!({ ready: service.port, key: service.server.accessKey });
