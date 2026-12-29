import { expect, test, type Page } from '@playwright/test';
import { focusEditor, readyPages } from './step7-test-helpers';

const drawnPages = (page: Page) => page.getByTestId('paged-editor').locator('svg[data-layout-page]')
  .evaluateAll((surfaces) => surfaces.filter((surface) => surface.querySelector('use'))
    .map((surface) => Number(surface.getAttribute('data-layout-page'))));

async function open(page: Page, paragraphs: number) {
  await page.goto('/');
  await readyPages(page);
  await focusEditor(page);
  await page.getByRole('textbox', { name: 'Document content', exact: true }).evaluate((element, count) => {
    const data = new DataTransfer();
    data.setData('text/plain', Array.from({ length: count }, (_, index) =>
      `${index + 1}. ${'A paragraph of ordinary words that wraps onto more lines. '.repeat(5)}`).join('\n'));
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, paragraphs);
  await expect(page.locator('.page-status')).toContainText(/of (?:[1-9]\d)$/, { timeout: 20_000 });
  return readyPages(page);
}

test('a long document draws only nearby pages and still edits, scrolls and selects', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const root = await open(page, 160);
  const count = await root.locator('svg[data-layout-page]').count();
  expect(count).toBeGreaterThan(12);

  // The paste leaves the cursor at the end, so the last page is the drawn one.
  await expect.poll(async () => (await drawnPages(page)).includes(count)).toBe(true);
  await expect.poll(async () => (await drawnPages(page)).length).toBeLessThan(9);
  await page.keyboard.type('Zebra');
  await expect(root.locator('p').last()).toContainText('Zebra');
  await expect(root.locator('[data-editor-caret]')).toBeVisible();

  // Every page keeps its size, so the height never depends on what is drawn.
  const height = () => page.locator('.workspace').evaluate((element) => element.scrollHeight);
  const before = await height();
  await page.locator('.workspace').evaluate((element) => { element.scrollTop = 0; });
  await expect.poll(async () => (await drawnPages(page)).includes(1)).toBe(true);
  await expect.poll(async () => (await drawnPages(page)).includes(count)).toBe(false);
  expect(await height()).toBe(before);
  await expect(page.locator('.page-status')).toContainText('Page 1 of');

  // Clicking a page drawn after scrolling places the cursor in its text.
  const box = await root.locator('g[data-layout-line="1"]').first().boundingBox();
  await page.mouse.click(box!.x + 40, box!.y + box!.height / 2);
  await page.keyboard.type('Quartz');
  await expect(root.locator('p').first()).toContainText('Quartz');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(root.locator('p').first()).not.toContainText('Quartz');
  expect(errors).toEqual([]);
});

test('text color applies to the selection, undoes in one step and survives a reload', async ({ page }) => {
  await page.goto('/');
  const root = await readyPages(page);
  await focusEditor(page);
  await page.keyboard.type('Color me');
  await page.keyboard.press('ControlOrMeta+a');
  const button = page.locator('.formatting-bar').getByRole('button', { name: 'Text color', exact: true });
  const glyph = root.locator('svg[data-layout-page] use').first();
  const automatic = await glyph.getAttribute('fill');

  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Text color', exact: true });
  await dialog.getByRole('button', { name: 'Dark red', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(glyph).toHaveAttribute('fill', '#c00000');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(glyph).toHaveAttribute('fill', automatic!);

  await button.click();
  await dialog.getByLabel('More colors').fill('#123456');
  await expect(glyph).toHaveAttribute('fill', '#123456');
  await button.click();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.save-state')).toHaveText('Saved on this device');
  await page.reload();
  await readyPages(page);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Untitled/ }).first().click();
  await expect(root.locator('svg[data-layout-page] use').first()).toHaveAttribute('fill', '#123456');

  await focusEditor(page);
  await page.keyboard.press('ControlOrMeta+a');
  await button.click();
  await dialog.getByRole('button', { name: 'Automatic', exact: true }).click();
  await expect(glyph).toHaveAttribute('fill', automatic!);
});
