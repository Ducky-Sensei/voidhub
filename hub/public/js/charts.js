// Small single-series SVG charts with a hover tooltip (no library needed).
// barChart: one bar per bucket (counts). lineChart: a running total (e.g. mass over time).
const NS = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
const fmt = n => n == null ? '–' : Number(n).toLocaleString();

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v)), f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

function frame(container, data, { height = 180, label }) {
  container.replaceChildren();
  container.classList.add('chart');
  const W = Math.max(280, container.clientWidth || 600), H = height, L = 40, R = 8, T = 10, B = 22;
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'img', 'aria-label': label ?? 'chart' });
  const tip = document.createElement('div'); tip.className = 'chart-tip'; tip.hidden = true;
  container.append(svg, tip);
  const max = niceMax(Math.max(0, ...data.map(d => d.value ?? 0)));
  const y = v => T + (H - T - B) * (1 - v / max);
  // recessive grid: 0, half, max
  for (const v of [0, max / 2, max]) {
    svg.append(el('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: v === 0 ? 'axis' : 'grid' }));
    const t = el('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'tick' }); t.textContent = fmt(v); svg.append(t);
  }
  // x labels: first, middle, last
  const step = (W - L - R) / Math.max(1, data.length);
  const xs = i => L + step * i + step / 2;
  for (const i of [...new Set([0, Math.floor((data.length - 1) / 2), data.length - 1])]) {
    if (!data[i]) continue;
    const t = el('text', { x: xs(i), y: H - 6, 'text-anchor': i === 0 && data.length > 1 ? 'start' : i === data.length - 1 && data.length > 1 ? 'end' : 'middle', class: 'tick' });
    t.textContent = data[i].label; svg.append(t);
  }
  const show = (i, x) => {
    const d = data[i]; tip.hidden = false;
    tip.replaceChildren(Object.assign(document.createElement('b'), { textContent: fmt(d.value) }), document.createTextNode(` ${d.unit ?? ''}`),
      Object.assign(document.createElement('div'), { textContent: d.label, className: 'muted' }));
    tip.style.left = Math.min(Math.max(0, x / W * container.clientWidth - 50), container.clientWidth - 110) + 'px';
  };
  svg.addEventListener('mouseleave', () => { tip.hidden = true; svg.querySelectorAll('.hot').forEach(n => n.classList.remove('hot')); });
  return { svg, W, H, L, R, T, B, y, step, xs, show };
}

export function barChart(container, data, opts = {}) {
  if (!data.length) { container.replaceChildren(Object.assign(document.createElement('p'), { className: 'muted', textContent: 'No data yet.' })); return; }
  const f = frame(container, data, opts);
  const bw = Math.max(2, Math.min(28, f.step - 2));
  data.forEach((d, i) => {
    const v = d.value ?? 0, top = f.y(v), h = f.y(0) - top;
    const x = f.xs(i) - bw / 2, r = Math.min(4, bw / 2, h);
    // rounded data end, square at the baseline
    if (h > 0) f.svg.append(el('path', { class: 'bar', d: `M${x},${f.y(0)}V${top + r}Q${x},${top} ${x + r},${top}H${x + bw - r}Q${x + bw},${top} ${x + bw},${top + r}V${f.y(0)}Z` }));
    // hit target: whole column, wider than the bar
    const hit = el('rect', { x: f.L + f.step * i, y: f.T, width: f.step, height: f.H - f.T - f.B, class: 'hit' });
    hit.addEventListener('mouseenter', () => { f.svg.querySelectorAll('.hot').forEach(n => n.classList.remove('hot')); hit.previousSibling?.classList?.add('hot'); f.show(i, f.xs(i)); });
    f.svg.append(hit);
  });
}

export function lineChart(container, data, opts = {}) {
  if (!data.length) { container.replaceChildren(Object.assign(document.createElement('p'), { className: 'muted', textContent: 'No data yet.' })); return; }
  const f = frame(container, data, opts);
  const pts = data.map((d, i) => [f.xs(i), f.y(d.value ?? 0)]);
  f.svg.append(el('path', { class: 'area', d: `M${pts[0][0]},${f.y(0)}L${pts.map(p => p.join(',')).join('L')}L${pts.at(-1)[0]},${f.y(0)}Z` }));
  f.svg.append(el('path', { class: 'line', d: 'M' + pts.map(p => p.join(',')).join('L') }));
  const cross = el('line', { class: 'cross', y1: f.T, y2: f.H - f.B, x1: 0, x2: 0, visibility: 'hidden' });
  const dot = el('circle', { class: 'dot', r: 4, visibility: 'hidden' });
  f.svg.append(cross, dot);
  const hit = el('rect', { x: f.L, y: f.T, width: f.W - f.L - f.R, height: f.H - f.T - f.B, class: 'hit' });
  hit.addEventListener('mousemove', e => {
    const bx = hit.getBoundingClientRect(), x = (e.clientX - bx.left) / bx.width * (f.W - f.L - f.R) + f.L;
    const i = Math.max(0, Math.min(data.length - 1, Math.round((x - f.L - f.step / 2) / f.step)));
    for (const [n, a] of [[cross, { x1: pts[i][0], x2: pts[i][0] }], [dot, { cx: pts[i][0], cy: pts[i][1] }]]) { for (const [k, v] of Object.entries(a)) n.setAttribute(k, v); n.setAttribute('visibility', 'visible'); }
    f.show(i, pts[i][0]);
  });
  hit.addEventListener('mouseleave', () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); });
  f.svg.append(hit);
}
