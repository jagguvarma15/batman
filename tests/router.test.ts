import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { pinModel } from '../src/router/anthropic.ts';
import { fromChatResponse, streamToAnthropic, toChatRequest, type Extras, type Quirks } from '../src/router/openai.ts';
import { Router, type Upstream } from '../src/router/server.ts';
import { events } from '../src/router/sse.ts';

const plain: Quirks = { maxTokensField: 'max_tokens', drop: [] };
const KEY = 'sk-real-upstream-key';

type Json = Record<string, any>;

/** A stand-in provider: answers each request with the next scripted reply, and records what it was sent. */
async function fakeProvider(...replies: Array<{ status?: number; body: string; type?: string; headers?: Record<string, string> }>) {
  const seen: Array<{ path: string; headers: IncomingHttpHeaders; body: Json }> = [];
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    seen.push({ path: request.url ?? '', headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
    const reply = replies.shift() ?? { status: 500, body: '{"error":{"message":"nothing scripted"}}' };
    response.writeHead(reply.status ?? 200, { 'content-type': reply.type ?? 'application/json', ...reply.headers });
    response.end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const servers: Server[] = [];
const routers: Router[] = [];
after(async () => {
  for (const router of routers) await router.close();
  for (const server of servers) server.close();
});

function upstream(baseUrl: string, extra: Partial<Upstream> = {}): Upstream {
  return { name: 'fake', dialect: 'openai', baseUrl, key: KEY, auth: 'bearer', model: 'big', smallModel: 'small', passModel: false, quirks: plain, headers: {}, ...extra };
}

async function granted(target: Upstream) {
  const router = new Router();
  routers.push(router);
  const grant = await router.grant(target);
  const post = (path: string, body: object, token = grant.token) =>
    fetch(`${grant.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'some-beta' },
      body: JSON.stringify(body),
    });
  return { router, grant, post };
}

const sse = (...chunks: object[]) => [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), 'data: [DONE]\n\n'].join('');
const bytes = async function* (text: string, size = 7) {
  for (let at = 0; at < text.length; at += size) yield new TextEncoder().encode(text.slice(at, at + size));
};

async function collect(stream: AsyncIterable<string>): Promise<Json[]> {
  const out: Json[] = [];
  for await (const part of stream) for await (const event of events(bytes(part, 1000))) out.push(JSON.parse(event.data));
  return out;
}

const conversation = {
  model: 'claude-opus-5-5',
  max_tokens: 4096,
  temperature: 1,
  stream: false,
  system: [{ type: 'text', text: 'You are a worker.', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'Be brief.' }],
  tools: [
    { name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
    { type: 'web_search_20250305', name: 'web_search' },
  ],
  tool_choice: { type: 'auto' },
  messages: [
    { role: 'user', content: 'List the files.' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'I should list them.', signature: 'sig' },
        { type: 'text', text: 'Listing.' },
        { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'a.txt' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
        { type: 'text', text: 'Now read it.' },
      ],
    },
  ],
};

test('a Messages request becomes a Chat Completions request', () => {
  const request = toChatRequest(conversation, 'big', plain) as Json;
  assert.equal(request.model, 'big');
  assert.equal(request.max_tokens, 4096);
  assert.equal(request.tool_choice, 'auto');
  // Only the worker's own tools cross over; Anthropic's server-side tools have no equivalent.
  assert.deepEqual(request.tools, [{ type: 'function', function: { name: 'Bash', description: 'Run a command', parameters: conversation.tools[0]?.input_schema } }]);
  assert.deepEqual(request.messages, [
    { role: 'system', content: 'You are a worker.\n\nBe brief.' },
    { role: 'user', content: 'List the files.' },
    { role: 'assistant', content: 'Listing.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
    // The tool's answer comes straight after the call; what else the user said follows it.
    { role: 'tool', tool_call_id: 'call_1', content: 'a.txt' },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }, { type: 'text', text: 'Now read it.' }] },
  ]);
  assert.equal(JSON.stringify(request).includes('cache_control'), false);
  assert.equal(JSON.stringify(request).includes('I should list them'), false);
});

test("a provider's quirks shape the request: the max-tokens field, dropped fields, streaming usage", () => {
  const quirks: Quirks = { maxTokensField: 'max_completion_tokens', drop: ['temperature'] };
  const request = toChatRequest({ ...conversation, stream: true, tool_choice: { type: 'tool', name: 'Bash' }, stop_sequences: ['END'] }, 'big', quirks) as Json;
  assert.equal(request.max_completion_tokens, 4096);
  assert.equal(request.max_tokens, undefined);
  assert.equal(request.temperature, undefined);
  assert.deepEqual(request.stream_options, { include_usage: true });
  assert.deepEqual(request.tool_choice, { type: 'function', function: { name: 'Bash' } });
  assert.deepEqual(request.stop, ['END']);
  assert.equal((toChatRequest({ ...conversation, tool_choice: { type: 'any' } }, 'big', plain) as Json).tool_choice, 'required');
});

test('a Chat Completions answer becomes an Anthropic message', () => {
  const message = fromChatResponse(
    {
      choices: [{ finish_reason: 'tool_calls', message: { content: 'Reading.', tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'Bash', arguments: '{"command":"cat a.txt"}' } }] } }],
      usage: { prompt_tokens: 120, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 100 } },
    },
    'big',
  ) as Json;
  assert.equal(message.role, 'assistant');
  assert.equal(message.stop_reason, 'tool_use');
  assert.deepEqual(message.content, [
    { type: 'text', text: 'Reading.' },
    { type: 'tool_use', id: 'call_2', name: 'Bash', input: { command: 'cat a.txt' } },
  ]);
  // Cached input is counted apart from fresh input, as Anthropic counts it.
  assert.deepEqual(message.usage, { input_tokens: 20, output_tokens: 9, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 });

  const cut = fromChatResponse({ choices: [{ finish_reason: 'length', message: { content: 'Half an ans' } }] }, 'big') as Json;
  assert.equal(cut.stop_reason, 'max_tokens');
});

test('a streamed answer becomes an Anthropic stream, with fragmented tool calls made whole', async () => {
  const stream = sse(
    { choices: [{ delta: { role: 'assistant', content: '' } }] },
    { choices: [{ delta: { content: 'Read' } }] },
    { choices: [{ delta: { content: 'ing.' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'Bash', arguments: '{"comm' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'Read', arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"file":"a.txt"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 50, completion_tokens: 12 } },
  );
  // Seven bytes at a time: events arrive split in the middle, as they do on a real connection.
  const out = await collect(streamToAnthropic(bytes(stream), 'big'));
  assert.deepEqual(
    out.map((event) => event.type),
    ['message_start', 'ping', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'content_block_start', 'content_block_delta', 'content_block_stop', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'],
  );
  assert.equal(out.filter((event) => event.delta?.type === 'text_delta').map((event) => event.delta.text).join(''), 'Reading.');
  const tools = out.filter((event) => event.content_block?.type === 'tool_use').map((event) => [event.index, event.content_block.id, event.content_block.name]);
  assert.deepEqual(tools, [[1, 'call_a', 'Bash'], [2, 'call_b', 'Read']]);
  assert.deepEqual(out.filter((event) => event.delta?.type === 'input_json_delta').map((event) => JSON.parse(event.delta.partial_json)), [{ command: 'ls' }, { file: 'a.txt' }]);
  const end = out.find((event) => event.type === 'message_delta');
  assert.equal(end?.delta.stop_reason, 'tool_use');
  assert.equal(end?.usage.output_tokens, 12);
  assert.equal(end?.usage.input_tokens, 50);
});

test('a server that ends a tool call with "stop" still makes the worker run the tool', async () => {
  const out = await collect(streamToAnthropic(bytes(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'Bash', arguments: '{}' } }] }, finish_reason: 'stop' }] })), 'big'));
  assert.equal(out.find((event) => event.type === 'message_delta')?.delta.stop_reason, 'tool_use');
  // A call that came without an id is given one, so its result can be matched to it.
  assert.match(out.find((event) => event.content_block?.type === 'tool_use')?.content_block.id, /^call_/);
});

test("what a provider attaches to a tool call comes back with that call, as Gemini's thought signatures must", async () => {
  const extras: Extras = new Map();
  const signature = { google: { thought_signature: 'opaque-signature' } };
  await collect(streamToAnthropic(bytes(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_g', function: { name: 'Bash', arguments: '{}' }, extra_content: signature }] } }] })), 'big', extras));
  fromChatResponse({ choices: [{ message: { tool_calls: [{ id: 'call_h', function: { name: 'Bash', arguments: '{}' }, extra_content: signature }] } }] }, 'big', extras);

  const next = toChatRequest(
    { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_g', name: 'Bash', input: {} }, { type: 'tool_use', id: 'call_h', name: 'Bash', input: {} }, { type: 'tool_use', id: 'call_other', name: 'Bash', input: {} }] }] },
    'big',
    plain,
    extras,
  ) as Json;
  const calls = next.messages[0].tool_calls;
  assert.deepEqual(calls[0].extra_content, signature);
  assert.deepEqual(calls[1].extra_content, signature);
  assert.equal('extra_content' in calls[2], false);
});

test('the router translates a request end to end and keeps the real key to itself', async () => {
  const provider = await fakeProvider({ body: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'Hello.' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }) });
  const { grant, post } = await granted(upstream(provider.url));
  const reply = await post('/v1/messages?beta=true', { model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(reply.status, 200);
  const message = (await reply.json()) as Json;
  assert.deepEqual(message.content, [{ type: 'text', text: 'Hello.' }]);
  assert.equal(message.model, 'big');

  const sent = provider.seen[0];
  assert.equal(sent?.path, '/chat/completions');
  assert.equal(sent?.headers.authorization, `Bearer ${KEY}`);
  // Whatever Claude model the worker names, the provider is asked for one it serves.
  assert.equal(sent?.body.model, 'big');
  assert.notEqual(grant.token, KEY);
  assert.equal(grant.failure(), undefined);
});

test('the small model is used when the worker asks for it', async () => {
  const provider = await fakeProvider({ body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) });
  const { post } = await granted(upstream(provider.url));
  await post('/v1/messages', { model: 'small', messages: [{ role: 'user', content: 'title this' }] });
  assert.equal(provider.seen[0]?.body.model, 'small');
});

test('a streamed request is translated as it flows', async () => {
  const provider = await fakeProvider({ type: 'text/event-stream', body: sse({ choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { content: 'lo.' }, finish_reason: 'stop' }] }) });
  const { post } = await granted(upstream(provider.url));
  const reply = await post('/v1/messages', { model: 'big', stream: true, messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(reply.headers.get('content-type'), 'text/event-stream');
  const out: Json[] = [];
  for await (const event of events(reply.body as AsyncIterable<Uint8Array>)) out.push(JSON.parse(event.data));
  assert.equal(out.filter((event) => event.delta?.type === 'text_delta').map((event) => event.delta.text).join(''), 'Hello.');
  assert.equal(out.at(-1)?.type, 'message_stop');
  assert.equal(provider.seen[0]?.body.stream, true);
});

test('only a live token is served: a wrong one, and a revoked one, get 401', async () => {
  const provider = await fakeProvider({ body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) });
  const { grant, post } = await granted(upstream(provider.url));
  const body = { model: 'big', messages: [{ role: 'user', content: 'Hi' }] };
  assert.equal((await post('/v1/messages', body, 'not-the-token')).status, 401);
  // The provider's own key does not open the router either.
  assert.equal((await post('/v1/messages', body, KEY)).status, 401);
  assert.equal((await post('/v1/messages', body)).status, 200);
  grant.revoke();
  assert.equal((await post('/v1/messages', body)).status, 401);
  assert.equal(provider.seen.length, 1);
});

test("a provider's refusal keeps its status and is classed; the key never appears in it", async () => {
  const provider = await fakeProvider(
    { status: 401, body: JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }) },
    { status: 429, body: JSON.stringify({ error: { message: 'You exceeded your quota' } }), headers: { 'retry-after': '7' } },
    { status: 500, body: 'upstream exploded' },
    { status: 404, body: JSON.stringify({ error: 'model "big" not found' }) },
    { body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) },
  );
  const { grant, post } = await granted(upstream(provider.url));
  let fatal = 0;
  grant.onFatal(() => (fatal += 1));
  const body = { model: 'big', messages: [{ role: 'user', content: 'Hi' }] };

  const refused = await post('/v1/messages', body);
  assert.equal(refused.status, 401);
  const error = (await refused.json()) as Json;
  assert.equal(error.error.type, 'authentication_error');
  assert.equal(error.error.message, 'Incorrect API key provided: [key]');
  assert.equal(grant.failure()?.kind, 'auth');
  assert.equal(grant.failure()?.detail.includes(KEY), false);
  // A refused key will not get better by retrying, so the turn is told at once.
  assert.equal(fatal, 1);

  const limited = await post('/v1/messages', body);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '7');
  assert.equal(((await limited.json()) as Json).error.type, 'rate_limit_error');
  assert.equal(grant.failure()?.kind, 'quota');

  assert.equal((await post('/v1/messages', body)).status, 500);
  assert.equal(grant.failure()?.kind, 'server');
  assert.equal((await post('/v1/messages', body)).status, 404);
  assert.deepEqual(grant.failure(), { kind: 'rejected', detail: 'fake answered 404: model "big" not found' });
  assert.equal(fatal, 1);

  // A request that works again clears the failure.
  assert.equal((await post('/v1/messages', body)).status, 200);
  assert.equal(grant.failure(), undefined);
});

test('a provider nobody is running is reported as unreachable, at once', async () => {
  const { grant, post } = await granted(upstream('http://127.0.0.1:9'));
  let fatal = 0;
  grant.onFatal(() => (fatal += 1));
  const reply = await post('/v1/messages', { model: 'big', messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(reply.status, 502);
  assert.equal(grant.failure()?.kind, 'unreachable');
  assert.match(grant.failure()?.detail ?? '', /^fake could not be reached at http:\/\/127\.0\.0\.1:9/);
  assert.equal(fatal, 1);
});

test('an Anthropic-speaking provider is passed through: only the key and the model name change', async () => {
  const answer = JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hello.' }], usage: { input_tokens: 5, output_tokens: 2 } });
  const provider = await fakeProvider({ body: answer }, { body: answer });
  const { post } = await granted(upstream(provider.url, { dialect: 'anthropic', auth: 'x-api-key' }));
  const asked = { model: 'claude-opus-5-5', max_tokens: 10, thinking: { type: 'adaptive' }, system: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'Hi' }] };
  const reply = await post('/v1/messages?beta=true', asked);
  assert.equal(await reply.text(), answer);

  const sent = provider.seen[0];
  assert.equal(sent?.path, '/v1/messages?beta=true');
  assert.equal(sent?.headers['x-api-key'], KEY);
  assert.equal(sent?.headers.authorization, undefined);
  assert.equal(sent?.headers['anthropic-version'], '2023-06-01');
  assert.equal(sent?.headers['anthropic-beta'], 'some-beta');
  // Thinking and cache controls pass through untouched.
  assert.deepEqual(sent?.body, { ...asked, model: 'big' });

  await post('/v1/messages', { ...asked, model: 'small' });
  assert.equal(provider.seen[1]?.body.model, 'small');
});

test('a provider that serves Claude itself keeps the model name it was asked for', () => {
  const body = Buffer.from(JSON.stringify({ model: 'claude-haiku-5-5', messages: [] }));
  assert.equal(pinModel(body, upstream('http://x', { passModel: true })), body);
  assert.equal(JSON.parse(pinModel(body, upstream('http://x')).toString()).model, 'big');
});

test('token counting is estimated where the provider cannot count, and never counts as a failure', async () => {
  const body = { model: 'big', messages: [{ role: 'user', content: 'x'.repeat(400) }] };
  const openai = await granted(upstream('http://127.0.0.1:9'));
  const estimated = (await (await openai.post('/v1/messages/count_tokens', body)).json()) as Json;
  assert.ok(estimated.input_tokens >= 100 && estimated.input_tokens < 130);

  const provider = await fakeProvider({ status: 404, body: 'no such route' });
  const anthropic = await granted(upstream(provider.url, { dialect: 'anthropic' }));
  const fallback = await anthropic.post('/v1/messages/count_tokens', body);
  assert.equal(fallback.status, 200);
  assert.equal(anthropic.grant.failure(), undefined);
});

test('the router serves nothing but the Messages API', async () => {
  const { grant, post } = await granted(upstream('http://127.0.0.1:9'));
  assert.equal((await post('/v1/files', {})).status, 404);
  const models = (await (await fetch(`${grant.baseUrl}/v1/models`, { headers: { 'x-api-key': grant.token } })).json()) as Json;
  assert.deepEqual(models.data.map((model: Json) => model.id), ['big', 'small']);
});
