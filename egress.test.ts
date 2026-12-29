import { expect, test } from "bun:test";
import {
  DIRECT_ROUTE_ID,
  EgressRouter,
  isIpScopedFailure,
  parseIpResponse,
  parseProxyList,
  redactProxyUrl,
  validateProxyUrl,
} from "./egress";

const now = Date.parse("2026-12-29T12:00:00Z");

test("validates and redacts proxy URLs without leaking credentials", () => {
  expect(validateProxyUrl("http://user:secret@proxy.example.com:8080/")).toBe(
    "http://user:secret@proxy.example.com:8080",
  );
  expect(validateProxyUrl("https://proxy.example.com:8443")).toBe(
    "https://proxy.example.com:8443",
  );
  expect(validateProxyUrl("ftp://proxy.example.com:21")).toBeNull();
  expect(validateProxyUrl("file:///etc/passwd")).toBeNull();
  expect(validateProxyUrl("not-a-url")).toBeNull();

  const redacted = redactProxyUrl("http://alice:hunter2@proxy.example.com:8080");
  expect(redacted).toBe("http://***@proxy.example.com:8080");
  expect(redacted).not.toContain("alice");
  expect(redacted).not.toContain("hunter2");
});

test("parses CSV, newline, and JSON proxy lists", () => {
  const csv = parseProxyList(
    "http://a.example.com:8080, https://b.example.com:8443\n# comment\nftp://bad.example.com",
    "env",
  );
  expect(csv.length).toBe(2);
  expect(csv[0].proxyUrl).toBe("http://a.example.com:8080");
  expect(csv[1].proxyUrl).toBe("https://b.example.com:8443");

  const json = parseProxyList(
    JSON.stringify({
      routes: [
        { id: "r1", label: "East", url: "http://u:p@east.example.com:8080", priority: 5, providers: ["opencode"] },
        { id: "r2", label: "Bad", url: "socks5://bad.example.com:1080" },
      ],
    }),
    "feed",
  );
  expect(json.length).toBe(1);
  expect(json[0].id).toBe("r1");
  expect(json[0].label).toBe("East");
  expect(json[0].priority).toBe(5);
  expect(json[0].providers).toEqual(["opencode"]);
});

test("parses public IP responses safely", () => {
  expect(parseIpResponse("203.0.113.42\n")).toBe("203.0.113.42");
  expect(parseIpResponse('{"ip":"198.51.100.7"}')).toBe("198.51.100.7");
  expect(parseIpResponse('{"origin":"192.0.2.1, 10.0.0.1"}')).toBe("192.0.2.1");
  expect(parseIpResponse("2001:db8::1")).toBe("2001:db8::1");
  expect(parseIpResponse("<html>502 Bad Gateway</html>")).toBeNull();
});

test("routes across equal-priority healthy egress routes and respects provider scoping", () => {
  const r = new EgressRouter();
  r.setConfig({ includeDirect: true, strategy: "priority-round-robin" });
  r.replaceRoutes(
    [
      { id: "p1", label: "p1", proxyUrl: "http://1.example.com:8080", priority: 10, enabled: true, source: "manual" },
      { id: "p2", label: "p2", proxyUrl: "http://2.example.com:8080", priority: 10, enabled: true, source: "manual" },
      {
        id: "groq-only",
        label: "groq-only",
        proxyUrl: "http://3.example.com:8080",
        priority: 20,
        providers: ["groq"],
        enabled: true,
        source: "manual",
      },
    ],
    "manual",
    now,
  );

  // OpenCode ignores groq-only and prefers p1/p2 over direct (priority -1).
  const ocFirst = r.select("opencode", now).ready;
  expect(ocFirst.map((x) => x.id)).toEqual(["p1", "p2", DIRECT_ROUTE_ID]);
  r.markStart("opencode", ocFirst[0].id, now);
  const ocSecond = r.select("opencode", now).ready;
  expect(ocSecond[0].id).toBe("p2");

  // Groq prefers its higher-priority scoped route.
  expect(r.select("groq", now).ready[0].id).toBe("groq-only");
});

test("IP change immediately clears IP-scoped cooldowns while preserving 401 and other routes", () => {
  const r = new EgressRouter();
  r.setConfig({ includeDirect: false });
  r.replaceRoutes(
    [
      { id: "r1", label: "r1", proxyUrl: "http://1.example.com:8080", priority: 0, enabled: true, source: "manual" },
      { id: "r2", label: "r2", proxyUrl: "http://2.example.com:8080", priority: 0, enabled: true, source: "manual" },
    ],
    "manual",
    now,
  );

  r.applyIpObservation("r1", "203.0.113.10", now);
  r.applyIpObservation("r2", "203.0.113.20", now);

  // Cool down r1 for opencode (429) and r2 for opencode (403).
  r.markFailure("opencode", "r1", 429, 120_000, "rate limited", now);
  r.markFailure("opencode", "r2", 403, 120_000, "blocked", now);
  expect(r.select("opencode", now + 1000).ready).toEqual([]);

  // Same IP reported again keeps r1 cooling.
  const same = r.applyIpObservation("r1", "203.0.113.10", now + 2000);
  expect(same.ipChanged).toBe(false);
  expect(r.select("opencode", now + 2000).ready).toEqual([]);

  // Updated IP on r1 clears r1 immediately without touching r2.
  const changed = r.applyIpObservation("r1", "203.0.113.99", now + 3000);
  expect(changed.ipChanged).toBe(true);
  expect(changed.previousIp).toBe("203.0.113.10");
  expect(changed.currentIp).toBe("203.0.113.99");
  expect(changed.clearedProviders).toEqual(["opencode"]);
  expect(r.select("opencode", now + 3000).ready.map((x) => x.id)).toEqual(["r1"]);
  expect(r.select("opencode", now + 3000).cooling.map((x) => x.route.id)).toEqual(["r2"]);
});

test("failing check immediately benches route, recovering check restores it immediately", () => {
  const r = new EgressRouter();
  r.setConfig({ includeDirect: true });
  r.replaceRoutes(
    [{ id: "p1", label: "p1", proxyUrl: "http://1.example.com:8080", priority: 10, enabled: true, source: "manual" }],
    "manual",
    now,
  );

  expect(r.select("opencode", now).ready[0].id).toBe("p1");

  const down = r.applyCheckResult({ id: "p1", ok: false, error: "timeout" }, now + 1000);
  expect(down.degraded).toBe(true);
  expect(r.select("opencode", now + 2000).ready.map((x) => x.id)).toEqual([DIRECT_ROUTE_ID]);

  // Also add an IP cooldown; recovery should un-bench and clear IP cooldowns immediately.
  r.markFailure("opencode", "p1", 429, 300_000, "limit", now + 2000);
  const up = r.applyCheckResult({ id: "p1", ok: true, latencyMs: 120 }, now + 3000);
  expect(up.recovered).toBe(true);
  expect(r.select("opencode", now + 3000).ready[0].id).toBe("p1");
});

test("replacing a route with a new proxy URL resets its cooldowns immediately", () => {
  const r = new EgressRouter();
  r.setConfig({ includeDirect: false });
  r.replaceRoutes(
    [{ id: "dyn", label: "dyn", proxyUrl: "http://old.example.com:8080", priority: 0, enabled: true, source: "feed" }],
    "feed",
    now,
  );
  r.markFailure("opencode", "dyn", 403, 600_000, "blocked", now);
  expect(r.select("opencode", now + 1000).ready).toEqual([]);

  const diff = r.replaceRoutes(
    [{ id: "dyn", label: "dyn", proxyUrl: "http://new.example.com:8080", priority: 0, enabled: true, source: "feed" }],
    "feed",
    now + 2000,
  );
  expect(diff.changed).toEqual(["dyn"]);
  expect(r.select("opencode", now + 2000).ready.map((x) => x.id)).toEqual(["dyn"]);
});

test("snapshot never exposes raw proxy credentials", () => {
  const r = new EgressRouter();
  r.upsertManualRoute({ id: "secret-route", url: "http://myuser:mysecretpass@gw.example.com:3128" }, now);
  const json = JSON.stringify(r.snapshot(now));
  expect(json).not.toContain("myuser");
  expect(json).not.toContain("mysecretpass");
  expect(json).toContain("***@gw.example.com:3128");
});

test("directPriority keeps metered proxies as fallback only", () => {
  const r = new EgressRouter();
  r.setConfig({ includeDirect: true, directPriority: 10, strategy: "priority-round-robin" });
  r.replaceRoutes(
    [{ id: "ws", label: "Webshare", proxyUrl: "http://u:p@p.webshare.io:80", priority: 0, rotating: true, enabled: true, source: "env" }],
    "env",
    now,
  );
  // Healthy direct runs first (0 proxy bytes).
  expect(r.select("opencode", now).ready.map((x) => x.id)).toEqual([DIRECT_ROUTE_ID, "ws"]);
  // Once direct fails with 429, metered proxy steps in immediately.
  r.markFailure("opencode", DIRECT_ROUTE_ID, 429, 60_000, "rate limit", now + 100);
  expect(r.select("opencode", now + 200).ready.map((x) => x.id)).toEqual(["ws"]);
});

test("rotating gateway re-rolls on first misses and backs off after 3 consecutive failures", () => {
  const r = new EgressRouter();
  r.setConfig({ includeDirect: false });
  r.replaceRoutes(
    [{ id: "ws", label: "Webshare", proxyUrl: "http://u:p@p.webshare.io:80", priority: 0, rotating: true, enabled: true, source: "env" }],
    "env",
    now,
  );
  r.markFailure("opencode", "ws", 429, 120_000, "ip 1 limited", now);
  expect(r.select("opencode", now).ready.map((x) => x.id)).toEqual(["ws"]);
  r.markFailure("opencode", "ws", 429, 120_000, "ip 2 limited", now + 100);
  expect(r.select("opencode", now + 200).ready).toEqual([]);
  expect(r.select("opencode", now + 10_200).ready.map((x) => x.id)).toEqual(["ws"]);
  r.markFailure("opencode", "ws", 429, 120_000, "quota exhausted", now + 10_300);
  expect(r.select("opencode", now + 20_000).ready).toEqual([]);
});

test("parses Webshare API proxy list responses and tracks route usage bytes", () => {
  const ws = parseProxyList(
    JSON.stringify({
      results: [
        { id: "1", proxy_address: "198.51.100.1", port: 8000, username: "u1", password: "p1", valid: true, country_code: "US" },
        { id: "2", proxy_address: "198.51.100.2", port: 8001, username: "u2", password: "p2", valid: false, country_code: "DE" },
      ],
    }),
    "feed",
  );
  expect(ws.length).toBe(1);
  expect(ws[0].id).toBe("ws-1");
  expect(ws[0].label).toBe("webshare-us-1");

  const r = new EgressRouter();
  r.replaceRoutes(ws, "feed", now);
  r.markStart("opencode", "ws-1", now);
  r.recordBytes("ws-1", 4096);
  const view = r.snapshot(now).routes.find((x) => x.id === "ws-1")!;
  expect(view.totalRequests).toBe(1);
  expect(view.totalBytes).toBe(4096);
  expect(JSON.stringify(view)).not.toContain("p1");
});

test("classifies IP-scoped failures correctly", () => {
  expect(isIpScopedFailure(429)).toBe(true);
  expect(isIpScopedFailure(403)).toBe(true);
  expect(isIpScopedFailure(502)).toBe(true);
  expect(isIpScopedFailure(503)).toBe(true);
  expect(isIpScopedFailure(504)).toBe(true);
  expect(isIpScopedFailure(0)).toBe(true);
  expect(isIpScopedFailure(401)).toBe(false);
  expect(isIpScopedFailure(400)).toBe(false);
  expect(isIpScopedFailure(404)).toBe(false);
  expect(isIpScopedFailure(422)).toBe(false);
  expect(isIpScopedFailure(499)).toBe(false);
});

test("remote check snapshots sync across instances by timestamp", () => {
  const a = new EgressRouter();
  const b = new EgressRouter();
  const route = {
    id: "r1",
    label: "r1",
    proxyUrl: "http://1.example.com:8080",
    priority: 0,
    enabled: true,
    source: "manual" as const,
  };
  a.setConfig({ includeDirect: false });
  b.setConfig({ includeDirect: false });
  a.replaceRoutes([route], "manual", now);
  b.replaceRoutes([route], "manual", now);

  // Both start on old IP; instance b cools r1 down after a 429.
  a.applyCheckResult({ id: "r1", ok: true, ip: "203.0.113.10" }, now);
  b.loadPersistedState(a.getPersistedState(), now);
  b.markFailure("opencode", "r1", 429, 300_000, "limit", now + 1000);
  expect(b.select("opencode", now + 1000).ready).toEqual([]);

  // Instance a receives an updated IP check; syncing to b immediately clears b's cooldown.
  a.applyCheckResult({ id: "r1", ok: true, ip: "203.0.113.55", latencyMs: 85 }, now + 2000);
  const outcomes = b.mergeRemoteChecks(a.getPersistedState().checks, now + 2000);
  expect(outcomes.length).toBe(1);
  expect(outcomes[0].ipChanged).toBe(true);
  expect(outcomes[0].clearedProviders).toEqual(["opencode"]);
  expect(b.select("opencode", now + 2000).ready.map((x) => x.id)).toEqual(["r1"]);

  // A stale remote degradation must not overwrite b's newer healthy state.
  const stale = b.mergeRemoteChecks(
    {
      r1: {
        probeOk: false,
        probeCooldownUntil: now + 60_000,
        lastCheckedAt: new Date(now + 1000).toISOString(),
        currentIp: "203.0.113.10",
        ipChangedAt: new Date(now).toISOString(),
      },
    },
    now + 3000,
  );
  expect(stale).toEqual([]);
  expect(b.select("opencode", now + 3000).ready.map((x) => x.id)).toEqual(["r1"]);
});

test("server rotates egress routes on 429 and restores immediately when IP check updates", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "egress-e2e-"));

  let proxyAHits = 0;
  let proxyBHits = 0;
  const proxyA = Bun.serve({
    port: 0,
    fetch(req) {
      proxyAHits++;
      if (req.url.endsWith("/models")) return Response.json({ data: [{ id: "m1" }] });
      return Response.json({ error: { message: "ip limit" } }, { status: 429, headers: { "retry-after": "300" } });
    },
  });
  const proxyB = Bun.serve({
    port: 0,
    fetch(req) {
      proxyBHits++;
      if (req.url.endsWith("/models")) return Response.json({ data: [{ id: "m1" }] });
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"via-b"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });

  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);

  const server = Bun.spawn([process.execPath, path.join(import.meta.dir, "server.ts")], {
    cwd,
    env: {
      SystemRoot: process.env.SystemRoot ?? "",
      PATH: process.env.PATH ?? "",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      PORT: String(port),
      HOST: "127.0.0.1",
      DATA_DIR: cwd,
      DATABASE_URL: "",
      API_KEY: "",
      ADMIN_PASSWORD: "test",
      OPENCODE_ENABLED: "false",
      CUSTOM_BASE_URL: "http://provider.invalid",
      EGRESS_INCLUDE_DIRECT: "false",
      EGRESS_PROXIES: JSON.stringify([
        { id: "route-a", label: "route-a", url: proxyA.url.toString(), priority: 10 },
        { id: "route-b", label: "route-b", url: proxyB.url.toString(), priority: 5 },
      ]),
    },
    stdout: "ignore",
    stderr: "inherit",
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break;
      await Bun.sleep(100);
    }

    const health = (await fetch(`${base}/health`).then((r) => r.json())) as any;
    expect(health.egress).toEqual({
      healthy: 2,
      total: 2,
      strategy: "priority-round-robin",
    });

    // First request tries higher-priority route-a (429), immediately rotates to route-b (200).
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "custom/m1", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-route-egress")).toBe("route-b");
    expect(res.headers.get("x-route-attempts")).toBe("2");
    expect(proxyAHits).toBeGreaterThanOrEqual(1);
    expect(proxyBHits).toBeGreaterThanOrEqual(1);

    // Seed route-a's observed IP, confirm it is cooling for custom.
    const seed = await fetch(`${base}/admin/api/egress/report`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-password": "test" },
      body: JSON.stringify({ id: "route-a", ip: "203.0.113.1" }),
    }).then((r) => r.json() as Promise<any>);
    const routeABefore = seed.routes.find((r: any) => r.id === "route-a");
    expect(routeABefore.cooldowns.custom?.status).toBe(429);

    // Report a new IP for route-a: cooldown clears immediately.
    const updated = await fetch(`${base}/admin/api/egress/report`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-password": "test" },
      body: JSON.stringify({ id: "route-a", ip: "203.0.113.99" }),
    }).then((r) => r.json() as Promise<any>);
    expect(updated.outcomes[0].ipChanged).toBe(true);
    expect(updated.outcomes[0].clearedProviders).toEqual(["custom"]);
    const routeAAfter = updated.routes.find((r: any) => r.id === "route-a");
    expect(routeAAfter.currentIp).toBe("203.0.113.99");
    expect(Object.keys(routeAAfter.cooldowns)).toEqual([]);
  } finally {
    server.kill();
    await server.exited;
    proxyA.stop(true);
    proxyB.stop(true);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);
