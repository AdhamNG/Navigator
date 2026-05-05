/**
 * Presigned S3 GLB URLs often lack CORS for http://localhost — browser fetch fails.
 * This Vite middleware fetches the URL server-side (dev + preview only).
 */

/** @param {string} hostname */
function isAllowedDownloadHost(hostname) {
  const h = hostname.toLowerCase();
  return (
    h.endsWith('.amazonaws.com') ||
    h.endsWith('.amazon.com') ||
    h.endsWith('.cloudfront.net')
  );
}

function install(middlewares) {
  middlewares.use(async (req, res, next) => {
    const pathOnly = (req.url || '').split('?')[0];
    if (pathOnly !== '/api/proxy-external-fetch') {
      next();
      return;
    }

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.end('Method Not Allowed');
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain');
      res.end('Invalid JSON body');
      return;
    }

    const url = body?.url;
    if (typeof url !== 'string' || !url.startsWith('https://')) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain');
      res.end('Expected { "url": "https://..." }');
      return;
    }

    let u;
    try {
      u = new URL(url);
    } catch {
      res.statusCode = 400;
      res.end('Bad URL');
      return;
    }

    if (!isAllowedDownloadHost(u.hostname)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/plain');
      res.end('URL host not allowed (S3 / CloudFront only)');
      return;
    }

    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'navme-vite-proxy/1.0' },
      });
      const ct = r.headers.get('content-type') || 'application/octet-stream';
      if (!r.ok) {
        const errText = await r.text().catch(() => '');
        res.statusCode = r.status;
        res.setHeader('Content-Type', 'text/plain');
        res.end(errText.slice(0, 2000) || r.statusText);
        return;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      res.statusCode = 200;
      res.setHeader('Content-Type', ct);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Length', String(buf.length));
      res.end(buf);
    } catch (e) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain');
      res.end(String(e?.message || e));
    }
  });
}

/** @returns {import('vite').Plugin} */
export function externalFetchProxyPlugin() {
  return {
    name: 'external-fetch-proxy',
    configureServer(server) {
      install(server.middlewares);
    },
    configurePreviewServer(server) {
      install(server.middlewares);
    },
  };
}
