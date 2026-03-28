/**
 * Parse a fetch Response as JSON without throwing on empty or non-JSON bodies.
 * @param {Response} res
 * @param {{ allowEmpty?: boolean }} [options]  If true, empty body returns null (e.g. some REST writes).
 */
export async function readJsonResponse(res, options = {}) {
  const { allowEmpty = false } = options;
  const text = await res.text();
  const trimmed = (text ?? '').trim();
  if (!trimmed) {
    if (allowEmpty) return null;
    const st = (res.statusText || '').trim();
    const statusBit = st ? `${res.status} ${st}` : String(res.status);
    throw new Error(
      `Empty response body (HTTP ${statusBit}). If this is MultiSet auth, the /api/multiset proxy may be dropping the body on your host — set VITE_MULTISET_API_URL=https://api.multiset.ai at build time and whitelist this site in the MultiSet portal (CORS).`,
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(
      `Expected JSON but got (${res.status}): ${trimmed.slice(0, 160)}${trimmed.length > 160 ? '…' : ''}`,
    );
  }
}
