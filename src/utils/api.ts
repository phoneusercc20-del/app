/**
 * Resolves REST API and WebSocket URLs against an optional external sync
 * backend (e.g., Cloudflare Workers Free Plan) set via VITE_SYNC_SERVER_URL.
 * When unset, defaults to same-origin paths so single-server hosting works
 * out of the box.
 */
export function resolveApiUrl(path: string, configuredBase?: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const trimmed = configuredBase?.trim();
  if (!trimmed) {
    return normalizedPath;
  }
  const url = new URL(trimmed);
  url.pathname = normalizedPath;
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function resolveWsUrl(path: string, configuredBase: string | undefined, pageLocation: { protocol: string; host: string }): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const trimmed = configuredBase?.trim();
  if (trimmed) {
    const url = new URL(trimmed);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = normalizedPath;
    url.search = '';
    url.hash = '';
    return url.toString();
  }
  const proto = pageLocation.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${pageLocation.host}${normalizedPath}`;
}

export function apiUrl(path: string): string {
  return resolveApiUrl(path, import.meta.env.VITE_SYNC_SERVER_URL as string | undefined);
}

export function wsUrl(path = '/ws'): string {
  return resolveWsUrl(
    path,
    import.meta.env.VITE_SYNC_SERVER_URL as string | undefined,
    window.location
  );
}
