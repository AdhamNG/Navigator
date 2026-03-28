/**
 * Shared primitive geometries + mesh factory for editor and AR preview (must stay in sync).
 */
import * as THREE from 'three';

const OBJECT_GEOMETRIES = {
  box: () => new THREE.BoxGeometry(1, 1, 1),
  sphere: () => new THREE.SphereGeometry(0.5, 32, 32),
  cylinder: () => new THREE.CylinderGeometry(0.5, 0.5, 1, 32),
  plane: () => new THREE.PlaneGeometry(2, 2),
  cone: () => new THREE.ConeGeometry(0.5, 1, 32),
  torus: () => new THREE.TorusGeometry(0.5, 0.2, 16, 48),
};

/** @param {string} type */
export function createGeometryForPrimitiveType(type) {
  const gen = OBJECT_GEOMETRIES[type];
  return gen ? gen() : null;
}

/** @param {string} type @param {string} colorStr e.g. #4488ff */
export function createPrimitiveMesh(type, colorStr) {
  const geometry = createGeometryForPrimitiveType(type);
  if (!geometry) return null;
  let color = 0xffffff;
  try {
    color = new THREE.Color(colorStr || '#ffffff').getHex();
  } catch {
    color = 0xffffff;
  }
  const material = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.5,
    metalness: 0.1,
    transparent: true,
    opacity: 0.95,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geometry, material);
  if (type === 'plane') {
    mesh.rotation.x = -Math.PI / 2;
  }
  return mesh;
}

export const PREVIEW_SYNC_TYPES = new Set(['box', 'sphere', 'cylinder', 'plane', 'cone', 'torus']);
