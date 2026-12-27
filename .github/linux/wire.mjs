import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import fs from "node:fs";

const endpoint = process.env.CLOUD_CODE_URL;
const journal = JSON.parse(fs.readFileSync(process.env.SPINE_SHADOW_DIR + "/bridge-login.json", "utf8"));
assert.equal(endpoint, "http://127.0.0.1:" + journal.port);
const sizes = [];
const receiver = http.createServer(async (req, res) => {
  let bytes = 0;
  for await (const chunk of req) bytes += chunk.length;
  sizes.push(bytes);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const usageMetadata = { promptTokenCount: 24000, cachedContentTokenCount: 23000, candidatesTokenCount: 2 };
  res.end("data: " + JSON.stringify({ response: { usageMetadata } }) + "\n\ndata: [DONE]\n\n");
});
receiver.listen(37856, "127.0.0.1");
await once(receiver, "listening");
try {
  const ask = text => ({ role: "user", parts: [{ text }] });
  const history = ["a", "b", "c", "d"].flatMap(id => [
    { role: "model", parts: [{ functionCall: { id, name: "read_file", args: { Path: id } } }] },
    { role: "model", parts: [{ functionResponse: { id, name: "read_file", response: { output: "tool text\n".repeat(1400) } } }] },
  ]);
  const next = [ask("begin"), ...history, { role: "model", parts: [{ text: "done" }] }, ask("next")];
  const session = crypto.randomUUID();
  for (const contents of [[ask("begin")], next, next]) {
    const body = JSON.stringify({
      model: "gemini-4-neon-xhigh", requestId: "agent/" + session + "/2/" + crypto.randomUUID() + "/1",
      project: "linux", requestType: "agent", request: { contents, tools: [] },
    });
    const reply = await fetch(endpoint + "/v1internal:streamGenerateContent?alt=sse", { method: "POST", body });
    await reply.text();
    assert.equal(reply.status, 200);
    const cuts = reply.headers.get("x-spine-cuts-new");
    const replayed = reply.headers.get("x-spine-cuts-replayed");
    console.log("Request", sizes.length, Buffer.byteLength(body), "->", sizes.at(-1), "cuts", cuts, "replayed", replayed);
    if (sizes.length > 1) assert.ok(sizes.at(-1) < Buffer.byteLength(body));
    if (sizes.length === 2) assert.ok(Number(cuts) > 0);
    if (sizes.length === 3) {
      assert.equal(cuts, "0");
      assert.ok(Number(replayed) > 0);
    }
  }
  const health = await (await fetch(endpoint + "/healthz")).json();
  assert.equal(health.instance, journal.id);
  assert.equal(health.successfulGenerations, 3);
  assert.equal(health.shortenedGenerations, 2);
  assert.equal(sizes.length, 3);
} finally {
  receiver.close();
}
