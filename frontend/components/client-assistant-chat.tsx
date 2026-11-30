import { useChat } from '@ai-sdk/react';
import { MessageCircle, Send, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { chatFailure, createChatTransport } from '@/lib/assistant';
import { Modal } from './presentation';

export function ClientAssistantChat({ code, organization }: { code: string; organization?: string | null }) {
  const transport = useMemo(() => createChatTransport(code), [code]);
  const { messages, sendMessage, regenerate, stop, status, error } = useChat({ transport });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const log = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const busy = status === 'submitted' || status === 'streaming';

  useEffect(() => () => { void stop(); }, [stop]);

  useEffect(() => {
    const element = log.current;
    if (open && element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages, open]);

  function send() {
    const text = draft.trim();
    if (!text || busy) return;
    stickToBottom.current = true;
    setDraft('');
    void sendMessage({ text });
  }

  return <>
    <button type="button" className="button text-link" aria-haspopup="dialog" onClick={() => {
      stickToBottom.current = true;
      setOpen(true);
    }}><MessageCircle aria-hidden="true" />Чат с ассистентом</button>
    <Modal open={open} wide title="Чат с ассистентом" description={organization ? `${organization} · ${code}` : code} onClose={() => {
      void stop();
      setOpen(false);
    }}>
      <div className="assistant-log" ref={log} role="log" aria-label="История переписки" tabIndex={0} onScroll={event => {
        const element = event.currentTarget;
        stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
      }}>
        {messages.length === 0 && <p className="muted">Задайте вопрос о документах или истории этого клиента.</p>}
        {messages.map(message => {
          const text = message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
          if (!text || message.role === 'system') return null;
          const isUser = message.role === 'user';
          return <div key={message.id} className={`assistant-message${isUser ? ' assistant-message-user' : ''}`}>
            <strong>{isUser ? 'Вы' : 'Ассистент'}</strong>
            <p>{text}</p>
          </div>;
        })}
      </div>
      {busy && <p className="help-text assistant-status" role="status">Ассистент готовит ответ…</p>}
      {error && <div className="feedback feedback-bad assistant-feedback">
        <span role="alert">{chatFailure(error)}</span>
        <button type="button" className="button secondary" onClick={() => {
          stickToBottom.current = true;
          void regenerate();
        }}>Повторить вопрос</button>
      </div>}
      <form className="assistant-composer" onSubmit={event => { event.preventDefault(); send(); }}>
        <label className="sr-only" htmlFor="assistant-question">Вопрос ассистенту</label>
        <textarea id="assistant-question" rows={2} value={draft} placeholder="Напишите вопрос" onChange={event => setDraft(event.target.value)} />
        {busy
          ? <button type="button" className="button secondary" onClick={() => { void stop(); }}><Square aria-hidden="true" />Остановить ответ</button>
          : <button type="submit" className="button primary" disabled={!draft.trim()}><Send aria-hidden="true" />Отправить</button>}
      </form>
    </Modal>
  </>;
}
