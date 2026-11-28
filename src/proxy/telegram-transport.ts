function parseProxyUrls(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];

  try {
    const values: unknown = raw.trim().startsWith('[') ? JSON.parse(raw) : [raw];
    if (!Array.isArray(values)) throw new Error();

    return values.map((value: unknown) => {
      if (typeof value !== 'string') throw new Error();
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
      return url.href;
    });
  } catch {
    // Proxy URLs can contain credentials.
    throw new Error('Invalid Telegram proxy configuration');
  }
}

export function createTelegramFetch(rawProxy?: string, request: typeof fetch = fetch) {
  const proxies = parseProxyUrls(rawProxy);
  let index = 0;

  return async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
    if (new URL(url).origin !== 'https://api.telegram.org') {
      throw new Error('Unexpected Telegram origin');
    }

    // grammY's Node adapter supplies a polyfill signal; Bun needs a native one.
    const original = init.signal;
    let signal = original;
    if (original && !(original instanceof AbortSignal)) {
      const polyfill = original as AbortSignal;
      const controller = new AbortController();
      if (polyfill.aborted) controller.abort();
      else polyfill.addEventListener('abort', () => controller.abort(), { once: true });
      signal = controller.signal;
    }

    const deadline = AbortSignal.timeout(40_000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const selected = index;
    try {
      return await request(url, {
        ...init,
        signal: requestSignal,
        redirect: 'error',
        ...(proxies.length ? { proxy: proxies[selected] } : {}),
      });
    } catch {
      // A mutating request may have reached Telegram. Rotate for the next
      // call and let grammY retry safe polling and startup requests.
      if (!signal?.aborted && proxies.length && selected === index) {
        index = (index + 1) % proxies.length;
      }
      throw new Error('Telegram request failed');
    }
  };
}
