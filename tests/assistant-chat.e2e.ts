import { describe, test as base } from '@e2e-dev/web';
import { expect } from 'e2e';
import { applyClient, applyWork, businessDate, cleanupClient, dateInQuarter, newCode, prepareOperators, publish, quarterAt } from './kontur-fixtures';

const remaining = 37;
const test = base.extend<{ client: { code: string; quarter: string } }>({
  client: async ({}, use) => {
    const { admin } = await prepareOperators();
    const code = newCode();
    const quarter = quarterAt(businessDate());
    try {
      applyClient(admin, { code, quarter, registry: true, date: dateInQuarter(quarter) });
      applyClient(admin, { code, quarter, remaining, date: dateInQuarter(quarter, 2) });
      applyWork(admin, code, quarter, remaining);
      await publish(admin, code, quarter);
      await use({ code, quarter });
    } finally {
      cleanupClient(admin, code);
    }
  },
});

describe('client assistant chat', { timeout: 90_000 }, () => {
  for (const session of ['admin', 'operator_a']) {
    test(`opens the chat from a client card as ${session}`, { session }, async ({ app, browser, screen, client }) => {
      if (session === 'operator_a') await browser.setViewport({ width: 390, height: 844 });
      await app.open(`/client/${client.code}`);
      await screen.getByRole('button', 'Чат с ассистентом').tap();

      const dialog = screen.getByRole('dialog', 'Чат с ассистентом');
      await expect(dialog).toContainText(client.code);
      await expect(dialog.getByLabel('Вопрос ассистенту')).toBeVisible();
    });
  }

  test('shows the document count from the card in a real assistant reply', {
    session: 'operator_a',
    skip: process.env.E2E_ASSISTANT_LIVE !== '1' && 'Set E2E_ASSISTANT_LIVE=1 on a local stack with an assistant provider',
  }, async ({ app, browser, screen, client }) => {
    await app.open(`/client/${client.code}`);
    await screen.getByRole('button', 'Чат с ассистентом').tap();
    const dialog = screen.getByRole('dialog', 'Чат с ассистентом');
    await dialog.getByLabel('Вопрос ассистенту').fill(`Сколько непереданных документов указано в карточке клиента за ${client.quarter}? Укажи число документов.`);
    const [response] = await Promise.all([
      browser.waitForResponse(`**/api/v1/assistant/chat/${client.code}`, { timeout: 60_000 }),
      dialog.getByRole('button', 'Отправить').tap(),
    ]);

    expect(response.status).toBe(200);
    await expect(dialog.getByText(new RegExp(`\\b${remaining}\\b`))).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByRole('button', 'Отправить')).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByRole('alert')).toHaveCount(0);
  });
});
