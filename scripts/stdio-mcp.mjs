import { AsyncLocalStorage } from 'node:async_hooks';
import process from 'node:process';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ErrorCode, isJSONRPCErrorResponse, isJSONRPCRequest, isJSONRPCResultResponse } from '@modelcontextprotocol/sdk/types.js';
import { configuration, ConfigurationError } from './mcp-client-config.mjs';

const MAX_HTTP_ERROR_BYTES = 64 * 1024;

class UpstreamHttpError extends Error {
  constructor(status) {
    super('Baizhi MCP 请求未成功。');
    this.status = status;
  }
}

async function readProtocolError(response, request) {
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!request || mediaType !== 'application/json' || !response.body) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      bytes += next.value.length;
      if (bytes > MAX_HTTP_ERROR_BYTES) return null;
      chunks.push(next.value);
    }
    const message = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    // SDK-generated HTTP errors can lack a request ID. The enclosing POST
    // identifies that request, but a different explicit ID is invalid.
    const normalized = message && typeof message === 'object' && !Array.isArray(message) &&
      (message.id === null || message.id === undefined) ? { ...message, id: request.id } : message;
    return isJSONRPCErrorResponse(normalized) && normalized.id === request.id ? normalized : null;
  } catch { return null; }
  finally { void reader.cancel().catch(() => {}); }
}

async function bridge({ endpoint, token, timeout }) {
  const local = new StdioServerTransport();
  const requestContext = new AsyncLocalStorage();
  const pending = new Map();
  let eof = false;
  let closing = false;
  let outputCount = 0;

  const remote = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${token}` }, redirect: 'error' },
    reconnectionOptions: { initialReconnectionDelay: 1_000, maxReconnectionDelay: 1_000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
    fetch: async (address, init) => {
      if (new URL(address).href !== endpoint.href) throw new Error('Baizhi MCP 地址已变化。');
      const request = requestContext.getStore();
      const signal = AbortSignal.any([init.signal, request?.controller.signal ?? AbortSignal.timeout(timeout)].filter(Boolean));
      const response = await fetch(address, { ...init, redirect: 'error', signal });
      if (response.ok) return response;
      const message = await readProtocolError(response, request);
      if (message) return Response.json(message);
      throw new UpstreamHttpError(response.status);
    },
  });

  function shutdown() {
    if (closing) return;
    closing = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.controller.abort();
    }
    pending.clear();
    void Promise.allSettled([local.close(), remote.close()]);
  }

  function finishOnEof() {
    if (eof && !pending.size && !outputCount) shutdown();
  }

  function output(message) {
    if (closing) return;
    outputCount++;
    void local.send(message).catch(shutdown).finally(() => {
      outputCount--;
      finishOnEof();
    });
  }

  function forget(request) {
    clearTimeout(request.timer);
    pending.delete(request.id);
  }

  function cancel(request, notification) {
    forget(request);
    request.controller.abort();
    if (request.method !== 'initialize') void remote.send(notification).catch(() => {});
  }

  function fail(request, error) {
    if (pending.get(request.id) !== request) return;
    forget(request);
    request.controller.abort();
    const status = error instanceof UpstreamHttpError ? error.status : undefined;
    const auth = status === 401 || status === 403;
    output({ jsonrpc: '2.0', id: request.id, error: {
      code: ErrorCode.InternalError,
      message: auth ? 'Baizhi MCP 拒绝访问，请核对已批准的接入令牌。' : '未收到 Baizhi MCP 的有效响应。若调用可能已生效，请先查询原任务或动作回执。',
      data: { code: auth ? 'jaryn_mcp_access_denied' : 'jaryn_mcp_transport_failed', ...(status ? { httpStatus: status } : {}) },
    } });
  }

  remote.onmessage = message => {
    const origin = requestContext.getStore();
    if (origin && pending.get(origin.id) !== origin) return;
    if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
      if (origin && message.id !== origin.id) {
        fail(origin);
        return;
      }
      // A session's standalone GET stream has no POST origin and can deliver
      // replies to requests whose POST has already been accepted.
      const request = origin ?? pending.get(message.id);
      if (!request) return;
      if (request.method === 'initialize' && isJSONRPCResultResponse(message)) {
        const version = message.result.protocolVersion;
        if (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version)) {
          fail(request);
          return;
        }
        remote.setProtocolVersion(version);
      }
      forget(request);
    }
    output(message);
  };

  local.onmessage = message => {
    if (closing || eof) return;
    if (!isJSONRPCRequest(message)) {
      if (message.method === 'notifications/cancelled') {
        const request = pending.get(message.params?.requestId);
        if (request && request.method !== 'initialize') cancel(request, message);
        return;
      }
      void remote.send(message).catch(() => {});
      return;
    }
    if (pending.has(message.id)) return;
    const request = { id: message.id, method: message.method, controller: new AbortController(), timer: undefined };
    request.timer = setTimeout(() => {
      cancel(request, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: request.id, reason: 'Baizhi MCP 请求超时' } });
      output({ jsonrpc: '2.0', id: request.id, error: {
        code: ErrorCode.RequestTimeout, message: 'Baizhi MCP 请求超时。请核对原任务或动作回执。',
        data: { code: 'jaryn_mcp_timeout', timeoutMs: timeout },
      } });
    }, timeout);
    pending.set(request.id, request);
    void requestContext.run(request, () => remote.send(message)).catch(error => fail(request, error));
  };

  local.onerror = () => { process.stderr.write('Baizhi MCP 收到无效的标准输入消息。\n'); };
  local.onclose = shutdown;
  process.stdin.once('end', () => { eof = true; finishOnEof(); });
  process.stdout.once('error', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await remote.start();
  await local.start();
}

try {
  await bridge(configuration(process.env, { allowObserver: true }));
} catch (error) {
  process.stderr.write((error instanceof ConfigurationError ? error.message : 'Baizhi MCP 桥接未能启动。') + '\n');
  process.exitCode = 1;
}
