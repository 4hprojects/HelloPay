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
    file: 'one-line-reference.png',
    svg: { title: 'Sent via sample wallet', amount: '₱1,099.00', rows: [['SAMPLE PAYEE', '+63 900 *** 4321'], ['Amount', '1,099.00'], ['Total Amount Sent', '₱1,099.00'], ['Ref No. 9012 345 678902', 'Dec 24, 2026 2:51 PM']] },
    save: (image) => image.png({ palette: true }),
    text: ['1,099.00', 'SAMPLE PAYEE', '9012 345 678902', 'Dec 24, 2026 2:51 PM'],
  },
  {
    file: 'fee-and-balance.png',
    svg: { title: 'Transfer successful', amount: 'PHP 1,114.00', rows: [['From', 'Test Sender ****1111'], ['To', 'Sample Payee ****4321'], ['Amount', 'PHP 1,099.00'], ['Transfer fee', 'PHP 15.00'], ['Total', 'PHP 1,114.00'], ['Available balance', 'PHP 8,020.10'], ['Reference number', 'QX7730041285'], ['Date', '24 Dec 2026, 14:55']] },
    save: (image) => image.png({ palette: true }),
    text: ['PHP 1,099.00', 'PHP 15.00', '4321', 'QX7730041285', '24 Dec 2026, 14:55'],
  },
  {
    file: 'failed.png',
    svg: { title: 'Transaction failed', amount: 'PHP 1,099.00', rows: [['Paid to', 'Sample Payee'], ['Account', '****4321'], ['Reference No.', '0012 3456 78977'], ['Date', 'Dec 24, 2026 3:02 PM']] },
    save: (image) => image.png({ palette: true }),
    text: ['Transaction failed', '0012 3456 78977'],
  },
  {
    file: 'ambiguous-date.png',
    svg: { title: 'Payment processing', amount: '1,099.00', rows: [['Paid to', 'Someone Else'], ['Account', '****9999'], ['Reference No.', '0012 3456 78988'], ['Date', '03/04/2027 10:20']] },
    save: (image) => image.png({ palette: true }),
    text: ['Payment processing', '1,099.00', 'Someone Else', '9999', '0012 3456 78988', '03/04/2027 10:20'],
  },
  {
    // The first layout again with other values: an honest second payment that looks almost the same.
    file: 'wallet-light-second.png',
    svg: { title: 'Payment successful', amount: 'PHP 1,099.00', rows: [['Paid to', 'Sample Payee'], ['Account', '****4321'], ['Reference No.', '0012 9917 40026'], ['Date', 'Dec 24, 2026 4:15 PM']] },
    save: (image) => image.png({ palette: true }),
    text: ['PHP 1,099.00', 'Sample Payee', '4321', '0012 9917 40026', 'Dec 24, 2026 4:15 PM'],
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
