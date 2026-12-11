/**
 * Minimal headless ambient declarations for shared domain modules in `src/`
 * that check `typeof window !== 'undefined' ? window.lianhuaDesktop : undefined`
 * before falling back to standard Node.js `fetch` / filesystem runtime.
 */
interface HeadlessLegacyBridgeStub {
  request?: (payload: {
    requestId: string;
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    responseType?: 'text' | 'base64';
    redirect?: 'follow' | 'error' | 'manual';
  }) => Promise<{ status: number; body: string; contentType?: string }>;
  cancelModelRequest?: (requestId: string) => Promise<boolean>;
  downloadImage?: (remoteUrl: string) => Promise<string>;
}

interface Window {
  lianhuaDesktop?: HeadlessLegacyBridgeStub;
}
