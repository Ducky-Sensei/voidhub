// "Who's talking" list: one row per chatter with only their latest message, newest on top.
import { badgeEl } from '/js/badges.js';
import { readable } from '/js/names.js';

const KEEP_MS = 2 * 60 * 60_000;   // people drop off the list after 2 hours without a message
const PER_PERSON = 20;             // kept so a deleted message falls back to the one before it
const key = name => (name ?? '').toLowerCase();
const el = (cls, text) => { const e = document.createElement('span'); e.className = cls; if (text != null) e.textContent = text; return e; };
const ago = ms => ms < 60_000 ? 'now' : ms < 3_600_000 ? `${Math.floor(ms / 60_000)}m` : `${Math.floor(ms / 3_600_000)}h`;

export function talkingList(list, count) {
  const people = new Map();   // name -> { name, color, tier, total, msgs: [{ id, ts, text }] }

  function render(freshKey) {
    const now = Date.now();
    for (const [k, p] of people) if (!p.msgs.length || now - p.msgs.at(-1).ts > KEEP_MS) people.delete(k);
    const rows = [...people].sort((a, b) => b[1].msgs.at(-1).ts - a[1].msgs.at(-1).ts);
    count.textContent = rows.length ? `(${rows.length})` : '';
    if (!rows.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'Everyone who chats shows up here once, with their latest message.'; list.replaceChildren(li); return; }
    list.replaceChildren(...rows.map(([k, p]) => {
      const last = p.msgs.at(-1), li = document.createElement('li');
      if (k === freshKey) li.className = 'fresh';
      const who = el('who'), name = el('name', p.name);
      if (p.tier != null) who.append(badgeEl(p.tier, 15));
      name.style.color = readable(p.color) ?? ''; name.title = p.name; who.append(name);
      const text = el('last', last.text); text.title = last.text;
      const meta = el('meta', ago(now - last.ts)); meta.title = `${p.total} message${p.total === 1 ? '' : 's'} in this list's time`;
      li.append(who, text, meta);
      return li;
    }));
  }

  return {
    render,
    /** m: { id, ts, name, color, tier, text }; pass quiet while loading history, then call render() */
    add(m, quiet = false) {
      const k = key(m.name), p = people.get(k) ?? { total: 0, msgs: [] };
      if (p.msgs.some(x => x.id === m.id)) return;
      p.name = m.name; p.color = m.color || p.color; p.tier = m.tier; p.total++;
      p.msgs.push({ id: m.id, ts: Date.parse(m.ts) || Date.now(), text: m.text });
      p.msgs.sort((a, b) => a.ts - b.ts); if (p.msgs.length > PER_PERSON) p.msgs.shift();
      people.set(k, p);
      if (!quiet) render(k);
    },
    remove(id) { for (const p of people.values()) p.msgs = p.msgs.filter(x => x.id !== id); render(); },
    clearUser(name) { people.delete(key(name)); render(); },
  };
}
