import { readFile } from 'node:fs/promises';

const DIR = new URL('../fixtures/receipts/', import.meta.url);
export const receiptFile = (name) => readFile(new URL(name, DIR));
/** Text that a person can read on each fictional receipt. */
export const EXPECTED_TEXT = JSON.parse(await receiptFile('expected.json'));
