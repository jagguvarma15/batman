import type { IncomingHttpHeaders } from 'node:http';
import type { Upstream } from './server.ts';

/**
 * Pass-through to a provider that already speaks the Anthropic Messages API.
 * Only two things change on the way: who the request authenticates as, and,
 * for providers that serve other models, which model it names.
 */

/** The headers to send upstream: the provider's real key in place of the worker's token. */
export function upstreamHeaders(upstream: Upstream, incoming: IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...upstream.headers };
  if (upstream.dialect === 'anthropic') {
    headers['anthropic-version'] = String(incoming['anthropic-version'] ?? '2023-06-01');
    if (incoming['anthropic-beta']) headers['anthropic-beta'] = String(incoming['anthropic-beta']);
  }
  if (upstream.key) {
    if (upstream.auth === 'x-api-key') headers['x-api-key'] = upstream.key;
    else headers.authorization = `Bearer ${upstream.key}`;
  }
  return headers;
}

/**
 * Make the request name a model this provider serves. Claude Code asks for
 * Claude models by name in places no setting reaches; a provider that serves
 * other models would refuse them.
 */
export function pinModel(body: Buffer, upstream: Upstream): Buffer {
  if (upstream.passModel) return body;
  try {
    const request = JSON.parse(body.toString('utf8')) as { model?: string };
    if (request.model === upstream.model || (upstream.smallModel && request.model === upstream.smallModel)) return body;
    request.model = upstream.model;
    return Buffer.from(JSON.stringify(request));
  } catch {
    return body;
  }
}
