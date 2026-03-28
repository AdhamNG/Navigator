/**
 * Compact base64url encoding of editor scene for AR preview.
 * Prefer `?s=` query param — many apps strip the URL hash when sharing.
 */
function utf8ToBase64Url(json) {
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToUtf8(encoded) {
  let b64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * @param {{ v: number, items: Array<Record<string, unknown>> }} payload
 */
export function encodeScenePayload(payload) {
  return utf8ToBase64Url(JSON.stringify(payload));
}

/**
 * @param {string} encoded from URL hash
 * @returns {{ v: number, items: Array<Record<string, unknown>> }|null}
 */
function safeDecodeURIComponent(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function decodeScenePayload(encoded) {
  if (!encoded || typeof encoded !== 'string') return null;
  try {
    const raw = safeDecodeURIComponent(encoded.trim());
    const data = JSON.parse(base64UrlToUtf8(raw));
    if (!data || data.v !== 1 || !Array.isArray(data.items)) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * @param {URLSearchParams} searchParams from location.search
 * @param {string} hash e.g. location.hash
 */
export function decodeSceneFromLocation(searchParams, hash) {
  const fromQuery =
    decodeScenePayload(searchParams.get('s') || searchParams.get('scene') || '');
  if (fromQuery) return fromQuery;
  const hp = new URLSearchParams(hash.replace(/^#/, ''));
  return decodeScenePayload(hp.get('scene') || '');
}
