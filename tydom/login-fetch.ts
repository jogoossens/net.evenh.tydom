import https from 'https';

// Since a gateway firmware update (seen 2026-12-17 on a Tydom Home), the login
// GET on /mediation/client is only answered when it carries `Upgrade: websocket`;
// a plain GET gets no answer at all, so tydom-client's login hangs forever. Node's
// fetch refuses that header, so the login request is sent with https.request
// instead. tydom-client reads only `status` and `headers.get('www-authenticate')`
// of the response.

const LOGIN_PATH = '/mediation/client';
const TIMEOUT_MS = 10000;

const urlOf = (input: string | URL | Request): string => {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
};

const loginRequest = (url: string, init?: RequestInit): Promise<Response> =>
  new Promise((resolve, reject) => {
    const headers = { ...(init?.headers as Record<string, string>), Upgrade: 'websocket' };
    const req = https.request(url, { method: 'GET', headers, rejectUnauthorized: false }, (res) => {
      const responseHeaders: Record<string, string> = {};
      Object.entries(res.headers).forEach(([key, value]) => {
        if (typeof value === 'string') responseHeaders[key] = value;
      });
      res.resume();
      res.on('end', () => resolve(new Response(null, { status: res.statusCode ?? 0, headers: responseHeaders })));
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`No answer from ${url} within ${TIMEOUT_MS} ms`)));
    req.on('error', reject);
    req.end();
  });

/** Route tydom-client's login GET through https.request; every other fetch is untouched. */
export const installLoginFetch = (): void => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    return url.includes(LOGIN_PATH) ? loginRequest(url, init) : origFetch(input, init);
  }) as typeof fetch;
};
