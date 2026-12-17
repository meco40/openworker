import { expect, test } from '@playwright/test';

test.describe('Responsive Design', () => {
  test('mobile viewport renders correctly', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/');
    await expect(page.locator('body')).toBeVisible({ timeout: 10000 });
  });

  test('tablet viewport renders correctly', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto('/');
    await expect(page.locator('body')).toBeVisible({ timeout: 10000 });
  });

  test('desktop viewport renders correctly', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/');
    await expect(page.locator('body')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(10, 10, 10)');
    await expect(page.getByTestId('app-sidebar')).toBeVisible();
    const skip = page.getByTestId('skip-link');
    await expect(skip).not.toBeInViewport();
    await skip.focus();
    await expect(skip).toBeInViewport();
    await skip.press('Enter');
    await expect(page.getByRole('main')).toBeFocused();
  });

  test('mobile navigation uses a labelled drawer without reserving content width', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/');
    await expect(page.getByTestId('app-sidebar')).toBeHidden();
    const trigger = page.getByTestId('mobile-navigation-trigger');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('mobile-navigation-drawer')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Multi-Channel Inbox' })).toBeVisible();

    await page.getByRole('button', { name: 'Close navigation' }).click();
    await expect(page.getByTestId('mobile-navigation-drawer')).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  for (const width of [320, 390, 768, 1030]) {
    test(`keeps page controls within the content width at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/');
      const main = page.getByRole('main');
      const menu = page.getByTestId('mobile-navigation-trigger');
      const views = [
        ['AI Model Hub', main.getByRole('button', { name: 'Probe All' })],
        ['Messenger Coupling', main.getByRole('button', { name: 'Slack', exact: true })],
        ['Debugger', main.getByRole('button', { name: 'Refresh conversations' })],
        ['Skill Registry', main.getByRole('button', { name: /Install Skill/i })],
        ['Memory', main.getByPlaceholder('Suche nach Inhalt oder Typ...')],
        ['System Logs', main.getByRole('button', { name: /Auto-scroll/i })],
        ['Security Panel', main.getByRole('button', { name: 'Whitelist' })],
      ] as const;
      for (const [view, control] of views) {
        if (width < 768) await menu.click();
        await page.getByRole('button', { name: view, exact: true }).click();
        await expect(control).toBeVisible();
        const bounds = await control.boundingBox();
        expect(bounds, view).not.toBeNull();
        expect(bounds!.x + bounds!.width, view).toBeLessThanOrEqual(width);
        await expect(main).not.toContainText('Unexpected token');
      }
    });
  }
});
