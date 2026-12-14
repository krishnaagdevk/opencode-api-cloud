export function renderAdminHtml(requiresAuth: boolean): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>OpenCode@API Cloud — Admin Panel</title>
<style>
  :root {
    color-scheme: light;
    --bg: #ffffff;
    --surface: #f8fafc;
    --card: #ffffff;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #64748b;
    --primary: #0f172a;
    --primary-fg: #ffffff;
    --secondary: #f1f5f9;
    --secondary-fg: #0f172a;
    --green: #16a34a;
    --green-bg: #dcfce7;
    --red: #dc2626;
    --red-bg: #fee2e2;
    --radius: 8px;
    --shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px 16px;
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    color: var(--text);
    background: var(--surface);
  }
  .container { max-inline-size: 1020px; margin-inline: auto; display: grid; gap: 16px; }
  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px;
    border-radius: var(--radius);
    background: var(--card);
    border: 1px solid var(--border);
    box-shadow: var(--shadow);
  }
  .title-wrap { display: flex; align-items: center; gap: 10px; }
  h1 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -0.02em; }
  .badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 10px;
    border-radius: 9999px;
    font-size: 12px;
    font-weight: 600;
    background: var(--green-bg);
    color: var(--green);
  }
  .tabs {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 4px;
    border-radius: var(--radius);
    background: #e2e8f0;
    inline-size: fit-content;
    max-inline-size: 100%;
  }
  .tab-btn {
    cursor: pointer;
    border: none;
    border-radius: 6px;
    padding: 6px 14px;
    font: inherit;
    font-size: 13px;
    font-weight: 500;
    color: var(--muted);
    background: transparent;
    transition: background 0.15s, color 0.15s;
  }
  .tab-btn:hover { color: var(--text); }
  .tab-btn.active {
    background: var(--card);
    color: var(--text);
    font-weight: 600;
    box-shadow: var(--shadow);
  }
  .tab-panel { display: none; gap: 16px; }
  .tab-panel.active { display: grid; }
  .grid-two {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 16px;
  }
  .card {
    padding: 20px;
    border-radius: var(--radius);
    background: var(--card);
    border: 1px solid var(--border);
    box-shadow: var(--shadow);
    display: grid;
    gap: 12px;
    min-inline-size: 0;
  }
  .card h2 { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .url-box {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 12px;
    border-radius: 6px;
    background: var(--surface);
    border: 1px solid var(--border);
    min-inline-size: 0;
  }
  .url-box code {
    flex: 1 1 auto;
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 13px;
  }
  button {
    cursor: pointer;
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 7px 14px;
    font: inherit;
    font-size: 13px;
    font-weight: 500;
    color: var(--primary-fg);
    background: var(--primary);
    transition: opacity 0.15s, background 0.15s;
  }
  button:hover:not(:disabled) { opacity: 0.9; }
  button.secondary {
    color: var(--secondary-fg);
    background: var(--secondary);
    border-color: var(--border);
  }
  button.secondary:hover:not(:disabled) { background: #e2e8f0; }
  button.danger {
    color: var(--red);
    background: var(--red-bg);
    border-color: #fecaca;
  }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  input, select, textarea {
    font: inherit;
    font-size: 13px;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 12px;
    outline: none;
  }
  input:focus, select:focus, textarea:focus {
    border-color: var(--primary);
    box-shadow: 0 0 0 2px rgba(15, 23, 42, 0.12);
  }
  textarea { inline-size: 100%; min-block-size: 86px; resize: vertical; }
  .pw-wrap {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .pw-wrap input { flex: 1 1 auto; min-inline-size: 0; }
  .models-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 10px;
  }
  .model-card {
    padding: 14px;
    border-radius: var(--radius);
    background: var(--surface);
    border: 1px solid var(--border);
    display: grid;
    gap: 8px;
    min-inline-size: 0;
  }
  .model-card.disabled { opacity: 0.55; }
  .model-id { font-family: ui-monospace, monospace; font-weight: 600; font-size: 13px; word-break: break-word; }
  .meta { font-size: 12px; color: var(--muted); }
  .output-box {
    padding: 12px;
    border-radius: 6px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-family: ui-monospace, monospace;
    font-size: 12px;
    white-space: pre-wrap;
    word-break: break-word;
    min-block-size: 110px;
    max-block-size: 320px;
    overflow: auto;
  }
  .toggle-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 14px;
    border-radius: 9999px;
    border: 1px solid var(--border);
    background: var(--surface);
    cursor: pointer;
    color: var(--text);
    font-weight: 500;
  }
  .dot { inline-size: 8px; block-size: 8px; border-radius: 50%; background: var(--red); }
  .dot.on { background: var(--green); }
  #authGate { max-inline-size: 420px; margin: 72px auto; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="container">
  <div id="authGate" class="card ${requiresAuth ? '' : 'hidden'}">
    <h2>Admin Login</h2>
    <div class="pw-wrap">
      <input id="authInput" type="password" placeholder="Admin password or API key" autocomplete="current-password" />
      <button id="btnTogglePw" class="secondary" type="button">Show</button>
    </div>
    <button id="btnLogin" type="button">Unlock Admin Panel</button>
    <div id="authErr" class="meta" style="color: var(--red);"></div>
  </div>

  <div id="app" class="${requiresAuth ? 'hidden' : ''}">
    <header class="header">
      <div class="title-wrap">
        <h1>OpenCode@API Cloud</h1>
        <span class="badge">Live</span>
      </div>
      <div class="row">
        <button id="btnAutoToggle" class="toggle-pill" type="button">
          <span id="autoDot" class="dot on"></span>
          <span id="autoLabel">Auto-Update: ON</span>
        </button>
        <button id="btnSyncNow" type="button">Sync Models Now</button>
        <button id="btnLogout" class="secondary ${requiresAuth ? '' : 'hidden'}" type="button">Logout</button>
      </div>
    </header>

    <nav class="tabs" role="tablist">
      <button class="tab-btn active" data-tab="overview">Overview</button>
      <button class="tab-btn" data-tab="keys">API Keys (<span id="keyCount">0</span>)</button>
      <button class="tab-btn" data-tab="models">Models (<span id="modelCount">0</span>)</button>
      <button class="tab-btn" data-tab="playground">Playground</button>
      <button class="tab-btn" data-tab="logs">Logs</button>
    </nav>

    <section id="tab-overview" class="tab-panel active">
      <div class="grid-two">
        <div class="card">
          <h2>Public API Endpoint</h2>
          <div class="url-box">
            <code id="baseUrlCode"></code>
            <button id="btnCopyUrl" class="secondary" type="button">Copy</button>
          </div>
          <div class="meta" id="keyLockHint"></div>
          <div class="meta">Use <code>Authorization: Bearer &lt;key&gt;</code> or <code>X-API-Key: &lt;key&gt;</code> in your apps.</div>
        </div>

        <div class="card">
          <h2>Sync &amp; Server Stats</h2>
          <div class="meta">Uptime: <strong id="statUptime">0s</strong> · Requests: <strong id="statReqs">0</strong></div>
          <div class="meta">Last Model Sync: <strong id="statSync">Never</strong></div>
          <div class="meta" id="statSyncErr" style="color: var(--red);"></div>
          <div class="meta">Daily auto-sync checks OpenCode every <strong id="statInterval">24</strong>h when ON.</div>
        </div>
      </div>

      <div class="card">
        <h2>Endpoints Guide</h2>
        <div class="meta"><code>GET /health</code> — Render health check (no auth required)</div>
        <div class="meta"><code>GET /v1/models</code> — List all enabled OpenCode free models</div>
        <div class="meta"><code>POST /v1/chat/completions</code> — OpenAI-compatible chat (<code>stream: true</code> or <code>false</code>)</div>
        <div class="meta"><code>GET /</code> or <code>/admin</code> — This Admin Panel</div>
        <div class="output-box" id="curlGuideBox" style="min-block-size: 0;"></div>
      </div>
    </section>

    <section id="tab-keys" class="tab-panel">
      <div class="card">
        <h2>Create &amp; Manage API Keys</h2>
        <div class="row">
          <input id="newKeyLabel" type="text" placeholder="Label (e.g. Alice, Next.js App)" style="flex: 1 1 200px" />
          <button id="btnCreateKey" type="button">Create API Key</button>
        </div>
        <div class="meta" id="keysHint"></div>
        <div id="keysList" class="models-grid"></div>
      </div>
    </section>

    <section id="tab-models" class="tab-panel">
      <div class="card">
        <div class="row" style="justify-content: space-between;">
          <h2>Free Models Manager</h2>
          <span class="meta">Disable any model to hide it from <code>/v1/models</code></span>
        </div>
        <div id="modelsGrid" class="models-grid"></div>
      </div>
    </section>

    <section id="tab-playground" class="tab-panel">
      <div class="card">
        <h2>Test Live Models</h2>
        <div class="row">
          <select id="playModel" style="flex: 1 1 220px"></select>
          <label><input id="playStream" type="checkbox" checked /> Stream</label>
          <button id="btnSend" type="button">Send</button>
        </div>
        <textarea id="playPrompt">What is 2+2? Reply concisely.</textarea>
        <div id="playOutput" class="output-box">Ready.</div>
      </div>
    </section>

    <section id="tab-logs" class="tab-panel">
      <div class="card">
        <div class="row" style="justify-content: space-between;">
          <h2>Server Logs</h2>
          <button id="btnClearLogs" class="secondary" type="button">Clear</button>
        </div>
        <div id="logsBox" class="output-box"></div>
      </div>
    </section>
  </div>
</div>

<script>
  const $ = (id) => document.getElementById(id);
  sessionStorage.removeItem('oc_admin_secret');
  let adminToken = sessionStorage.getItem('oc_admin_token') || '';
  let currentState = null;

  $('baseUrlCode').textContent = location.origin + '/v1';

  $('btnTogglePw').onclick = () => {
    const inp = $('authInput');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $('btnTogglePw').textContent = show ? 'Hide' : 'Show';
  };

  function switchTab(name) {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
  }
  document.querySelectorAll('.tab-btn').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });

  async function api(path, method = 'GET', body) {
    const headers = { 'Content-Type': 'application/json' };
    if (adminToken) headers['X-Admin-Token'] = adminToken;
    const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 401) {
      adminToken = '';
      sessionStorage.removeItem('oc_admin_token');
      $('authGate').classList.remove('hidden');
      $('app').classList.add('hidden');
      const err = new Error('Session expired or unauthorized.');
      err.isAuth = true;
      throw err;
    }
    if (!res.ok) {
      throw new Error('Request failed (HTTP ' + res.status + ')');
    }
    return res.json();
  }

  function renderState(s) {
    currentState = s;
    $('authGate').classList.add('hidden');
    $('app').classList.remove('hidden');

    $('autoDot').className = 'dot ' + (s.autoUpdate ? 'on' : '');
    $('autoLabel').textContent = 'Auto-Update: ' + (s.autoUpdate ? 'ON' : 'OFF');
    $('statUptime').textContent = s.uptimeSeconds + 's';
    $('statReqs').textContent = String(s.requestCount);
    $('statSync').textContent = s.lastSyncedAt ? new Date(s.lastSyncedAt).toLocaleString() : 'Never';
    $('statInterval').textContent = String(s.syncIntervalHours || 24);
    $('statSyncErr').textContent = s.lastSyncError ? 'Last sync error: ' + s.lastSyncError : '';

    $('keyLockHint').textContent = s.hasEnvApiKey
      ? 'Master API_KEY env var is active. You can also create per-user keys in the API Keys tab.'
      : (s.apiKeys || []).some((k) => k.active)
        ? 'API auth is active using your created keys.'
        : 'No API keys active yet — /v1/* is currently open. Create a key in the API Keys tab to protect it.';

    const sampleKey = s.playgroundApiKey || 'YOUR_API_KEY';
    $('curlGuideBox').textContent =
      'curl -X POST ' + location.origin + '/v1/chat/completions \\\\\\n' +
      '  -H "Authorization: Bearer ' + sampleKey + '" \\\\\\n' +
      '  -H "Content-Type: application/json" \\\\\\n' +
      '  -d \\'{"model":"iceman-free","messages":[{"role":"user","content":"Hello!"}]}\\'';

    const keys = s.apiKeys || [];
    const activeKeys = keys.filter((k) => k.active).length;
    $('keyCount').textContent = activeKeys + '/' + keys.length;
    $('keysHint').textContent = s.hasEnvApiKey
      ? 'Note: Your Render API_KEY env var is also accepted alongside any active keys below.'
      : 'Create separate keys for different people or projects and disable/revoke them anytime.';

    const keysList = $('keysList');
    keysList.innerHTML = '';
    if (keys.length === 0) {
      keysList.innerHTML = '<div class="meta">No created API keys yet.</div>';
    } else {
      for (const k of keys) {
        const card = document.createElement('div');
        card.className = 'model-card' + (k.active ? '' : ' disabled');
        const lbl = document.createElement('div');
        lbl.className = 'model-id';
        lbl.textContent = k.label + (k.active ? '' : ' (Disabled)');
        const val = document.createElement('div');
        val.className = 'meta';
        val.textContent = k.key.slice(0, 18) + '...' + k.key.slice(-4);
        const row = document.createElement('div');
        row.className = 'row';

        const copyBtn = document.createElement('button');
        copyBtn.className = 'secondary';
        copyBtn.textContent = 'Copy';
        copyBtn.onclick = () => navigator.clipboard.writeText(k.key);

        const togBtn = document.createElement('button');
        togBtn.className = 'secondary';
        togBtn.textContent = k.active ? 'Disable' : 'Enable';
        togBtn.onclick = async () => renderState(await api('/admin/api/keys/toggle', 'POST', { id: k.id }));

        const delBtn = document.createElement('button');
        delBtn.className = 'danger';
        delBtn.textContent = 'Revoke';
        delBtn.onclick = async () => renderState(await api('/admin/api/keys/delete', 'POST', { id: k.id }));

        row.append(copyBtn, togBtn, delBtn);
        card.append(lbl, val, row);
        keysList.appendChild(card);
      }
    }

    const models = s.models || [];
    const enabledCount = models.filter((m) => m.enabled).length;
    $('modelCount').textContent = enabledCount + '/' + models.length;

    const sel = $('playModel');
    const prev = sel.value;
    sel.innerHTML = '';
    for (const m of models.filter((x) => x.enabled)) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.id;
      sel.appendChild(opt);
    }
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;

    const grid = $('modelsGrid');
    grid.innerHTML = '';
    for (const m of models) {
      const card = document.createElement('div');
      card.className = 'model-card' + (m.enabled ? '' : ' disabled');
      const title = document.createElement('div');
      title.className = 'model-id';
      title.textContent = m.id;
      const meta = document.createElement('div');
      meta.className = 'meta';
      const ctx = m.limit && m.limit.context ? Math.round(m.limit.context / 1024) + 'K ctx' : '';
      meta.textContent = [m.recommended_api || 'chat-completions', ctx].filter(Boolean).join(' · ');
      const row = document.createElement('div');
      row.className = 'row';

      const toggleBtn = document.createElement('button');
      toggleBtn.className = m.enabled ? 'danger' : 'secondary';
      toggleBtn.textContent = m.enabled ? 'Disable' : 'Enable';
      toggleBtn.onclick = async () => renderState(await api('/admin/api/toggle-model', 'POST', { id: m.id }));

      const copyBtn = document.createElement('button');
      copyBtn.className = 'secondary';
      copyBtn.textContent = 'Copy';
      copyBtn.onclick = () => navigator.clipboard.writeText(m.id);

      const useBtn = document.createElement('button');
      useBtn.textContent = 'Use';
      useBtn.disabled = !m.enabled;
      useBtn.onclick = () => { sel.value = m.id; switchTab('playground'); };

      row.append(toggleBtn, copyBtn, useBtn);
      card.append(title, meta, row);
      grid.appendChild(card);
    }

    $('logsBox').textContent = (s.logs || []).join('\\n');
  }

  async function doLogin() {
    const pw = $('authInput').value.trim();
    $('authErr').textContent = '';
    try {
      const loginRes = await fetch('/admin/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pw }),
      });
      if (!loginRes.ok) {
        $('authErr').textContent = 'Invalid password or API key.';
        return;
      }
      const data = await loginRes.json();
      adminToken = data.token || '';
      sessionStorage.setItem('oc_admin_token', adminToken);
      $('authInput').value = '';
      const st = await api('/admin/api/state');
      renderState(st);
    } catch (e) {
      $('authErr').textContent = e && e.message ? e.message : 'Login failed.';
    }
  }

  $('btnLogin').onclick = doLogin;
  $('btnLogout').onclick = () => {
    adminToken = '';
    sessionStorage.removeItem('oc_admin_token');
    $('authGate').classList.remove('hidden');
    $('app').classList.add('hidden');
  };
  $('authInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void doLogin();
  });

  async function refresh() {
    try {
      renderState(await api('/admin/api/state'));
    } catch {}
  }

  $('btnSyncNow').onclick = async () => {
    $('btnSyncNow').disabled = true;
    try { renderState(await api('/admin/api/sync', 'POST')); } finally { $('btnSyncNow').disabled = false; }
  };
  $('btnAutoToggle').onclick = async () => renderState(await api('/admin/api/toggle-auto', 'POST'));
  $('btnCreateKey').onclick = async () => {
    const label = $('newKeyLabel').value.trim();
    $('newKeyLabel').value = '';
    renderState(await api('/admin/api/keys/create', 'POST', { label }));
  };
  $('btnClearLogs').onclick = async () => renderState(await api('/admin/api/logs/clear', 'POST'));
  $('btnCopyUrl').onclick = () => navigator.clipboard.writeText($('baseUrlCode').textContent);

  $('btnSend').onclick = async () => {
    const model = $('playModel').value;
    const prompt = $('playPrompt').value.trim();
    const stream = $('playStream').checked;
    if (!model || !prompt) return;
    $('btnSend').disabled = true;
    $('playOutput').textContent = '[' + model + '] Thinking...\\n';
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (currentState?.playgroundApiKey) headers['Authorization'] = 'Bearer ' + currentState.playgroundApiKey;
      const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream }),
      });
      if (!res.ok) {
        $('playOutput').textContent = 'HTTP ' + res.status + ': ' + (await res.text());
        return;
      }
      if (!stream) {
        const data = await res.json();
        $('playOutput').textContent = data?.choices?.[0]?.message?.content || '';
        return;
      }
      $('playOutput').textContent = '';
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split(/\\r?\\n/);
        buf = lines.pop() || '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const c = JSON.parse(payload);
            const d = c?.choices?.[0]?.delta?.content;
            if (d) $('playOutput').textContent += d;
          } catch {}
        }
      }
    } finally {
      $('btnSend').disabled = false;
      refresh();
    }
  };

  refresh();
</script>
</body>
</html>`;
}
