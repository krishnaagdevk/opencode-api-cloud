import { expect, test } from "bun:test";
import { analyze, markFailure, markStart, parseRetryAfter, rank, type StoredModel } from "./router";

const now = Date.parse("2026-12-25");
const ask = (content: unknown, extra = {}) => analyze({ model: "auto", messages: [{ role: "user", content }], ...extra });
const m = (id: string, extra: Partial<StoredModel> = {}): StoredModel => ({
  id,
  type: "chat",
  release_date: "2026-11-01",
  modalities: { input: ["text"] },
  capabilities: { tools: { supported: true }, reasoning: { supported: true } },
  limit: { context: 200_000 },
  ...extra,
});

test("classifies prompts", () => {
  expect(ask("hey").kind).toBe("fast");
  expect(ask("Refactor this function").kind).toBe("code");
  expect(ask("Prove that sqrt 2 is irrational").kind).toBe("smart");
  expect(ask("x ".repeat(200)).kind).toBe("general");
  expect(analyze({ model: "auto-smart", messages: [{ role: "user", content: "hey" }] }).kind).toBe("smart");
});

test("filters out models that cannot take the request", () => {
  const text = m("a-text");
  const vl = m("a-vl", { modalities: { input: ["text", "image/png"] } });
  const small = m("a-small", { limit: { context: 2000 } });
  const decision = m("a-decision", { type: "decision" });
  const img = ask([{ type: "text", text: "what is it" }, { type: "image_url", image_url: { url: "data:x" } }]);
  expect(rank([text, vl], img, undefined, now).fitting.map((x) => x.id)).toEqual(["a-vl"]);
  expect(rank([text, small, decision], ask("y".repeat(20_000)), undefined, now).fitting).toEqual([text]);
});

test("prefers the right specialist", () => {
  const coder = m("b-one", { description: "coding model" });
  const flash = m("b-flash", { description: "everyday tasks" });
  expect(rank([flash, coder], ask("fix this bug"), undefined, now).ready[0]).toBe(coder);
  expect(rank([coder, flash], ask("hey"), undefined, now).ready[0]).toBe(flash);
});

test("rate-limited models rest for Retry-After, then return", () => {
  const x = m("c-x");
  markFailure("c-x", 429, 30_000, now);
  expect(rank([x], ask("hey"), undefined, now + 29_000).ready).toEqual([]);
  expect(rank([x], ask("hey"), undefined, now + 31_000).ready).toEqual([x]);
});

test("a bad request does not bench the model", () => {
  const x = m("d-x");
  markFailure("d-x", 400, 0, now);
  expect(rank([x], ask("hey"), undefined, now).ready).toEqual([x]);
});

test("load spreads across equal models, conversations stay put", () => {
  const [p, q] = [m("e-p"), m("e-q")];
  markStart("e-p", now);
  expect(rank([p, q], ask("hey"), undefined, now).ready[0]).toBe(q);
  expect(rank([p, q], ask("hey"), "e-p", now).ready[0]).toBe(p);
});

test("parses Retry-After", () => {
  expect(parseRetryAfter("12")).toBe(12_000);
  expect(parseRetryAfter(new Date(now + 5000).toUTCString(), now)).toBe(5000);
  expect(parseRetryAfter("soon")).toBe(0);
});
