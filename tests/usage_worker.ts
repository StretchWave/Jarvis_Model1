import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { UsageLedger } from "../src/router/usage.ts";

const { file, route, demand, gate, now } = workerData;
const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout = 3000");
try {
  const ledger = new UsageLedger(db, () => now);
  parentPort!.postMessage("ready");
  if (Atomics.wait(gate, 0, 0, 10000) === "timed-out") throw Error("Worker barrier timed out");
  try {
    parentPort!.postMessage({ id: ledger.reserve([route], demand).id });
  } catch (error) {
    if (!String(error).includes("Personal or review reserve")) throw error;
    parentPort!.postMessage({ denied: true });
  }
} finally {
  db.close();
}
