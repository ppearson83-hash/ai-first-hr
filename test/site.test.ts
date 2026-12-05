// The public pages share one menu and an "on this page" list; every in-page link must land on something.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { demoPage } from '../src/demo-page.ts';
import { architecturePage } from '../src/architecture-page.ts';
import { SITE_PAGES } from '../src/site.ts';

const pages = { '/': demoPage('https://demo.example'), '/architecture': architecturePage('https://demo.example') };
const ids = (html: string) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));

describe('site navigation', () => {
  for (const [path, html] of Object.entries(pages)) {
    it(`${path} has the menu, marks itself current, and has no script`, () => {
      for (const p of SITE_PAGES) assert.ok(html.includes(`<a href="${p.path}"`), `${path} menu misses ${p.path}`);
      assert.equal([...html.matchAll(/aria-current="page"/g)].length, 1);
      assert.ok(html.includes(`<a href="${path}" aria-current="page"`));
      assert.ok(!/<script/i.test(html));
    });

    it(`${path} lists its sections and every in-page link lands`, () => {
      const toc = html.match(/<nav class="toc"[^]*?<\/nav>/)?.[0] ?? '';
      assert.ok([...toc.matchAll(/href="#/g)].length >= 3, 'section list too short');
      const have = ids(html);
      for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(have.has(id), `${path}: #${id} has no target`);
    });
  }

  it('links between pages land on sections that exist', () => {
    for (const html of Object.values(pages)) {
      for (const [, to, id] of html.matchAll(/href="(\/[a-z]*)#([^"]+)"/g)) {
        const target = pages[to as keyof typeof pages];
        assert.ok(target, `no page ${to}`);
        assert.ok(ids(target).has(id), `${to}#${id} has no target`);
      }
    }
  });
});
