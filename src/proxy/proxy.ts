export function parseProxyUrls(raw?: string): string[] {
  const value = raw?.trim();
  if (!value) return [];
  try {
    const values: unknown = value.startsWith('[') ? JSON.parse(value) : [value];
    if (!Array.isArray(values)) throw new Error();
    return [...new Set(values.map((item: unknown) => {
      if (typeof item !== 'string') throw new Error();
      const url = new URL(item);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
      return url.href;
    }))];
  } catch {
    throw new Error('Invalid proxy configuration');
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function createProxyFetch(raw?: string, request: typeof fetch = fetch): typeof fetch {
  const proxies = parseProxyUrls(raw);
  if (!proxies.length) return request;
  const active = new Map<string, { index: number; checked: number }>();
  const proxyFetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const original = input instanceof Request ? input : undefined;
    const origin = new URL(original?.url ?? String(input)).origin;
    const signal = init?.signal ?? original?.signal;
    const safe = SAFE_METHODS.has((init?.method ?? original?.method ?? 'GET').toUpperCase());
    const previous = active.get(origin);
    const start = previous?.index ?? 0;
    for (let offset = 0; offset < proxies.length; offset++) {
      signal?.throwIfAborted();
      const index = (start + offset) % proxies.length;
      const proxy = proxies[index]!;
      if (!safe && proxies.length > 1 && (previous?.index !== index || Date.now() - previous.checked > 30_000)) {
        const timeout = AbortSignal.timeout(3_000);
        try {
          const probe = await request(origin, {
            method: 'HEAD', redirect: 'manual', proxy,
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          });
          await probe.body?.cancel().catch(() => undefined);
          if (probe.status === 407) continue;
        } catch {
          continue;
        }
      }

      const timeout = AbortSignal.timeout(safe ? 10_000 : 60_000);
      try {
        const response = await request(input, {
          ...init, proxy, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (response.status !== 407) {
          active.set(origin, { index, checked: Date.now() });
          return response;
        }
        await response.body?.cancel().catch(() => undefined);
      } catch {
        signal?.throwIfAborted();
        if (!safe) {
          // A write or billed request may already have reached its destination.
          active.set(origin, { index: (index + 1) % proxies.length, checked: 0 });
          throw new Error('Proxied request failed');
        }
      }
    }
    signal?.throwIfAborted();
    active.delete(origin);
    throw new Error('No proxy could reach the destination');
  };
  return Object.assign(proxyFetch, { preconnect: request.preconnect });
}
