// Chat name colours, readable on the dark background: colours that are too dark get brightened.
export function readable(color) {
  if (!/^#[0-9a-f]{6}$/i.test(color ?? '')) return null;
  const [r, g, b] = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  if (lum >= 0.45) return color;
  const k = 0.45 / Math.max(lum, 0.05);
  return `rgb(${[r, g, b].map(v => Math.min(255, Math.round(v * k + 40))).join(',')})`;
}
