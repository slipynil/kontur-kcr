import { fireEvent, render, screen } from '@testing-library/react';
import { FolioPreview } from '@/components/folio-preview';
import { RegistryInsight } from '@/components/registry-insight';
import { Login } from '@/components/login';

jest.mock('next/navigation', () => ({ useRouter: () => ({ replace: jest.fn() }) }));

test('shows the public cover before hydration without accepting credentials or sending a request', () => {
  global.fetch = jest.fn();
  const view = render(<Login booting />);
  expect(screen.getByRole('heading', { name: 'Вход' })).toBeVisible();
  expect(screen.getByLabelText('Пароль')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Войти' })).toBeDisabled();
  fireEvent.submit(screen.getByLabelText('Логин').closest('form')!);
  expect(global.fetch).not.toHaveBeenCalled();
  view.rerender(<Login />);
  expect(screen.getByRole('button', { name: 'Войти' })).toBeEnabled();
});

test('changes the illustrative file in place, without a network request or signing in', () => {
  const request = jest.fn(); global.fetch = request;
  render(<FolioPreview />);
  expect(screen.getByRole('heading', { name: 'Карточка клиента' })).toBeVisible();
  const next = screen.getByRole('button', { name: 'Срезы' });
  next.focus(); fireEvent.click(next);
  expect(next).toHaveFocus(); expect(next).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: 'Реестр' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('heading', { name: 'Динамика документов' })).toBeVisible();
  expect(request).not.toHaveBeenCalled();
});

const row = (total: number, left: number) => ({
  quarter_summary: { total_documents: total, unsubmitted_documents: left, unsubmitted_percent: null, quarter: '2026_Q4' },
});

test('summarizes the visible known counts, distinguishing known zero from missing data', () => {
  const view = render(<RegistryInsight rows={[row(4,3),row(6,1),{quarter_summary:null}]} loading={false} failed={false} />);
  expect(screen.getByText('60%')).toBeVisible();
  view.rerender(<RegistryInsight rows={[row(5,5)]} loading={false} failed={false} />);
  expect(screen.getByText('0%')).toBeVisible();
  view.rerender(<RegistryInsight rows={[{quarter_summary:null}]} loading={false} failed={false} />);
  expect(screen.getByText(/Срезы не указаны/)).toBeVisible();
  expect(screen.queryByText('0%')).not.toBeInTheDocument();
});

test('does not present old or invalid counts as a live percentage', () => {
  const view = render(<RegistryInsight rows={[row(1,2)]} loading={false} failed={false} />);
  expect(screen.getByText('—')).toBeVisible();
  view.rerender(<RegistryInsight rows={[row(5,0)]} loading failed={false} />);
  expect(screen.getByText(/Загружаем срезы/)).toBeVisible(); expect(screen.queryByText('100%')).not.toBeInTheDocument();
  view.rerender(<RegistryInsight rows={[row(5,0)]} loading={false} failed />);
  expect(screen.getByText(/Сводка недоступна/)).toBeVisible();
});
