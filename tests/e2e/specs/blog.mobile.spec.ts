// blog.mobile.spec.ts — the blog pager on a phone. Runs on the `mobile` project.
//
// The pager shows at most seven pages and two arrows (scripts/lib/page-window.ts),
// and base.css narrows them below 480px so that row fits a phone. A pager that
// wraps onto a second line still works, which is why it is asserted here: nothing
// else would notice.

import { test, expect } from '../support/fixtures';

test('the pager stays on one row, on the widest page it can have', async ({ page }) => {
  await page.goto('/blog/');

  const numbered = page.locator('nav.pagination a').filter({ hasText: /^\d+$/ });
  const total = Number(await numbered.last().textContent());
  // a middle page shows the most slots: first, gap, three, gap, last
  const middle = Math.ceil(total / 2);

  await page.goto(middle === 1 ? '/blog/' : `/blog/page/${middle}/`);

  const tops = await page
    .locator('nav.pagination > *')
    .evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top)));

  expect(new Set(tops).size, `pager rows on page ${middle}`).toBe(1);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );

  expect(overflow).toBeLessThanOrEqual(0);
});

// A table squeezed onto a phone must not split an identifier: `handled` read as
// "handle" / "d". prose.css lets prose break anywhere and turns that off for code
// in a table cell — Markdown puts that code directly in the <td>, which is the
// case this checks.
test('inline code in a table cell is never split mid-word', async ({ page }) => {
  await page.goto('/blog/slow-service-calls-where-time-goes-nodejs/');

  const codes = page.locator('.prose td > code, .prose th > code');

  expect(await codes.count()).toBeGreaterThan(0);

  const split = await codes.evaluateAll(items =>
    items
      .filter(code => !/\s/.test(code.textContent ?? '') && code.getClientRects().length > 1)
      .map(code => code.textContent),
  );

  expect(split).toEqual([]);
});

// `{.figures}` marks a table of measurements: on a phone its values stay on one
// line each — "51–52 / 53–54" may otherwise break after the en dash — and only the
// label column wraps; the table scrolls inside its own box instead.
test('a figures table keeps every value on one line', async ({ page }) => {
  await page.goto('/blog/slow-service-calls-where-time-goes-nodejs/');

  const cells = page.locator('.prose table.figures td:not(:first-child)');

  expect(await cells.count()).toBeGreaterThan(0);

  const wrapped = await cells.evaluateAll(items =>
    items
      .filter(cell => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const lines = new Set([...range.getClientRects()].map(rect => Math.round(rect.top)));
        return lines.size > 1;
      })
      .map(cell => cell.textContent),
  );

  expect(wrapped).toEqual([]);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );

  expect(overflow).toBeLessThanOrEqual(0);
});
