import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const css = await readFile(new URL('../../src/public/css/hellopay.css', import.meta.url), 'utf8');
const raw = Object.fromEntries([...css.matchAll(/--hp-([\w-]+):\s*(#[0-9A-F]{6}|var\(--hp-[\w-]+\));/gi)].map((match) => [match[1], match[2]]));
const color = (name) => (raw[name].startsWith('var') ? color(raw[name].slice(9, -1)) : raw[name]);

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((index) => {
    const value = parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [light, dark] = [luminance(color(a)), luminance(color(b))].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

test('signature green is exact', () => assert.equal(color('brand').toUpperCase(), '#173F35'));

test('text pairs reach 4.5:1', () => {
  const pairs = [['on-action', 'action'], ['on-action', 'action-hover'], ['green-200', 'deep'], ['green-100', 'deep'], ['surface', 'green-800'], ['brand', 'green-50'], ['muted-text', 'green-50']];
  for (const text of ['text', 'muted-text', 'green-700', 'success', 'pending', 'review', 'error', 'expired', 'unavailable']) {
    pairs.push([text, 'bg'], [text, 'surface'], [text, 'muted-surface']);
  }
  for (const [text, surface] of pairs) {
    assert.ok(contrast(text, surface) >= 4.5, `${text} on ${surface}: ${contrast(text, surface).toFixed(2)}`);
  }
});

test('focus rings and control borders reach 3:1', () => {
  for (const [line, surface] of [['focus', 'bg'], ['focus', 'surface'], ['focus', 'muted-surface'], ['focus-on-dark', 'deep'], ['control-border', 'bg'], ['control-border', 'surface']]) {
    assert.ok(contrast(line, surface) >= 3, `${line} on ${surface}: ${contrast(line, surface).toFixed(2)}`);
  }
});

test('gold is never a text color, and there are no gradients', () => {
  assert.doesNotMatch(css, /[^-]color:\s*var\(--hp-gold\)/);
  assert.doesNotMatch(css, /gradient/);
});
