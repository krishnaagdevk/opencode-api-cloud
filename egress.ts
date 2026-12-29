// Dynamic egress / IP routing pool.
// Pure in-memory routing + health state (no I/O), so egress.test.ts can exercise it directly.
import crypto from "node:crypto";

export type EgressStrategy = "priority-round-robin" | "least-used" | "fastest";
export type EgressSource = "direct" | "env" | "manual" | "feed";

export interface EgressRouteInput {
  id?: string;
  label?: string;
  proxyUrl?: string;
  url?: string;
  providers?: string[];
  priority?: number;
  enabled?: boolean;
  /** True for rotating gateway endpoints (e.g. Webshare -rotate) where each connection uses a new exit IP. */
  rotating?: boolean;
  reportedIp?: string;
}

export interface EgressRoute {
  id: string;
  label: string;
  /** Empty/undefined means direct host egress (no proxy). Never expose raw credentials outside fetch(). */
  proxyUrl?: string;
  /** If set and non-empty, only requests to these provider IDs may use this route. */
  providers?: string[];
  /** Higher values are preferred when healthy. Default 0. */
  priority: number;
  enabled: boolean;
  /** Rotating gateways pick a fresh IP per connection, so 1-2 misses don't bench the whole pool. */
  rotating?: boolean;
  source: EgressSource;
}

export interface PersistedEgressState {
  includeDirect: boolean;
  directPriority?: number;
  strategy: EgressStrategy;
  feedUrl: string;
  routes: EgressRoute[];
  /** Latest per-route health/IP snapshots synced across instances and restarts. */
  checks?: Record<string, RouteCheckState>;
  updatedAt: string | null;
}

export interface RoutePairHealth {
  cooldownUntil: number;
  cooldownStatus: number;
  streak: number;
  errorRate: number;
  ttftMs: number;
  recent: number[];
  lastUsedAt: number;
  lastOkAt: number;
  lastError: string | null;
}

export interface RouteCheckState {
  probeOk: boolean | null;
  probeCooldownUntil: number;
  probeLatencyMs: number;
  probeError: string | null;
  lastCheckedAt: string | null;
  consecutiveProbeFailures: number;
  currentIp: string | null;
  ipChangedAt: string | null;
}

export interface CheckReport {
  id: string;
  ok?: boolean;
  ip?: string;
  status?: number;
  latencyMs?: number;
  error?: string;
  retryAfterMs?: number;
  resetCooldowns?: boolean;
}

export interface CheckOutcome {
  id: string;
  found: boolean;
  ipChanged: boolean;
  previousIp: string | null;
  currentIp: string | null;
  recovered: boolean;
  degraded: boolean;
  clearedProviders: string[];
}

export interface RouteSelection {
  ready: EgressRoute[];
  cooling: Array<{ route: EgressRoute; retryAfterMs: number; status: number }>;
  eligible: EgressRoute[];
}

export interface EgressRouteView {
  id: string;
  label: string;
  direct: boolean;
  maskedUrl: string | null;
  hasAuth: boolean;
  providers: string[];
  priority: number;
  enabled: boolean;
  rotating: boolean;
  source: EgressSource;
  currentIp: string | null;
  ipChangedAt: string | null;
  probeOk: boolean | null;
  probeLatencyMs: number;
  probeError: string | null;
  probeCooldownSeconds: number;
  lastCheckedAt: string | null;
  consecutiveProbeFailures: number;
  cooldowns: Record<string, { seconds: number; status: number; lastError: string | null }>;
  recentRequests: number;
  totalRequests: number;
  totalBytes: number;
  errorRate: number;
  ttftMs: number;
}

export const DIRECT_ROUTE_ID = "direct";
const STRATEGIES = new Set<EgressStrategy>(["priority-round-robin", "least-used", "fastest"]);
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6_RE = /^[0-9a-fA-F:]{2,45}$/;

export function normalizeStrategy(v: unknown): EgressStrategy {
  return typeof v === "string" && STRATEGIES.has(v as EgressStrategy)
    ? (v as EgressStrategy)
    : "priority-round-robin";
}

/** Validates an HTTP(S) proxy URL. Returns the normalized URL string or null if invalid. */
export function validateProxyUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  const s = parsed.toString();
  return parsed.pathname === "/" && !parsed.search ? s.replace(/\/+$/, "") : s;
}

/** Returns true if the URL carries embedded username or password credentials. */
export function hasProxyAuth(proxyUrl?: string): boolean {
  if (!proxyUrl) return false;
  try {
    const u = new URL(proxyUrl);
    return Boolean(u.username || u.password);
  } catch {
    return false;
  }
}

/** Redacts credentials from a proxy URL so secrets never leak into logs, headers, or UI. */
export function redactProxyUrl(proxyUrl?: string): string | null {
  if (!proxyUrl) return null;
  try {
    const u = new URL(proxyUrl);
    const hadAuth = Boolean(u.username || u.password);
    u.username = "";
    u.password = "";
    const host = u.host;
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.protocol}//${hadAuth ? "***@" : ""}${host}${path}`;
  } catch {
    return "(invalid proxy URL)";
  }
}

/** Validates a candidate IP address string (IPv4 or IPv6). */
export function parseIpCandidate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (IPV4_RE.test(trimmed)) return trimmed;
  if (trimmed.includes(":") && IPV6_RE.test(trimmed) && !trimmed.includes(":::")) return trimmed;
  return null;
}

/** Extracts a public IP from JSON (`{ip}`, `{origin}`, `{address}`) or plain text. */
export function parseIpResponse(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const direct = parseIpCandidate(trimmed);
  if (direct) return direct;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    for (const key of ["ip", "origin", "address", "query"]) {
      const val = obj?.[key];
      if (typeof val === "string") {
        // Services like httpbin return "1.2.3.4, 5.6.7.8" — take the first valid IP.
        const first = parseIpCandidate(val.split(",")[0]);
        if (first) return first;
      }
    }
  } catch {
    // not JSON
  }
  return null;
}

function stableRouteId(source: EgressSource, proxyUrl: string | undefined, label?: string): string {
  if (!proxyUrl && source === "direct") return DIRECT_ROUTE_ID;
  const digest = crypto
    .createHash("sha1")
    .update(`${source}\0${proxyUrl ?? ""}\0${label ?? ""}`)
    .digest("hex")
    .slice(0, 8);
  return `${source}-${digest}`;
}

function sanitizeId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function sanitizeProviders(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw
    .map((p) => (typeof p === "string" ? p.trim().toLowerCase() : ""))
    .filter(Boolean);
  return list.length ? [...new Set(list)] : undefined;
}

/** Builds a validated EgressRoute from user/env/feed input. Returns null if invalid. */
export function normalizeRoute(
  input: EgressRouteInput | string,
  source: EgressSource,
  fallbackIndex?: number,
): EgressRoute | null {
  if (typeof input === "string") {
    const proxyUrl = validateProxyUrl(input);
    if (!proxyUrl) return null;
    const masked = redactProxyUrl(proxyUrl) ?? "proxy";
    const id = stableRouteId(source, proxyUrl);
    return {
      id,
      label: fallbackIndex !== undefined ? `${source}-${fallbackIndex + 1} (${new URL(proxyUrl).host})` : masked,
      proxyUrl,
      priority: 0,
      enabled: true,
      source,
    };
  }
  const rawUrl = input.proxyUrl ?? input.url;
  let proxyUrl: string | undefined;
  if (rawUrl !== undefined && rawUrl !== "") {
    const valid = validateProxyUrl(rawUrl);
    if (!valid) return null;
    proxyUrl = valid;
  } else if (source !== "direct" && input.id !== DIRECT_ROUTE_ID) {
    return null;
  }
  const id =
    sanitizeId(input.id) ||
    stableRouteId(source, proxyUrl, typeof input.label === "string" ? input.label : undefined);
  const defaultLabel = proxyUrl
    ? new URL(proxyUrl).host
    : "direct";
  const label =
    typeof input.label === "string" && input.label.trim()
      ? input.label.trim().slice(0, 64)
      : fallbackIndex !== undefined && proxyUrl
        ? `${source}-${fallbackIndex + 1} (${defaultLabel})`
        : defaultLabel;
  return {
    id,
    label,
    proxyUrl,
    providers: sanitizeProviders(input.providers),
    priority: Number.isFinite(Number(input.priority)) ? Math.round(Number(input.priority)) : 0,
    enabled: input.enabled ?? true,
    rotating: input.rotating === true ? true : undefined,
    source,
  };
}

/** Parses JSON array, `{ routes / proxies }`, Webshare `{ results }`, CSV, or newline-separated proxy URLs. */
export function parseProxyList(raw: string, source: EgressSource): EgressRoute[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  let items: Array<EgressRouteInput | string> = [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) items = parsed as Array<EgressRouteInput | string>;
      else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.results)) {
          // Webshare /v2/proxy/list/ response shape: { results: [{ proxy_address, port, username, password, valid, country_code }] }
          items = (obj.results as Array<Record<string, unknown>>)
            .filter((r) => r && r.valid !== false && r.proxy_address && r.port)
            .map((r, i) => {
              const user = typeof r.username === "string" && r.username ? encodeURIComponent(r.username) : "";
              const pass = typeof r.password === "string" && r.password ? encodeURIComponent(r.password) : "";
              const auth = user ? `${user}${pass ? `:${pass}` : ""}@` : "";
              const cc = typeof r.country_code === "string" && r.country_code ? r.country_code.toLowerCase() : "ws";
              const id = typeof r.id === "string" || typeof r.id === "number" ? `ws-${r.id}` : `ws-${cc}-${i + 1}`;
              return {
                id,
                label: `webshare-${cc}-${i + 1}`,
                url: `http://${auth}${r.proxy_address}:${r.port}`,
              };
            });
        } else {
          const arr = Array.isArray(obj.routes) ? obj.routes : Array.isArray(obj.proxies) ? obj.proxies : [];
          items = arr as Array<EgressRouteInput | string>;
        }
      }
    } catch {
      return [];
    }
  } else {
    items = trimmed
      .split(/[\r\n,]+/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
  }
  const seen = new Set<string>();
  const out: EgressRoute[] = [];
  for (let i = 0; i < items.length; i++) {
    const route = normalizeRoute(items[i], source, i);
    if (!route || seen.has(route.id)) continue;
    seen.add(route.id);
    out.push(route);
  }
  return out;
}

/**
 * Returns true for failures where trying another egress IP/proxy route makes sense.
 * Key auth failures (401) and client request errors (400/404/413/422/499) are NOT IP-scoped.
 */
export function isIpScopedFailure(status: number): boolean {
  return status === 429 || status === 403 || status === 408 || status === 502 || status === 503 || status === 504 || status === 0;
}

export class EgressRouter {
  private envRoutes: EgressRoute[] = [];
  private manualRoutes: EgressRoute[] = [];
  private feedRoutes: EgressRoute[] = [];
  private includeDirect = true;
  private directPriority = -1;
  private strategy: EgressStrategy = "priority-round-robin";
  private feedUrl = "";
  private updatedAt: string | null = null;
  private rrCursor = new Map<string, number>();

  private checkState = new Map<string, RouteCheckState>();
  // Keyed by `${providerId}\0${routeId}`
  private pairHealth = new Map<string, RoutePairHealth>();
  // Approximate usage counters per routeId (in-memory, helps monitor metered proxy bandwidth caps).
  private routeUsage = new Map<string, { requests: number; bytes: number }>();

  private pairKey(providerId: string, routeId: string): string {
    return `${providerId}\0${routeId}`;
  }

  private getCheck(routeId: string): RouteCheckState {
    let c = this.checkState.get(routeId);
    if (!c) {
      c = {
        probeOk: null,
        probeCooldownUntil: 0,
        probeLatencyMs: 0,
        probeError: null,
        lastCheckedAt: null,
        consecutiveProbeFailures: 0,
        currentIp: null,
        ipChangedAt: null,
      };
      this.checkState.set(routeId, c);
    }
    return c;
  }

  private getPair(providerId: string, routeId: string): RoutePairHealth {
    const key = this.pairKey(providerId, routeId);
    let h = this.pairHealth.get(key);
    if (!h) {
      h = {
        cooldownUntil: 0,
        cooldownStatus: 0,
        streak: 0,
        errorRate: 0,
        ttftMs: 0,
        recent: [],
        lastUsedAt: 0,
        lastOkAt: 0,
        lastError: null,
      };
      this.pairHealth.set(key, h);
    }
    return h;
  }

  setConfig(opts: {
    includeDirect?: boolean;
    directPriority?: number;
    strategy?: EgressStrategy;
    feedUrl?: string;
    updatedAt?: string | null;
  }): void {
    if (typeof opts.includeDirect === "boolean") this.includeDirect = opts.includeDirect;
    if (typeof opts.directPriority === "number" && Number.isFinite(opts.directPriority)) {
      this.directPriority = Math.round(opts.directPriority);
    }
    if (opts.strategy) this.strategy = normalizeStrategy(opts.strategy);
    if (typeof opts.feedUrl === "string") this.feedUrl = opts.feedUrl.trim();
    if (opts.updatedAt !== undefined) this.updatedAt = opts.updatedAt;
  }

  exportChecks(): Record<string, RouteCheckState> {
    const out: Record<string, RouteCheckState> = {};
    for (const [id, c] of this.checkState.entries()) {
      if (c.lastCheckedAt || c.currentIp || c.probeOk !== null) {
        out[id] = { ...c };
      }
    }
    return out;
  }

  /** Merges newer remote health/IP snapshots (e.g., from another instance via shared Postgres). */
  mergeRemoteChecks(
    checks: Record<string, Partial<RouteCheckState>> | undefined,
    now = Date.now(),
  ): CheckOutcome[] {
    if (!checks || typeof checks !== "object") return [];
    const outcomes: CheckOutcome[] = [];
    for (const [id, snap] of Object.entries(checks)) {
      if (!snap || typeof snap !== "object") continue;
      if (!this.getRoute(id)) continue;
      const c = this.getCheck(id);
      const remoteTs = Math.max(
        Date.parse(snap.lastCheckedAt ?? "") || 0,
        Date.parse(snap.ipChangedAt ?? "") || 0,
      );
      const localTs = Math.max(
        Date.parse(c.lastCheckedAt ?? "") || 0,
        Date.parse(c.ipChangedAt ?? "") || 0,
      );
      if (remoteTs <= localTs) continue;

      const previousIp = c.currentIp;
      const nextIp = parseIpCandidate(snap.currentIp ?? undefined);
      const ipChanged = Boolean(nextIp && previousIp !== null && previousIp !== nextIp);
      let clearedProviders: string[] = [];
      if (nextIp) {
        c.currentIp = nextIp;
        c.ipChangedAt = snap.ipChangedAt ?? new Date(now).toISOString();
      }
      const wasOk = c.probeOk;
      const recovered = snap.probeOk === true && (wasOk === false || c.probeCooldownUntil > now);
      const degraded = snap.probeOk === false && wasOk !== false;
      if (ipChanged || recovered) {
        clearedProviders = this.clearIpCooldowns(id);
      }
      if (snap.probeOk === true || snap.probeOk === false || snap.probeOk === null) {
        c.probeOk = snap.probeOk;
      }
      if (typeof snap.probeCooldownUntil === "number") {
        c.probeCooldownUntil = snap.probeCooldownUntil;
      }
      if (typeof snap.probeLatencyMs === "number") {
        c.probeLatencyMs = Math.max(0, Math.round(snap.probeLatencyMs));
      }
      if (snap.probeError === null || typeof snap.probeError === "string") {
        c.probeError = snap.probeError;
      }
      if (typeof snap.lastCheckedAt === "string") {
        c.lastCheckedAt = snap.lastCheckedAt;
      }
      if (typeof snap.consecutiveProbeFailures === "number") {
        c.consecutiveProbeFailures = Math.max(0, Math.floor(snap.consecutiveProbeFailures));
      }
      if (ipChanged || recovered || degraded) {
        outcomes.push({
          id,
          found: true,
          ipChanged,
          previousIp,
          currentIp: c.currentIp,
          recovered,
          degraded,
          clearedProviders,
        });
      }
    }
    return outcomes;
  }

  getPersistedState(): PersistedEgressState {
    return {
      includeDirect: this.includeDirect,
      directPriority: this.directPriority,
      strategy: this.strategy,
      feedUrl: this.feedUrl,
      routes: [...this.manualRoutes, ...this.feedRoutes],
      checks: this.exportChecks(),
      updatedAt: this.updatedAt,
    };
  }

  loadPersistedState(raw: Partial<PersistedEgressState> | null | undefined, now = Date.now()): void {
    if (!raw || typeof raw !== "object") return;
    if (typeof raw.includeDirect === "boolean") this.includeDirect = raw.includeDirect;
    if (typeof raw.directPriority === "number" && Number.isFinite(raw.directPriority)) {
      this.directPriority = Math.round(raw.directPriority);
    }
    if (raw.strategy) this.strategy = normalizeStrategy(raw.strategy);
    if (typeof raw.feedUrl === "string") this.feedUrl = raw.feedUrl.trim();
    if (typeof raw.updatedAt === "string") this.updatedAt = raw.updatedAt;
    if (Array.isArray(raw.routes)) {
      const manual: EgressRoute[] = [];
      const feed: EgressRoute[] = [];
      for (const r of raw.routes) {
        const src: EgressSource = r?.source === "feed" ? "feed" : "manual";
        const normalized = normalizeRoute(r, src);
        if (!normalized) continue;
        if (src === "feed") feed.push(normalized);
        else manual.push(normalized);
      }
      this.replaceRoutes(manual, "manual", now);
      this.replaceRoutes(feed, "feed", now);
    }
    if (raw.checks) this.mergeRemoteChecks(raw.checks, now);
  }

  /**
   * Atomically replaces all routes for a given source ("env" | "manual" | "feed").
   * If an existing route's proxyUrl changed, its cooldowns and IP state are reset immediately.
   */
  replaceRoutes(next: EgressRoute[], source: "env" | "manual" | "feed", now = Date.now()): {
    added: string[];
    removed: string[];
    changed: string[];
  } {
    const prevList =
      source === "env" ? this.envRoutes : source === "manual" ? this.manualRoutes : this.feedRoutes;
    const prevMap = new Map(prevList.map((r) => [r.id, r]));
    const nextList: EgressRoute[] = [];
    const seen = new Set<string>();
    const added: string[] = [];
    const changed: string[] = [];

    for (const r of next) {
      if (r.id === DIRECT_ROUTE_ID || seen.has(r.id)) continue;
      const normalized = { ...r, source };
      seen.add(normalized.id);
      nextList.push(normalized);
      const prev = prevMap.get(normalized.id);
      if (!prev) added.push(normalized.id);
      else if (prev.proxyUrl !== normalized.proxyUrl) {
        changed.push(normalized.id);
        this.resetRouteState(normalized.id, now);
      }
    }

    const removed = prevList.filter((r) => !seen.has(r.id)).map((r) => r.id);
    if (source === "env") this.envRoutes = nextList;
    else if (source === "manual") this.manualRoutes = nextList;
    else this.feedRoutes = nextList;

    this.pruneOrphanHealth();
    if (added.length || removed.length || changed.length) {
      this.updatedAt = new Date(now).toISOString();
    }
    return { added, removed, changed };
  }

  upsertManualRoute(input: EgressRouteInput, now = Date.now()): EgressRoute | null {
    const route = normalizeRoute(input, "manual");
    if (!route || route.id === DIRECT_ROUTE_ID) return null;
    const idx = this.manualRoutes.findIndex((r) => r.id === route.id);
    if (idx >= 0) {
      const prev = this.manualRoutes[idx];
      this.manualRoutes[idx] = route;
      if (prev.proxyUrl !== route.proxyUrl || (route.enabled && !prev.enabled)) {
        this.resetRouteState(route.id, now);
      }
    } else {
      this.manualRoutes.push(route);
    }
    if (input.reportedIp) this.applyIpObservation(route.id, input.reportedIp, now);
    this.updatedAt = new Date(now).toISOString();
    return route;
  }

  removeManualRoute(id: string, now = Date.now()): boolean {
    const idx = this.manualRoutes.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    this.manualRoutes.splice(idx, 1);
    this.pruneOrphanHealth();
    this.updatedAt = new Date(now).toISOString();
    return true;
  }

  toggleManualRoute(id: string, now = Date.now()): EgressRoute | null {
    const route = this.manualRoutes.find((r) => r.id === id);
    if (!route) return null;
    route.enabled = !route.enabled;
    if (route.enabled) this.getCheck(route.id).probeCooldownUntil = 0;
    this.updatedAt = new Date(now).toISOString();
    return route;
  }

  /** Effective route list (precedence: manual > feed > env, plus direct if enabled or pool is empty). */
  allRoutes(): EgressRoute[] {
    const merged = new Map<string, EgressRoute>();
    for (const r of this.envRoutes) merged.set(r.id, r);
    for (const r of this.feedRoutes) merged.set(r.id, r);
    for (const r of this.manualRoutes) merged.set(r.id, r);
    const list = [...merged.values()];
    if (this.includeDirect || list.length === 0) {
      list.push({
        id: DIRECT_ROUTE_ID,
        label: "direct",
        priority: list.length === 0 ? 0 : this.directPriority,
        enabled: true,
        source: "direct",
      });
    }
    return list;
  }

  getRoute(id: string): EgressRoute | undefined {
    return this.allRoutes().find((r) => r.id === id);
  }

  hasAlternateRoutes(providerId?: string): boolean {
    const routes = this.allRoutes().filter(
      (r) => r.enabled && (!providerId || !r.providers?.length || r.providers.includes(providerId.toLowerCase())),
    );
    return routes.length > 1;
  }

  private pruneOrphanHealth(): void {
    const validIds = new Set(this.allRoutes().map((r) => r.id));
    for (const id of this.checkState.keys()) {
      if (!validIds.has(id)) this.checkState.delete(id);
    }
    for (const key of this.pairHealth.keys()) {
      const routeId = key.slice(key.indexOf("\0") + 1);
      if (!validIds.has(routeId)) this.pairHealth.delete(key);
    }
  }

  private resetRouteState(routeId: string, now = Date.now()): void {
    const check = this.getCheck(routeId);
    check.probeCooldownUntil = 0;
    check.consecutiveProbeFailures = 0;
    check.probeError = null;
    check.currentIp = null;
    check.ipChangedAt = new Date(now).toISOString();
    this.clearIpCooldowns(routeId);
  }

  /** Clears IP-scoped cooldowns (everything except 401 key errors) for a route across all providers. */
  clearIpCooldowns(routeId: string): string[] {
    const cleared: string[] = [];
    for (const [key, h] of this.pairHealth.entries()) {
      const sep = key.indexOf("\0");
      if (key.slice(sep + 1) !== routeId) continue;
      if (h.cooldownStatus === 401) continue;
      if (h.cooldownUntil > 0 || h.streak > 0 || h.errorRate > 0) {
        h.cooldownUntil = 0;
        h.cooldownStatus = 0;
        h.streak = 0;
        h.errorRate *= 0.25;
        h.lastError = null;
        cleared.push(key.slice(0, sep));
      }
    }
    return cleared;
  }

  /** Records an observed public IP for a route. If it changed, IP-scoped cooldowns clear immediately. */
  applyIpObservation(routeId: string, rawIp: string, now = Date.now()): CheckOutcome {
    const route = this.getRoute(routeId);
    const ip = parseIpCandidate(rawIp);
    if (!route || !ip) {
      return {
        id: routeId,
        found: Boolean(route),
        ipChanged: false,
        previousIp: null,
        currentIp: null,
        recovered: false,
        degraded: false,
        clearedProviders: [],
      };
    }
    const c = this.getCheck(routeId);
    const previousIp = c.currentIp;
    const ipChanged = previousIp !== null && previousIp !== ip;
    c.currentIp = ip;
    if (previousIp === null || ipChanged) {
      c.ipChangedAt = new Date(now).toISOString();
    }
    let clearedProviders: string[] = [];
    if (ipChanged) {
      c.probeCooldownUntil = 0;
      c.consecutiveProbeFailures = 0;
      c.probeError = null;
      clearedProviders = this.clearIpCooldowns(routeId);
    }
    return {
      id: routeId,
      found: true,
      ipChanged,
      previousIp,
      currentIp: ip,
      recovered: false,
      degraded: false,
      clearedProviders,
    };
  }

  /**
   * Immediately updates a route's health check state.
   * Passing checks un-bench the route immediately; failing checks bench it right away.
   * Changing the IP immediately clears IP-scoped cooldowns across providers.
   */
  applyCheckResult(report: CheckReport, now = Date.now()): CheckOutcome {
    const route = this.getRoute(report.id);
    if (!route) {
      return {
        id: report.id,
        found: false,
        ipChanged: false,
        previousIp: null,
        currentIp: null,
        recovered: false,
        degraded: false,
        clearedProviders: [],
      };
    }
    const c = this.getCheck(report.id);
    const wasOk = c.probeOk;
    c.lastCheckedAt = new Date(now).toISOString();
    if (typeof report.latencyMs === "number" && report.latencyMs >= 0) {
      c.probeLatencyMs = Math.round(report.latencyMs);
    }

    let ipChanged = false;
    let previousIp = c.currentIp;
    let clearedProviders: string[] = [];
    if (report.ip) {
      const ipOut = this.applyIpObservation(report.id, report.ip, now);
      ipChanged = ipOut.ipChanged;
      previousIp = ipOut.previousIp;
      clearedProviders = ipOut.clearedProviders;
    }

    let recovered = false;
    let degraded = false;
    if (report.ok === true) {
      recovered = wasOk === false || c.probeCooldownUntil > now;
      c.probeOk = true;
      c.probeCooldownUntil = 0;
      c.consecutiveProbeFailures = 0;
      c.probeError = null;
      if (report.resetCooldowns || recovered) {
        clearedProviders = [...new Set([...clearedProviders, ...this.clearIpCooldowns(report.id)])];
      }
    } else if (report.ok === false) {
      degraded = wasOk !== false || c.probeCooldownUntil <= now;
      c.probeOk = false;
      c.consecutiveProbeFailures++;
      c.probeError = report.error ? report.error.slice(0, 200) : "Health check failed";
      const defaultMs = Math.min(10 * 60_000, 30_000 * 2 ** (c.consecutiveProbeFailures - 1));
      c.probeCooldownUntil = now + (report.retryAfterMs && report.retryAfterMs > 0 ? report.retryAfterMs : defaultMs);
    }

    return {
      id: report.id,
      found: true,
      ipChanged,
      previousIp,
      currentIp: c.currentIp,
      recovered,
      degraded,
      clearedProviders,
    };
  }

  recordBytes(routeId: string, bytes: number): void {
    if (!bytes || bytes <= 0) return;
    const u = this.routeUsage.get(routeId) ?? { requests: 0, bytes: 0 };
    u.bytes += Math.round(bytes);
    this.routeUsage.set(routeId, u);
  }

  markStart(providerId: string, routeId: string, now = Date.now()): void {
    const h = this.getPair(providerId, routeId);
    h.recent = h.recent.filter((t) => now - t < 60_000);
    h.recent.push(now);
    h.lastUsedAt = now;
    const u = this.routeUsage.get(routeId) ?? { requests: 0, bytes: 0 };
    u.requests++;
    this.routeUsage.set(routeId, u);
    const key = providerId.toLowerCase();
    this.rrCursor.set(key, ((this.rrCursor.get(key) ?? 0) + 1) % 1_000_000);
  }

  markSuccess(providerId: string, routeId: string, ttftMs = 0, now = Date.now()): void {
    const h = this.getPair(providerId, routeId);
    h.streak = 0;
    h.cooldownUntil = 0;
    h.cooldownStatus = 0;
    h.errorRate *= 0.8;
    h.lastOkAt = now;
    h.lastError = null;
    if (ttftMs > 0) h.ttftMs = h.ttftMs ? h.ttftMs * 0.7 + ttftMs * 0.3 : ttftMs;
  }

  markFailure(
    providerId: string,
    routeId: string,
    status: number,
    retryAfterMs = 0,
    error?: string,
    now = Date.now(),
  ): void {
    if (status === 400 || status === 404 || status === 413 || status === 422 || status === 499) return;
    const h = this.getPair(providerId, routeId);
    h.errorRate = h.errorRate * 0.8 + 0.2;
    h.lastError = error ? error.slice(0, 200) : `HTTP ${status}`;
    if (status === 401) {
      // Auth failure is key-scoped, not IP-scoped; don't penalize the egress route itself.
      return;
    }
    h.streak++;
    // Rotating gateways pick a fresh IP per connection: don't bench the entire pool on the first
    // IP-scoped miss. Back off normally once consecutive misses indicate a dead/over-quota gateway.
    const route = this.getRoute(routeId);
    if (route?.rotating && isIpScopedFailure(status) && h.streak < 3) {
      h.cooldownUntil = h.streak === 1 ? now : now + 10_000;
      h.cooldownStatus = status;
      return;
    }
    const backoff = (base: number, max: number) => Math.min(max, base * 2 ** (h.streak - 1));
    let ms = backoff(15_000, 5 * 60_000);
    if (status === 429) ms = backoff(60_000, 15 * 60_000);
    else if (status === 403) ms = backoff(60_000, 10 * 60_000);
    h.cooldownUntil = now + (retryAfterMs > 0 ? retryAfterMs : ms);
    h.cooldownStatus = status;
  }

  /** Selects ordered healthy egress routes for a provider. */
  select(
    providerId: string,
    now = Date.now(),
    excludeRouteIds?: Set<string>,
  ): RouteSelection {
    const pid = providerId.toLowerCase();
    const eligible = this.allRoutes().filter(
      (r) =>
        r.enabled &&
        (!r.providers?.length || r.providers.includes(pid)) &&
        (!excludeRouteIds || !excludeRouteIds.has(r.id)),
    );
    const ready: EgressRoute[] = [];
    const cooling: Array<{ route: EgressRoute; retryAfterMs: number; status: number }> = [];

    for (const r of eligible) {
      const check = this.getCheck(r.id);
      const pair = this.getPair(pid, r.id);
      const until = Math.max(check.probeCooldownUntil, pair.cooldownUntil);
      if (until > now) {
        cooling.push({
          route: r,
          retryAfterMs: until - now,
          status: pair.cooldownUntil >= check.probeCooldownUntil ? pair.cooldownStatus : 503,
        });
      } else {
        ready.push(r);
      }
    }

    const cursor = this.rrCursor.get(pid) ?? 0;
    const scored = ready.map((r, idx) => {
      const h = this.getPair(pid, r.id);
      const c = this.getCheck(r.id);
      const recentCount = h.recent.filter((t) => now - t < 60_000).length;
      const latency = h.ttftMs || c.probeLatencyMs || 0;
      const probePenalty = c.probeOk === false ? -50 : 0;
      let tie = 0;
      if (this.strategy === "least-used") {
        tie = -recentCount * 10 - (h.lastUsedAt / 1e12);
      } else if (this.strategy === "fastest") {
        tie = -(latency / 1000) * 5 - recentCount * 1.5;
      } else {
        // Priority round-robin: distribute evenly across healthy routes with equal priority.
        tie = -recentCount * 2;
      }
      const rrOffset = ready.length > 1 ? ((idx - (cursor % ready.length) + ready.length) % ready.length) : 0;
      return {
        route: r,
        score: r.priority * 10 + probePenalty - h.errorRate * 30 + tie,
        rrOffset,
      };
    });

    scored.sort((a, b) => {
      if (this.strategy === "priority-round-robin") {
        if (b.route.priority !== a.route.priority) return b.route.priority - a.route.priority;
        const aErr = Math.round(this.getPair(pid, a.route.id).errorRate * 10);
        const bErr = Math.round(this.getPair(pid, b.route.id).errorRate * 10);
        if (aErr !== bErr) return aErr - bErr;
        return a.rrOffset - b.rrOffset;
      }
      return b.score - a.score || a.rrOffset - b.rrOffset;
    });

    cooling.sort((a, b) => a.retryAfterMs - b.retryAfterMs);
    return {
      ready: scored.map((s) => s.route),
      cooling,
      eligible,
    };
  }

  /** Safe, redacted snapshot for the admin API and console UI. */
  snapshot(now = Date.now()) {
    const routes: EgressRouteView[] = this.allRoutes().map((r) => {
      const c = this.getCheck(r.id);
      const cooldowns: EgressRouteView["cooldowns"] = {};
      let recentRequests = 0;
      let errSum = 0;
      let ttftSum = 0;
      let ttftN = 0;
      let pairCount = 0;
      for (const [key, h] of this.pairHealth.entries()) {
        const sep = key.indexOf("\0");
        if (key.slice(sep + 1) !== r.id) continue;
        const pid = key.slice(0, sep);
        pairCount++;
        recentRequests += h.recent.filter((t) => now - t < 60_000).length;
        errSum += h.errorRate;
        if (h.ttftMs > 0) {
          ttftSum += h.ttftMs;
          ttftN++;
        }
        if (h.cooldownUntil > now) {
          cooldowns[pid] = {
            seconds: Math.ceil((h.cooldownUntil - now) / 1000),
            status: h.cooldownStatus,
            lastError: h.lastError,
          };
        }
      }
      return {
        id: r.id,
        label: r.label,
        direct: !r.proxyUrl,
        maskedUrl: redactProxyUrl(r.proxyUrl),
        hasAuth: hasProxyAuth(r.proxyUrl),
        providers: r.providers ?? [],
        priority: r.priority,
        enabled: r.enabled,
        rotating: Boolean(r.rotating),
        source: r.source,
        currentIp: c.currentIp,
        ipChangedAt: c.ipChangedAt,
        probeOk: c.probeOk,
        probeLatencyMs: c.probeLatencyMs,
        probeError: c.probeError,
        probeCooldownSeconds: Math.max(0, Math.ceil((c.probeCooldownUntil - now) / 1000)),
        lastCheckedAt: c.lastCheckedAt,
        consecutiveProbeFailures: c.consecutiveProbeFailures,
        cooldowns,
        recentRequests,
        totalRequests: this.routeUsage.get(r.id)?.requests ?? 0,
        totalBytes: this.routeUsage.get(r.id)?.bytes ?? 0,
        errorRate: pairCount ? Math.round((errSum / pairCount) * 100) / 100 : 0,
        ttftMs: ttftN ? Math.round(ttftSum / ttftN) : 0,
      };
    });

    return {
      includeDirect: this.includeDirect,
      directPriority: this.directPriority,
      strategy: this.strategy,
      feedConfigured: Boolean(this.feedUrl),
      updatedAt: this.updatedAt,
      routeCount: routes.length,
      healthyCount: routes.filter((r) => r.enabled && r.probeOk !== false && r.probeCooldownSeconds === 0).length,
      routes,
    };
  }
}
