'use client';

import { useState } from 'react';

const views = [
  { tab: 'Реестр', label: 'Карточка клиента', meta: 'ДЕМО-014', note: 'По коду КЦР можно найти организацию и увидеть, какие оригиналы ещё не переданы.' },
  { tab: 'Срезы', label: 'Динамика документов', meta: 'III → IV КВ.', note: 'Сравнение кварталов показывает, сокращается ли остаток непереданных документов.' },
  { tab: 'История', label: 'Хроника работы', meta: '3 СОБЫТИЯ', note: 'Звонки, комментарии и смена ответственного собираются в одной хронологии.' },
] as const;

const sheet = 'M0 5 Q0 0 5 0 H201 L230 23 V133 Q230 138 225 138 H5 Q0 138 0 133Z';
const lines = [55, 74, 93, 112];

function FolioDrawing({ view }: { view: number }) {
  return <svg className="folio-drawing" viewBox="0 0 500 238" fill="none" aria-hidden="true" focusable="false">
    <g stroke="currentColor" opacity=".27" strokeWidth=".8" strokeDasharray="3 5">
      <path d="M22 182 302 64 476 129M50 136l142 62M64 214l355-149" />
      <path d="M97 86v105m184-151v133m117-100v81" />
    </g>
    <g stroke="#c3cbea" opacity=".73" strokeWidth=".9">
      <path d="M18 146h10m-5-5v10m424 27h10m-5-5v10M81 46h8m-4-4v8" />
    </g>
    <g transform="matrix(.98 -.4 .84 .37 75 162)">
      <path d={sheet} fill="#303c62" stroke="#9ba9d0" strokeWidth="1.6" />
      <path d="M0 132v7l229 1v-8" fill="#252e51" stroke="#8292bd" />
      {lines.map(n => <path key={n} d={`M18 ${n}h186`} stroke="#687aa7" strokeWidth="2" />)}
    </g>
    <g transform="matrix(.98 -.4 .84 .37 75 143)">
      <path d={sheet} fill="#9ea7f7" stroke="#d3d7ff" strokeWidth="1.7" />
      <path d="M4 139h221l5-3v5l-5 3H4Z" fill="#7380ce" />
      {lines.map(n => <path key={n} d={`M17 ${n}h170`} stroke="#6672c3" strokeWidth="2" />)}
    </g>
    <g transform="matrix(.98 -.4 .84 .37 75 120)">
      <path d={sheet} fill="#d2f581" stroke="#f4ffd8" strokeWidth="1.8" />
      <path d="m201 0 29 23h-26q-3 0-3-3Z" fill="#a2c15c" />
      <path d="M16 20h15v14H16z" fill="#243342" />
      <path d="M41 24h76m-76 6h44" stroke="#263645" strokeWidth="3" />
      <path d="M16 42h197" stroke="#728b51" strokeWidth="1.4" />
      {view === 0 && <g>
        {lines.map((n,i) => <g key={n}><rect x="17" y={n} width="6" height="6" fill="#526647" />
          <path d={`M31 ${n+3}h${64+i%2*13}m14 0h32`} stroke="#63794d" strokeWidth="3" />
          <rect x="163" y={n-1} width={i%2 ? 28 : 39} height="8" rx="3" fill={i%2 ? '#7a9551' : '#2c413c'} /></g>)}
      </g>}
      {view === 1 && <g>
        {[30,42,38,53,60,67,75].map((h,i) => <rect key={h} x={23+i*26} y={124-h} width="13" height={h} rx="2" fill={i===6 ? '#283c3a' : '#78974d'} />)}
        <path d="M15 125h199" stroke="#576e46" strokeWidth="2" />
      </g>}
      {view === 2 && <g><path d="M30 56v57" stroke="#4f6941" strokeWidth="2" />
        {[58,86,113].map((n,i) => <g key={n}><circle cx="30" cy={n} r="5" fill="#2c413c" />
          <path d={`M48 ${n-2}h${78-i*8}m15 0h30 M48 ${n+5}h48`} stroke="#627a4d" strokeWidth="2.8" /></g>)}</g>}
    </g>
    <g stroke="#bdc8ed" opacity=".65" strokeWidth="1">
      <path d="M378 68h41l11-12h25M385 125h45l12 9h15M224 200l-12 11h-38" />
      <circle cx="377" cy="68" r="2"/><circle cx="384" cy="125" r="2"/>
    </g>
  </svg>;
}

export function FolioPreview({ disabled = false }: { disabled?: boolean } = {}) {
  const [active, setActive] = useState(0);
  const view = views[active];
  return <section className="folio-preview" aria-label="Демонстрационный обзор рабочего пространства">
    <div className="folio-top"><span className="folio-index"><i aria-hidden="true" />КЦР / ОБЗОР</span><span>ДЕМОНСТРАЦИЯ</span></div>
    <div className="folio-title"><h2>Движение<br /><em>документов.</em></h2>
      <p>От реестра клиентов до истории передачи оригиналов.</p></div>
    <div className="folio-art"><FolioDrawing view={active} /><span className="folio-fig">РИС. 0{active + 1} / 03</span></div>
    <div className="folio-console">
      <div className="folio-caption" aria-live="polite" aria-atomic="true">
        <span className="folio-caption-meta">{view.meta}</span><h3>{view.label}</h3><p>{view.note}</p>
      </div>
      <div className="folio-nav" role="group" aria-label="Раздел демонстрации">
        {views.map((item, i) => <button key={item.tab} type="button" disabled={disabled} aria-pressed={i === active}
          onClick={() => setActive(i)}><span aria-hidden="true">0{i + 1}</span>{item.tab}</button>)}
      </div>
    </div>
  </section>;
}
