# opencode-api-cloud

Your own Groq-style AI API: one OpenAI-compatible endpoint, automatic model routing with fallback, API keys with limits, usage, logs and a playground.

## Run it

```bash
bun install
cp .env.example .env   # set API_KEY and ADMIN_PASSWORD
bun start              # console at http://localhost:3000
bun test               # router tests
```

## Auto routing

Use one of these as the `model`:

| Model | Behaviour |
|---|---|
| `auto` | Reads the prompt and picks fast, coding, reasoning or general models |
| `auto-fast` | Prefers quick, lightweight models |
| `auto-code` | Prefers coding and agentic models |
| `auto-smart` | Prefers strong reasoning models |

For each request the router:

1. Drops models that can't take it (images, tools, context length).
2. Ranks the rest by fit for the prompt, recency, measured speed and error rate.
3. Lowers models used heavily in the last minute, so no single quota drains first. A conversation tends to stay on the model that started it.
4. On a rate limit, error, empty answer or timeout, tries the next model (4 attempts at most). The failed model rests for the time the provider asked for in `Retry-After`, or an increasing backoff.

Fallback works until the first token is sent. If a model breaks later in a stream, the client gets an error event. If a provider refuses the request (401 or 403), its other models are skipped. A specific model falls back only when it is rate limited or refused, and only to other providers' models; `x-routed-model` shows which one answered.

Responses carry `x-routed-model`, `x-route-egress`, `x-route-reason` and `x-route-attempts` headers.

## Response cache

Set `CACHE_TTL_SECONDS` to reuse the answer to an identical request for that long (off by default; `.env.example` and `render.yaml` use one day). A repeat costs no upstream tokens, but still counts towards the key's limits.

- A hit needs the same API key, model, messages and settings, to the letter. A timestamp or user name in the system prompt makes every request different.
- Responses carry `x-cache: hit` or `miss`. Send `Cache-Control: no-cache` for a fresh answer, such as a "regenerate" button.
- Not cached: requests with tools or `n` above 1, and answers that failed or were cut off.
- Up to 500 answers are held in memory, so each copy has its own cache and a restart empties it.

## Dynamic egress & IP routing

To avoid a single host IP stalling traffic when upstream checks update or rate limits hit, configure an outbound HTTP/HTTPS proxy pool:

| Variable | Purpose |
|---|---|
| `EGRESS_PROXIES` | Comma/newline-separated proxy URLs, or JSON array of `{ id?, label?, url, providers?, priority?, enabled? }` |
| `EGRESS_INCLUDE_DIRECT` | Keep direct host egress as a fallback (default `true`) |
| `EGRESS_STRATEGY` | `priority-round-robin` (default), `least-used`, or `fastest` |
| `EGRESS_MAX_ATTEMPTS` | Max egress routes tried per model before moving on (default `3`) |
| `EGRESS_FEED_URL` | Optional URL polled for updated dynamic routes (JSON or newline-separated URLs) |
| `EGRESS_FEED_TOKEN` | Optional bearer token for `EGRESS_FEED_URL` |
| `EGRESS_IP_CHECK_URL` | Optional IP check endpoint (JSON `{ ip }` or plain text) to detect IP changes per route |
| `EGRESS_CHECK_INTERVAL_MS` | Active check interval (default `60000` when a feed or IP check URL is set, else `0`) |

How routing reacts when checks change:

- On IP-scoped errors (`429`, `403`, `408`, `502`, `503`, `504`, network failure), that `(provider, route)` cools down and the request immediately retries another healthy egress route for the same provider before moving to another model or provider.
- Auth failures (`401`) never rotate egress routes; they rest the provider's models immediately.
- Whenever a route's public IP changes (via `EGRESS_IP_CHECK_URL` or webhook report) or a failing check recovers, IP-scoped cooldowns clear immediately so traffic routes onto the fresh IP right away.
- Proxy credentials are stripped before logging or returning state from the admin API.

## Providers

Set a provider's key and its chat models join the pool as `<provider>/<model>`. More providers means more separate quotas for `auto` to use.

| Variable | Provider |
|---|---|
| `GROQ_API_KEY` | Groq |
| `CEREBRAS_API_KEY` | Cerebras |
| `OPENROUTER_API_KEY` | OpenRouter (only `:free` models) |
| `GEMINI_API_KEY` | Google Gemini |
| `CUSTOM_BASE_URL`, `CUSTOM_API_KEY` | Any OpenAI-compatible server, e.g. Ollama at `http://localhost:11434/v1` |
| `OPENCODE_ENABLED=false` | Turns off the built-in OpenCode source |

`auto` can pick any enabled model. If a provider account has billing on, turn off its paid models in the console.

> **OpenCode source:** it reaches OpenCode's free models by identifying as the OpenCode CLI. That may breach their terms and could stop working at any time. Before giving other people access, set `OPENCODE_ENABLED=false` and use your own provider keys.

## Other settings

`DATABASE_URL` (see below), `APP_NAME` (console title), `FIRST_EVENT_TIMEOUT_MS` (default 60000), `MODELS_SYNC_INTERVAL_MS`, `DATA_DIR`, `PORT`, `HOST`.

`ADMIN_PASSWORD` defaults to `API_KEY`. Set it separately, or anyone holding the master key can open the console.

## Deploy on Render (free) and keep your keys

Render's free tier erases local files whenever the service sleeps, restarts or redeploys, and it can't attach a disk. Keep the state in a free Neon Postgres database instead:

1. Create a project at [neon.com](https://neon.com) and copy its connection string (`postgresql://...`).
2. In Render, open your service, then **Environment**, and add `DATABASE_URL` with that string. For a new deployment, choose **New Blueprint** (`render.yaml`) and fill it in when asked.
3. After the redeploy, the log should say `storage: Postgres`. Create your API keys after that point.

API keys, disabled models and usage history then survive sleeps and redeploys. Request logs are kept in memory only.

If the database can't be reached at startup, the server stops instead of starting with no keys. Don't use Render's own free Postgres for this: it expires after 30 days.

Treat `DATABASE_URL` as a password. The database holds your API keys in readable form.

## Running several copies

Give every copy the same `DATABASE_URL`, `ADMIN_PASSWORD` and provider keys. They then share:

- **Limits:** per-minute and per-day limits are checked and counted in one database step, so the last slot goes to one request, whichever copy gets it. Each request from a key with limits costs one database round trip; keys without limits skip it.
- **Usage, API keys, disabled models and admin sign-ins.** A key created, disabled or deleted on one copy takes effect on the others within about 5 seconds.

Logs, recent requests and model health stay separate per copy. If the database becomes unreachable, each copy enforces limits by itself and tries the database again after 30 seconds.

Without `DATABASE_URL`, run one copy only.

To run the two-copy tests, use a scratch database, because they drop its tables: `TEST_DATABASE_URL=postgres://... bun test`.

---

## Endpoints

| Method & path | Auth | Description |
|---|---|---|
| `GET /` | Admin login | Console |
| `GET /health` | None | Health check |
| `GET /v1/models`, `GET /v1/models/:id` | API key | Enabled models, including the `auto` ones |
| `POST /v1/chat/completions` | API key | Chat, streaming or not |
| `/openai/v1/*` | API key | Same routes, for the Groq SDK (`base_url` = this server's origin) |
| `GET /admin/api/state` | Admin | Everything the console shows |
| `POST /admin/api/{sync,toggle-auto,toggle-model,chat,logs/clear}` | Admin | Console actions |
| `POST /admin/api/keys/{create,toggle,delete}` | Admin | Key management. Create takes `{"label","rpm","rpd"}` |
| `GET /admin/api/egress` | Admin | Redacted egress route pool, IPs, and check health |
| `POST /admin/api/egress/{update,report,check}` | Admin | Push updated routes, report IP/health check results immediately, or run probes |

Send the key as `Authorization: Bearer <key>` or `X-API-Key: <key>`. The API is open only while no key has ever been created and `API_KEY` is unset.

```bash
curl https://your-app.onrender.com/v1/chat/completions \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello!"}]}'
```

Not included: embeddings, audio, image generation, the Responses API, user sign-up and billing.
