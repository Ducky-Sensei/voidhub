// Void rank badges. Every rank is a little Void; each step up adds flair:
// edge → silver edge → orange ring → glow + gradient ring → his face → gold rays → animated crown.
// Drawn as inline SVG (24×24) so they stay crisp from 15 px chat badges to large previews.
export const RANKS = ['Speck', 'Shade', 'Void', 'Abyss', 'Event Horizon', 'Singularity', 'Supermassive'];

let uid = 0;   // gradient ids must be unique per badge on a page

// small 4-point sparkle
const sparkle = (x, y, s, fill = '#fff') => {
  const d = `M${x} ${y - s}L${x + s * 0.28} ${y - s * 0.28}L${x + s} ${y}L${x + s * 0.28} ${y + s * 0.28}L${x} ${y + s}L${x - s * 0.28} ${y + s * 0.28}L${x - s} ${y}L${x - s * 0.28} ${y - s * 0.28}Z`;
  return `<path d="${d}" fill="${fill}"/>`;
};
// Void's eyes
const eyes = (cy = 11.2) => `<ellipse cx="9.7" cy="${cy}" rx="1.35" ry="1.8" fill="#f4f1ff"/><ellipse cx="14.3" cy="${cy}" rx="1.35" ry="1.8" fill="#f4f1ff"/>`;
// accretion ring: back half, then (after the core) front half
const ringBack = (stroke, w, rx = 10, ry = 3, cy = 13.2) => `<path d="M${12 - rx} ${cy}A${rx} ${ry} 0 0 1 ${12 + rx} ${cy}" fill="none" stroke="${stroke}" stroke-width="${w}"/>`;
const ringFront = (stroke, w, rx = 10, ry = 3, cy = 13.2) => `<path d="M${12 - rx} ${cy}A${rx} ${ry} 0 0 0 ${12 + rx} ${cy}" fill="none" stroke="${stroke}" stroke-width="${w}" stroke-linecap="round"/>`;
const rays = (color, n, r1, r2, w, extra = '') => {
  let d = '';
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    d += `M${(12 + c * r1).toFixed(2)} ${(12 + s * r1).toFixed(2)}L${(12 + c * r2).toFixed(2)} ${(12 + s * r2).toFixed(2)}`;
  }
  return `<path d="${d}" stroke="${color}" stroke-width="${w}" stroke-linecap="round"${extra}/>`;
};

const ART = [
  // Shapes are bold on purpose: they have to read at 15-18 px in chat. The Twitch sub badges in
  // branding/sub-badges are exported from this file, so change both together.

  // 1 Speck: a small dark dot
  () => `<circle cx="12" cy="12" r="5.2" fill="#000" stroke="#9a92b8" stroke-width="1.9"/>`,

  // 2 Shade: a full disc with a clean silver edge
  () => `<circle cx="12" cy="12" r="8" fill="#000" stroke="#e4dff5" stroke-width="2"/>`,

  // 3 Void: the orange accretion ring
  () => `${ringBack('#ff8a3d', 2, 10.4, 3.6)}<circle cx="12" cy="11.4" r="7.2" fill="#000" stroke="#e4dff5" stroke-width="1.7"/>${ringFront('#ff8a3d', 2.5, 10.4, 3.6)}`,

  // 4 Abyss: purple glow, gradient ring, one sparkle
  id => `<defs><radialGradient id="g${id}"><stop offset=".5" stop-color="#9b6bff" stop-opacity=".9"/><stop offset="1" stop-color="#9b6bff" stop-opacity="0"/></radialGradient>
    <linearGradient id="r${id}" x1="0" x2="1"><stop offset="0" stop-color="#ffb15c"/><stop offset=".5" stop-color="#ff6fb1"/><stop offset="1" stop-color="#a87bff"/></linearGradient></defs>
    <circle cx="12" cy="12" r="12" fill="url(#g${id})"/>${ringBack(`url(#r${id})`, 2.2, 10.4, 3.6)}
    <circle cx="12" cy="11.4" r="7" fill="#000" stroke="#f1edff" stroke-width="1.7"/>${ringFront(`url(#r${id})`, 2.9, 10.4, 3.6)}
    ${sparkle(20, 4, 2.8)}`,

  // 5 Event Horizon: double ring, and Void's face appears
  id => `<defs><radialGradient id="g${id}"><stop offset=".45" stop-color="#ff8a3d" stop-opacity=".6"/><stop offset=".7" stop-color="#9b6bff" stop-opacity=".7"/><stop offset="1" stop-color="#9b6bff" stop-opacity="0"/></radialGradient></defs>
    <circle cx="12" cy="12" r="12" fill="url(#g${id})"/>${ringBack('#b48cff', 1.6, 11.1, 4.6, 13.6)}${ringBack('#ff8a3d', 1.8, 9.6, 3)}
    <circle cx="12" cy="11" r="7.2" fill="#000" stroke="#f1edff" stroke-width="1.7"/>${eyes(10)}
    ${ringFront('#ff8a3d', 2.4, 9.6, 3)}${ringFront('#b48cff', 1.7, 11.1, 5.4, 13.6)}`,

  // 6 Singularity: gold edge and gold light rays
  id => `<defs><radialGradient id="g${id}"><stop offset=".45" stop-color="#ffb84d" stop-opacity=".75"/><stop offset="1" stop-color="#ff8a3d" stop-opacity="0"/></radialGradient></defs>
    <circle cx="12" cy="12" r="12" fill="url(#g${id})"/>${rays('#ffd36b', 12, 8.6, 11.1, 1.5)}${ringBack('#ff8a3d', 2, 9.8, 3.2)}
    <circle cx="12" cy="11.6" r="6.9" fill="#000" stroke="#ffd36b" stroke-width="1.9"/>${eyes(10.6)}
    ${ringFront('#ff8a3d', 2.6, 9.8, 3.2)}`,

  // 7 Supermassive: golden crown, pink ring, turning rays (animated in the hub; Twitch gets the still version)
  id => `<defs><radialGradient id="g${id}"><stop offset=".35" stop-color="#ff6fb1" stop-opacity=".95"/><stop offset=".7" stop-color="#a84dff" stop-opacity=".75"/><stop offset="1" stop-color="#9b6bff" stop-opacity="0"/></radialGradient>
    <linearGradient id="c${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff1b8"/><stop offset="1" stop-color="#f0b22e"/></linearGradient></defs>
    <circle cx="12" cy="13" r="11" fill="url(#g${id})"><animate attributeName="opacity" values="1;.7;1" dur="2.4s" repeatCount="indefinite"/></circle>
    <g>${rays('#ffb3e0', 10, 9.4, 11.2, 1.3, ' opacity=".9"')}<animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="14s" repeatCount="indefinite"/></g>${ringBack('#ff6fb1', 2, 10, 3, 15.6)}
    <circle cx="12" cy="14" r="6.7" fill="#000" stroke="#ffd36b" stroke-width="1.8"/>${eyes(13)}
    ${ringFront('#ff6fb1', 2.6, 10, 3, 15.6)}
    <path d="M5.8 8.6L4.6 1.6L9 4.7L12 .6L15 4.7L19.4 1.6L18.2 8.6Z" fill="url(#c${id})" stroke="#7a4d00" stroke-width=".8" stroke-linejoin="round"/>`,
];

export function badgeSvg(tier, size = 16) {
  if (tier == null || !ART[tier]) return '';
  const id = `vb${tier}_${++uid}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" role="img" aria-label="${RANKS[tier]}"><title>${RANKS[tier]}</title>${ART[tier](id)}</svg>`;
}

/** A DOM node for the badge (safe to append next to user-provided text). */
export function badgeEl(tier, size = 16) {
  const span = document.createElement('span');
  span.className = 'rank-badge';
  span.innerHTML = badgeSvg(tier, size);
  return span;
}
