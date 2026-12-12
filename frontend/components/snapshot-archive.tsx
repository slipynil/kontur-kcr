import { ChevronRight, Download, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { api, queryString } from '@/lib/api';
import type { ImportBatch, SnapshotImport, SnapshotImportPage } from '@/lib/contracts';
import { businessTime, displayDate, Feedback, Pager, quarterName, useAction, useResource } from './api-ui';
import { Badge, EmptyState } from './presentation';

const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const statuses = {
  PROCESSING: ['В обработке', 'caution'],
  COMPLETED: ['Импорт завершён', 'good'],
  ROLLED_BACK: ['Импорт отменён', 'neutral'],
  FAILED: ['Ошибка импорта', 'bad'],
} as const;

async function downloadOriginal({ id, filename }: SnapshotImport, signal: AbortSignal) {
  // A direct link would omit the Bearer token. Never expose a storage URL to the browser.
  const response = await api(`/imports/${encodeURIComponent(id)}/original.xlsx`, { signal, redirect: 'error' }).catch(() => null);
  if (response?.status === 404) throw new Error('Файла нет в архиве. Отчёт по-прежнему доступен.');
  if (response?.status === 403) throw new Error('Нет доступа к исходному файлу.');
  if (response?.status === 503) throw new Error('Архив временно недоступен. Попробуйте позже.');
  if (response?.status !== 200 || response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== xlsx) {
    throw new Error('Не удалось скачать файл. Повторите попытку.');
  }
  const file = await response.blob().catch(() => null);
  if (signal.aborted) return;
  if (!file?.size) throw new Error('Не удалось получить файл целиком. Повторите попытку.');

  const link = document.createElement('a');
  const stem = filename.replace(/\.xlsx$/i, '').replace(/[^\p{L}\p{N}_. ()-]/gu, '_').slice(0, 120).replace(/^[ .]+|[ .]+$/g, '');
  link.download = `${stem || `snapshot-${id}`}.xlsx`;
  const url = URL.createObjectURL(file);
  try {
    link.href = url;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

function DownloadOriginal({ item }: { item: SnapshotImport }) {
  const action = useAction();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  return <>
    <button className="button secondary" type="button" disabled={action.busy} aria-label={`Скачать XLSX: ${item.filename}`}
      onClick={() => void action.run(async () => {
        pending.current = new AbortController();
        await downloadOriginal(item, pending.current.signal);
      })}>
      <Download aria-hidden="true" />{action.busy ? 'Скачивание…' : 'Скачать XLSX'}
    </button>
    <Feedback error={action.error} />
  </>;
}

export function SnapshotArchive({ batch, page, onPageChange }: {
  batch?: ImportBatch; page: number; onPageChange: (page: number) => void;
}) {
  const [revision, setRevision] = useState(0);
  const result = useResource<SnapshotImportPage>('/imports/snapshots' + queryString({ page, page_size: 20 }), revision);
  const { data } = result;

  return <section aria-label="Архив срезов">
    <div className="section-header">
      <div><h2>Архив срезов</h2><p>Загрузки всех администраторов. Нажмите на имя файла, чтобы открыть отчёт.</p></div>
      <button type="button" className="button text-link" disabled={result.loading} onClick={() => setRevision(value => value + 1)}>
        <RefreshCw aria-hidden="true" />Обновить архив
      </button>
    </div>
    <Feedback loading={result.loading} loadingText="Загрузка архива…" error={result.error} />
    {data && (data.items.length ? <>
      <div className="table-wrap snapshot-archive" role="region" aria-label="Загруженные срезы" tabIndex={0}>
        <table>
          <thead><tr>
            <th scope="col">Файл и дата среза</th><th scope="col">Загружен (МСК)</th>
            <th scope="col">Статус</th><th scope="col">Исходный файл</th>
          </tr></thead>
          <tbody>{data.items.map(item => {
            // Polling and manual refresh can finish in either order. Never undo a terminal status.
            const current = batch?.id === item.id && (item.status === 'PROCESSING' || batch.status === 'ROLLED_BACK');
            const [label, tone] = statuses[current ? batch.status : item.status];
            return <tr key={item.id}>
              <td><Link className="text-link report-link" href={`/import-report?batch=${encodeURIComponent(item.id)}`}>
                {item.filename}<ChevronRight size={14} aria-hidden="true" />
              </Link>
                <small>{quarterName(item.selected_quarter)} · Срез на {displayDate(item.snapshot_date)}</small>
              </td>
              <td><time dateTime={item.created_at}>{businessTime(item.created_at)}</time></td>
              <td><Badge tone={tone}>{label}</Badge></td>
              <td><DownloadOriginal item={item} /></td>
            </tr>;
          })}</tbody>
        </table>
      </div>
      {data.total > data.page_size && <Pager page={data.page} total={data.total} pageSize={data.page_size} onChange={onPageChange} />}
    </> : <EmptyState title="Загруженных срезов пока нет" />)}
  </section>;
}
