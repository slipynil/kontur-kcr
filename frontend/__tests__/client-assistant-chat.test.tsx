import { fireEvent, render, screen, within } from '@testing-library/react';
import { ClientAssistantChat } from '../components/client-assistant-chat';
import { answerChunks, sseResponse } from '../test-support/sse';

function openChat() {
  fireEvent.click(screen.getByRole('button', { name: 'Чат с ассистентом' }));
  return within(screen.getByRole('dialog', { name: 'Чат с ассистентом' }));
}

function ask(dialog: ReturnType<typeof openChat>, question: string) {
  fireEvent.change(dialog.getByRole('textbox', { name: 'Вопрос ассистенту' }), { target: { value: question } });
  fireEvent.click(dialog.getByRole('button', { name: 'Отправить' }));
}

beforeEach(() => { localStorage.clear(); global.fetch = jest.fn(); });

it('streams a reply, keeps it when reopened, and isolates the next client', async () => {
  (fetch as jest.Mock).mockResolvedValueOnce(sseResponse(...answerChunks));
  const view = render(<ClientAssistantChat key="A" code="A" organization="Организация А" />);
  const dialog = openChat();
  expect(dialog.getByText('Организация А · A')).toBeInTheDocument();
  expect(dialog.getByRole('button', { name: 'Отправить' })).toBeDisabled();
  ask(dialog, 'Сколько документов осталось?');
  expect(await dialog.findByText('Сколько документов осталось?')).toBeInTheDocument();
  expect(await dialog.findByText('Непереданных документов: 12 из 40.')).toBeInTheDocument();
  await dialog.findByRole('button', { name: 'Отправить' });
  fireEvent.click(dialog.getByRole('button', { name: 'Закрыть' }));
  expect(openChat().getByText('Непереданных документов: 12 из 40.')).toBeInTheDocument();

  view.rerender(<ClientAssistantChat key="B" code="B" />);
  expect(openChat().queryByText('Сколько документов осталось?')).not.toBeInTheDocument();
});

it('retries the same question after a failed request', async () => {
  (fetch as jest.Mock).mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    .mockResolvedValueOnce(sseResponse(...answerChunks));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  ask(dialog, 'Вопрос');
  expect(await dialog.findByRole('alert')).toHaveTextContent('Помощник временно недоступен');
  fireEvent.click(dialog.getByRole('button', { name: 'Повторить вопрос' }));
  expect(await dialog.findByText('Непереданных документов: 12 из 40.')).toBeInTheDocument();
  await dialog.findByRole('button', { name: 'Отправить' });
  expect(dialog.getAllByText('Вопрос')).toHaveLength(1);
  const [[, first], [, retry]] = (fetch as jest.Mock).mock.calls;
  expect(JSON.parse(retry.body)).toEqual(JSON.parse(first.body));
});

it('aborts the request when the chat is closed', async () => {
  (fetch as jest.Mock).mockImplementation((_input, init: RequestInit) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  ask(dialog, 'Вопрос');
  expect(await dialog.findByRole('button', { name: 'Остановить ответ' })).toBeInTheDocument();
  fireEvent.click(dialog.getByRole('button', { name: 'Закрыть' }));
  expect((fetch as jest.Mock).mock.calls[0][1].signal.aborted).toBe(true);
  const reopened = openChat();
  expect(reopened.getByText('Вопрос')).toBeInTheDocument();
  await reopened.findByRole('button', { name: 'Отправить' });
});
