// Live channel to the hub: auto-reconnecting WebSocket shared by all pages.
export function connect(role, onMessage, onStatus = () => {}) {
  let ws = null, backoff = 500, build = null;
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live?role=${role}`;
  function open() {
    ws = new WebSocket(url);
    ws.onopen = () => { backoff = 500; onStatus(true); };
    ws.onmessage = e => {
      let msg; try { msg = JSON.parse(e.data); } catch (err) { console.warn('bad message', err); return; }
      if (msg.t === 'hello') {
        // the hub restarted with possibly new page code: reload once so OBS and open tabs pick it up
        if (build && msg.build !== build) { location.reload(); return; }
        build = msg.build; return;
      }
      onMessage(msg);
    };
    ws.onclose = () => { onStatus(false); setTimeout(open, backoff); backoff = Math.min(backoff * 2, 5000); };
    ws.onerror = () => ws.close();
  }
  open();
  return { send: msg => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); } };
}
