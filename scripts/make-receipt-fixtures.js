// Draw the fictional receipts used by the OCR tests. The images are committed; run this only to change them.
// Layouts are invented. They are not copies of any bank or e-wallet screen.
import { mkdir, writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const DIR = new URL('../tests/fixtures/receipts/', import.meta.url);
const WIDTH = 1080;
const HEIGHT = 2000;

/** Rows of label and value, drawn like a phone screenshot. */
function draw({ title, amount, rows, dark = false, stacked = false }) {
  const [page, text, faint] = dark ? ['#10151c', '#f4f6f8', '#aab4c0'] : ['#ffffff', '#16202a', '#5b6773'];
  const font = 'font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif"';
  const lines = rows.map(([label, value], index) => {
    const y = 760 + index * (stacked ? 170 : 130);
    return stacked
      ? `<text x="80" y="${y}" font-size="34" fill="${faint}">${label}</text><text x="80" y="${y + 58}" font-size="42" fill="${text}">${value}</text>`
      : `<text x="80" y="${y}" font-size="36" fill="${faint}">${label}</text><text x="1000" y="${y}" font-size="36" text-anchor="end" fill="${text}">${value}</text>`;
  });
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" ${font}>
    <rect width="100%" height="100%" fill="${page}"/>
    <text x="540" y="180" font-size="40" text-anchor="middle" fill="${faint}">SAMPLE - NOT A REAL RECEIPT</text>
    <text x="540" y="360" font-size="56" text-anchor="middle" fill="${text}">${title}</text>
    <text x="540" y="520" font-size="92" font-weight="bold" text-anchor="middle" fill="${text}">${amount}</text>
    ${lines.join('\n')}</svg>`);
}

const FIXTURES = [
  {
    file: 'wallet-light.png',
    svg: { title: 'Payment successful', amount: 'PHP 1,099.00', rows: [['Paid to', 'Sample Payee'], ['Account', '****4321'], ['Reference No.', '0012 3456 78901'], ['Date', 'Dec 24, 2026 2:49 PM']] },
    save: (image) => image.png({ palette: true }),
    text: ['PHP 1,099.00', 'Sample Payee', '4321', '0012 3456 78901', 'Dec 24, 2026 2:49 PM'],
  },
  {
    file: 'bank-dark.webp',
    svg: { title: 'Transfer sent', amount: 'PHP 25,450.75', dark: true, rows: [['Recipient', 'Sample Payee'], ['Transaction ID', 'IB20261224000817'], ['Channel', 'QR Ph'], ['Date and time', '24/12/2026 14:49:07']] },
    save: (image) => image.webp({ quality: 80 }),
    text: ['PHP 25,450.75', 'Sample Payee', 'IB20261224000817', '24/12/2026 14:49:07'],
  },
  {
    file: 'taglish-compressed.jpg',
    svg: { title: 'Matagumpay ang bayad', amount: 'PHP 500.00', stacked: true, rows: [['Ipinadala kay', 'Sample Payee'], ['Numero ng transaksyon', '000 778 120 455'], ['Petsa', '2026-12-24 08:05'], ['Halaga', 'PHP 500.00']] },
    save: (image) => image.resize({ width: 540 }).jpeg({ quality: 45 }),
    text: ['PHP 500.00', 'Sample Payee', '000 778 120 455', '2026-12-24 08:05'],
  },
  {
    file: 'sideways-photo.jpg',
    svg: { title: 'Payment successful', amount: 'PHP 2,150.00', rows: [['Paid to', 'Sample Payee'], ['Ref. No.', '9040 1177 0032'], ['Date', '12/24/2026 09:15 AM']] },
    // Pixels are stored on their side; only the orientation tag says how to turn them.
    save: (image) => image.rotate(-90).withMetadata({ orientation: 6 }).jpeg({ quality: 85 }),
    text: ['PHP 2,150.00', 'Sample Payee', '9040 1177 0032', '12/24/2026 09:15 AM'],
  },
  {
    file: 'unreadable-blur.jpg',
    svg: { title: 'Payment successful', amount: 'PHP 1,099.00', rows: [['Paid to', 'Sample Payee'], ['Reference No.', '0012 3456 78901']] },
    save: (image) => image.resize({ width: 360 }).blur(9).jpeg({ quality: 40 }),
    text: [],
  },
];

await mkdir(DIR, { recursive: true });
for (const { file, svg, save } of FIXTURES) {
  const flat = await sharp(draw(svg)).flatten({ background: '#fff' }).png().toBuffer();
  await save(sharp(flat)).toFile(new URL(file, DIR).pathname);
}
await writeFile(new URL('expected.json', DIR), `${JSON.stringify(Object.fromEntries(FIXTURES.map(({ file, text }) => [file, text])), null, 2)}\n`);
console.log(`Wrote ${FIXTURES.length} receipts`);
