// GET a JSON API with node:http/https (not fetch(), which costs ~50 MB more memory).
// Error messages never include the URL, because API keys travel in the query string.
import http from 'node:http';
import https from 'node:https';

export const getJson = (url: string, headers: Record<string, string> = {}, timeoutMs = 60_000) =>
  requestJson('GET', url, undefined, headers, timeoutMs);

export const postJson = (url: string, body: unknown, headers: Record<string, string> = {}, timeoutMs = 60_000) =>
  requestJson('POST', url, JSON.stringify(body), { 'content-type': 'application/json', ...headers }, timeoutMs);

function apiMessage(body: string): string {
  let message: unknown;
  try {
    message = (JSON.parse(body) as { error?: { message?: unknown } })?.error?.message;
  } catch {
    return '';
  }
  if (typeof message !== 'string' || !message) return '';
  return `: ${message.replace(/key=[^&\s"]+/g, 'key=[removed]').slice(0, 200)}`;
}

function requestJson(
  method: 'GET' | 'POST',
  url: string,
  body: string | undefined,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<unknown> {
  const client = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(
      url,
      { method, agent: false, timeout: timeoutMs, headers: { 'user-agent': 'VextoPulse/2.0 (+https://status.vexto.app)', ...headers } },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        if (status < 200 || status >= 300) {
          // Keep the API's own error message (e.g. why Lighthouse failed), short and with keys removed.
          res.on('data', (c: Buffer) => chunks.length < 4 && chunks.push(c));
          res.on('end', () => reject(new Error(`HTTP ${status}${apiMessage(Buffer.concat(chunks).toString('utf8'))}`)));
          return res.on('error', () => reject(new Error(`HTTP ${status}`)));
        }
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('Invalid JSON'));
          }
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`Timed out after ${timeoutMs / 1000}s`)));
    req.on('error', reject);
    req.end(body);
  });
}
