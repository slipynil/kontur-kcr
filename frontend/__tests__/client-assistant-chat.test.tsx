import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ClientAssistantChat } from '../components/client-assistant-chat';
import { answerChunks, continuedChunks, inputChunks, inputRequest, sseResponse } from '../test-support/sse';

function openChat() {
  fireEvent.click(screen.getByRole('button', { name: 'Чат с ассистентом' }));
  return within(screen.getByRole('dialog', { name: 'Чат с ассистентом' }));
}

async function ask(dialog: ReturnType<typeof openChat>, question: string) {
  const field = dialog.getByRole('textbox', { name: 'Вопрос ассистенту' });
  await waitFor(() => expect(field).toBeEnabled());
  fireEvent.change(field, { target: { value: question } });
  await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Отправить' })); });
}

const chatFetch = jest.fn();
const historyFetch = jest.fn();
const latest = { id: 'latest', created_at: '2026-12-05T13:00:00Z' };
const older = { id: 'older', created_at: '2026-12-01T10:00:00Z' };
const textMessage = (id: string, role: 'user' | 'assistant', text: string) => ({
  id, role, parts: [{ type: 'text', text }],
});

function sessionList(...items: typeof latest[]) {
  return Response.json({ items, page: 1, page_size: 20, total: items.length });
}

beforeEach(() => {
  localStorage.clear();
  chatFetch.mockReset();
  historyFetch.mockReset().mockImplementation(() => Promise.resolve(sessionList()));
  global.fetch = jest.fn((url, init) => String(url).includes('/assistant/sessions')
    ? historyFetch(url, init) : chatFetch(url, init));
});

it('streams a reply and restores the latest saved session on reopening', async () => {
  chatFetch.mockResolvedValueOnce(sseResponse(...answerChunks));
  const view = render(<ClientAssistantChat key="A" code="A" organization="Организация А" />);
  const dialog = openChat();
  expect(dialog.getByText('Организация А · A')).toBeInTheDocument();
  expect(dialog.getByRole('button', { name: 'Отправить' })).toBeDisabled();
  await ask(dialog, 'Сколько документов осталось?');
  expect(await dialog.findByText('Сколько документов осталось?')).toBeInTheDocument();
  expect(await dialog.findByText('Непереданных документов: 12 из 40.')).toBeInTheDocument();
  await dialog.findByRole('button', { name: 'Отправить' });
  expect(screen.queryByRole('button', { name: 'Чат с ассистентом' })).not.toBeInTheDocument();
  fireEvent.click(dialog.getByRole('button', { name: 'Закрыть' }));
  expect(screen.getByRole('button', { name: 'Чат с ассистентом' })).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  historyFetch.mockImplementation((url: string) => Promise.resolve(url.endsWith('/latest')
    ? Response.json({ ...latest, turns: [{
      input: textMessage('question', 'user', 'Сколько документов осталось?'),
      response: textMessage('answer', 'assistant', 'Сохранённый ответ'),
    }] })
    : url.includes('/clients/A/') ? sessionList(latest) : sessionList()));
  expect(await openChat().findByText('Сохранённый ответ')).toBeInTheDocument();

  view.rerender(<ClientAssistantChat key="B" code="B" />);
  const next = openChat();
  await waitFor(() => expect(next.getByRole('textbox')).toBeEnabled());
  expect(next.queryByText('Сколько документов осталось?')).not.toBeInTheDocument();
});

it('loads the latest session on entry, continues an older session and starts a fresh dialogue', async () => {
  historyFetch.mockImplementation((url: string) => {
    if (url.endsWith('/latest')) return Promise.resolve(Response.json({ ...latest, turns: [{
      input: textMessage('latest-question', 'user', 'Последний диалог'), response: null,
    }] }));
    if (url.endsWith('/older')) return Promise.resolve(Response.json({ ...older, turns: [{
      input: textMessage('older-question', 'user', 'Ранний диалог'), response: null,
    }] }));
    return Promise.resolve(sessionList(latest, older));
  });
  chatFetch.mockImplementation(() => Promise.resolve(sseResponse(...answerChunks)));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  expect(await dialog.findByText('Последний диалог')).toBeInTheDocument();
  const picker = dialog.getByRole('combobox', { name: 'Сессия' });
  expect(picker).toHaveValue('latest');

  fireEvent.change(picker, { target: { value: 'older' } });
  expect(await dialog.findByText('Ранний диалог')).toBeInTheDocument();
  expect(dialog.queryByText('Последний диалог')).not.toBeInTheDocument();
  await ask(dialog, 'Продолжение');
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Новая сессия' })).toBeEnabled());
  expect(JSON.parse(chatFetch.mock.calls[0][1].body).messages[0].id).toBe('older-question');

  fireEvent.click(dialog.getByRole('button', { name: 'Новая сессия' }));
  expect(dialog.queryByText('Ранний диалог')).not.toBeInTheDocument();
  expect(chatFetch).toHaveBeenCalledTimes(1);
  await ask(dialog, 'Новый вопрос');
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  expect(JSON.parse(chatFetch.mock.calls[1][1].body).messages).toEqual([
    expect.objectContaining({ role: 'user', parts: [{ type: 'text', text: 'Новый вопрос' }] }),
  ]);
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Новая сессия' })).toBeEnabled());
});

it('restores a pending clarification after a prior clarification in the same message', async () => {
  const tool = { type: 'tool-request_input', input: inputRequest };
  const assistantMessage = (part: object) => ({ id: 'answer-1', role: 'assistant', parts: [part] });
  historyFetch.mockImplementation((url: string) => Promise.resolve(url.endsWith('/latest')
    ? Response.json({ ...latest, turns: [
      {
        input: textMessage('first-question', 'user', 'Что изменилось?'),
        response: assistantMessage({ ...tool, toolCallId: 'earlier', state: 'input-available' }),
      },
      {
        input: assistantMessage({ ...tool, toolCallId: 'earlier', state: 'output-available', output: { action: 'cancel' } }),
        response: assistantMessage({ ...tool, toolCallId: 'pending', state: 'input-available' }),
      },
    ] })
    : sessionList(latest)));
  chatFetch.mockResolvedValueOnce(sseResponse(...continuedChunks));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  const form = within(await dialog.findByRole('form', { name: 'Запрос на ввод' }));
  fireEvent.change(form.getByRole('combobox', { name: 'Квартал' }), { target: { value: '2026_Q4' } });
  fireEvent.click(form.getByRole('button', { name: 'Продолжить' }));

  expect(await dialog.findByText('Непереданных документов: 12 из 40.')).toBeInTheDocument();
  const { messages } = JSON.parse(chatFetch.mock.calls[0][1].body);
  expect(messages.map((message: { id: string }) => message.id)).toEqual(['first-question', 'answer-1']);
  expect(messages[1].parts).toEqual([
    expect.objectContaining({ toolCallId: 'pending', state: 'output-available', output: { action: 'accept', content: { quarter: '2026_Q4' } } }),
  ]);
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Новая сессия' })).toBeEnabled());
});

it('retries the same question after a failed request', async () => {
  chatFetch.mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    .mockResolvedValueOnce(sseResponse(...answerChunks));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  await ask(dialog, 'Вопрос');
  expect(await dialog.findByRole('alert')).toHaveTextContent('Помощник временно недоступен');
  fireEvent.click(dialog.getByRole('button', { name: 'Повторить вопрос' }));
  expect(await dialog.findByText('Непереданных документов: 12 из 40.')).toBeInTheDocument();
  await dialog.findByRole('button', { name: 'Отправить' });
  expect(dialog.getAllByText('Вопрос')).toHaveLength(1);
  const [[, first], [, retry]] = chatFetch.mock.calls;
  expect(JSON.parse(retry.body)).toEqual(JSON.parse(first.body));
});

it('formats streamed assistant Markdown and displays the question as typed', async () => {
  const [start, textStart, , , textEnd, finish] = answerChunks;
  chatFetch.mockResolvedValueOnce(sseResponse(
    start,
    textStart,
    { type: 'text-delta', id: 'text-1', delta: 'По клиенту:\n\n- **Непереданные ' },
    { type: 'text-delta', id: 'text-1', delta: 'документы:** 0 из 70.\n- Этап: `POOL`.\n\n<img src="/unexpected.png">\n\n![Изображение](/unexpected.png)' },
    textEnd,
    finish,
  ));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  await ask(dialog, '**Какой этап?**');

  const list = await dialog.findByRole('list');
  expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  expect(within(list).getByText('Непереданные документы:').tagName).toBe('STRONG');
  expect(within(list).getByText('POOL').tagName).toBe('CODE');
  expect(dialog.getByText('**Какой этап?**')).toBeInTheDocument();
  await dialog.findByRole('button', { name: 'Отправить' });
  expect(dialog.queryByRole('img')).not.toBeInTheDocument();
});

it('aborts the request when the chat is closed', async () => {
  chatFetch.mockImplementation((_input, init: RequestInit) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  await ask(dialog, 'Вопрос');
  expect(await dialog.findByRole('button', { name: 'Остановить ответ' })).toBeInTheDocument();
  fireEvent.click(dialog.getByRole('button', { name: 'Закрыть' }));
  expect(chatFetch.mock.calls[0][1].signal.aborted).toBe(true);
  historyFetch.mockImplementation((url: string) => Promise.resolve(url.endsWith('/latest')
    ? Response.json({ ...latest, turns: [{ input: textMessage('question', 'user', 'Вопрос'), response: null }] })
    : sessionList(latest)));
  const reopened = openChat();
  expect(await reopened.findByText('Вопрос')).toBeInTheDocument();
  await reopened.findByRole('button', { name: 'Отправить' });
});

it.each(['accept', 'cancel'] as const)('continues the same assistant message on clarification %s', async action => {
  const input = { ...inputRequest, pending: { name: 'get_snapshot_history', arguments: {} } };
  const originalChunks = inputChunks.map(chunk => chunk.type === 'tool-input-available' && chunk.toolCallId === 'call-2'
    ? { ...chunk, input } : chunk);
  chatFetch.mockResolvedValueOnce(sseResponse(...originalChunks))
    .mockResolvedValueOnce(sseResponse(...continuedChunks));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  await ask(dialog, 'Как менялись документы?');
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
  expect(chatFetch).toHaveBeenCalledTimes(2);
  const { messages } = JSON.parse(chatFetch.mock.calls[1][1].body);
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
  chatFetch.mockResolvedValueOnce(sseResponse(...inputChunks))
    .mockResolvedValueOnce(sseResponse(inputChunks[0], ...nextChunks))
    .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    .mockResolvedValueOnce(sseResponse(...continuedChunks));
  render(<ClientAssistantChat code="A" />);
  const dialog = openChat();
  await ask(dialog, 'Как менялись документы?');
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
  const calls = chatFetch.mock.calls;
  expect(calls).toHaveLength(4);
  for (const [, request] of calls.slice(2)) {
    const parts = JSON.parse(request.body).messages.at(-1).parts;
    expect(parts.filter((part: { type: string }) => part.type === 'tool-request_input')).toEqual([
      expect.objectContaining({ toolCallId: 'call-3', output: { action: 'accept', content: { quarter: '2026_Q4' } } }),
    ]);
  }
});
