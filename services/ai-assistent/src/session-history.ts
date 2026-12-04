import { createHash, randomUUID } from 'node:crypto';
import type { Chat } from './agent.js';
import { ReadError, type Identity, type UpstreamConfig } from './upstreams.js';

type Message = Chat['messages'][number];

export function recordTurn(config: UpstreamConfig, identity: Identity, code: string, chat: Chat) {
  const sessionKey = createHash('sha256').update(chat.messages[0]!.id).digest('hex');
  const turnId = randomUUID();
  const last = chat.messages.at(-1)!;
  const parts = last.role === 'user'
    ? last.parts.filter(part => part.type === 'text' && typeof part.text === 'string')
    : [last.parts.find(part => part.type === 'tool-request_input' && part.state === 'output-available')!];
  const input = { id: last.id, role: last.role, parts };

  return async (reply?: Message) => {
    const response = await fetch(`${config.clientHistory}/internal/v1/assistant/sessions/turns/${turnId}`, {
      method: 'PUT',
      headers: { 'X-User-Id': identity.userId, 'X-User-Role': identity.role, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kcr_code: code, session_key: sessionKey, input, response: reply }),
      signal: AbortSignal.timeout(config.timeoutMs),
      redirect: 'error',
    });
    if (response.status === 404 && !reply) throw new ReadError('NOT_FOUND');
    if (response.status !== 204) throw new ReadError('ASSISTANT_UNAVAILABLE');
  };
}
