// Shared guard for the paid-LLM API routes: API key check first, then a
// per-IP rate limit, then input size caps. Buckets live in memory, so they
// are per server instance.
const RATE_LIMIT_MAX_REQUESTS = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_BUCKETS_BEFORE_SWEEP = 10_000;

export const MAX_PROMPT_CHARS = 2000;
export const MAX_MESSAGES = 50;
export const MAX_CHAT_BODY_CHARS = 20_000;
// Byte caps: char limits at a worst-case 6 bytes each (4-byte UTF-8 or \uXXXX
// escape) give 120000 B (chat) and 12000 B (prompt); these caps leave room
// for the JSON envelope and cannot reject a body the char limits allow.
export const MAX_CHAT_BODY_BYTES = 131072;
export const MAX_PROMPT_BODY_BYTES = 32768;

const buckets = new Map<string, { count: number; resetAt: number }>();

export class ValidationError extends Error {}

function clientIp(request: Request): string {
  // x-real-ip is set by the platform (Vercel overwrites client values);
  // x-forwarded-for's first entry is client-controlled, so ignore it.
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

/** 500 response when the server API key is missing, else null. Run first. */
export function checkApiKey(): Response | null {
  if (!process.env.DEEPSEEK_API_KEY) {
    console.error('Missing DEEPSEEK_API_KEY environment variable');
    return Response.json({ error: 'Service unavailable' }, { status: 500 });
  }
  return null;
}

/** 403 unless the call comes from this app's own pages; browsers always send Origin on POST. */
export function checkSameOrigin(request: Request): Response | null {
  // request.url always says localhost under `next start`, so prefer Host.
  const host = request.headers.get('host') ?? new URL(request.url).host;
  try {
    if (new URL(request.headers.get('origin') ?? '').host === host) return null;
  } catch {
    // Missing or malformed Origin: refuse below.
  }
  return Response.json({ error: 'Forbidden' }, { status: 403 });
}

/** 429 response when the caller IP is over budget, else null. */
export function checkRateLimit(request: Request): Response | null {
  const now = Date.now();
  const ip = clientIp(request);
  const bucket = buckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    if (bucket) {
      // Renewal: delete then set so the bucket moves to the back.
      buckets.delete(ip);
    } else {
      // New key at the cap: evict from the front. Insertion order is
      // expiry order (one shared window), so expired entries go first,
      // then the oldest if still at the cap. O(1) amortised, no scan.
      while (buckets.size >= MAX_BUCKETS_BEFORE_SWEEP) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = buckets.get(oldestKey);
        buckets.delete(oldestKey);
        if (oldest && now < oldest.resetAt) break;
      }
    }
    buckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return null;
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX_REQUESTS) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return Response.json(
      { error: 'Too many requests, please try again later' },
      { status: 429, headers: { 'Retry-After': String(retryAfter) } },
    );
  }
  return null;
}

/**
 * Read and JSON-parse the request body, stopping as soon as it exceeds
 * maxBytes. Returns 413 when over the cap (without reading the rest) and
 * 400 for malformed JSON, matching the errors req.json() used to produce.
 */
export async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<{ body: unknown } | { error: Response }> {
  const reader = request.body?.getReader();
  if (!reader) {
    return {
      error: Response.json({ error: 'Invalid request body' }, { status: 400 }),
    };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return {
        error: Response.json({ error: 'Payload too large' }, { status: 413 }),
      };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { body: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return {
      error: Response.json({ error: 'Invalid request body' }, { status: 400 }),
    };
  }
}

/** Throw ValidationError when a string prompt exceeds the cap. */
export function assertPromptLength(prompt: string): void {
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new ValidationError(`Prompt must be at most ${MAX_PROMPT_CHARS} characters`);
  }
}

/** Throw ValidationError when a chat messages array is oversized. */
export function assertMessagesSize(messages: unknown[]): void {
  if (messages.length > MAX_MESSAGES) {
    throw new ValidationError(`At most ${MAX_MESSAGES} messages are allowed`);
  }
  if (JSON.stringify(messages).length > MAX_CHAT_BODY_CHARS) {
    throw new ValidationError('Messages exceed the size limit');
  }
}

/**
 * Map a caught route error to a safe client response: 400 for client
 * mistakes, generic 500 for config/upstream failures (logged server-side).
 */
export function toErrorResponse(error: unknown, logPrefix: string): Response {
  if (error instanceof ValidationError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof SyntaxError) {
    return Response.json({ error: 'Invalid request body' }, { status: 400 });
  }
  console.error(logPrefix, error);
  return Response.json({ error: 'Internal server error' }, { status: 500 });
}
