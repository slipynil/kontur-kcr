import { beforeEach, afterEach, expect, it } from '@jest/globals';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type App } from '../src/app.js';
import { listen, closeServer } from '../src/http/server.js';
import { createTestLogger, testConfig } from './helpers.js';

const userId = '11111111-1111-4111-8111-111111111111';
const eventId = '22222222-2222-4222-8222-222222222222';
const code = '6671-0042';
const card = { kcr_code: code, tags: [], quarter_summary: null,
  snapshots: [{ quarter: '2026_Q4', total_documents: 10, unsubmitted_documents: 3, snapshot_date: '2026-11-28' }] };
let app: App;
let mock: Server;
let base: string;
let mode: string;
let generations: unknown[];
let modelCalls: Record<string, unknown>[];
let writes: { path: string; user: string | string[] | undefined; role: string | string[] | undefined; body: Record<string, unknown> }[];
let reads: { path: string; role: string | string[] | undefined; user: string | string[] | undefined }[];
let providerConfigured: boolean;
let finishStream: (() => void) | undefined;
let providerClosed: boolean;
let providerFinished: Promise<void>;
let resolveProvider: () => void;

beforeEach(async () => {
  mode = ''; generations = []; modelCalls = []; reads = []; writes = []; providerConfigured = true;
  finishStream = undefined; providerClosed = false;
  providerFinished = new Promise<void>(resolve => { resolveProvider = resolve; });
  mock = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += String(chunk);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/chat/completions') {
      const input = JSON.parse(raw) as Record<string, unknown>;
      modelCalls.push(input);
      if (mode === 'provider-error') { res.writeHead(500).end('private provider secret'); return; }
      if (input.stream) {
        res.setHeader('content-type', 'text/event-stream');
        const chunks = ['Непереданных ', 'документов: 3.'];
        for (const content of chunks) res.write(`data: ${JSON.stringify({ id: 'a1', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
        if (mode === 'slow-stream') await new Promise<void>(resolve => {
          finishStream = resolve;
          res.once('close', () => { providerClosed = true; resolve(); resolveProvider(); });
        });
        if (mode === 'stream-error') { res.end('data: {broken}\n\n'); return; }
        res.end(`data: ${JSON.stringify({ id: 'a1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      } else {
        const value = generations.shift() ?? 'Сведения собраны';
        const toolCalls = value && typeof value === 'object' && 'tool_calls' in value ? value as Record<string, unknown> : undefined;
        res.end(JSON.stringify({ id: 'a1', model: 'test', choices: [{ index: 0,
          message: { role: 'assistant', content: toolCalls ? null : typeof value === 'string' ? value : JSON.stringify(value), ...toolCalls },
          finish_reason: toolCalls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }));
      }
      return;
    }
    if (req.method === 'PUT' && req.url?.startsWith('/internal/v1/assistant/sessions/turns/')) {
      writes.push({ path: req.url, role: req.headers['x-user-role'], user: req.headers['x-user-id'], body: JSON.parse(raw) });
      if (mode === 'missing') { res.writeHead(404).end('{}'); return; }
      if (mode === 'history-error' || (mode === 'history-finish-error' && writes.length > 1)) { res.writeHead(503).end(); return; }
      res.writeHead(204).end();
      return;
    }
    reads.push({ path: req.url!, role: req.headers['x-user-role'], user: req.headers['x-user-id'] });
    if (mode === 'missing') { res.writeHead(404).end('{}'); return; }
    if (mode === 'upstream-error') { res.writeHead(500).end('private database secret'); return; }
    const path = req.url!.split('?')[0];
    let data: unknown = card;
    if (path?.endsWith('/work-state')) data = { kcr_code: code, work_quarter: '2026_Q4', stage: 'POOL', assigned_operator_id: null, awaiting_balance: false };
    else if (path?.endsWith('/events')) data = { items: [{ id: eventId, kcr_code: code, event_type: 'CALL_RESULT',
      occurred_at: '2026-11-27T10:00:00Z', payload: {} }], total: 1, page: 1, page_size: 100 };
    else if (path?.endsWith('/snapshots/history')) data = { items: [{ id: eventId, kcr_code: code, quarter: '2026_Q4',
      unsubmitted_documents: 3, snapshot_date: '2026-11-28', created_at: '2026-11-28T10:00:00Z' }], total: 1, limit: 20, offset: 0 };
    else if (path?.endsWith('/clients')) data = { items: [{ kcr_code: code, tags: [], quarter_summary: null }], total: 1, page: 1, page_size: 100 };
    res.end(JSON.stringify(data));
  });
  await listen(mock, '127.0.0.1', 0);
});

async function start() {
  const endpoint = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  app = createApp(testConfig({ upstreams: { clients: endpoint, operatorWork: endpoint, clientHistory: endpoint, timeoutMs: 1000 },
    provider: providerConfigured ? { baseURL: `${endpoint}/v1`, apiKey: 'test-key', model: 'test' } : {} }), { logger: createTestLogger().logger });
  await app.start();
  base = `http://127.0.0.1:${app.httpAddress()!.port}/internal/v1/assistant`;
}
const headers = (role = 'OPERATOR') => ({ 'x-user-id': userId, 'x-user-role': role, 'content-type': 'application/json' });
const messages = [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Как изменилась динамика?' }] }];
const call = (name: string, args = {}) => ({ tool_calls: [{ id: 't1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const post = (path: string, data: unknown, role = 'OPERATOR') => fetch(base + path, { method: 'POST', headers: headers(role), body: JSON.stringify(data) });

afterEach(async () => { finishStream?.(); await app?.stop(); await closeServer(mock, 1000); });

it('generates five to seven summary lines from fresh MCP facts with the Gateway identity', async () => {
  generations.push({ lines: ['Остаток: 3 из 10.', 'Период: 2026_Q4.', 'Динамика неизвестна.', 'Следующий звонок: 2.', 'Обещания неизвестны.'] });
  await start();
  const response = await fetch(base + `/summary/${code}`, { headers: headers() });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ kcr_code: code, generated_at: expect.any(String), summary: expect.stringContaining('Остаток: 3 из 10.') });
  expect(reads.length).toBeGreaterThan(2);
  expect(reads.every(read => read.role === 'OPERATOR' && read.user === userId)).toBe(true);
  expect(JSON.stringify(modelCalls)).toContain('Составь 5–7 коротких пунктов');
});

it('applies parsed registry criteria and returns reasons only for actual selected clients', async () => {
  generations.push({ criteria: { dynamics: 'NO_CHANGE' }, not_applied: ['обещали до конца месяца'], question: null, all_clients: false },
    { items: [{ kcr_code: code, reason: 'Динамика NO_CHANGE' }] });
  await start();
  const response = await post('/filter-query', { query: 'Без изменений, обещали до конца месяца', limit: 5 }, 'ADMIN');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ items: [{ kcr_code: code, reason: 'Динамика NO_CHANGE' }], total: 1,
    criteria: { dynamics: 'NO_CHANGE' }, not_applied: ['обещали до конца месяца'] });
  expect(reads[0]?.path).toContain('dynamics=NO_CHANGE');
});

it('returns INPUT_REQUIRED rather than inventing a selection threshold', async () => {
  generations.push({ criteria: {}, not_applied: [], question: 'Сколько документов?', all_clients: false });
  await start();
  const response = await post('/filter-query', { query: 'Много документов' }, 'ADMIN');
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: 'INPUT_REQUIRED', details: { requests: [{ key: 'query' }] } });
  expect(reads).toHaveLength(0);
});

it('rejects model-invented selection members', async () => {
  generations.push({ criteria: { dynamics: 'NO_CHANGE' }, not_applied: [], question: null, all_clients: false },
    { items: [{ kcr_code: 'invented', reason: 'Invented' }] });
  await start();
  expect((await post('/filter-query', { query: 'Без изменений' }, 'ADMIN')).status).toBe(503);
});

it('streams UI messages and current references instead of trusting browser tool results', async () => {
  generations.push(call('get_history_events'), 'Факты собраны');
  await start();
  const response = await post(`/chat/${code}`, { messages });
  expect(response.status).toBe(200);
  expect(response.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1');
  expect(response.headers.get('x-accel-buffering')).toBe('no');
  const text = await response.text();
  expect(text).toContain('text-delta');
  expect(text).toContain('Непереданных');
  expect(text).toContain('data-event-references');
  expect(text).toContain(eventId);
  expect(text).toContain('[DONE]');
  expect(writes).toHaveLength(2);
  expect(writes[0]).toMatchObject({ user: userId, role: 'OPERATOR', body: { kcr_code: code, input: messages[0] } });
  expect(writes[0]?.body).not.toHaveProperty('response');
  expect(writes[1]).toMatchObject({ path: writes[0]?.path, body: { session_key: writes[0]?.body.session_key,
    response: { role: 'assistant', parts: [{ type: 'text', text: 'Непереданных документов: 3.' }, { type: 'data-event-references' }] } } });
});

it.each(['accept', 'decline', 'cancel'] as const)('pauses MCP input required and resumes with %s on a fresh request', async action => {
  generations.push(call('get_snapshot_history'));
  await start();
  const response = await post(`/chat/${code}`, { messages });
  expect(response.status).toBe(200);
  const chunks = (await response.text()).split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  const input = chunks.find(chunk => chunk.type === 'tool-input-available');
  expect(input.toolName).toBe('request_input');
  expect(reads.some(read => read.path.includes('snapshots/history'))).toBe(false);
  const reply = await post(`/chat/${code}`, { messages: [...messages, { id: 'a1', role: 'assistant', parts: [{
    type: 'tool-request_input', state: 'output-available', toolCallId: input.toolCallId,
    input: input.input, output: { action, ...(action === 'accept' ? { content: { quarter: '2026_Q4' } } : {}) },
  }] }] });
  expect(reply.status).toBe(200);
  const replyText = await reply.text();
  expect(replyText).toContain('"messageId":"a1"');
  expect(replyText).toContain('[DONE]');
  expect(reads.some(read => read.path.includes('snapshots/history'))).toBe(action === 'accept');
  expect(writes).toHaveLength(4);
  expect(writes[0]?.path).not.toBe(writes[2]?.path);
  expect(writes[2]?.body.session_key).toBe(writes[0]?.body.session_key);
});

it.each(['missing', 'upstream-error', 'provider-error', 'history-error'])('returns safe errors for %s before starting chat streaming', async failure => {
  mode = failure;
  await start();
  const response = await post(`/chat/${code}`, { messages });
  expect(response.status).toBe(failure === 'missing' ? 404 : 503);
  expect(await response.json()).toMatchObject({ code: failure === 'missing' ? 'NOT_FOUND' : 'ASSISTANT_UNAVAILABLE' });
});

it('requires a configured provider and validates input and roles before model calls', async () => {
  providerConfigured = false;
  await start();
  expect((await fetch(base + `/summary/${code}`, { headers: headers() })).status).toBe(503);
  expect((await post('/filter-query', { query: 'Все' })).status).toBe(403);
  expect((await post(`/chat/${code}`, { messages: [] })).status).toBe(400);
  expect((await fetch(base + `/summary/${code}`)).status).toBe(403);
  expect((await post(`/chat/${code}`, { messages: [{ id: 'x', role: 'system', parts: [] }] })).status).toBe(400);
  expect((await post(`/chat/${code}`, { messages: [{ id: 'x', role: 'assistant', parts: [] }] })).status).toBe(400);
  expect(modelCalls).toHaveLength(0);
});

it('delivers SSE before the provider finishes and cancels the provider on browser disconnect', async () => {
  mode = 'slow-stream';
  await start();
  const abort = new AbortController();
  const response = await fetch(base + `/chat/${code}`, { method: 'POST', headers: headers(),
    body: JSON.stringify({ messages }), signal: abort.signal });
  const reader = response.body!.getReader();
  let text = '';
  while (!text.includes('text-delta')) text += new TextDecoder().decode((await reader.read()).value);
  expect(text).not.toContain('[DONE]');
  expect(finishStream).toBeDefined();
  expect(providerClosed).toBe(false);
  abort.abort();
  await reader.cancel().catch(() => undefined);
  // The application's stop waits for request cleanup rather than keeping MCP sessions alive.
  await app.stop();
  await providerFinished;
  expect(providerClosed).toBe(true);
});

it('reports a safe stream error instead of a successful final answer when the provider stream breaks', async () => {
  mode = 'stream-error';
  await start();
  const response = await post(`/chat/${code}`, { messages });
  const text = await response.text();
  expect(text).toContain('ASSISTANT_UNAVAILABLE');
  expect(text).not.toContain('broken');
  expect(writes).toHaveLength(1);
});

it('does not confirm a chat answer when Client History cannot save it', async () => {
  mode = 'history-finish-error';
  await start();
  const response = await post(`/chat/${code}`, { messages }, 'ADMIN');
  const text = await response.text();
  expect(writes).toHaveLength(2);
  expect(writes[0]?.role).toBe('ADMIN');
  expect(text).toContain('ASSISTANT_UNAVAILABLE');
  expect(text).not.toContain('"type":"finish"');
});
