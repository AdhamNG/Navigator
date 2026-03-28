/**
 * MultiSet REST base URL.
 *
 * Root cause of “empty body HTTP 200” on deploy: `vite preview`’s `/api/multiset` proxy often
 * returns an empty body while still reporting 200. Relying on `VITE_*` env at build time is also
 * fragile on Render if vars are not applied to the build step.
 *
 * - **Dev** (`vite dev`): `/api/multiset` → Vite proxy (strips Origin; helps VPS in dev).
 * - **Production bundle** (`vite build`): `https://api.multiset.ai` — same as MultiSet’s browser M2M
 *   example (whitelist your origin for CORS):
 *   https://docs.multiset.ai/basics/rest-api-docs/authentication
 *
 * Optional override: set `VITE_MULTISET_API_URL` at build time (full origin, no trailing slash),
 * or a same-origin base like `https://your-proxy.example` / `/api/multiset` if you add a real proxy.
 *
 * @param {string} path Absolute path e.g. `/v1/m2m/token`
 * @returns {string} Full URL or same-origin path
 */
const MULTISET_PUBLIC_API = 'https://api.multiset.ai';

export function multisetApiUrl(path) {
  const p = path.startsWith('/') ? path : `/${path}`;
  const raw = import.meta.env.VITE_MULTISET_API_URL;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const base = raw.trim().replace(/\/$/, '');
    return `${base}${p}`;
  }
  if (import.meta.env.DEV) {
    return `/api/multiset${p}`;
  }
  return `${MULTISET_PUBLIC_API}${p}`;
}
