// Only the owner process reads the protected runtime file. Verify the peer
// before sending credentials, including after a stale endpoint or PID reuse.
const platform = require("./platform.cjs");
const { createHmac, randomBytes } = require("node:crypto");
async function connect(cwd) {
  const { port, key } = platform.credentials(cwd);
  const url = "http://127.0.0.1:" + port;
  const nonce = randomBytes(32).toString("hex");
  const proof = await fetch(url + "/api/identity?nonce=" + nonce, {
    redirect: "error",
    signal: AbortSignal.timeout(1500),
  });
  if (!proof.ok || (await proof.text()) !== createHmac("sha256", key).update(nonce).digest("hex"))
    throw new Error("Local service identity mismatch");
  const authorization = "Bearer " + key;
  async function post(route) {
    const res = await fetch(url + route, {
      method: "POST",
      headers: { authorization },
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error("Local service rejected request: " + res.status);
    return res.text();
  }
  return { url, authorization, post };
}
module.exports = { connect };
if (require.main === module) {
  connect(process.cwd())
    .then(async (client) => {
      if (process.argv[2] === "stop") return console.log(await client.post("/api/shutdown"));
      const code = await client.post("/api/pair-code");
      console.log("Open " + client.url + " and enter this one-time code within 60 seconds: " + code);
    })
    .catch((e) => {
      console.error("Cannot connect to this profile. Start JARVIS first.", e.code || "");
      process.exitCode = 1;
    });
}
