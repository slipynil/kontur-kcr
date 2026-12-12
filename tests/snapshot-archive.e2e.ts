import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { readFileSync } from 'node:fs';
import {
  api, businessDate, cleanupClient, newCode, prepareOperators, quarterAt, requireStatus, workbook,
} from './kontur-fixtures';

// Use an isolated test stack with a private archive and one worker: rollback is global.
// E2E_SNAPSHOT_ARCHIVE=1 npm run test:e2e -- --workers 1 tests/snapshot-archive.e2e.ts
test('only admins can recover the exact snapshot after a reload and rollback',
  { session: 'admin', timeout: 100_000 }, async ({ app, browser, screen }) => {
    if (process.env.E2E_SNAPSHOT_ARCHIVE !== '1') test.skip('Requires a dedicated test archive');

    const { admin, first: operator } = await prepareOperators();
    const code = newCode();
    const date = businessDate();
    const quarter = quarterAt(date);
    const filename = `Срез ${code}.xlsx`;
    const registryName = `Реестр ${code}.xlsx`;
    const registry = workbook(registryName, {
      'Реестр': [
        ['Код КЦР', 'Название', 'СЦ', 'КПП', 'ИНН', 'ФИО менеджера', 'ФИО менеджера КП', 'статус клиента'],
        [code, 'Синтетический клиент', 'Тестовый СЦ', null, null, null, null, 'VIP'],
      ],
    });
    const snapshot = workbook(filename, {
      [quarter]: [['Код КЦР', 'Всего', 'Непередано'], [code, 100, 7]],
    });
    try {
      const form = new FormData();
      form.set('import_type', 'REGISTRY');
      form.set('file', new Blob([new Uint8Array(registry.bytes)]), registryName);
      const registryBatch = requireStatus(await api('/imports', {
        actor: admin, method: 'POST', body: form,
      }), 202, 'Upload synthetic registry');
      await expect.poll(async () => (await api(`/imports/${registryBatch.id}`, { actor: admin })).body?.status,
        { timeout: 30_000 }).toBe('COMPLETED');

      await app.open('/upload');
      await screen.getByLabel('Файл реестра .xlsx').setInputFiles(snapshot.path);
      await screen.getByLabel('Тип импорта').selectOption({ label: 'Срез' });
      await screen.getByLabel('Квартал', { exact: true }).fill(quarter);
      await screen.getByLabel('Дата среза').fill(date);
      await screen.getByRole('button', 'Загрузить').tap();
      await expect(screen.getByText('Завершён', { exact: true })).toBeVisible({ timeout: 30_000 });
      const id = await screen.getByLabel('ID пакета', { exact: true }).inputValue();

      for (const path of ['/imports/snapshots', `/imports/${id}/original.xlsx`]) {
        expect((await api(path)).status).toBe(401);
        expect((await api(path, { actor: operator })).status).toBe(403);
      }
      expect((await api(`/imports/${registryBatch.id}/original.xlsx`, { actor: admin })).status).toBe(404);

      await app.open('/import-report');
      await browser.evaluate(userId => {
        localStorage.removeItem(`kontur-import-history:${userId}`);
        return null;
      }, admin.user.id);
      await browser.reload();
      const archive = screen.getByRole('region', 'Архив срезов');
      const row = archive.getByRole('row').filter({ hasText: filename });
      await expect(row).toContainText('Импорт завершён');
      await expect(archive.getByRole('link', registryName)).toHaveCount(0);

      const checkDownload = async () => {
        const download = await browser.waitForDownload(() => row.getByRole('button', `Скачать XLSX: ${filename}`).tap());
        expect(download.suggestedFilename).toBe(filename);
        expect(readFileSync(download.absolutePath).equals(snapshot.bytes)).toBe(true);
      };
      await checkDownload();

      await row.getByRole('link', filename).tap();
      await expect(browser).toHaveURL(`/import-report?batch=${id}`);
      await screen.getByRole('button', 'Откатить пакет').tap();
      await screen.getByRole('dialog', 'Откатить пакет?').getByRole('button', 'Откатить пакет').tap();
      await expect(row).toContainText('Импорт отменён', { timeout: 20_000 });
      await app.open('/import-report');
      await expect(row).toContainText('Импорт отменён');
      await checkDownload();
    } finally {
      snapshot.remove();
      registry.remove();
      cleanupClient(admin, code);
    }
  });
