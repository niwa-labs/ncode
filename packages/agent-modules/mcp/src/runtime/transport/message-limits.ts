import type { McpTransport } from '@earendil-works/pi-mcp';

// 与 stdio 保持一致，允许高分辨率截图；长连接按事件限量，不限制整个会话。
export const MCP_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_ITEMS = 4096;

export function limitMcpFetch(upstream: typeof fetch, limit = MCP_MAX_MESSAGE_BYTES): typeof fetch {
  return async (input, init) => {
    const response = await upstream(input, init);
    if (!response.body) return response;
    const sse = /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '');
    let bytes = 0;
    let emptyLine = true;
    let afterCR = false;
    const bounded = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (!sse) {
            bytes += chunk.byteLength;
            if (bytes > limit) throw new Error('MCP response exceeds byte limit');
          } else {
            // CR、LF 和 CRLF 均可结束一行，换行符可能跨越分块边界。
            for (const byte of chunk) {
              const continuation = afterCR && byte === 10;
              afterCR = byte === 13;
              if (continuation && bytes === 0) continue;
              if (++bytes > limit) throw new Error('MCP event exceeds byte limit');
              if (continuation) continue;
              const newline = afterCR || byte === 10;
              if (newline && emptyLine) bytes = 0;
              emptyLine = newline;
            }
          }
          controller.enqueue(chunk);
        },
      }),
    );
    const result = new Response(bounded, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
    Object.defineProperty(result, 'url', { value: response.url });
    return result;
  };
}

/** 只拒绝超限请求，保留其它并发请求。 */
export function limitMcpResults<T extends McpTransport>(transport: T): T {
  const onMessage = transport.onMessage.bind(transport);
  transport.onMessage = (listener) =>
    onMessage((message) => {
      if ('result' in message && 'id' in message && isRecord(message.result)) {
        const { tools, content } = message.result;
        if (
          [tools, content].some((items) => Array.isArray(items) && items.length > MAX_RESULT_ITEMS)
        ) {
          listener({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: 'MCP result exceeds item limit' },
          });
          return;
        }
      }
      listener(message);
    });
  return transport;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
