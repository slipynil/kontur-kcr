import type { UIMessage } from 'ai';
import { queryString, request } from './api';

export type AssistantSession = {
  id: string;
  created_at: string;
  updated_at: string;
};

export type AssistantSessionPage = {
  items: AssistantSession[];
  page: number;
  page_size: number;
  total: number;
};

type AssistantSessionDetail = AssistantSession & {
  turns: { input: UIMessage; response: UIMessage | null }[];
};

const sessionPath = (code: string) => `/clients/${encodeURIComponent(code)}/assistant/sessions`;

export function listAssistantSessions(code: string, page: number, signal: AbortSignal) {
  return request<AssistantSessionPage>(sessionPath(code) + queryString({ page, page_size: 20 }), { signal });
}

export async function readAssistantSession(code: string, id: string, signal: AbortSignal) {
  const session = await request<AssistantSessionDetail>(`${sessionPath(code)}/${encodeURIComponent(id)}`, { signal });
  const messages: UIMessage[] = [];
  for (const { input, response } of session.turns) {
    if (input.role === 'user') {
      // Retrying the latest question writes a new turn with the same input ID.
      const previous = messages.findLastIndex(message => message.role === 'user');
      if (messages[previous]?.id === input.id) messages.splice(previous);
      messages.push(input);
    } else {
      appendAssistantMessage(messages, input);
    }
    if (response) appendAssistantMessage(messages, response);
  }
  return { session, messages };
}

function appendAssistantMessage(messages: UIMessage[], message: UIMessage) {
  const last = messages.at(-1);
  if (last?.role !== 'assistant' || last.id !== message.id) {
    messages.push(message);
    return;
  }
  // A continuation reuses the assistant message ID and updates the answered tool call in place.
  const parts = [...last.parts];
  for (const part of message.parts) {
    const index = 'toolCallId' in part
      ? parts.findIndex(known => 'toolCallId' in known && known.toolCallId === part.toolCallId)
      : -1;
    if (index === -1) parts.push(part);
    else parts[index] = part;
  }
  messages[messages.length - 1] = { ...last, parts };
}
