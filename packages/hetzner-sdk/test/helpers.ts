export interface RecordedRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: string;
}

export interface FakeResponse {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
}

/** A fetch replacement that records requests and answers from a handler. */
export function fakeFetch(handler: (req: RecordedRequest) => FakeResponse | Promise<FakeResponse>) {
  const calls: RecordedRequest[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req: RecordedRequest = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body as string | undefined,
    };
    calls.push(req);
    const res = await handler(req);
    const status = res.status ?? 200;
    const body = status === 204 || res.json === undefined ? null : JSON.stringify(res.json);
    return new Response(body, {
      status,
      headers: { "content-type": "application/json", ...res.headers },
    });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}
