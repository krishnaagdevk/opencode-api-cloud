// Runs the real server. The two-copy tests need a scratch database, which they write to:
//   TEST_DATABASE_URL=postgres://... bun test
import { SQL } from "bun";
import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DB = process.env.TEST_DATABASE_URL;
const procs: Bun.Subprocess[] = [];
// Also the working directory, so the servers can't pick up this project's .env.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "limits-"));

let asked = 0; // chat requests that reached the provider
const provider = Bun.serve({
  port: 0,
  fetch: (req) => {
    if (req.url.endsWith("/models")) return Response.json({ data: [{ id: "fake" }] });
    asked++;
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

afterAll(async () => {
  for (const p of procs) p.kill();
  await Promise.all(procs.map((p) => p.exited));
  provider.stop(true);
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function start(databaseUrl = "", extraEnv: Record<string, string> = {}): Promise<string> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  const cwd = fs.mkdtempSync(path.join(tmp, "copy-"));
  procs.push(
    Bun.spawn([process.execPath, path.join(import.meta.dir, "server.ts")], {
      cwd,
      env: {
        SystemRoot: process.env.SystemRoot ?? "",
        PATH: process.env.PATH ?? "",
        PORT: String(port),
        HOST: "127.0.0.1",
        API_KEY: "",
        ADMIN_PASSWORD: "test",
        DATA_DIR: cwd,
        DATABASE_URL: databaseUrl,
        OPENCODE_ENABLED: "false",
        CUSTOM_BASE_URL: `http://127.0.0.1:${provider.port}`,
        ...extraEnv,
      },
      stdout: "ignore",
      stderr: "inherit",
    }),
  );
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return base;
    await Bun.sleep(100);
  }
  throw new Error("server did not start");
}

const admin = async (base: string, action: string, body?: object, headers = { "x-admin-password": "test" } as Record<string, string>) => {
  const res = await fetch(`${base}/admin/api/${action}`, {
    method: body ? "POST" : "GET",
    headers,
    body: body && JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as any;
};
const newKey = async (base: string, label: string, limits: object) =>
  (await admin(base, "keys/create", { label, ...limits })).apiKeys.find((k: any) => k.label === label);
const chat = (base: string, key: string) =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "custom/fake", messages: [{ role: "user", content: "hi" }] }),
  }).then((r) => r.status);
/** Sends n requests at once, spread over the copies. Returns how many got through. */
const burst = async (bases: string[], key: string, n: number) => {
  const statuses = await Promise.all(Array.from({ length: n }, (_, i) => chat(bases[i % bases.length], key)));
  expect(statuses.filter((s) => s !== 200 && s !== 429)).toEqual([]);
  return statuses.filter((s) => s === 200).length;
};
/** Per-minute checks must not straddle a minute. */
const awayFromMinuteEnd = async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 10_000) await Bun.sleep(left + 50);
};

test("one copy: one slot left admits one request", async () => {
  const a = await start();
  await awayFromMinuteEnd();
  expect(await burst([a], (await newKey(a, "day", { rpd: 1 })).key, 2)).toBe(1);
  expect(await burst([a], (await newKey(a, "minute", { rpm: 1 })).key, 2)).toBe(1);
}, 40_000);

test("a repeated question is answered from the cache", async () => {
  const a = await start("", { CACHE_TTL_SECONDS: "60" });
  const one = await newKey(a, "one", { rpd: 5 });
  const two = await newKey(a, "two", {});
  const ask = async (key: string, question: string, extra: object = {}, headers: object = {}) => {
    const res = await fetch(`${a}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, ...headers },
      body: JSON.stringify({ model: "custom/fake", messages: [{ role: "user", content: question }], ...extra }),
    });
    return { status: res.status, cache: res.headers.get("x-cache"), text: await res.text() };
  };
  const before = asked;
  expect((await ask(one.key, "what is a closure?")).cache).toBe("miss");
  const again = await ask(one.key, "what is a closure?");
  expect(again.cache).toBe("hit");
  expect(JSON.parse(again.text).choices[0].message.content).toBe("hi");
  // A streaming client gets the same answer as events.
  const streamed = await ask(one.key, "what is a closure?", { stream: true });
  expect(streamed.cache).toBe("hit");
  expect(streamed.text).toContain('"content":"hi"');
  expect(streamed.text).toEndWith("data: [DONE]\n\n");
  expect(asked - before).toBe(1);

  // Another question, other settings, another key and "no-cache" all reach the provider.
  expect((await ask(one.key, "what is a promise?")).cache).toBe("miss");
  expect((await ask(two.key, "what is a closure?")).cache).toBe("miss");
  expect((await ask(two.key, "what is a closure?", { temperature: 1 })).cache).toBe("miss");
  expect((await ask(two.key, "what is a closure?", {}, { "cache-control": "no-cache" })).cache).toBe("miss");
  expect(asked - before).toBe(5);

  // Cache hits still count towards the key's limit.
  expect((await ask(one.key, "what is a closure?")).status).toBe(200);
  expect((await ask(one.key, "what is a closure?")).status).toBe(429);
}, 40_000);

test("without CACHE_TTL_SECONDS every question reaches the provider", async () => {
  const a = await start();
  const { key } = await newKey(a, "plain", {});
  const before = asked;
  await chat(a, key);
  await chat(a, key);
  expect(asked - before).toBe(2);
}, 40_000);

test("a rate-limited named model falls back to another provider", async () => {
  const limited = Bun.serve({
    port: 0,
    fetch: (req) =>
      req.url.endsWith("/models")
        ? Response.json({ data: [{ id: "a-free" }, { id: "b-free" }] })
        : Response.json({ error: { message: "limit reached" } }, { status: 429, headers: { "retry-after": "3910" } }),
  });
  const ask = (base: string) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "a-free", messages: [{ role: "user", content: "hi" }] }),
    });
  const url = `http://127.0.0.1:${limited.port}`;
  const env = { OPENCODE_ENABLED: "true", MODELS_URL: `${url}/models`, CHAT_URL: `${url}/chat` };
  try {
    const res = await ask(await start("", env));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routed-model")).toBe("custom/fake");
    expect(res.headers.get("x-route-attempts")).toBe("2");

    // Nowhere else to go: the refusal is reported, not retried on the same provider.
    const alone = await ask(await start("", { ...env, CUSTOM_BASE_URL: "" }));
    expect(alone.status).toBe(429);
    expect(alone.headers.get("retry-after")).toBe("3910");
  } finally {
    limited.stop(true);
  }
}, 40_000);

test.skipIf(!DB)("two copies act as one", async () => {
  const sql = new SQL(DB!);
  await sql`DROP TABLE IF EXISTS app_state, counters`;
  // Saved by a version from before counters existed.
  const day = new Date().toISOString().slice(0, 10);
  await sql`CREATE TABLE app_state (id text PRIMARY KEY, data text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
  await sql`INSERT INTO app_state (id, data) VALUES ('usage', ${JSON.stringify({
    [day]: { requests: 7, errors: 0, tokensIn: 0, tokensOut: 0, models: { old: 7 }, keys: {} },
  })})`;
  const both = await Promise.all([start(DB), start(DB)]);
  const [a, b] = both;

  // Keys created on both at once: neither may overwrite the other's.
  const [perDay, perMinute, open] = await Promise.all([
    newKey(a, "day", { rpd: 10 }),
    newKey(b, "minute", { rpm: 10 }),
    newKey(a, "open", {}),
  ]);
  expect((await admin(a, "state")).apiKeys.length).toBe(3);
  expect((await admin(b, "state")).apiKeys.length).toBe(3);

  await awayFromMinuteEnd();
  expect(await burst(both, perDay.key, 60)).toBe(10);
  expect(await burst(both, perMinute.key, 60)).toBe(10);
  // The case from the question: exactly one slot left, one request to each copy.
  for (let i = 0; i < 20; i++) {
    const { key } = await newKey(a, `last-${i}`, { rpd: 1 });
    await admin(b, "state"); // makes b pick up the key now
    expect(await burst(both, key, 2)).toBe(1);
  }

  // Usage adds up across copies, on top of the old history, and shows on both.
  expect(await burst(both, open.key, 10)).toBe(10);
  await Bun.sleep(6000);
  for (const base of both) {
    const s = await admin(base, "state");
    expect(s.usage[day].requests).toBe(7 + 10 + 10 + 20 + 10);
    expect(s.usage[day].models).toEqual({ old: 7, "custom/fake": 50 });
    expect(s.usage[day].keys[open.id]).toBe(10);
    expect(s.usage[day].keys[perDay.id]).toBe(10);
  }

  // Signing in on one copy works on the other.
  const { token } = await admin(a, "login", { password: "test" }, {});
  await admin(b, "state", undefined, { "x-admin-token": token });

  // A key revoked on one copy stops working on the other within 5 seconds.
  await admin(a, "keys/delete", { id: open.id });
  await Bun.sleep(5100);
  expect(await chat(b, open.key)).toBe(401);
  await sql.end();
}, 120_000);
