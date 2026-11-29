import { randomUUID } from 'node:crypto';
import { events, frame } from './sse.ts';

/**
 * Translation between the Anthropic Messages API, which the worker speaks,
 * and the OpenAI Chat Completions API, which most other providers speak.
 * Everything here is a pure function of its arguments.
 *
 * Not carried across: prompt-caching controls, extended thinking, documents,
 * and tools that run on Anthropic's servers. A Chat Completions endpoint has
 * no place for them.
 */

/** Where one provider's Chat Completions API differs from the common shape. */
export interface Quirks {
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  /** Request fields this provider rejects, such as temperature. */
  drop: string[];
}

/**
 * What a provider attached to a tool call beyond the standard fields, by tool
 * call id. It is sent back unchanged with that call; Gemini refuses a tool
 * result whose call has lost its thought signature.
 */
export type Extras = Map<string, unknown>;

type Json = Record<string, unknown>;

interface Block extends Json {
  type: string;
}

export interface MessagesRequest extends Json {
  model?: string;
  system?: string | Block[];
  messages?: Array<{ role: string; content: string | Block[] }>;
  tools?: Json[];
  tool_choice?: { type: string; name?: string };
  max_tokens?: number;
  stream?: boolean;
  stop_sequences?: string[];
  temperature?: number;
  top_p?: number;
}

const text = (blocks: string | Block[] | undefined): string =>
  typeof blocks === 'string'
    ? blocks
    : (blocks ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => String(block.text ?? ''))
        .join('\n\n');

function image(block: Block): Json | null {
  const source = block.source as { type?: string; media_type?: string; data?: string; url?: string } | undefined;
  if (source?.type === 'base64') return { type: 'image_url', image_url: { url: `data:${source.media_type};base64,${source.data}` } };
  if (source?.type === 'url') return { type: 'image_url', image_url: { url: source.url } };
  return null;
}

/** Text when there is only text, since small servers accept nothing else; parts when there are images. */
function content(parts: Json[]): string | Json[] {
  return parts.every((part) => part.type === 'text') ? parts.map((part) => part.text).join('\n\n') : parts;
}

/** An Anthropic Messages request as a Chat Completions request for `model`. */
export function toChatRequest(body: MessagesRequest, model: string, quirks: Quirks, extras: Extras = new Map()): Json {
  const messages: Json[] = [];
  const system = text(body.system);
  if (system) messages.push({ role: 'system', content: system });

  for (const message of body.messages ?? []) {
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    if (message.role === 'assistant') {
      const calls = message.content
        .filter((block) => block.type === 'tool_use')
        .map((block) => {
          const id = String(block.id);
          const call: Json = { id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } };
          if (extras.has(id)) call.extra_content = extras.get(id);
          return call;
        });
      const said = text(message.content);
      // Thinking blocks are dropped: they belong to the model that wrote them.
      if (calls.length) messages.push({ role: 'assistant', content: said || null, tool_calls: calls });
      else messages.push({ role: 'assistant', content: said });
      continue;
    }
    // A tool's answer must directly follow the call, so results go before anything else the user said.
    const parts: Json[] = [];
    for (const block of message.content) {
      if (block.type !== 'tool_result') continue;
      const inner = block.content as string | Block[] | undefined;
      messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: text(inner) || (block.is_error ? 'The tool failed.' : 'Done.') });
      // A tool message carries only text; an image a tool returned rides in the user's part of the turn.
      if (Array.isArray(inner)) for (const item of inner) if (item.type === 'image') parts.push(image(item) ?? { type: 'text', text: '[image]' });
    }
    for (const block of message.content) {
      if (block.type === 'text') parts.push({ type: 'text', text: block.text });
      else if (block.type === 'image') parts.push(image(block) ?? { type: 'text', text: '[image]' });
      else if (block.type === 'document') parts.push({ type: 'text', text: '[A document was attached, but this model provider cannot read documents.]' });
    }
    if (parts.length) messages.push({ role: 'user', content: content(parts) });
  }

  const request: Json = { model, messages };
  // Only tools with a schema are the worker's own; the rest run on Anthropic's servers and have no equivalent here.
  const tools = (body.tools ?? []).filter((tool) => tool.input_schema);
  if (tools.length) {
    request.tools = tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
    }));
    const choice = body.tool_choice;
    if (choice?.type === 'any') request.tool_choice = 'required';
    else if (choice?.type === 'tool') request.tool_choice = { type: 'function', function: { name: choice.name } };
    else if (choice?.type === 'none') request.tool_choice = 'none';
    else if (choice?.type === 'auto') request.tool_choice = 'auto';
  }
  if (body.max_tokens !== undefined) request[quirks.maxTokensField] = body.max_tokens;
  if (body.temperature !== undefined) request.temperature = body.temperature;
  if (body.top_p !== undefined) request.top_p = body.top_p;
  if (body.stop_sequences?.length) request.stop = body.stop_sequences;
  if (body.stream) {
    request.stream = true;
    request.stream_options = { include_usage: true };
  }
  for (const field of quirks.drop) delete request[field];
  return request;
}

interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
}

interface ToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
  extra_content?: unknown;
}

function usage(from: ChatUsage | null | undefined): Json {
  const cached = from?.prompt_tokens_details?.cached_tokens ?? 0;
  // Anthropic counts cached input apart from fresh input; Chat Completions counts it inside.
  return {
    input_tokens: Math.max(0, (from?.prompt_tokens ?? 0) - cached),
    output_tokens: from?.completion_tokens ?? 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

function stopReason(finish: string | null | undefined, calledTools: boolean): string {
  // Some servers end a tool call with "stop"; the worker only runs tools when told tool_use.
  if (calledTools || finish === 'tool_calls' || finish === 'function_call') return 'tool_use';
  if (finish === 'length') return 'max_tokens';
  return 'end_turn';
}

function toolUse(call: { id: string; name: string; arguments: string }): Json {
  let input: unknown = {};
  try {
    input = call.arguments.trim() ? JSON.parse(call.arguments) : {};
  } catch {
    // Arguments that are not JSON reach the tool as given, so its error names the real problem.
    input = { _raw: call.arguments };
  }
  return { type: 'tool_use', id: call.id, name: call.name, input };
}

const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 24)}`;

/** A Chat Completions response as an Anthropic message. */
export function fromChatResponse(response: Json, model: string, extras: Extras = new Map()): Json {
  const choice = (response.choices as Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string }> | undefined)?.[0];
  const blocks: Json[] = [];
  if (choice?.message?.content) blocks.push({ type: 'text', text: choice.message.content });
  const calls = choice?.message?.tool_calls ?? [];
  for (const call of calls) {
    const id = call.id || newId('call');
    if (call.extra_content !== undefined) extras.set(id, call.extra_content);
    blocks.push(toolUse({ id, name: call.function?.name ?? '', arguments: call.function?.arguments ?? '' }));
  }
  return {
    id: newId('msg'),
    type: 'message',
    role: 'assistant',
    model,
    content: blocks,
    stop_reason: stopReason(choice?.finish_reason, calls.length > 0),
    stop_sequence: null,
    usage: usage(response.usage as ChatUsage | undefined),
  };
}

/**
 * A Chat Completions stream as the events of an Anthropic message stream.
 * Text is passed on as it arrives. Tool calls are held until the end and sent
 * whole: providers interleave and fragment them in ways Anthropic's
 * one-block-at-a-time stream cannot express.
 */
export async function* streamToAnthropic(upstream: AsyncIterable<Uint8Array>, model: string, extras: Extras = new Map()): AsyncGenerator<string> {
  yield frame('message_start', {
    type: 'message_start',
    message: { id: newId('msg'), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: usage(null) },
  });
  yield frame('ping', { type: 'ping' });

  let index = 0;
  let textOpen = false;
  let finish: string | null = null;
  let tokens: ChatUsage | null = null;
  const calls = new Map<number, { id: string; name: string; arguments: string; extra?: unknown }>();

  for await (const event of events(upstream)) {
    if (event.data === '[DONE]') break;
    let chunk: { choices?: Array<{ delta?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string | null }>; usage?: ChatUsage | null; error?: { message?: string } };
    try {
      chunk = JSON.parse(event.data);
    } catch {
      continue;
    }
    if (chunk.error) {
      yield frame('error', { type: 'error', error: { type: 'api_error', message: chunk.error.message ?? 'the model provider reported an error' } });
      return;
    }
    if (chunk.usage) tokens = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;

    const said = choice.delta?.content;
    if (said) {
      if (!textOpen) {
        yield frame('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        textOpen = true;
      }
      yield frame('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: said } });
    }
    for (const part of choice.delta?.tool_calls ?? []) {
      const at = part.index ?? 0;
      const call = calls.get(at) ?? { id: '', name: '', arguments: '' };
      if (part.id) call.id = part.id;
      if (part.function?.name) call.name = part.function.name;
      if (part.function?.arguments) call.arguments += part.function.arguments;
      if (part.extra_content !== undefined) call.extra = part.extra_content;
      calls.set(at, call);
    }
  }

  if (textOpen) {
    yield frame('content_block_stop', { type: 'content_block_stop', index });
    index += 1;
  }
  for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
    const id = call.id || newId('call');
    if (call.extra !== undefined) extras.set(id, call.extra);
    const block = toolUse({ id, name: call.name, arguments: call.arguments });
    yield frame('content_block_start', { type: 'content_block_start', index, content_block: { ...block, input: {} } });
    yield frame('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    yield frame('content_block_stop', { type: 'content_block_stop', index });
    index += 1;
  }
  yield frame('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason(finish, calls.size > 0), stop_sequence: null },
    usage: usage(tokens),
  });
  yield frame('message_stop', { type: 'message_stop' });
}

/** A rough count, about four characters a token, for providers with no counting call. */
export function estimateTokens(body: MessagesRequest): number {
  return Math.ceil(JSON.stringify([body.system ?? '', body.messages ?? [], body.tools ?? []]).length / 4);
}
