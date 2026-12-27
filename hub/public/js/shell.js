// Shared page frame for dashboard / events / setup: header with navigation, status pills,
// and one live connection to the hub that pages subscribe to by message type.
import { connect } from '/js/live.js';

const PAGES = [['dashboard', 'Dashboard'], ['viewers', 'Viewers'], ['stats', 'Stats'], ['events', 'Events'], ['bots', 'Bots'], ['setup', 'Setup']];

export function shell(active) {
  const header = document.createElement('header');
  header.innerHTML = `<strong>VOID</strong><nav></nav><span class="pills">
    <span id="sConn" class="pill">connecting…</span>
    <span id="sTwitch" class="pill">twitch</span><span id="sObs" class="pill">obs</span></span>`;
  const nav = header.querySelector('nav');
  for (const [page, label] of PAGES) {
    const a = document.createElement('a');
    a.href = `/${page}`; a.textContent = label; if (page === active) a.className = 'active';
    nav.append(a);
  }
  if (/^voidhub\.local$/.test(location.hostname)) { const a = document.createElement('a'); a.href = `http://pi-status.local${location.port ? ':' + location.port : ''}/`; a.textContent = 'Pi'; nav.append(a); }
  document.body.prepend(header);

  const handlers = {};
  const $ = id => document.getElementById(id);
  const hub = connect('control', msg => {
    if (msg.t === 'status') pills(msg);
    for (const fn of handlers[msg.t] ?? []) fn(msg);
  }, up => { $('sConn').textContent = up ? 'hub' : 'hub offline'; $('sConn').className = 'pill ' + (up ? 'ok' : 'bad'); });

  function pills(s) {
    const t = s.twitch;
    if (!t.configured) set('sTwitch', 'twitch: not set up', '');
    else if (!t.authorized) set('sTwitch', 'twitch: not logged in', 'bad');
    else set('sTwitch', `twitch: ${t.login ?? '…'} · ${t.live ? `LIVE ${t.viewers ?? 0}` : 'offline'}`, t.eventsub ? 'ok' : 'bad');
    const o = s.obs;
    if (!o.configured) set('sObs', 'obs: not set up', '');
    else if (!o.connected) set('sObs', 'obs: offline', 'bad');
    else set('sObs', `obs: ${o.scene}${o.streaming ? ' · LIVE' : ''}${o.recording ? ' · REC' : ''}`, 'ok');
  }
  const set = (id, text, cls) => { $(id).textContent = text; $(id).className = 'pill ' + cls; };

  return { hub, on(type, fn) { (handlers[type] ??= []).push(fn); } };
}

/** Pull the most useful "who" out of any Twitch payload. */
export function whoOf(p) {
  if (!p || typeof p !== 'object') return '';
  return p.chatter_user_name ?? p.user_name ?? p.from_broadcaster_user_name ?? p.user_login ?? p.chatter_user_login ?? '';
}
