import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Workspace from '../components/workspace';
import { saveSession } from '../lib/api';
import type { SnapshotImport, User } from '../lib/contracts';

let search = '';
jest.mock('next/navigation', () => ({
  usePathname: () => '/import-report',
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(search),
}));

const item: SnapshotImport = {
  id: '3f2504e0-4f89-41d4-9a0c-0305e82c3301', filename: 'Срез 4.xlsx',
  selected_quarter: '2026_Q4', snapshot_date: '2026-10-12', status: 'COMPLETED', created_at: '2026-11-18T07:25:00Z',
};
const page = { items: [item], page: 1, total: 1, page_size: 20 };
const list = '/api/v1/imports/snapshots?page=1&page_size=20';
const original = `/api/v1/imports/${item.id}/original.xlsx`;
const bytes = new Uint8Array([0x50, 0x4b, 3, 4, 0, 0xff]);
const workbook = () => new Response(bytes, { headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } });
const download = () => screen.findByRole('button', { name: `Скачать XLSX: ${item.filename}` });

function openReport(role: User['role'] = 'ADMIN') {
  const user = { id: 'test', role, login: 'test', is_active: true, created_at: '2026-01-01' };
  saveSession({ user, token: 'test-admin', expires_in: 3600, token_type: 'Bearer' });
  return render(<Workspace />);
}

beforeEach(() => {
  localStorage.clear();
  search = '';
  global.fetch = jest.fn();
  URL.createObjectURL = jest.fn(() => 'blob:local');
  URL.revokeObjectURL = jest.fn();
});
afterEach(() => jest.restoreAllMocks());

it('never loads the archive for an operator visiting the report URL', async () => {
  openReport('OPERATOR');
  expect(await screen.findByText('Доступ ограничен')).toBeVisible();
  expect(screen.queryByText('Архив срезов')).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
});

it('loads server pages in order independently of browser history and links to the correct report', async () => {
  const local = { id: 'old', filename: 'Реестр.xlsx', import_type: 'REGISTRY' };
  localStorage.setItem('kontur-import-history:test', JSON.stringify([local]));
  const first = Array.from({ length: 20 }, (_, i) => ({
    ...item, id: `3f2504e0-4f89-41d4-9a0c-0305e82c33${99 - i}`, filename: `Срез №${i + 1}.xlsx`,
  }));
  (fetch as jest.Mock)
    .mockResolvedValueOnce(Response.json({ ...page, total: 21, items: first }))
    .mockResolvedValueOnce(Response.json({ ...page, page: 2, total: 21 }));
  const view = openReport();
  const archive = within(await screen.findByRole('region', { name: 'Архив срезов' }));
  expect(await archive.findByText(first[0].filename)).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(list, expect.objectContaining({ cache: 'no-store' }));
  expect((fetch as jest.Mock).mock.calls[0][1].headers.get('Authorization')).toBe('Bearer test-admin');
  expect(archive.queryByText(local.filename)).not.toBeInTheDocument();
  fireEvent.click(archive.getByRole('button', { name: 'Далее' }));
  expect(await archive.findByRole('link', { name: item.filename })).toHaveAttribute('href', `/import-report?batch=${item.id}`);
  expect(fetch).toHaveBeenLastCalledWith('/api/v1/imports/snapshots?page=2&page_size=20', expect.anything());
  expect(archive.getByText(/IV квартал 2026.*12 окт/)).toBeVisible();
  expect(archive.getByText(/18 ноя.*10:25/)).toBeVisible();
  expect(archive.getByRole('button', { name: 'Далее' })).toBeDisabled();
  expect(screen.getByText(local.filename)).toBeVisible();
  expect(localStorage.getItem('kontur-import-history:test')).toBe(JSON.stringify([local]));

  // Opening the last item keeps its page and reflects the newer status from the report.
  search = `batch=${item.id}`;
  (fetch as jest.Mock).mockImplementation(async (url: string) => Response.json(url === `/api/v1/imports/${item.id}`
    ? { ...item, import_type: 'SNAPSHOT', total_rows: 1, success_count: 1, error_count: 0, status: 'ROLLED_BACK' }
    : { ...page, page: 2, total: 21 }));
  view.rerender(<Workspace />);
  expect(await screen.findByText('Импорт отменён')).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect((fetch as jest.Mock).mock.calls.slice(2).map(([url]) => url)).toContain('/api/v1/imports/snapshots?page=2&page_size=20');
});

it('can retry archive errors without interrupting the open report, then shows an empty archive', async () => {
  search = `batch=${item.id}`;
  let retry = false;
  (fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url !== list) return Response.json({ ...item, import_type: 'SNAPSHOT', total_rows: 1, success_count: 1, error_count: 0 });
    return retry ? Response.json({ ...page, total: 0, items: [] }) : Response.json({ message: 'Архив недоступен' }, { status: 503 });
  });
  openReport();
  expect(await screen.findByRole('alert')).toHaveTextContent('Архив недоступен');
  expect(await screen.findByRole('heading', { name: item.filename })).toBeVisible();
  retry = true;
  fireEvent.click(screen.getByRole('button', { name: 'Обновить архив' }));
  expect(await screen.findByText('Загруженных срезов пока нет')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Откатить пакет' })).toBeEnabled();
});

it('downloads the original bytes with Bearer auth, prevents duplicate clicks and releases the blob URL', async () => {
  const save = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  let finish!: (response: Response) => void;
  (fetch as jest.Mock).mockResolvedValueOnce(Response.json(page)).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  openReport();
  const button = await download();
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenLastCalledWith(original, expect.objectContaining({ cache: 'no-store', redirect: 'error' }));
  expect((fetch as jest.Mock).mock.calls[1][1].headers.get('Authorization')).toBe('Bearer test-admin');
  await act(async () => finish(workbook()));
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local'));
  const blob: Blob = (URL.createObjectURL as jest.Mock).mock.calls[0][0];
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.instances[0]).toMatchObject({ href: 'blob:local', download: item.filename, isConnected: false });
  expect(button).toBeEnabled();
});

it.each([
  [404, 'Файла нет в архиве'],
  [503, 'Архив временно недоступен'],
  [403, 'Нет доступа'],
  [200, 'Не удалось скачать файл'],
])('does not save a missing original or an error response (HTTP %i)', async (status, message) => {
  const entry = { ...item, status: 'ROLLED_BACK' };
  (fetch as jest.Mock).mockResolvedValueOnce(Response.json({ ...page, items: [entry] }))
    .mockResolvedValueOnce(Response.json({ message: 'Internal details' }, { status }));
  openReport();
  fireEvent.click(await download());
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(screen.getByText('Импорт отменён')).toBeVisible();
  expect(screen.getByRole('link', { name: entry.filename })).toBeVisible();
  expect(await download()).toBeEnabled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('cancels a pending download when the admin signs out', async () => {
  (fetch as jest.Mock).mockResolvedValueOnce(Response.json(page)).mockReturnValueOnce(new Promise(() => {}));
  openReport();
  fireEvent.click(await download());
  const signal: AbortSignal = (fetch as jest.Mock).mock.calls[1][1].signal;
  fireEvent.click(screen.getAllByRole('button', { name: 'Выйти' })[0]);
  expect(signal.aborted).toBe(true);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('keeps the report history usable during loading and does not start a download after a 401', async () => {
  let load!: (response: Response) => void;
  (fetch as jest.Mock).mockReturnValueOnce(new Promise(resolve => { load = resolve; }))
    .mockResolvedValueOnce(Response.json({ message: 'Сессия истекла' }, { status: 401 }));
  openReport();
  expect(await screen.findByText('Загрузка архива…')).toHaveAttribute('role', 'status');
  expect(screen.getByText('История отчётов')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Открыть отчёт' })).toBeEnabled();
  await act(async () => load(Response.json(page)));
  fireEvent.click(await download());
  expect(await screen.findByLabelText('Логин')).toBeVisible();
  expect(screen.queryByText('Архив срезов')).not.toBeInTheDocument();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('does not interpret the snapshots route as a report when the URL contains a malformed batch ID', async () => {
  search = 'batch=snapshots';
  (fetch as jest.Mock).mockImplementation(async () => Response.json(page));
  openReport();
  expect(await screen.findByRole('alert')).toHaveTextContent('ID пакета должен быть UUID');
  expect(await download()).toBeEnabled();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(list, expect.anything());
});
