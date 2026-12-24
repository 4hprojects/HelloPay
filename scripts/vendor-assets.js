// Copy the fonts and icons we use, with their licenses, so nothing loads from a CDN.
import { copyFile, mkdir } from 'node:fs/promises';

const FONTS = [
  ['manrope', [600, 700]],
  ['ibm-plex-sans', [400, 500, 600]],
  ['ibm-plex-mono', [400, 500]],
];
const ICONS = [
  'check', 'circle-check', 'clock', 'copy', 'download', 'eye', 'file-text', 'folder', 'gauge', 'info', 'layout-dashboard',
  'log-out', 'receipt-text', 'search', 'shield', 'timer-off', 'triangle-alert', 'upload', 'landmark', 'circle-x', 'ban', 'send', 'mail', 'activity', 'chart-column',
];

await mkdir('src/public/fonts', { recursive: true });
await mkdir('src/views/icons', { recursive: true });
for (const [name, weights] of FONTS) {
  const base = `node_modules/@fontsource/${name}`;
  await copyFile(`${base}/LICENSE`, `src/public/fonts/${name}-LICENSE.txt`);
  for (const weight of weights) {
    const file = `${name}-latin-${weight}-normal.woff2`;
    await copyFile(`${base}/files/${file}`, `src/public/fonts/${file}`);
  }
}
await copyFile('node_modules/lucide-static/LICENSE', 'src/views/icons/LICENSE.txt');
for (const icon of ICONS) {
  await copyFile(`node_modules/lucide-static/icons/${icon}.svg`, `src/views/icons/${icon}.svg`);
}
