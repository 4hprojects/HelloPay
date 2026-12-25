// R13: everything that is downloaded to build or run HelloPay is pinned, and the image holds every script it needs.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('container images and CI actions are pinned to exact content', async () => {
  const workflows = (await readdir('.github/workflows')).map((name) => `.github/workflows/${name}`);
  for (const file of ['Dockerfile', 'compose.dev.yml', 'compose.staging.yml']) {
    const images = [...(await readFile(file, 'utf8')).matchAll(/^(?:FROM|\s*image:)\s+(\S+)/gm)].map((match) => match[1]).filter((image) => !image.startsWith('hellopay:'));
    assert.ok(images.length > 0, file);
    for (const image of images) {
      assert.match(image, /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/, `${file}: ${image}`);
    }
  }
  for (const file of workflows) {
    for (const [, action] of (await readFile(file, 'utf8')).matchAll(/uses:\s*(\S+)/g)) {
      assert.match(action, /^[\w./-]+@[0-9a-f]{40}$/, `${file}: ${action}`);
    }
  }
});

test('the image contains every script that staging.sh runs in it', async () => {
  const dockerfile = await readFile('Dockerfile', 'utf8');
  const scripts = [...(await readFile('scripts/staging.sh', 'utf8')).matchAll(/node (scripts\/[\w-]+\.js)/g)].map((match) => match[1]);
  const ignored = (await readFile('.dockerignore', 'utf8')).split('\n');
  assert.ok(scripts.length > 4);
  for (const script of new Set(scripts)) {
    assert.ok(dockerfile.includes(` ${script} `), `${script} is not copied into the image`);
    assert.ok(ignored.includes(`!${script}`), `${script} is left out by .dockerignore`);
  }
});
