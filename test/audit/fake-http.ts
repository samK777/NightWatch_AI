/**
 * A scripted stand-in for `fetch`, used by the audit tests so SonarQube and GitHub calls never reach the
 * network. Register routes with `on(method, path, handler)`; every call is recorded in `calls`. An unmatched
 * request gets HTTP 404 so a missing route shows up as a failure, not a hang.
 */
import type { FetchLike } from "../../src/audit/http.ts";

export interface RecordedCall {
  method: string;
  url: URL;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  /** Parsed JSON body, the raw string when it is not JSON, or undefined when there is none. */
  body: unknown;
}

export interface FakeResponse {
  status?: number;
  /** Sent as JSON. */
  json?: unknown;
  /** Sent as-is when `json` is absent. */
  text?: string;
}

export type FakeHandler = (call: RecordedCall) => FakeResponse | Promise<FakeResponse>;

interface Route {
  method: string;
  path: string | RegExp;
  handler: FakeHandler;
}

export class FakeHttp {
  readonly calls: RecordedCall[] = [];
  readonly #routes: Route[] = [];

  /** Matches the URL path exactly (string) or by pattern (RegExp); later routes win over earlier ones. */
  on(method: string, path: string | RegExp, handler: FakeHandler | FakeResponse): this {
    const h: FakeHandler = typeof handler === "function" ? handler : () => handler;
    this.#routes.unshift({ method: method.toUpperCase(), path, handler: h });
    return this;
  }

  /** Calls whose URL path matches. */
  callsTo(path: string | RegExp): RecordedCall[] {
    return this.calls.filter((c) => (typeof path === "string" ? c.url.pathname === path : path.test(c.url.pathname)));
  }

  readonly fetch: FetchLike = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    let body: unknown;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: RecordedCall = { method, url: new URL(url), headers, body };
    this.calls.push(call);

    const route = this.#routes.find(
      (r) =>
        r.method === method &&
        (typeof r.path === "string" ? r.path === call.url.pathname : r.path.test(call.url.pathname)),
    );
    if (!route) {
      return new Response(JSON.stringify({ errors: [{ msg: `no fake route for ${method} ${call.url.pathname}` }] }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    const r = await route.handler(call);
    const status = r.status ?? 200;
    if (r.json !== undefined) {
      return new Response(JSON.stringify(r.json), { status, headers: { "content-type": "application/json" } });
    }
    return new Response(status === 204 ? null : (r.text ?? ""), { status });
  };
}
