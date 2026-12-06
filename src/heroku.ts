export type FetchFn = typeof fetch;

export class HerokuError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly herokuId?: string,
  ) {
    super(message);
    this.name = "HerokuError";
  }
}

export const HEROKU_API = "https://api.heroku.com";
// A stalled connection must not hang a tool call for good.
export const HTTP_TIMEOUT_MS = 30_000;

/**
 * Thin Platform API client. The token only ever travels in the Authorization
 * header: it is never placed in a URL, a process argument, or an error message.
 */
export class HerokuClient {
  constructor(
    private readonly token: string,
    private readonly fetchFn: FetchFn = fetch,
  ) {
    if (!token) throw new Error("Heroku API token is empty");
  }

  async request<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await this.fetchFn(url, {
      method,
      headers: {
        Accept: "application/vnd.heroku+json; version=3",
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    // 206 means a truncated list. Callers use lists to decide what is allowed,
    // so a partial answer must never be mistaken for the whole one.
    if (res.status === 206) {
      throw new HerokuError(`${method} ${redact(url)} returned a partial list (206)`, 206);
    }
    if (!res.ok) {
      const info = (json ?? {}) as { id?: string; message?: string };
      throw new HerokuError(
        `${method} ${redact(url)} failed: ${res.status} ${info.message ?? ""}`.trim(),
        res.status,
        info.id,
      );
    }
    return json as T;
  }

  get<T = unknown>(path: string): Promise<T> {
    return this.request<T>("GET", `${HEROKU_API}${path}`);
  }

  post<T = unknown>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", `${HEROKU_API}${path}`, body);
  }

  delete<T = unknown>(path: string): Promise<T> {
    return this.request<T>("DELETE", `${HEROKU_API}${path}`);
  }

  /** Fetches a URL that needs no Heroku credentials (e.g. a signed logplex URL). */
  async fetchText(url: string): Promise<string> {
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (!res.ok) throw new HerokuError(`GET ${redact(url)} failed: ${res.status}`, res.status);
    return res.text();
  }
}

/** Drops query strings, which carry signatures on logplex and tarball URLs. */
function redact(url: string): string {
  const q = url.indexOf("?");
  return q === -1 ? url : `${url.slice(0, q)}?<redacted>`;
}
