import type { ClientListItem } from '@/lib/contracts';

export function RegistryInsight({ rows, loading, failed }: {
  rows: Pick<ClientListItem, 'quarter_summary'>[]; loading: boolean; failed: boolean;
}) {
  let total = 0, sent = 0, known = 0;
  for (const { quarter_summary: q } of rows) {
    if (!q || !Number.isFinite(q.total_documents) || !Number.isFinite(q.unsubmitted_documents) ||
        q.total_documents < 0 || q.unsubmitted_documents < 0 || q.unsubmitted_documents > q.total_documents) continue;
    known += 1;
    total += q.total_documents;
    sent += q.total_documents - q.unsubmitted_documents;
  }
  const available = !loading && !failed && total > 0;
  const percent = available ? Math.round(100 * sent / total) : null;
  const caption = loading ? 'Загружаем срезы…' : failed ? 'Сводка недоступна' : !rows.length ? 'Пока нет строк' :
    !known ? 'Срезы не указаны' : !total ? 'В известных срезах нет документов' : `${sent.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')} документов`;
  return <aside className="registry-insight" aria-label="Передано документов по известным срезам текущей страницы">
    <div className="insight-top"><span>Передано оригиналов</span><strong>{percent === null ? '—' : `${percent}%`}</strong></div>
    <div className="insight-track" aria-hidden="true"><i style={{ width: `${percent ?? 0}%` }} /></div>
    <p>{caption}<span> · на этой странице</span></p>
  </aside>;
}
