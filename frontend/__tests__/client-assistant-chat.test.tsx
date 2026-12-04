import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ClientAssistantChat } from '../components/client-assistant-chat';
import { answerChunks, continuedChunks, inputChunks, inputRequest, sseResponse } from '../test-support/sse';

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
  expect(screen.queryByRole('button', { name: 'Чат с ассистентом' })).not.toBeInTheDocument();
  fireEvent.click(dialog.getByRole('button', { name: 'Закрыть' }));
  expect(screen.getByRole('button', { name: 'Чат с ассистентом' })).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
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

it('formats streamed assistant Markdown and displays the question as typed', async () => {
  const [start, textStart, , , textEnd, finish] = answerChunks;
  (fetch as jest.Mock).mockResolvedValueOnce(sseResponse(
    start,
    textStart,
    { type: 'text-delta', id: 'text-1', delta: 'По клиенту:\n\n- **Непереданные ' },
    { type: 'text-delta', id: 'text-1', delta: 'документы:** 0 из 70.\n- Этап: `POOL`.\n\n<img src="/unexpected.png">\n\n![Изображение](/unexpected.png)' },
    textEnd,
    finish,
  ));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  ask(dialog, '**Какой этап?**');

  const list = await dialog.findByRole('list');
  expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  expect(within(list).getByText('Непереданные документы:').tagName).toBe('STRONG');
  expect(within(list).getByText('POOL').tagName).toBe('CODE');
  expect(dialog.getByText('**Какой этап?**')).toBeInTheDocument();
  await dialog.findByRole('button', { name: 'Отправить' });
  expect(dialog.queryByRole('img')).not.toBeInTheDocument();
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

it.each(['accept', 'cancel'] as const)('continues the same assistant message on clarification %s', async action => {
  const input = { ...inputRequest, pending: { name: 'get_snapshot_history', arguments: {} } };
  const originalChunks = inputChunks.map(chunk => chunk.type === 'tool-input-available' && chunk.toolCallId === 'call-2'
    ? { ...chunk, input } : chunk);
  (fetch as jest.Mock).mockResolvedValueOnce(sseResponse(...originalChunks))
    .mockResolvedValueOnce(sseResponse(...continuedChunks));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  ask(dialog, 'Как менялись документы?');
  const form = within(await dialog.findByRole('form', { name: 'Запрос на ввод' }));
  expect(form.getByText(input.message)).toBeInTheDocument();
  const proceed = form.getByRole('button', { name: action === 'accept' ? 'Продолжить' : 'Отмена' });
  await waitFor(() => expect(proceed).toBeEnabled());
  if (action === 'accept') {
    fireEvent.change(form.getByRole('combobox', { name: 'Квартал' }), { target: { value: '2026_Q4' } });
  }
  fireEvent.click(proceed);

  expect(await dialog.findByText('Непереданных документов: 12 из 40.')).toBeInTheDocument();
  expect(await dialog.findByText(/IV квартал 2026/)).toBeInTheDocument();
  expect(dialog.getByText('Записи из истории')).toBeInTheDocument();
  await dialog.findByRole('button', { name: 'Отправить' });
  expect(fetch).toHaveBeenCalledTimes(2);
  const { messages } = JSON.parse((fetch as jest.Mock).mock.calls[1][1].body);
  expect(messages.map(({ id, role }: { id: string; role: string }) => ({ id, role }))).toEqual([
    { id: expect.any(String), role: 'user' }, { id: 'answer-1', role: 'assistant' },
  ]);
  expect(messages[1].parts).toContainEqual(expect.objectContaining({
    type: 'tool-request_input', toolCallId: 'call-2', state: 'output-available', input,
    output: action === 'accept' ? { action, content: { quarter: '2026_Q4' } } : { action },
  }));
  expect(dialog.queryByRole('form', { name: 'Запрос на ввод' })).not.toBeInTheDocument();
});

it('resumes the latest clarification after consecutive requests and a failed continuation', async () => {
  const nextChunks = inputChunks.slice(5).map(chunk => 'toolCallId' in chunk
    ? { ...chunk, toolCallId: 'call-3' } : chunk);
  (fetch as jest.Mock).mockResolvedValueOnce(sseResponse(...inputChunks))
    .mockResolvedValueOnce(sseResponse(inputChunks[0], ...nextChunks))
    .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    .mockResolvedValueOnce(sseResponse(...continuedChunks));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  ask(dialog, 'Как менялись документы?');
  for (const quarter of ['2026_Q3', '2026_Q4']) {
    const select = await dialog.findByRole('combobox', { name: 'Квартал' });
    const proceed = dialog.getByRole('button', { name: 'Продолжить' });
    await waitFor(() => expect(proceed).toBeEnabled());
    fireEvent.change(select, { target: { value: quarter } });
    fireEvent.click(proceed);
    await waitFor(() => expect(select).not.toBeInTheDocument());
  }
  fireEvent.click(await dialog.findByRole('button', { name: 'Повторить вопрос' }));
  expect(await dialog.findByText('Непереданных документов: 12 из 40.')).toBeInTheDocument();
  await dialog.findByRole('button', { name: 'Отправить' });
  const calls = (fetch as jest.Mock).mock.calls;
  expect(calls).toHaveLength(4);
  for (const [, request] of calls.slice(2)) {
    const parts = JSON.parse(request.body).messages.at(-1).parts;
    expect(parts.filter((part: { type: string }) => part.type === 'tool-request_input')).toEqual([
      expect.objectContaining({ toolCallId: 'call-3', output: { action: 'accept', content: { quarter: '2026_Q4' } } }),
    ]);
  }
});
