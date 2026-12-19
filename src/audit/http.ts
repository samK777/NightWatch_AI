/**
 * Minimal JSON-over-HTTP client shared by the SonarQube and GitHub clients. `fetch` is injected so tests can
 * pass a fake (test/audit/fake-http.ts) and nothing touches the network. Tokens are sent as Bearer headers and
 * are removed from every error message.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class HttpError extends Error {
  /** HTTP status, or null when no response arrived (network error, timeout, bad JSON). */
  readonly status: number | null;
  readonly url: string;
  constructor(message: string, status: number | null, url: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
  }
}

export type Query = Record<string, string | number | boolean | null | undefined>;

export interface JsonRequest {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  token?: string | null;
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
  /** Abort after this many milliseconds; default 30 s. */
  timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;

/** base + path + query; null and undefined query values are left out. */
export function buildUrl(base: string, path: string, query: Query = {}): string {
  const url = new URL(`${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`);
  for (const [k, v] of Object.entries(query)) {
    if (v !== null && v !== undefined) url.searchParams.set(k, String(v));
  }
  return url.toString();
}

function scrub(text: string, token: string | null | undefined): string {
  return token ? text.split(token).join("[REDACTED]") : text;
}

/** Sends one request and returns the parsed JSON body (null for an empty body). Throws HttpError otherwise. */
export async function requestJson<T = unknown>(
  fetchFn: FetchLike,
  base: string,
  path: string,
  req: JsonRequest = {},
): Promise<T> {
  const method = req.method ?? "GET";
  const url = buildUrl(base, path, req.query);
  const headers: Record<string, string> = { accept: "application/json", ...req.headers };
  if (req.token) headers.authorization = `Bearer ${req.token}`;
  let body: string | undefined;
  if (req.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(req.body);
  }

  let res: Response;
  try {
    res = await fetchFn(url, { method, headers, body, signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
  } catch (e) {
    const why = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    throw new HttpError(scrub(`${method} ${url} failed: ${why}`, req.token), null, url);
  }

  const text = await res.text();
  if (!res.ok) {
    const snippet = text.length > 300 ? `${text.slice(0, 300)}...` : text;
    throw new HttpError(scrub(`${method} ${url} -> HTTP ${res.status}: ${snippet}`, req.token), res.status, url);
  }
  if (text.trim() === "") return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(`${method} ${url} -> HTTP ${res.status}: response is not JSON`, null, url);
  }
}
