// Auto routing: turns a chat request into an ordered list of models to try.
// Pure ranking + in-memory health. No I/O, so router.test.ts can exercise it directly.

export interface StoredModel {
  id: string;
  provider?: string;
  upstream_id?: string;
  name?: string;
  description?: string;
  recommended_api?: string;
  release_date?: string;
  type?: string;
  status?: string;
  limit?: { context?: number; input?: number; output?: number };
  modalities?: { input?: string[] };
  capabilities?: { tools?: { supported?: boolean }; reasoning?: { supported?: boolean } };
  [key: string]: unknown;
}

export type Kind = "general" | "fast" | "code" | "smart";

export const AUTO_MODELS: Record<string, { kind: Kind | null; description: string }> = {
  auto: { kind: null, description: "Reads each prompt and picks the best available model" },
  "auto-fast": { kind: "fast", description: "Prefers quick, lightweight models" },
  "auto-code": { kind: "code", description: "Prefers coding and agentic models" },
  "auto-smart": { kind: "smart", description: "Prefers strong reasoning models" },
};

export interface Needs {
  kind: Kind;
  tools: boolean;
  vision: boolean;
  tokens: number;
  why: string;
}

type Obj = Record<string, unknown>;

const CODE_RE =
  /```|\b(code|coding|function|refactor|debug|bug|stack ?trace|exception|compile|regex|sql|typescript|javascript|python|rust|golang|java|html|css|react|api endpoint|unit tests?|dockerfile|git)\b/i;
const SMART_RE =
  /\b(prove|proof|derive|step[- ]by[- ]step|analy[sz]e|evaluate|compare|trade-?offs?|strategy|architecture|theorem|equation|calculate|probability|reason(ing)?|in depth|research)\b/i;

/** Works out what a request needs from its messages, tools and size. */
export function analyze(body: Obj): Needs {
  let chars = body.tools ? JSON.stringify(body.tools).length : 0;
  let vision = false;
  let lastUser = "";
  for (const m of (Array.isArray(body.messages) ? body.messages : []) as Obj[]) {
    let text = "";
    if (typeof m?.content === "string") text = m.content;
    else if (Array.isArray(m?.content)) {
      for (const part of m.content as Obj[]) {
        if (part?.type === "image_url") {
          vision = true;
          chars += 4000; // ponytail: flat ~1k tokens per image, real cost varies by model
        } else if (typeof part?.text === "string") text += part.text;
      }
    }
    chars += text.length;
    if (m?.role === "user") lastUser = text;
  }
  const out = Number(body.max_completion_tokens ?? body.max_tokens) || 1024;
  const tools = Array.isArray(body.tools) && body.tools.length > 0;

  // ponytail: keyword heuristic, swap for a small classifier model if routing quality matters more than latency
  const forced = AUTO_MODELS[String(body.model)]?.kind;
  let kind: Kind = "general";
  let why = "general prompt";
  if (forced) [kind, why] = [forced, `${forced} mode`];
  else if (CODE_RE.test(lastUser)) [kind, why] = ["code", "coding prompt"];
  else if (SMART_RE.test(lastUser)) [kind, why] = ["smart", "reasoning prompt"];
  else if (tools) [kind, why] = ["code", "tool calling"];
  else if (lastUser.length < 160 && chars < 2000) [kind, why] = ["fast", "short prompt"];
  if (vision) why += " with image";
  return { kind, tools, vision, tokens: Math.ceil(chars / 4) + out, why };
}

interface Health {
  cooldownUntil: number;
  cooldownStatus: number;
  streak: number;
  errorRate: number; // moving average, 0..1
  ttftMs: number; // moving average, 0 = unknown
  recent: number[]; // start times within the last minute
}
const health = new Map<string, Health>();

export function healthOf(id: string): Health {
  let h = health.get(id);
  if (!h) {
    h = { cooldownUntil: 0, cooldownStatus: 0, streak: 0, errorRate: 0, ttftMs: 0, recent: [] };
    health.set(id, h);
  }
  return h;
}

export function markStart(id: string, now = Date.now()): void {
  const h = healthOf(id);
  h.recent = h.recent.filter((t) => now - t < 60_000);
  h.recent.push(now);
}

export function markSuccess(id: string, ttftMs: number): void {
  const h = healthOf(id);
  h.streak = 0;
  h.cooldownUntil = 0;
  h.errorRate *= 0.8;
  if (ttftMs > 0) h.ttftMs = h.ttftMs ? h.ttftMs * 0.7 + ttftMs * 0.3 : ttftMs;
}

/** Rests a failing model. Upstream's own Retry-After always wins over our guess. */
export function markFailure(id: string, status: number, retryAfterMs = 0, now = Date.now()): void {
  const h = healthOf(id);
  h.errorRate = h.errorRate * 0.8 + 0.2;
  if (status === 400 || status === 413 || status === 422) return; // this request's fault, not the model's
  h.streak++;
  const backoff = (base: number, max: number) => Math.min(max, base * 2 ** (h.streak - 1));
  let ms = backoff(15_000, 5 * 60_000);
  if (status === 429) ms = backoff(60_000, 15 * 60_000);
  else if (status === 401 || status === 402 || status === 403) ms = 10 * 60_000;
  else if (status === 404) ms = 60 * 60_000;
  h.cooldownUntil = now + (retryAfterMs || ms);
  h.cooldownStatus = status;
}

/** Parses Retry-After (seconds or HTTP date) into ms; 0 when absent or invalid. */
export function parseRetryAfter(v: string | null, now = Date.now()): number {
  if (!v) return 0;
  const ms = /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) * 1000 : Date.parse(v) - now;
  return ms > 0 ? ms : 0;
}

const FAST_RE = /flash|lightning|instant|mini\b|nano|small|lite|turbo|fast/i;

export function isChatModel(m: StoredModel): boolean {
  return !m.type || m.type === "chat";
}
export function supportsVision(m: StoredModel): boolean {
  if (m.modalities?.input) return m.modalities.input.some((x) => x.startsWith("image"));
  return /vision|[-_]vl\b|gemini|llava|pixtral|scout|maverick/i.test(m.id);
}

function fits(m: StoredModel, n: Needs): boolean {
  if (!isChatModel(m)) return false;
  if (n.tools && m.capabilities?.tools?.supported === false) return false;
  if (n.vision && !supportsVision(m)) return false;
  return !m.limit?.context || m.limit.context >= n.tokens;
}

export function score(m: StoredModel, n: Needs, now = Date.now()): number {
  const text = `${m.id} ${m.description ?? ""}`;
  const fast = FAST_RE.test(m.id);
  const params = Number(m.id.match(/(\d+(?:\.\d+)?)b\b/i)?.[1] ?? 0);
  const size = params ? Math.min(12, Math.log2(params + 1) * 1.7) : 5;
  const released = m.release_date ? Date.parse(m.release_date) : NaN;
  const months = (now - released) / (30 * 86_400_000);
  let s = Number.isFinite(months) ? Math.max(0, 12 - months) : 4;

  if (n.kind === "fast") s += (fast ? 18 : 0) - size;
  else if (n.kind === "code") {
    s += size + (/\bcod(e|er|ing)\b/i.test(text) ? 14 : 0) + (/agent|tool/i.test(text) ? 4 : 0);
  } else if (n.kind === "smart") {
    s += size + (m.capabilities?.reasoning?.supported ? 8 : 0);
    s += (/reason|think/i.test(text) ? 8 : 0) - (fast ? 6 : 0);
  } else s += size;

  if (m.recommended_api && m.recommended_api !== "chat-completions") s -= 12;
  if (m.status) s -= 4; // beta, alpha, deprecated

  const h = healthOf(m.id);
  s -= h.errorRate * 40;
  s -= Math.min(20, (h.ttftMs / 1000) * (n.kind === "fast" ? 4 : 1.5));
  // Spread load: every request in the last minute makes a model less attractive, before its quota is hit.
  s -= Math.min(16, h.recent.filter((t) => now - t < 60_000).length * 2);
  return s;
}

/** Best model first. Cooling models are left out; `fitting` counts them, so callers can tell why a list is empty. */
export function rank(
  models: StoredModel[],
  n: Needs,
  stickyId?: string,
  now = Date.now(),
): { ready: StoredModel[]; fitting: StoredModel[] } {
  const fitting = models.filter((m) => fits(m, n));
  const ready = fitting
    .filter((m) => healthOf(m.id).cooldownUntil <= now)
    .map((m) => ({ m, s: score(m, n, now) + (m.id === stickyId ? 10 : 0) }))
    .sort((a, b) => b.s - a.s)
    .map((x) => x.m);
  return { ready, fitting };
}
