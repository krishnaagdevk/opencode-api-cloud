import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a provider that refuses is left for another one", async () => {
  const mock = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/oc/models") return Response.json({ data: [{ id: "a-free" }, { id: "b-free" }] });
      if (path === "/oc/chat") return new Response("blocked", { status: 403 });
      if (path === "/c/models") return Response.json({ data: [{ id: "ok" }] });
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const server = Bun.spawn([process.execPath, "run", "server.ts"], {
    cwd: import.meta.dir,
    stdout: "ignore",
    env: {
      ...process.env,
      PORT: String(port), HOST: "127.0.0.1", DATA_DIR: mkdtempSync(join(tmpdir(), "refused-")),
      DATABASE_URL: "", API_KEY: "", ADMIN_PASSWORD: "test",
      OPENCODE_ENABLED: "true", MODELS_URL: `${mock.url}oc/models`, CHAT_URL: `${mock.url}oc/chat`,
      GROQ_API_KEY: "", CEREBRAS_API_KEY: "", OPENROUTER_API_KEY: "", GEMINI_API_KEY: "",
      CUSTOM_BASE_URL: `${mock.url}c`, CUSTOM_API_KEY: "x",
      // Bun loads .env here; its proxies would add attempts and receive the test's requests.
      EGRESS_PROXIES: "", EGRESS_IP_CHECK_URL: "", EGRESS_FEED_URL: "", EGRESS_INCLUDE_DIRECT: "true",
    },
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100 && !(await fetch(`${base}/health`).catch(() => null)); i++) await Bun.sleep(100);
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "a-free", messages: [{ role: "user", content: "hey" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-routed-model")).toBe("custom/ok");
    expect(res.headers.get("x-route-attempts")).toBe("2");
  } finally {
    server.kill();
    mock.stop(true);
  }
}, 20_000);
