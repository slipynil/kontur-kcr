'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, LockKeyhole, UserRound } from 'lucide-react';
import { FolioPreview } from './folio-preview';
import { ThemeToggle } from './theme-toggle';
import { request, saveSession } from '@/lib/api';
import type { LoginResponse } from '@/lib/contracts';
import { Feedback, useAction } from './api-ui';
import { Brand } from './presentation';

export function Login({ booting = false }: { booting?: boolean } = {}) {
  const router = useRouter();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const action = useAction();
  const loginInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState<'login' | 'password' | null>(null);

  return <main className="login-page">
    <header className="login-brand"><div className="wordmark-lockup"><Brand /><span>КЦР</span></div>
      <div className="login-tools"><span>Рабочее пространство</span><ThemeToggle disabled={booting} /></div></header>
    <div className="login-stage">
      <section className="login-card" aria-labelledby="login-title">
        <div className="login-form-inner"><span className="section-code"><i aria-hidden="true" />ДОСТУП / 01</span>
        <h1 id="login-title">Вход</h1>
        <p className="muted">Введите данные учётной записи, чтобы открыть рабочее пространство.</p>
        <form className="stack" method="post" aria-busy={booting || action.busy} noValidate onSubmit={event => {
          event.preventDefault();
          if (booting) return;
          void action.run(async () => {
            if (!login.trim()) { setInvalid('login'); loginInput.current?.focus(); throw new Error('Введите логин'); }
            if (!password) { setInvalid('password'); passwordInput.current?.focus(); throw new Error('Введите пароль'); }
            setInvalid(null);
            const data = await request<LoginResponse>('/auth/login', {
              method: 'POST', body: JSON.stringify({ login, password }),
            });
            saveSession(data); setPassword(''); router.replace('/');
          });
        }}>
          <label>Логин<span className="input-icon"><input disabled={booting} ref={loginInput} aria-invalid={invalid === 'login'} name="login" placeholder="Введите логин" required autoComplete="username" autoCapitalize="none" spellCheck={false} value={login} onChange={event => { setLogin(event.target.value); setInvalid(null); }} /><UserRound size={16} aria-hidden="true" /></span></label>
          <label>Пароль<span className="input-icon"><input disabled={booting} ref={passwordInput} aria-invalid={invalid === 'password'} name="password" placeholder="Введите пароль" required type="password" autoComplete="current-password" value={password} onChange={event => { setPassword(event.target.value); setInvalid(null); }} /><LockKeyhole size={16} aria-hidden="true" /></span></label>
          <Feedback error={action.error} />
          <button className="button primary" disabled={booting || action.busy}>{action.busy ? 'Входим…' : 'Войти'}<ArrowRight size={17} aria-hidden="true" /></button>
        </form>
        <p className="login-hint"><LockKeyhole size={13} aria-hidden="true" />Доступ выдаёт администратор</p>
        {booting && <noscript><p className="login-js-note">Чтобы войти и переключать разделы, включите JavaScript в браузере.</p></noscript>}</div>
      </section>
      <FolioPreview disabled={booting} />
    </div>
    <footer className="login-footer"><span>Контроль передачи оригиналов</span><span>Контур КЦР</span></footer>
  </main>;
}
