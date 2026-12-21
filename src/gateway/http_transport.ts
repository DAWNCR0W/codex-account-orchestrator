import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const HOP_BY_HOP = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"
];

export function connectionHeaders(connection: string | null | undefined): Set<string> {
  const extra = (connection ?? "").split(",").map((key) => key.trim().toLowerCase());
  return new Set([...HOP_BY_HOP, ...extra]);
}

/** A replayable request needs a bounded buffer, including for chunked uploads. */
export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  if (Number(req.headers["content-length"]) > limit) return undefined;

  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** Fetch may decompress error bodies, so enforce the limit on the decoded stream. */
export async function readErrorText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size).toString("utf8");
      size += value.byteLength;
      if (size > 64 * 1024) {
        await reader.cancel();
        return "upstream_error_body_too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function streamResponse(
  res: ServerResponse,
  upstream: Response,
  signal: AbortSignal,
  idleTimeoutMs: number
): Promise<void> {
  if (signal.aborted || res.headersSent || res.writableEnded || res.destroyed) {
    await upstream.body?.cancel();
    return;
  }

  const skip = connectionHeaders(upstream.headers.get("connection"));
  // Fetch transparently decompresses the body. Do not advertise the compressed
  // length or instruct the client to decompress the same bytes a second time.
  const encoding = upstream.headers.get("content-encoding");
  if (upstream.body && encoding && /^(gzip|x-gzip|deflate|br)$/i.test(encoding)) {
    skip.add("content-encoding");
    skip.add("content-length");
  }
  upstream.headers.forEach((value, key) => {
    if (!skip.has(key)) res.setHeader(key, value);
  });
  res.writeHead(upstream.status);
  if (!upstream.body) {
    res.end();
    return;
  }

  // Keep long-lived streams open while they make progress. Bound silent ones.
  const source = Readable.fromWeb(upstream.body);
  const idle = setTimeout(() => source.destroy(new Error("Upstream stream timed out.")), idleTimeoutMs);
  idle.unref();
  const reset = () => idle.refresh();
  source.on("data", reset);
  try {
    await pipeline(source, res, { signal });
  } finally {
    clearTimeout(idle);
    source.off("data", reset);
  }
}
