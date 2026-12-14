# opencode-api-cloud

Deployable OpenAI-compatible proxy + Admin Panel for OpenCode free models (`iceman-free`, `big-pickle`, `subq-savant-1.4-free`, `deepseek-v4.1-flash-free`, `flint-v1.1-free`, etc.).

## How It Works on Render
1. Push `opencode-api-cloud/` to a GitHub repository.
2. On **Render**, create a **New Web Service** (Docker) or **New Blueprint** (`render.yaml`).
3. Render builds the `Dockerfile` (`oven/bun:1-alpine`), sets `PORT`, and gives you a public URL like `https://abcdxyz.onrender.com`.
4. Open `https://abcdxyz.onrender.com` in your browser to access the **Admin Panel**:
   - Create/disable/revoke **multiple API keys** for different people or apps (`API Keys` tab).
   - Toggle **Auto-Update** (`ON`/`OFF`) for daily model syncing, or click **Sync Models Now** manually.
   - Enable or disable individual models (`Models` tab) and test prompts (`Playground` tab).
5. In your live deployed projects (or OpenAI SDK / LangChain / Cursor / Cline), set:
   - **Base URL**: `https://abcdxyz.onrender.com/v1`
   - **API Key**: Any active key you created in the Admin Panel (or your `API_KEY` env var)

> **Note:** Render's free tier spins down after 15 minutes of inactivity (~30s cold start on the next request), and ephemeral disk resets `data/state.json` on redeploy unless you attach a disk or set `API_KEY` / `ADMIN_PASSWORD` in Render's Environment Variables. Cloudflare Workers is not supported because it cannot run Docker/Bun binaries.

---

## Endpoints Reference

| Method & Path | Auth Required | Description |
|---|---|---|
| `GET /health` | No | Health check for Render (`{"status":"ok","service":"opencode-api-cloud"}`). |
| `GET /` or `GET /admin` | UI Login | Web Admin Panel (protected by `ADMIN_PASSWORD` or `API_KEY` env var if set). |
| `GET /v1/models` | API Key (if any active) | Returns OpenAI-formatted list of enabled OpenCode free models. |
| `POST /v1/chat/completions` | API Key (if any active) | OpenAI-compatible chat completions. Supports both `stream: true` (SSE) and `stream: false` (JSON). |
| `GET /admin/api/state` | Admin | Returns uptime, request count, sync status, API keys, models, and logs. |
| `POST /admin/api/sync` | Admin | Manually fetches latest free models from OpenCode. |
| `POST /admin/api/toggle-auto` | Admin | Toggles daily auto-sync `ON` / `OFF`. |
| `POST /admin/api/toggle-model` | Admin | Enables or disables a model by `{"id": "..."}`. |
| `POST /admin/api/keys/create` | Admin | Creates a new named API key (`{"label": "Alice"}`). |
| `POST /admin/api/keys/toggle` | Admin | Enables or disables an API key (`{"id": "..."}`). |
| `POST /admin/api/keys/delete` | Admin | Permanently revokes an API key (`{"id": "..."}`). |

### Auth Headers for `/v1/*`
Pass any active key using either:
- `Authorization: Bearer sk-opencode-...`
- `X-API-Key: sk-opencode-...`

### Example Request
```bash
curl -X POST https://abcdxyz.onrender.com/v1/chat/completions \
  -H "Authorization: Bearer sk-opencode-YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"iceman-free","messages":[{"role":"user","content":"Hello!"}]}'
```
