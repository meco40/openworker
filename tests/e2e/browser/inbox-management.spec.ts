import { expect, test } from '@playwright/test';

test('Inbox manages named chats and persists renamed titles', async ({ page }) => {
  const title = 'Inbox-' + Date.now();
  const renamed = title + '-neu';
  await page.goto('/');
  await expect(
    page.locator('[data-view="instances"],[data-view="profile"],[data-view="sessions"]'),
  ).toHaveCount(0);
  const inbox = page.locator('[data-view="chat"]');
  await inbox.click();
  const list = page.getByTestId('chat-conversation-list');
  const advanced = list.getByRole('button', { name: 'Erweiterte Suche' });
  await advanced.click();
  await list.getByLabel('Neuer Chat mit Titel').fill(title);
  await list.getByRole('button', { name: 'Erstellen' }).click();
  await list.getByRole('button', { name: 'Umbenennen ' + title }).click();
  await list.getByLabel('Titel ändern').fill(renamed);
  await list.getByRole('button', { name: 'Speichern' }).click();
  await expect(list.getByText(renamed, { exact: true })).toBeVisible();
  await page.reload();
  await inbox.click();
  await expect(list.getByText(renamed, { exact: true })).toBeVisible();
  await advanced.click();
  await list.getByLabel('Konversationen durchsuchen').fill(renamed);
  await list.getByLabel('Aktiv seit (Min.)').fill('10');
  await list.getByLabel('Trefferlimit').fill('1');
  const response = page.waitForResponse(
    (r) =>
      r.url().includes('/api/channels/inbox/search?') &&
      new URL(r.url()).searchParams.get('limit') === '1' &&
      r.ok(),
  );
  await list.getByRole('button', { name: 'Aktualisieren' }).click();
  const data = await (await response).json();
  expect(data.conversations).toMatchObject([{ title: renamed, readOnly: false }]);
  await expect(list.getByTestId('chat-conversation-select')).toHaveCount(1);
  await list.getByRole('button', { name: 'Delete conversation ' + renamed }).click();
  await page.getByRole('button', { name: 'Löschen', exact: true }).click();
  await expect(list.getByText(renamed, { exact: true })).toHaveCount(0);
});

test('mobile inbox keeps filters and Nodes accessible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const menu = page.getByTestId('mobile-navigation-trigger');
  await menu.click();
  const drawer = page.getByTestId('mobile-navigation-drawer');
  await expect(drawer.locator('button[data-view]')).toHaveCount(17);
  await drawer.locator('[data-view="chat"]').click();
  await page.getByRole('button', { name: 'Erweiterte Suche' }).click();
  const filtered = page.waitForResponse(
    (r) =>
      r.url().includes('/api/channels/inbox/search?') &&
      r.url().includes('includeUnknown=false') &&
      r.ok(),
  );
  await page.getByLabel('Auch ohne Persona').uncheck();
  expect((await (await filtered).json()).query.includeUnknown).toBe(false);
  await expect(page.getByLabel('Neuer Chat mit Titel')).toBeInViewport();
  await menu.click();
  await drawer.locator('[data-view="nodes"]').click();
  await expect(page.getByRole('heading', { name: 'Nodes', exact: true })).toBeVisible();
});
