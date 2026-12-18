import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LanguageModel } from 'ai';
import * as z from 'zod/v4';
import { AgentSession, chatSchema, cleanText } from '../agent.js';
import type { Config } from '../config.js';
import { createModel } from '../provider.js';
import { recordTurn } from '../session-history.js';
import { identitySchema, ReadError } from '../upstreams.js';
import { sendJson, type Route } from './server.js';

const prefix = '/internal/v1/assistant';
const querySchema = z.object({ query: z.string().trim().min(1).max(2000), limit: z.number().int().min(1).max(1000).default(200) }).strict();
class HttpFailure extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

async function body(req: IncomingMessage) {
  if (!req.headers['content-type']?.split(';')[0]?.trim().match(/^application\/json$/i)) throw new HttpFailure(400, 'VALIDATION_ERROR', 'Ожидается JSON');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 262144) throw new HttpFailure(413, 'VALIDATION_ERROR', 'Запрос слишком большой');
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new HttpFailure(400, 'VALIDATION_ERROR', 'Некорректный JSON'); }
}

async function event(res: ServerResponse, signal: AbortSignal, value: object | '[DONE]') {
  signal.throwIfAborted();
  if (!res.write(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`)) await once(res, 'drain', { signal });
}

/** Only the Gateway may expose these routes: its authenticated identity headers are required. */
export function assistantRoutes(config: Config, mcpEndpoint: () => string, model?: LanguageModel): Route[] {
  const route = (method: string, path: RegExp, operation: 'summary' | 'chat' | 'filter'): Route => ({
    method, path,
    async handle(req, res) {
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(280000)]);
      const disconnect = () => { if (!res.writableFinished) abort.abort(); };
      res.once('close', disconnect);
      let session: AgentSession | undefined;
      try {
        const identity = identitySchema.safeParse({ userId: req.headers['x-user-id'], role: req.headers['x-user-role'] });
        if (!identity.success || (operation === 'filter' && identity.data.role !== 'ADMIN')) throw new HttpFailure(403, 'FORBIDDEN', 'Недостаточно прав');
        let code: string | undefined;
        if (operation !== 'filter') {
          try { code = decodeURIComponent(req.url!.split('?')[0]!.split('/').at(-1)!); }
          catch { throw new HttpFailure(400, 'VALIDATION_ERROR', 'Некорректный код клиента'); }
          if (!code.trim() || code.length > 256 || /[\r\n\0]/.test(code)) throw new HttpFailure(400, 'VALIDATION_ERROR', 'Некорректный код клиента');
        }
        const data = operation !== 'summary' ? await body(req) : undefined;
        const chat = operation === 'chat' ? chatSchema.safeParse(data) : undefined;
        const selection = operation === 'filter' ? querySchema.safeParse(data) : undefined;
        if (chat?.success === false || selection?.success === false) throw new HttpFailure(400, 'VALIDATION_ERROR', 'Некорректное тело запроса');
        const save = chat?.success ? recordTurn(config.upstreams, identity.data, code!, chat.data) : undefined;
        await save?.();
        signal.throwIfAborted();
        session = new AgentSession(model ?? createModel(config.provider), signal);
        await session.connect(mcpEndpoint(), identity.data, code);
        if (operation === 'summary') { sendJson(res, 200, await session.summary(code!)); return; }
        if (selection?.success) {
          const result = await session.selection(selection.data.query, selection.data.limit);
          if ('input_required' in result) {
            sendJson(res, 422, { code: 'INPUT_REQUIRED', message: result.question, details: { requests: [{
              key: 'query', message: result.question, requested_schema: { type: 'object', properties: {
                query: { type: 'string', title: 'Уточнённый запрос' },
              }, required: ['query'] },
            }] } });
          } else sendJson(res, 200, result);
          return;
        }
        if (!chat?.success || !save) throw new HttpFailure(400, 'VALIDATION_ERROR', 'Некорректный диалог');
        const prepared = await session.prepareChat(chat.data);
        let iterator: AsyncIterator<string> | undefined;
        let first: IteratorResult<string> | undefined;
        let streamError: unknown;
        if (!prepared.input) {
          const result = session.streamAnswer(prepared.text);
          iterator = result.textStream[Symbol.asyncIterator]();
          first = await iterator.next();
          // Streaming starts only after the provider has produced its first text.
          if (first.done) { await result.text; throw new ReadError('ASSISTANT_UNAVAILABLE'); }
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache',
          'x-vercel-ai-ui-message-stream': 'v1', 'x-accel-buffering': 'no' });
        const write = (value: object | '[DONE]') => event(res, signal, value);
        const lastMessage = chat.data.messages.at(-1)!;
        const messageId = lastMessage.role === 'assistant' ? lastMessage.id : randomUUID();
        await write({ type: 'start', messageId });
        await write({ type: 'start-step' });
        if (prepared.input) {
          const toolCallId = randomUUID();
          await write({ type: 'tool-input-start', toolCallId, toolName: 'request_input' });
          await write({ type: 'tool-input-available', toolCallId, toolName: 'request_input', input: prepared.input });
          await save({ id: messageId, role: 'assistant', parts: [
            { type: 'tool-request_input', toolCallId, state: 'input-available', input: prepared.input },
          ] });
        } else {
          const id = randomUUID();
          await write({ type: 'text-start', id });
          // Hold only a trailing word so vocabulary enforcement also covers words
          // split across provider chunks, without buffering the complete response.
          let pending = '';
          const text: string[] = [];
          const writeText = async (value: string) => {
            const delta = cleanText(value);
            text.push(delta);
            await write({ type: 'text-delta', id, delta });
          };
          let chunk = first!;
          try {
            while (!chunk.done) {
              pending += chunk.value;
              const end = pending.search(/\s+\S*$/u);
              if (end >= 0) {
                await writeText(pending.slice(0, end + 1));
                pending = pending.slice(end + 1);
              }
              chunk = await iterator!.next();
            }
            if (session.streamFailure) throw session.streamFailure;
            if (pending) await writeText(pending);
          } catch (error) { streamError = error; }
          if (streamError) throw streamError;
          await write({ type: 'text-end', id });
          const references = { type: 'data-event-references', data: session.references() };
          await write(references);
          await save({ id: messageId, role: 'assistant', parts: [{ type: 'text', text: text.join('') }, references] });
        }
        await write({ type: 'finish-step' });
        await write({ type: 'finish' });
        await write('[DONE]');
        res.end();
      } catch (error) {
        if (signal.aborted && abort.signal.aborted) return;
        const failure = error instanceof HttpFailure ? error
          : error instanceof ReadError && error.code === 'NOT_FOUND' ? new HttpFailure(404, 'NOT_FOUND', 'Клиент не найден')
          : new HttpFailure(503, 'ASSISTANT_UNAVAILABLE', 'Помощник временно недоступен, повторите позже');
        if (res.headersSent) {
          res.end(`data: ${JSON.stringify({ type: 'error', errorText: failure.code })}\n\ndata: [DONE]\n\n`);
        } else sendJson(res, failure.status, { code: failure.code, message: failure.message });
      } finally {
        await session?.client.close().catch(() => undefined);
        res.off('close', disconnect);
      }
    },
  });
  return [route('GET', /^\/internal\/v1\/assistant\/summary\/[^/]+$/, 'summary'),
    route('POST', /^\/internal\/v1\/assistant\/chat\/[^/]+$/, 'chat'),
    route('POST', new RegExp(`^${prefix}/filter-query$`), 'filter')];
}
