/** Static same-origin client served by the opt-in phone gateway. */
export const PHONE_CLIENT_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <meta name="theme-color" content="#111214">
    <title>SAMIX remote</title>
    <link rel="stylesheet" href="/app.css">
    <script src="/app.js" defer></script>
  </head>
  <body>
    <main class="shell">
      <header class="top"><span class="mark">S</span><div><h1>SAMIX</h1><p>Private Mac control</p></div><span id="connection" class="pill">offline</span></header>
      <section id="pairPanel" class="card">
        <h2>Pair this phone</h2>
        <p>Enter the one-time code shown in SAMIX on your Mac. Pairing codes expire after five minutes.</p>
        <form id="pairForm">
          <label>Device name<input id="deviceName" autocomplete="nickname" maxlength="60" value="iPhone"></label>
          <label>One-time code<input id="pairCode" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" maxlength="8" required></label>
          <button class="primary" type="submit">Pair phone</button>
        </form>
      </section>
      <section id="controlPanel" hidden>
        <section class="card">
          <div class="sectionHeading"><h2>Ask SAMIX</h2><button id="unlinkButton" class="quiet" type="button">Unpair</button></div>
          <form id="taskForm">
            <label class="srOnly" for="instruction">Instruction</label>
            <textarea id="instruction" rows="3" maxlength="4000" placeholder="What should SAMIX do on your Mac?" required></textarea>
            <button class="primary" type="submit">Send task</button>
          </form>
          <div class="actions"><button id="cancelButton" type="button">Cancel task</button><button id="stopButton" class="danger" type="button">Emergency stop</button><button id="resumeButton" type="button">Resume SAMIX</button></div>
        </section>
        <section id="confirmation" class="card confirmation" hidden>
          <p class="eyebrow">SAMIX needs your approval</p><h2 id="confirmEffect"></h2><p id="confirmReason" class="muted"></p><dl id="confirmFacts"></dl>
          <div class="actions"><button id="approveButton" class="primary" type="button">Approve this action</button><button id="declineButton" type="button">Decline</button></div>
        </section>
        <section class="card"><div class="sectionHeading"><h2>Current task</h2><button id="refreshButton" class="quiet" type="button">Refresh</button></div><p id="taskStatus" class="muted">No active task.</p><div id="history" class="history"></div></section>
      </section>
      <p id="message" class="message" role="status" aria-live="polite"></p>
      <footer>Phone requests use SAMIX permissions. Approval is still required for consequential actions.</footer>
    </main>
  </body>
</html>`;

export const PHONE_CLIENT_CSS = `
:root{color-scheme:dark;font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#111214;color:#f3f4f6}
*{box-sizing:border-box}body{margin:0;padding:env(safe-area-inset-top) 14px env(safe-area-inset-bottom);background:radial-gradient(ellipse at 50% -20%,#292634,#111214 55%);min-height:100vh}
.shell{max-width:560px;margin:0 auto;padding:22px 0 28px}.top{display:flex;align-items:center;gap:12px;margin:4px 2px 22px}.mark{display:grid;place-items:center;width:42px;height:42px;border:1px solid #ff6b3d;border-radius:50%;color:#ff8755;font-weight:800}.top h1,.top p{margin:0}.top h1{font-size:18px;letter-spacing:.12em}.top p,.muted,footer{color:#a4a5ad}.top p{font-size:13px}.pill{margin-left:auto;border:1px solid #484950;border-radius:999px;padding:4px 9px;color:#c9cad0;font-size:12px}.pill.online{border-color:#397b5b;color:#9de4ba}
.card{background:#1a1b1f;border:1px solid #303137;border-radius:18px;padding:18px;margin:0 0 14px;box-shadow:0 12px 30px #0002}.card h2{font-size:18px;margin:0 0 7px}.card>p{margin:0 0 14px;color:#b3b4bc}.sectionHeading{display:flex;align-items:center;justify-content:space-between;gap:12px}.sectionHeading h2{margin:0 0 12px}label{display:grid;gap:6px;margin:12px 0;color:#c9cad0;font-size:13px}input,textarea{font:inherit;color:#f3f4f6;background:#121316;border:1px solid #414249;border-radius:11px;padding:12px;width:100%;outline:none}input:focus,textarea:focus{border-color:#ff8755}textarea{resize:vertical;min-height:88px}
button{font:inherit;color:#e8e9ed;background:#27282d;border:1px solid #414249;border-radius:11px;padding:10px 13px;min-height:42px;cursor:pointer}button:disabled{opacity:.5;cursor:default}.primary{width:100%;background:#f16c43;color:#1b1110;border:0;font-weight:700;margin-top:8px}.danger{border-color:#824342;color:#ffaca4}.quiet{border:0;background:transparent;color:#b8bac2;padding:6px;min-height:34px}.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.actions button{flex:1}.confirmation{border-color:#b7653d;background:#241c1a}.eyebrow{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#ffae87!important}.confirmation h2{font-size:17px}.confirmation dl{margin:8px 0}.confirmation dt{font-size:12px;color:#a4a5ad}.confirmation dd{margin:0 0 8px;overflow-wrap:anywhere}.history{display:grid;gap:9px;margin-top:10px}.historyItem{border-top:1px solid #303137;padding-top:9px}.historyItem strong{display:block;font-size:14px}.historyItem span{font-size:12px;color:#a4a5ad}.message{min-height:22px;color:#ffb48f;padding:0 4px}.message.ok{color:#9de4ba}footer{font-size:12px;text-align:center;padding:8px 16px}.srOnly{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
`;

export const PHONE_CLIENT_JS = String.raw`
(() => {
  const tokenKey = 'samix.phone.token.v1';
  const $ = (id) => document.getElementById(id);
  let token = localStorage.getItem(tokenKey) || '';
  let pendingConfirmation;
  let currentTaskId;
  let streamAbort;

  function message(text, ok = false) {
    const node = $('message'); node.textContent = text; node.className = ok ? 'message ok' : 'message';
  }
  function showPaired(paired) {
    $('pairPanel').hidden = paired; $('controlPanel').hidden = !paired;
  }
  async function rpc(method, params = {}) {
    const response = await fetch('/rpc', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ kind: 'request', id: crypto.randomUUID(), method, params }) });
    if (response.status === 401) { localStorage.removeItem(tokenKey); token = ''; showPaired(false); throw new Error('This phone was unpaired. Pair it again from SAMIX on your Mac.'); }
    const frame = await response.json();
    if (!response.ok) throw new Error(frame.error || 'The phone gateway rejected the request.');
    if (!frame.ok) throw new Error(frame.error && frame.error.message || 'SAMIX could not complete that request.');
    return frame.result;
  }
  async function pair(event) {
    event.preventDefault();
    const code = $('pairCode').value.trim(); const name = $('deviceName').value.trim() || 'iPhone';
    try {
      const response = await fetch('/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Pairing failed.');
      token = result.token; localStorage.setItem(tokenKey, token); $('pairCode').value = '';
      showPaired(true); message('Phone paired. The code can no longer be used.', true); await refresh(); connectEvents();
    } catch (error) { message(error instanceof Error ? error.message : String(error)); }
  }
  function renderTask(task) {
    currentTaskId = task && !['completed','failed','cancelled'].includes(task.status) ? task.id : undefined;
    $('taskStatus').textContent = task ? task.instruction + ' — ' + task.status : 'No active task.';
  }
  function renderHistory(tasks) {
    const root = $('history'); root.replaceChildren();
    for (const task of tasks.slice(0, 20)) {
      const item = document.createElement('div'); item.className = 'historyItem';
      const title = document.createElement('strong'); title.textContent = task.instruction;
      const meta = document.createElement('span'); meta.textContent = task.status + (task.summary ? ' · ' + task.summary : '');
      item.append(title, meta); root.append(item);
    }
  }
  function renderConfirmation(request) {
    pendingConfirmation = request; $('confirmation').hidden = !request;
    if (!request) return;
    $('confirmEffect').textContent = request.effect;
    $('confirmReason').textContent = request.reason;
    const facts = $('confirmFacts'); facts.replaceChildren();
    for (const fact of request.facts || []) {
      const dt = document.createElement('dt'); dt.textContent = fact.label;
      const dd = document.createElement('dd'); dd.textContent = fact.value;
      facts.append(dt, dd);
    }
  }
  async function refresh() {
    if (!token) return;
    try {
      const status = await rpc('status.get');
      const pill = $('connection'); pill.textContent = status.stopped ? 'stopped' : 'connected'; pill.classList.add('online');
      renderTask(status.currentTask); renderConfirmation(status.pendingConfirmation);
      renderHistory(await rpc('task.history', { limit: 20 }));
    } catch (error) { message(error instanceof Error ? error.message : String(error)); }
  }
  async function handleEvent(frame) {
    if (frame && frame.kind === 'event' && frame.event) {
      const event = frame.event;
      if (event.type === 'confirmation.required') renderConfirmation(event.request);
      if (event.type === 'confirmation.resolved') renderConfirmation(undefined);
      if (event.type === 'task.updated') renderTask(event.task);
      if (['task.completed','task.failed','task.cancelled'].includes(event.type)) { renderTask(undefined); await refresh(); }
      if (event.type === 'agent.pause.changed') await refresh();
    }
  }
  async function connectEvents() {
    if (!token) return;
    streamAbort?.abort(); streamAbort = new AbortController();
    try {
      const response = await fetch('/events', { headers: { authorization: 'Bearer ' + token }, signal: streamAbort.signal });
      if (!response.ok || !response.body) throw new Error('Event connection unavailable.');
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      while (token) {
        const part = await reader.read(); if (part.done) break; buffer += decoder.decode(part.value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          for (const line of block.split('\n')) if (line.startsWith('data: ')) { try { await handleEvent(JSON.parse(line.slice(6))); } catch {} }
        }
      }
    } catch (error) { if (error.name !== 'AbortError' && token) setTimeout(connectEvents, 2500); }
  }
  $('pairForm').addEventListener('submit', pair);
  $('taskForm').addEventListener('submit', async (event) => {
    event.preventDefault(); const instruction = $('instruction').value.trim(); if (!instruction) return;
    try { await rpc('task.submit', { instruction, source: 'text' }); $('instruction').value = ''; message('Task sent to SAMIX.', true); await refresh(); }
    catch (error) { message(error instanceof Error ? error.message : String(error)); }
  });
  $('cancelButton').addEventListener('click', async () => { try { await rpc('task.cancel', { taskId: currentTaskId, reason: 'Stopped from paired phone' }); await refresh(); } catch (error) { message(String(error)); } });
  $('stopButton').addEventListener('click', async () => { try { await rpc('agent.emergencyStop'); await refresh(); } catch (error) { message(String(error)); } });
  $('resumeButton').addEventListener('click', async () => { try { await rpc('agent.resume'); await refresh(); } catch (error) { message(String(error)); } });
  $('refreshButton').addEventListener('click', () => void refresh());
  $('approveButton').addEventListener('click', async () => { if (!pendingConfirmation) return; try { await rpc('confirmation.respond', { id: pendingConfirmation.id, approved: true, approveRemainingInTask: false }); renderConfirmation(undefined); await refresh(); } catch (error) { message(String(error)); } });
  $('declineButton').addEventListener('click', async () => { if (!pendingConfirmation) return; try { await rpc('confirmation.respond', { id: pendingConfirmation.id, approved: false, approveRemainingInTask: false }); renderConfirmation(undefined); await refresh(); } catch (error) { message(String(error)); } });
  $('unlinkButton').addEventListener('click', () => { streamAbort?.abort(); localStorage.removeItem(tokenKey); token = ''; showPaired(false); message('This phone has removed its credential. Revoke it in SAMIX on the Mac to block it immediately.'); });
  showPaired(Boolean(token)); if (token) { void refresh(); connectEvents(); }
})();
`;
