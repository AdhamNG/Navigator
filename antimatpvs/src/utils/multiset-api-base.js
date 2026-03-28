/**
 * MultiSet REST base URL.
 * - Default `/api/multiset` → Vite dev/preview proxy (strips Origin; avoids some VPS 403s).
 * - Production on Render: set `VITE_MULTISET_API_URL=https://api.multiset.ai` at build time
 *   (see root `render.yaml`) and allow your site origin in the MultiSet developer portal (CORS).
 *
 * @param {string} path Absolute path e.g. `/v1/m2m/token`
 * @returns {string} Full URL or same-origin path
 */
export function multisetApiUrl(path) {
  const p = path.startsWith('/') ? path : `/${path}`;
  const raw = import.meta.env.VITE_MULTISET_API_URL;
  if (typeof raw === 'string' && raw.trim()) {
    return `${raw.trim().replace(/\/$/, '')}${p}`;
  }
  return `/api/multiset${p}`;
}
