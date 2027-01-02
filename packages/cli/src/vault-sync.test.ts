import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { createAccountRemote } from "./vault-sync.js";

type Change = { id: string; baseRevision: number };
const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function account(maxItems: number) {
  const seen: Array<{ encoding?: string; count: number }> = [];
  const read = async (req: IncomingMessage) => {
    const parts: Buffer[] = [];
    for await (const p of req) parts.push(p as Buffer);
    return Buffer.concat(parts);
  };
  const server = createServer(async (req, res) => {
    const raw = await read(req);
    const encoding = req.headers["content-encoding"];
    const { changes } = JSON.parse((encoding === "gzip" ? gunzipSync(raw) : raw).toString()) as { changes: Change[] };
    seen.push({ encoding, count: changes.length });
    res.setHeader("content-type", "application/json");
    if (changes.length > maxItems) {
      res.statusCode = 413;
      return res.end(JSON.stringify({ error: "too many" }));
    }
    res.end(JSON.stringify({ applied: changes.map((c, i) => ({ id: c.id, revision: 1, seq: i + 1 })), conflicts: [] }));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { seen, remote: createAccountRemote(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "lsk_x") };
}

const changes = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `i${i}`, envelope: { id: `i${i}`, ciphertext: "c".repeat(300) } as never, baseRevision: 0 }));

it("sends a whole vault as one gzipped request", async () => {
  const { seen, remote } = await account(50_000);
  expect((await remote.putItems(changes(1000))).applied).toHaveLength(1000);
  expect(seen).toEqual([{ encoding: "gzip", count: 1000 }]);
});

it("falls back to small pushes when the server refuses the size", async () => {
  const { seen, remote } = await account(500);
  expect((await remote.putItems(changes(1000))).applied).toHaveLength(1000);
  expect(seen.map((s) => s.count)).toEqual([1000, 200, 200, 200, 200, 200]);
});
