import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import * as THREE from 'three';
import { writeFbx } from '../../src/shared/fbx-writer.ts';

function quad(): { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array } {
  return {
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  };
}

function count(obj: THREE.Object3D): { meshes: number; tris: number; materials: Set<string> } {
  let meshes = 0;
  let tris = 0;
  const materials = new Set<string>();
  obj.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    meshes++;
    const g = m.geometry;
    tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) materials.add(mat.name);
  });
  return { meshes, tris, materials };
}

test('writes a binary FBX 7.4 that three.js FBXLoader reads back exactly', () => {
  const q = quad();
  const buf = writeFbx(
    [
      { name: 'QuadA', ...q, materials: [0] },
      { name: 'QuadB', ...q, positions: q.positions.map((v, i) => (i % 3 === 2 ? v + 2 : v)), triangleMaterial: new Int32Array([0, 1]), materials: [0, 1] },
    ],
    [
      { name: 'Red', color: [1, 0, 0], emissive: [0, 0, 0], opacity: 1 },
      { name: 'Blue', color: [0, 0, 1], emissive: [0, 0, 0], opacity: 0.5 },
    ],
  );
  assert.equal(new TextDecoder().decode(buf.subarray(0, 18)), 'Kaydara FBX Binary');
  assert.equal(new DataView(buf.buffer).getUint32(23, true), 7400);
  const scene = new FBXLoader().parse(buf.buffer as ArrayBuffer, '');
  const c = count(scene);
  assert.equal(c.meshes, 2);
  assert.equal(c.tris, 4);
  assert.deepEqual([...c.materials].sort(), ['Blue', 'Red']);
  // Positions survive (QuadB is offset by +2 in z).
  const box = new THREE.Box3().setFromObject(scene);
  assert.ok(Math.abs(box.max.z - 2) < 1e-6 && Math.abs(box.min.z) < 1e-6);
});