/**
 * MultiSet Map Download
 * 1. GET /v1/vps/map/{mapCode}  → get full map info (includes file keys)
 * 2. GET /v1/file?key={key}     → get pre-signed S3 URL
 * 3. Fetch GLB from S3 URL
 *
 * Fallback: tries to construct a conventional key from accountId + mapId.
 */
import { readJsonResponse } from '../utils/safe-json.js';
import { multisetApiUrl } from '../utils/multiset-api-base.js';
import { fetchPresignedAssetArrayBuffer } from '../utils/fetch-presigned-asset.js';

const MAP_INFO_URL = multisetApiUrl('/v1/vps/map');
const FILE_URL = multisetApiUrl('/v1/file');

/**
 * Download the map's 3D file (GLB).
 * @param {string} token  JWT bearer token
 * @param {string} mapCode  The MAP_* code
 * @returns {Promise<ArrayBuffer|null>}  GLB data or null if unavailable
 */
export async function downloadMapMesh(token, mapCode) {
  // Step 1: Get map info
  const mapInfoRes = await fetch(`${MAP_INFO_URL}/${encodeURIComponent(mapCode)}`, {
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (!mapInfoRes.ok) {
    const errText = await mapInfoRes.text().catch(() => '');
    console.warn(`Could not fetch map info (${mapInfoRes.status}):`, errText);
    throw new Error(`Failed to fetch map info (${mapInfoRes.status})`);
  }

  const mapInfo = await readJsonResponse(mapInfoRes);
  console.log('[multiset] map info:', JSON.stringify(mapInfo, null, 2));

  // Try to find a downloadable file key
  const meshKey = findMeshKey(mapInfo);

  if (!meshKey) {
    // Fallback: try to construct a conventional key
    const fallbackKey = buildFallbackKey(mapInfo);
    if (fallbackKey) {
      console.log('[multiset] trying fallback key:', fallbackKey);
      const result = await tryDownload(token, fallbackKey);
      if (result) return result;
    }

    console.warn('[multiset] no downloadable file found. Map info keys:', Object.keys(mapInfo));
    return null;
  }

  console.log('[multiset] mesh key:', meshKey);
  return await tryDownload(token, meshKey);
}

/**
 * Attempt to download a file by key → pre-signed URL → fetch.
 */
async function tryDownload(token, key) {
  const fileRes = await fetch(`${FILE_URL}?key=${encodeURIComponent(key)}`, {
    headers: { 'Authorization': `Bearer ${token}` },
  });

  if (!fileRes.ok) {
    console.warn(`File URL request failed (${fileRes.status}) for key: ${key}`);
    return null;
  }

  const fileData = await readJsonResponse(fileRes);
  console.log('[multiset] file response:', fileData);

  const downloadUrl = fileData.url || fileData.downloadUrl || fileData.signedUrl || fileData.presignedUrl;
  if (!downloadUrl) {
    console.warn('No download URL in file response:', fileData);
    return null;
  }

  const buf = await fetchPresignedAssetArrayBuffer(downloadUrl);
  if (!buf) {
    console.warn('GLB download failed (direct + /api/proxy-external-fetch). Is `npm run dev` running?');
  }
  return buf;
}

/**
 * Search the map info object for a GLB/mesh file key.
 * Tries multiple known response shapes.
 */
function findMeshKey(info) {
  const candidates = [];

  // Direct fields
  pushIfFile(candidates, info.meshKey);
  pushIfFile(candidates, info.meshFileKey);
  pushIfFile(candidates, info.mesh?.key);
  pushIfFile(candidates, info.mesh?.fileKey);
  pushIfFile(candidates, info.glbKey);
  pushIfFile(candidates, info.fileKey);

  // Nested under map data
  pushIfFile(candidates, info.data?.meshKey);
  pushIfFile(candidates, info.map?.meshKey);

  // offlineBundle
  pushIfFile(candidates, info.offlineBundle?.meshKey);
  pushIfFile(candidates, info.offlineBundle?.key);
  pushIfFile(candidates, info.offlineBundle?.glbKey);

  // files array
  if (Array.isArray(info.files)) {
    for (const f of info.files) {
      pushIfFile(candidates, f?.key || f?.path || f?.name || f?.url);
    }
  }

  // Deep search: collect any GLB/GLTF-like strings
  deepCollectGlb(info, candidates);

  return chooseBestMeshCandidate(candidates);
}

/**
 * Try to construct a conventional MultiSet file key from map metadata.
 * Format: {accountId}/{mapId}/Mesh/TexturedMesh.glb
 */
function buildFallbackKey(info) {
  const accountId = info.accountId || info.account_id || info.userId || info.user_id;
  const mapId = info._id || info.id || info.mapId || info.map_id;

  if (accountId && mapId) {
    return `${accountId}/${mapId}/Mesh/TexturedMesh.glb`;
  }
  return null;
}

/**
 * Recursively search an object for string values that look like GLB file keys.
 */
function deepCollectGlb(obj, out, depth = 0) {
  if (depth > 5 || !obj || typeof obj !== 'object') return;
  for (const val of Object.values(obj)) {
    if (typeof val === 'string') {
      pushIfFile(out, val);
    } else if (val && typeof val === 'object') {
      deepCollectGlb(val, out, depth + 1);
    }
  }
}

function pushIfFile(out, value) {
  if (!value || typeof value !== 'string') return;
  const lower = value.toLowerCase();
  if (lower.endsWith('.glb') || lower.endsWith('.gltf') || lower.includes('/mesh/')) {
    out.push(value);
  }
}

function chooseBestMeshCandidate(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const unique = [...new Set(candidates.filter(Boolean))];
  if (unique.length === 0) return null;

  const score = (path) => {
    const p = String(path).toLowerCase();
    let s = 0;
    if (p.endsWith('.glb')) s += 6;
    if (p.endsWith('.gltf')) s += 4;
    if (p.includes('textured')) s += 120;
    if (p.includes('texture')) s += 100;
    if (p.includes('albedo') || p.includes('diffuse') || p.includes('color')) s += 60;
    if (p.includes('/mesh/')) s += 15;
    if (p.includes('pointcloud') || p.includes('pcd')) s -= 80;
    if (p.includes('navmesh') || p.includes('collision') || p.includes('occlusion')) s -= 90;
    return s;
  };

  unique.sort((a, b) => score(b) - score(a));
  const picked = unique[0] || null;
  console.log('[multiset] mesh candidates:', unique);
  console.log('[multiset] selected mesh key:', picked);
  return picked;
}
