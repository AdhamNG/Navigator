/**
 * AR Preview Engine
 *
 * Standalone WebAR module for mobile live-preview.
 * - Opens rear camera as video background
 * - Renders Three.js scene on top (transparent overlay)
 * - Runs MultiSet VPS localization loop (captures JPEG frames, POSTs to /v1/vps/map/query-form)
 * - On successful localization, places the 3D anchor at the returned pose
 * - Smooth pose transitions via lerp/slerp
 *
 * Designed to work WITHOUT Zappar SDK — pure getUserMedia + Three.js + MultiSet REST API.
 */
import '../utils/patch-response-json.js';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { readJsonResponse } from '../utils/safe-json.js';
import { multisetApiUrl } from '../utils/multiset-api-base.js';
import { fetchPresignedAssetArrayBuffer } from '../utils/fetch-presigned-asset.js';
import { createPrimitiveMeshForAR, PREVIEW_SYNC_TYPES } from './scene-primitives.js';

/** Matches MultiSet REST (see https://docs.multiset.ai/basics/rest-api-docs/map-query ) */
const VPS_QUERY_SINGLE = multisetApiUrl('/v1/vps/map/query-form');
const VPS_QUERY_SINGLE_ALT = multisetApiUrl('/v1/vps/map/query-form');
const TOKEN_URL = multisetApiUrl('/v1/m2m/token');
const MAP_INFO_URL = multisetApiUrl('/v1/vps/map');
const FILE_URL = multisetApiUrl('/v1/file');

const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _targetPos = new THREE.Vector3();
const _targetQuat = new THREE.Quaternion();
const _poseYawFix = new THREE.Quaternion();
const _axisY = new THREE.Vector3(0, 1, 0);
/** VPS returns camera-in-map; we need map-to-camera to draw map geometry with camera at origin. */
const _camQuatInMap = new THREE.Quaternion();
const _scratchPos = new THREE.Vector3();
const _eulerTmp = new THREE.Euler(0, 0, 0, 'YXZ');

/**
 * Camera requires a [secure context](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia).
 * On http://192.168.x.x, `navigator.mediaDevices` is often undefined — use HTTPS (tunnel) or localhost.
 */
function getCameraStream(constraints) {
  if (navigator.mediaDevices?.getUserMedia) {
    return navigator.mediaDevices.getUserMedia(constraints);
  }

  const legacy =
    navigator.getUserMedia ||
    navigator.webkitGetUserMedia ||
    navigator.mozGetUserMedia ||
    navigator.msGetUserMedia;

  if (legacy) {
    return new Promise((resolve, reject) => {
      legacy.call(navigator, constraints, resolve, reject);
    });
  }

  const isLocalhost =
    location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  const secure =
    (typeof window.isSecureContext === 'boolean' && window.isSecureContext) ||
    location.protocol === 'https:' ||
    isLocalhost;

  if (!secure) {
    throw new Error(
      'Camera blocked: this page is not secure (HTTP on a network IP). Use an HTTPS link (e.g. npm run tunnel + the trycloudflare URL), deploy to Render, or open preview on the same PC via http://localhost:3000.',
    );
  }

  throw new Error(
    'Camera API not available (navigator.mediaDevices missing). Try Chrome or Safari, avoid in-app browsers, and ensure the site uses HTTPS except on localhost.',
  );
}

export class ARPreview {
  constructor(container, config) {
    this.container = container;
    this.mapCode = config.mapCode || '';
    this.clientId = config.clientId || '';
    this.clientSecret = config.clientSecret || '';
    this.token = null;

    this.video = null;
    this.videoStream = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.anchor = null;
    this.clock = new THREE.Clock();

    this.localized = false;
    this.localizing = false;
    this.lastLocalizeTime = 0;
    this.localizeInterval = 2000;
    this.relocalizeInterval = 15000;
    this.minConfidence = 0.5;
    this.hasEverLocalized = false;

    this._captureCanvas = null;
    this._captureCtx = null;
    this._disposed = false;

    this.onStatus = config.onStatus || (() => {});
    this.onLocalized = config.onLocalized || (() => {});
    this.onError = config.onError || (() => {});
    /** @type {{ v: number, items: Array<{t:string,p:number[],r:number[],s:number[],c:string}> }|null} */
    this.editorSceneBundle = config.editorScene && config.editorScene.items ? config.editorScene : null;
    /** Extra world Y rotation (degrees) applied to VPS anchor quaternion — try 180 if content localizes but stays invisible (Three camera looks down -Z). */
    this._mapYawExtraRad = THREE.MathUtils.degToRad(Number(config.mapYawExtraDeg) || 0);
    /**
     * MultiSet returns device pose in map frame. Default `inverse` applies map→camera so mesh + editor objects appear in view.
     * Use `direct` only if debugging a different API shape (?pose=direct).
     */
    this._poseModeDirect = config.poseMode === 'direct';
  }

  async start() {
    try {
      this.onStatus('Authenticating…');
      await this._authenticate();

      this.onStatus('Starting camera…');
      await this._initCamera();

      this.onStatus('Setting up 3D…');
      this._initThreeScene();

      this.onStatus('Loading map mesh…');
      await this._loadMapMesh();

      if (this.editorSceneBundle) {
        this._loadEditorOverlay(this.editorSceneBundle);
      } else {
        console.warn(
          '[ar-preview] No editor scene in URL. In NavMe Editor click Live Preview after adding objects so the link includes ?s=… (scene data).',
        );
      }

      this.onStatus('Ready — point at mapped area');
      this._startRenderLoop();
      this._startLocalizationLoop();
    } catch (err) {
      console.error('[ar-preview]', err);
      this.onError(err.message || String(err));
    }
  }

  dispose() {
    this._disposed = true;
    if (this.videoStream) {
      this.videoStream.getTracks().forEach(t => t.stop());
    }
    if (this.renderer) {
      this.renderer.dispose();
    }
  }

  async _authenticate() {
    const basic = btoa(`${this.clientId}:${this.clientSecret}`);
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basic}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clientId: this.clientId, clientSecret: this.clientSecret }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Auth failed (${res.status}): ${body || res.statusText}`);
    }
    const data = await readJsonResponse(res);
    this.token = data.token || data.access_token;
    if (!this.token) throw new Error('No token in auth response');
  }

  async _initCamera() {
    const constraints = {
      video: {
        facingMode: 'environment',
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    };
    this.videoStream = await getCameraStream(constraints);
    this.video = document.createElement('video');
    this.video.srcObject = this.videoStream;
    this.video.setAttribute('playsinline', '');
    this.video.setAttribute('autoplay', '');
    this.video.muted = true;
    this.video.className = 'ar-video-bg';
    this.container.appendChild(this.video);
    this.video.playsInline = true;
    await new Promise((resolve) => {
      if (this.video.readyState >= 2) resolve();
      else {
        this.video.addEventListener('loadeddata', () => resolve(), { once: true });
        setTimeout(resolve, 4000);
      }
    });
    let playErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await this.video.play();
        playErr = null;
        break;
      } catch (e) {
        playErr = e;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    if (playErr) {
      throw new Error(
        `Camera preview blocked (${playErr.message || playErr}). Tap Retry, use Safari (not in-app browser), and allow camera/mic for this site.`,
      );
    }
  }

  _initThreeScene() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.domElement.className = 'ar-three-canvas';
    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();

    const track = this.videoStream.getVideoTracks()[0];
    if (!track) {
      throw new Error('Camera stream has no video track.');
    }
    const settings = track.getSettings();
    const vw = settings.width > 0 ? settings.width : 1280;
    const vh = settings.height > 0 ? settings.height : 720;
    let fovY =
      2 * Math.atan((vh / 2) / ((vw / 2) / Math.tan(Math.PI / 6))) * (180 / Math.PI);
    if (!Number.isFinite(fovY) || fovY < 35 || fovY > 130) {
      fovY = 72;
    }

    const aspect = w / Math.max(h, 1);
    this.camera = new THREE.PerspectiveCamera(fovY, aspect, 0.05, 2500);
    this.camera.position.set(0, 0, 0);

    const ambient = new THREE.AmbientLight(0xffffff, 0.7);
    this.scene.add(ambient);
    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(5, 10, 5);
    this.scene.add(dirLight);

    this.anchor = new THREE.Group();
    this.anchor.name = 'VPSAnchor';
    this.anchor.visible = false;
    this.scene.add(this.anchor);

    window.addEventListener('resize', this._onResize.bind(this));
  }

  _onResize() {
    if (!this.renderer || !this.camera) return;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  async _loadMapMesh() {
    try {
      const mapInfoRes = await fetch(`${MAP_INFO_URL}/${encodeURIComponent(this.mapCode)}`, {
        headers: { 'Authorization': `Bearer ${this.token}` },
      });
      if (!mapInfoRes.ok) {
        this.onStatus('No map mesh found — VPS-only mode');
        return;
      }
      const mapInfo = await readJsonResponse(mapInfoRes);
      const meshKey = this._findMeshKey(mapInfo);
      if (!meshKey) {
        this.onStatus('No mesh in map — VPS-only mode');
        return;
      }

      const fileRes = await fetch(`${FILE_URL}?key=${encodeURIComponent(meshKey)}`, {
        headers: { 'Authorization': `Bearer ${this.token}` },
      });
      if (!fileRes.ok) return;
      const fileData = await readJsonResponse(fileRes);
      const downloadUrl = fileData.url || fileData.downloadUrl || fileData.signedUrl || fileData.presignedUrl;
      if (!downloadUrl) return;

      const glbBuffer = await fetchPresignedAssetArrayBuffer(downloadUrl);
      if (!glbBuffer) return;

      const loader = new GLTFLoader();
      const gltf = await new Promise((resolve, reject) => {
        loader.parse(glbBuffer, '', resolve, reject);
      });
      gltf.scene.name = 'MapMesh';

      /** Keep source materials/colors and only apply AR-safe tweaks (no forced gray replacement). */
      gltf.scene.traverse((child) => {
        if (child.isPoints && child.geometry) {
          const hasVC = !!child.geometry?.attributes?.color;
          const src = child.material;
          const srcColor = src?.color?.getHex?.() ?? 0xffffff;
          child.material = new THREE.PointsMaterial({
            color: srcColor,
            vertexColors: hasVC || !!src?.vertexColors,
            size: src?.size ?? 0.02,
            transparent: src?.transparent ?? false,
            opacity: src?.opacity ?? 1,
            depthTest: true,
            depthWrite: false,
            sizeAttenuation: true,
          });
          child.renderOrder = 2;
          return;
        }
        if (child.isLine && child.geometry) {
          const src = child.material;
          const srcColor = src?.color?.getHex?.() ?? 0xaaaaaa;
          child.material = new THREE.LineBasicMaterial({
            color: srcColor,
            transparent: src?.transparent ?? false,
            opacity: src?.opacity ?? 1,
            depthTest: true,
            depthWrite: false,
          });
          child.renderOrder = 2;
          return;
        }
        if (!child.isMesh || !child.material || !child.geometry) return;
        const tuneMaterial = (old) => {
          const hasVC = !!child.geometry?.attributes?.color;
          if (hasVC && old.vertexColors !== true) {
            old.vertexColors = true;
          }
          old.side = THREE.DoubleSide;
          old.depthWrite = false;
          old.depthTest = true;
          old.needsUpdate = true;
          return old;
        };
        if (Array.isArray(child.material)) {
          child.material = child.material.map(tuneMaterial);
        } else {
          child.material = tuneMaterial(child.material);
        }
        child.renderOrder = 2;
      });

      this.anchor.add(gltf.scene);
    } catch (err) {
      console.warn('[ar-preview] mesh load:', err.message);
    }
  }

  /**
   * Recreate Add-menu primitives from the editor (same anchor space as VPS / map mesh).
   */
  _loadEditorOverlay(bundle) {
    if (!bundle?.items?.length || !this.anchor) return;
    let n = 0;
    for (const it of bundle.items) {
      const type = it.t;
      if (!type) continue;

      if (type === 'route') {
        const o = it.o || [0, 0, 0];
        const d = it.d || [1, 0, 1];
        const oV = new THREE.Vector3(Number(o[0]) || 0, Number(o[1]) || 0, Number(o[2]) || 0);
        const dV = new THREE.Vector3(Number(d[0]) || 0, Number(d[1]) || 0, Number(d[2]) || 0);
        const pts =
          Array.isArray(it.path) && it.path.length >= 2
            ? it.path.map((p) => new THREE.Vector3(Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0))
            : [oV, dV];
        const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
        const line = new THREE.Line(
          lineGeo,
          new THREE.LineBasicMaterial({ color: 0x00aaff, depthTest: false, transparent: true, opacity: 0.95 }),
        );
        line.renderOrder = 998;
        line.name = `Editor_route_${n}`;
        this.anchor.add(line);

        const addMarker = (pos, col) => {
          const m = new THREE.Mesh(
            new THREE.SphereGeometry(0.28, 16, 16),
            new THREE.MeshBasicMaterial({
              color: col,
              depthTest: false,
              transparent: true,
              opacity: 0.9,
            }),
          );
          m.position.copy(pos);
          m.renderOrder = 997;
          this.anchor.add(m);
        };
        addMarker(oV, 0x00ff88);
        addMarker(dV, 0xff3366);
        n++;
        continue;
      }

      if (type === 'crumbs' && Array.isArray(it.path) && it.path.length >= 2) {
        const pathVecs = it.path.map(
          (p) => new THREE.Vector3(Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0),
        );
        const step = Math.max(1, Math.floor(pathVecs.length / 28));
        for (let i = 0; i < pathVecs.length; i += step) {
          const m = new THREE.Mesh(
            new THREE.SphereGeometry(0.06, 8, 8),
            new THREE.MeshBasicMaterial({
              color: 0xffffff,
              depthTest: false,
              transparent: true,
              opacity: 0.85,
            }),
          );
          m.position.copy(pathVecs[i]);
          m.renderOrder = 996;
          this.anchor.add(m);
        }
        n++;
        continue;
      }

      if (PREVIEW_SYNC_TYPES.has(type)) {
        const mesh = createPrimitiveMeshForAR(type, it.c);
        if (!mesh) continue;
        const p = it.p || [0, 0, 0];
        const r = it.r || [0, 0, 0];
        const s = it.s || [1, 1, 1];
        mesh.position.set(Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0);
        mesh.rotation.set(Number(r[0]) || 0, Number(r[1]) || 0, Number(r[2]) || 0);
        mesh.scale.set(Number(s[0]) || 1, Number(s[1]) || 1, Number(s[2]) || 1);
        mesh.name = `Editor_${type}_${n++}`;
        this.anchor.add(mesh);
      }
    }
    if (n > 0) {
      console.info(`[ar-preview] Loaded ${n} editor layer(s) into VPS anchor`);
    }
  }

  _findMeshKey(mapInfo) {
    const candidates = [];
    const directKeys = [
      'file',
      'meshFile',
      'glbFile',
      'modelFile',
      'download',
      'meshKey',
      'meshFileKey',
      'glbKey',
      'fileKey',
    ];
    for (const key of directKeys) {
      this._pushMeshCandidate(candidates, mapInfo[key]);
    }
    this._pushMeshCandidate(candidates, mapInfo.mesh?.key);
    this._pushMeshCandidate(candidates, mapInfo.mesh?.fileKey);
    this._pushMeshCandidate(candidates, mapInfo.offlineBundle?.meshKey);
    this._pushMeshCandidate(candidates, mapInfo.offlineBundle?.key);
    this._pushMeshCandidate(candidates, mapInfo.offlineBundle?.glbKey);

    if (Array.isArray(mapInfo.files)) {
      for (const f of mapInfo.files) {
        this._pushMeshCandidate(candidates, f?.key || f?.path || f?.name || f?.url);
      }
    } else if (mapInfo.files && typeof mapInfo.files === 'object') {
      for (const v of Object.values(mapInfo.files)) {
        this._pushMeshCandidate(candidates, v);
      }
    }

    this._collectMeshCandidatesDeep(mapInfo, candidates);
    return this._chooseBestMeshCandidate(candidates);
  }

  _pushMeshCandidate(out, value) {
    if (!value || typeof value !== 'string') return;
    const lower = value.toLowerCase();
    if (lower.endsWith('.glb') || lower.endsWith('.gltf') || lower.includes('/mesh/')) {
      out.push(value);
    }
  }

  _collectMeshCandidatesDeep(obj, out, depth = 0) {
    if (depth > 5 || !obj || typeof obj !== 'object') return;
    for (const val of Object.values(obj)) {
      if (typeof val === 'string') {
        this._pushMeshCandidate(out, val);
      } else if (val && typeof val === 'object') {
        this._collectMeshCandidatesDeep(val, out, depth + 1);
      }
    }
  }

  _chooseBestMeshCandidate(candidates) {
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
    console.log('[ar-preview] mesh candidates:', unique);
    console.log('[ar-preview] selected mesh key:', picked);
    return picked;
  }

  _startRenderLoop() {
    const render = () => {
      if (this._disposed) return;
      requestAnimationFrame(render);

      if (this.localized) {
        const dt = this.clock.getDelta();
        const step = Math.min(1, dt * 3.0);
        _pos.copy(this.anchor.position).lerp(_targetPos, step);
        _quat.copy(this.anchor.quaternion).slerp(_targetQuat, step);
        this.anchor.position.copy(_pos);
        this.anchor.quaternion.copy(_quat);
      }

      this.renderer.render(this.scene, this.camera);
    };
    render();
  }

  _startLocalizationLoop() {
    const tick = async () => {
      if (this._disposed) return;

      const now = performance.now();
      const interval = this.localized ? this.relocalizeInterval : this.localizeInterval;

      if (now - this.lastLocalizeTime >= interval && !this.localizing) {
        await this._tryLocalize();
      }

      setTimeout(tick, 500);
    };
    tick();
  }

  async _tryLocalize() {
    if (!this.video || this.video.readyState < 2) return;
    this.localizing = true;

    try {
      const blob = await this._captureFrame();
      if (!blob || blob.size < 100) {
        this.localizing = false;
        return;
      }

      const vw = this.video.videoWidth;
      const vh = this.video.videoHeight;
      if (vw < 8 || vh < 8) {
        this.localizing = false;
        return;
      }
      const focalLength = (vw / 2) / Math.tan(Math.PI / 6);

      const fd = buildLocalizeFormData(blob, this.mapCode, vw, vh, focalLength);

      const post = (url, form) =>
        fetch(url, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${this.token}` },
          body: form,
        });

      let res = await post(VPS_QUERY_SINGLE, fd);
      if (res.status === 404) {
        res = await post(VPS_QUERY_SINGLE_ALT, buildLocalizeFormData(blob, this.mapCode, vw, vh, focalLength));
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`VPS ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
      }
      const data = await readJsonResponse(res);

      if (data.poseFound || data.position) {
        const confidence = data.confidence ?? data.score ?? 0;
        if (confidence < this.minConfidence) {
          this.onStatus(`Low confidence (${(confidence * 100).toFixed(0)}%) — keep scanning`);
          this.lastLocalizeTime = performance.now();
          this.localizing = false;
          return;
        }

        const pos = data.position;
        const rot = data.rotation || data.quaternion || data.orientation;

        if (pos && rot) {
          _scratchPos.set(
            pos.x ?? pos[0] ?? 0,
            pos.y ?? pos[1] ?? 0,
            pos.z ?? pos[2] ?? 0,
          );
          const rw = rot.w ?? rot[3];
          if (rw === undefined || rw === null) {
            _eulerTmp.set(
              Number(rot.x ?? rot[0]) || 0,
              Number(rot.y ?? rot[1]) || 0,
              Number(rot.z ?? rot[2]) || 0,
            );
            _camQuatInMap.setFromEuler(_eulerTmp);
          } else {
            _camQuatInMap.set(
              Number(rot.x ?? rot[0]) || 0,
              Number(rot.y ?? rot[1]) || 0,
              Number(rot.z ?? rot[2]) || 0,
              Number(rw) || 1,
            );
          }
          _camQuatInMap.normalize();

          if (this._mapYawExtraRad !== 0) {
            _poseYawFix.setFromAxisAngle(_axisY, this._mapYawExtraRad);
            _camQuatInMap.premultiply(_poseYawFix);
          }

          if (this._poseModeDirect) {
            _targetPos.copy(_scratchPos);
            _targetQuat.copy(_camQuatInMap);
          } else {
            /** map → camera: p_cam = R⁻¹ (p_map − t)  →  anchor maps map verts into view at identity camera */
            _targetQuat.copy(_camQuatInMap).invert();
            _targetPos.copy(_scratchPos).applyQuaternion(_targetQuat).negate();
          }

          if (!this.localized) {
            this.anchor.position.copy(_targetPos);
            this.anchor.quaternion.copy(_targetQuat);
          }

          this.anchor.visible = true;
          this.localized = true;

          if (!this.hasEverLocalized) {
            this.hasEverLocalized = true;
            this.onLocalized();
          }

          this.onStatus(`Localized (${(confidence * 100).toFixed(0)}%)`);
        }
      } else {
        if (!this.localized) {
          this.onStatus('Scanning — move slowly around the area');
        }
      }

      this.lastLocalizeTime = performance.now();
    } catch (err) {
      console.warn('[ar-preview] localize error:', err.message);
      this.lastLocalizeTime = performance.now();
    }

    this.localizing = false;
  }

  async _captureFrame() {
    if (!this.video || this.video.videoWidth === 0) return null;
    const w = this.video.videoWidth;
    const h = this.video.videoHeight;

    if (!this._captureCanvas) {
      this._captureCanvas = document.createElement('canvas');
      this._captureCtx = this._captureCanvas.getContext('2d');
    }
    this._captureCanvas.width = w;
    this._captureCanvas.height = h;
    this._captureCtx.drawImage(this.video, 0, 0, w, h);

    return new Promise((resolve) => {
      this._captureCanvas.toBlob((b) => resolve(b), 'image/jpeg', 0.75);
    });
  }
}

function buildLocalizeFormData(blob, mapCode, vw, vh, focalLength) {
  const fd = new FormData();
  if (mapCode.startsWith('MSET_')) {
    fd.append('mapSetCode', mapCode);
  } else {
    fd.append('mapCode', mapCode);
  }
  fd.append('queryImage', blob, 'frame.jpg');
  fd.append('fx', String(focalLength));
  fd.append('fy', String(focalLength));
  fd.append('px', String(vw / 2));
  fd.append('py', String(vh / 2));
  fd.append('width', String(vw));
  fd.append('height', String(vh));
  fd.append('isRightHanded', 'true');
  return fd;
}
