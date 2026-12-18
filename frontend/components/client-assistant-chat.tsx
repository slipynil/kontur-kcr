import { useChat } from '@ai-sdk/react';
import { isStaticToolUIPart, type ToolUIPart, type UIMessage } from 'ai';
import { Bot, MessageCircle, Send, Square, X } from 'lucide-react';
import Markdown from 'markdown-to-jsx/react';
import { Dialog } from 'radix-ui';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { chatFailure, createChatTransport, inputTool, requestFailure } from '@/lib/assistant';
import { listAssistantSessions, readAssistantSession, type AssistantSession, type AssistantSessionPage } from '@/lib/assistant-sessions';
import type { InputResponse } from '@/lib/contracts';
import { businessTime, displayDate, Feedback, quarterName, quarterPattern } from './api-ui';
import { InputForm, readInputRequest } from './input-form';

function MessageReferences({ parts }: { parts: UIMessage['parts'] }) {
  const records = new Map<string, { date: string; quarter?: string }>();
  for (const part of parts) {
    if (part.type !== 'data-event-references' || !Array.isArray(part.data)) continue;
    for (const record of part.data) {
      if (!record || typeof record.event_id !== 'string' || typeof record.event_date !== 'string') continue;
      const date = displayDate(record.event_date);
      if (date === '—') continue;
      records.set(record.event_id, { date, quarter: typeof record.quarter === 'string' && quarterPattern.test(record.quarter)
        ? quarterName(record.quarter) : undefined });
    }
  }
  if (!records.size) return null;
  return <div className="assistant-references">
    <strong>Записи из истории</strong>
    <ul>{Array.from(records, ([id, { date, quarter }]) => <li key={id}>{quarter ? `${date} · ${quarter}` : date}</li>)}</ul>
  </div>;
}

export function ClientAssistantChat({ code, organization }: { code: string; organization?: string | null }) {
  const transport = useMemo(() => createChatTransport(code), [code]);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [history, setHistory] = useState<AssistantSessionPage>();
  const [activeSession, setActiveSession] = useState<AssistantSession>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const historyRequest = useRef<AbortController | null>(null);
  const sessionPickerId = useId();
  const { messages, setMessages, sendMessage, addToolOutput, regenerate, stop, clearError, status, error } = useChat({
    transport,
    onFinish: ({ isAbort, isDisconnect, isError }) => {
      if (open && !isAbort && !isDisconnect && !isError && !historyRequest.current) {
        void loadHistory(async signal => {
          const page = await listAssistantSessions(code, 1, signal);
          if (!signal.aborted) setHistory(page);
        });
      }
    },
  });
  const log = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const stickToBottom = useRef(true);
  const sendingClarification = useRef(false);
  const busy = status === 'submitted' || status === 'streaming';
  const sessionControlsDisabled = busy || historyLoading;
  const last = messages.at(-1);
  const clarification = last?.role === 'assistant' ? last.parts.findLast((part): part is ToolUIPart =>
    isStaticToolUIPart(part) && part.type === `tool-${inputTool}`) : undefined;
  const waiting = clarification?.state === 'input-available';
  const question = waiting ? readInputRequest(clarification.input) : null;

  useEffect(() => () => { void stop(); }, [stop]);
  useEffect(() => () => { historyRequest.current?.abort(); }, []);

  useEffect(() => {
    const element = log.current;
    if (open && element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages, open]);

  function send() {
    const text = draft.trim();
    if (!text || sessionControlsDisabled || waiting || sendingClarification.current) return;
    stickToBottom.current = true;
    setDraft('');
    void sendMessage({ text });
  }

  async function respond(output: InputResponse) {
    if (!waiting || sessionControlsDisabled || sendingClarification.current) return;
    sendingClarification.current = true;
    stickToBottom.current = true;
    try {
      await addToolOutput({ tool: inputTool, toolCallId: clarification.toolCallId, output });
      await sendMessage();
    } finally {
      sendingClarification.current = false;
    }
  }

  function retry() {
    stickToBottom.current = true;
    if (last && clarification?.state === 'output-available') {
      // Drop the partial response while keeping the clarification and its original input.
      const index = last.parts.indexOf(clarification);
      setMessages([...messages.slice(0, -1), { ...last, parts: last.parts.slice(0, index + 1) }]);
      void sendMessage();
    } else {
      void regenerate();
    }
  }

  async function loadHistory(load: (signal: AbortSignal) => Promise<void>) {
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    setHistoryLoading(true);
    setHistoryError(undefined);
    try {
      await load(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setHistoryError(requestFailure(error, 'Не удалось загрузить историю чата'));
    } finally {
      if (historyRequest.current === controller) {
        historyRequest.current = null;
        setHistoryLoading(false);
      }
    }
  }

  function showSession(session?: AssistantSession, restored: UIMessage[] = []) {
    stickToBottom.current = true;
    setActiveSession(session);
    setMessages(restored);
    setDraft('');
    clearError();
  }

  async function restoreSession(id: string, signal: AbortSignal) {
    const { session, messages } = await readAssistantSession(code, id, signal);
    if (!signal.aborted) showSession(session, messages);
  }

  function loadLatest() {
    return loadHistory(async signal => {
      const page = await listAssistantSessions(code, 1, signal);
      if (signal.aborted) return;
      setHistory(page);
      const latest = page.items[0];
      if (latest) await restoreSession(latest.id, signal);
      else showSession();
    });
  }

  function loadOlder() {
    if (!history) return;
    void loadHistory(async signal => {
      const page = await listAssistantSessions(code, history.page + 1, signal);
      if (signal.aborted) return;
      const known = new Set(history.items.map(session => session.id));
      setHistory({ ...page, items: [...history.items, ...page.items.filter(session => !known.has(session.id))] });
    });
  }

  function changeOpen(next: boolean) {
    if (next) {
      stickToBottom.current = true;
      void loadLatest();
    } else {
      historyRequest.current?.abort();
      void stop();
    }
    setOpen(next);
  }

  const items = history?.items ?? [];

  return <Dialog.Root modal={false} open={open} onOpenChange={changeOpen}>
    <Dialog.Trigger type="button" className="button primary assistant-launcher" hidden={open}
      aria-label="Чат с ассистентом">
      <MessageCircle aria-hidden="true" />
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Content className="assistant-panel" onInteractOutside={event => event.preventDefault()}
        onOpenAutoFocus={event => {
          event.preventDefault();
          heading.current?.focus();
        }}>
        <header className="assistant-header">
          <div>
            <Dialog.Title ref={heading} tabIndex={-1}>Чат с ассистентом</Dialog.Title>
            <Dialog.Description>{organization ? `${organization} · ${code}` : code}</Dialog.Description>
          </div>
          <Dialog.Close className="button icon-button" aria-label="Закрыть"><X aria-hidden="true" /></Dialog.Close>
        </header>
        <div className="assistant-sessions">
          <label htmlFor={sessionPickerId}>Сессия</label>
          <div className="assistant-session-controls">
            <select id={sessionPickerId} value={activeSession?.id ?? ''} disabled={sessionControlsDisabled || !items.length}
              onChange={event => {
                const id = event.target.value;
                if (id) void loadHistory(signal => restoreSession(id, signal));
              }}>
              <option value="" disabled>{messages.length ? 'Текущий диалог' : 'Новый диалог'}</option>
              {activeSession && !items.some(item => item.id === activeSession.id) &&
                <option value={activeSession.id}>{businessTime(activeSession.created_at)}</option>}
              {items.map(item => <option key={item.id} value={item.id}>{businessTime(item.created_at)}</option>)}
            </select>
            <button type="button" className="button secondary" disabled={sessionControlsDisabled}
              onClick={() => showSession()}>Новая сессия</button>
          </div>
          {history && history.page * history.page_size < history.total &&
            <button type="button" className="button text-link" disabled={sessionControlsDisabled}
              onClick={loadOlder}>Показать более ранние сессии</button>}
          <Feedback loading={historyLoading} loadingText="Загрузка истории чата…" error={historyError} />
          {historyError && <button type="button" className="button text-link" disabled={sessionControlsDisabled}
            onClick={() => { void loadLatest(); }}>Загрузить последнюю сессию</button>}
        </div>
        <div className="assistant-log" ref={log} role="log" aria-label="История переписки" tabIndex={0} onScroll={event => {
          const element = event.currentTarget;
          stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
        }}>
          {messages.length === 0 && !historyLoading && <div className="assistant-welcome">
            <span className="assistant-avatar"><Bot aria-hidden="true" /></span>
            <p>Здравствуйте! Задайте мне вопрос о документах или истории этого клиента.</p>
          </div>}
          {messages.map(message => {
            const text = message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
            if (message.role === 'system') return null;
            const asksQuestion = waiting && message.id === last?.id;
            if (!text && !asksQuestion) return null;
            const isUser = message.role === 'user';
            return <div key={message.id} className={`assistant-message${isUser ? ' assistant-message-user' : ''}`}>
              <strong className="assistant-message-author">{isUser ? 'Вы' : 'Ассистент'}</strong>
              {text && (isUser
                ? <p className="assistant-message-text">{text}</p>
                : <div className="assistant-markdown">
                  <Markdown options={{
                    forceBlock: true,
                    wrapper: null,
                    disableParsingRawHTML: true,
                    overrides: { img: () => null },
                  }}>{text}</Markdown>
                </div>)}
              {!isUser && <MessageReferences parts={message.parts} />}
              {asksQuestion && (question
                ? <InputForm key={clarification.toolCallId} requests={[question]} busy={sessionControlsDisabled} submitLabel="Продолжить"
                  onSubmit={content => { void respond({ action: 'accept', content }); }} onCancel={() => { void respond({ action: 'cancel' }); }} />
                : <div className="assistant-clarification-fallback">
                  <p>Не удалось показать форму уточнения.</p>
                  <button type="button" className="button secondary" disabled={sessionControlsDisabled} onClick={() => { void respond({ action: 'cancel' }); }}>Пропустить уточнение</button>
                </div>)}
            </div>;
          })}
        </div>
        {busy && <p className="help-text assistant-status" role="status">Ассистент готовит ответ…</p>}
        {error && <div className="feedback feedback-bad assistant-feedback">
          <span role="alert">{chatFailure(error)}</span>
          <button type="button" className="button secondary" disabled={historyLoading} onClick={retry}>Повторить вопрос</button>
        </div>}
        <form className="assistant-composer" onSubmit={event => { event.preventDefault(); send(); }}>
          <label className="sr-only" htmlFor="assistant-question">Вопрос ассистенту</label>
          <textarea id="assistant-question" rows={1} value={draft} placeholder="Напишите вопрос" disabled={historyLoading} onChange={event => setDraft(event.target.value)} />
          {busy
            ? <button type="button" className="button secondary" aria-label="Остановить ответ" onClick={() => { void stop(); }}><Square aria-hidden="true" /></button>
            : <button type="submit" className="button primary" aria-label="Отправить" disabled={historyLoading || waiting || !draft.trim()}><Send aria-hidden="true" /></button>}
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
