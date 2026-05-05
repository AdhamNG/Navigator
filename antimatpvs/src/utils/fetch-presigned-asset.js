/**
 * Fetch bytes from a presigned S3 URL. Falls back to Vite POST /api/proxy-external-fetch
 * when the browser blocks cross-origin (typical on localhost).
 * @param {string} downloadUrl
 * @returns {Promise<ArrayBuffer|null>} null if proxy also fails (caller logs)
 */
export async function fetchPresignedAssetArrayBuffer(downloadUrl) {
  try {
    const direct = await fetch(downloadUrl);
    if (direct.ok) return await direct.arrayBuffer();
  } catch {
    /* CORS */
  }

  const proxyRes = await fetch('/api/proxy-external-fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: downloadUrl }),
  });

  if (!proxyRes.ok) {
    return null;
  }

  return await proxyRes.arrayBuffer();
}
