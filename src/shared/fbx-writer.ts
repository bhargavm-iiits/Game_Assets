// Minimal binary FBX 7.4 writer: static meshes, Phong materials, embedded textures.
// Layout follows the structure Blender's FBX exporter writes (header, definitions, objects, connections, footer).
// Runs in the browser and in Node (no dependencies).

export interface FbxTexture {
  /** File name stored in the FBX (also used as RelativeFilename). */
  file: string;
  bytes: Uint8Array;
}

export interface FbxMaterial {
  name: string;
  color: [number, number, number];
  emissive: [number, number, number];
  opacity: number;
  diffuseMap?: FbxTexture;
  normalMap?: FbxTexture;
  emissiveMap?: FbxTexture;
}

export interface FbxMesh {
  name: string;
  /** World-space positions, xyz per vertex. */
  positions: Float32Array;
  /** Per-vertex normals (optional). */
  normals?: Float32Array;
  /** Per-vertex UVs in OpenGL convention (v = 0 at the bottom of the image). */
  uvs?: Float32Array;
  /** Triangle list. */
  indices: Uint32Array;
  /** Per-triangle index into `materials` (optional; defaults to 0). */
  triangleMaterial?: Int32Array;
  /** Indices into the scene material list used by this mesh. */
  materials: number[];
}

type Prop =
  | { t: 'S'; v: string | Uint8Array }
  | { t: 'R'; v: Uint8Array }
  | { t: 'I'; v: number }
  | { t: 'L'; v: bigint }
  | { t: 'D'; v: number }
  | { t: 'C'; v: boolean }
  | { t: 'i'; v: Int32Array }
  | { t: 'd'; v: Float64Array };

interface Node {
  name: string;
  props: Prop[];
  children: Node[];
}

const enc = new TextEncoder();
const S = (v: string): Prop => ({ t: 'S', v });
const I = (v: number): Prop => ({ t: 'I', v });
const L = (v: bigint): Prop => ({ t: 'L', v });
const D = (v: number): Prop => ({ t: 'D', v });
const n = (name: string, props: Prop[] = [], children: Node[] = []): Node => ({ name, props, children });
/** "Name\x00\x01Class" object name encoding. */
const objName = (name: string, cls: string): Prop => ({ t: 'S', v: concat([enc.encode(name), new Uint8Array([0, 1]), enc.encode(cls)]) });

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function P(name: string, type: string, label: string, flags: string, ...values: Prop[]): Node {
  return n('P', [S(name), S(type), S(label), S(flags), ...values]);
}

function propSize(p: Prop): number {
  switch (p.t) {
    case 'S':
      return 5 + (typeof p.v === 'string' ? enc.encode(p.v).length : p.v.length);
    case 'R':
      return 5 + p.v.length;
    case 'I':
      return 5;
    case 'L':
    case 'D':
      return 9;
    case 'C':
      return 2;
    case 'i':
      return 13 + p.v.byteLength;
    case 'd':
      return 13 + p.v.byteLength;
  }
}

const SENTINEL = 13;

function needsSentinel(node: Node): boolean {
  return node.children.length > 0 || node.props.length === 0;
}

function nodeSize(node: Node): number {
  let s = 13 + enc.encode(node.name).length;
  for (const p of node.props) s += propSize(p);
  for (const c of node.children) s += nodeSize(c);
  if (needsSentinel(node)) s += SENTINEL;
  return s;
}

class Out {
  buf: Uint8Array;
  view: DataView;
  pos = 0;
  constructor(size: number) {
    this.buf = new Uint8Array(size);
    this.view = new DataView(this.buf.buffer);
  }
  u8(v: number) {
    this.view.setUint8(this.pos, v);
    this.pos += 1;
  }
  u32(v: number) {
    this.view.setUint32(this.pos, v, true);
    this.pos += 4;
  }
  i32(v: number) {
    this.view.setInt32(this.pos, v, true);
    this.pos += 4;
  }
  i64(v: bigint) {
    this.view.setBigInt64(this.pos, v, true);
    this.pos += 8;
  }
  f64(v: number) {
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }
  bytes(b: Uint8Array) {
    this.buf.set(b, this.pos);
    this.pos += b.length;
  }
  zeros(k: number) {
    this.pos += k;
  }
}

function writeNode(o: Out, node: Node): void {
  const start = o.pos;
  const end = start + nodeSize(node);
  const name = enc.encode(node.name);
  const plen = node.props.reduce((s, p) => s + propSize(p), 0);
  o.u32(end);
  o.u32(node.props.length);
  o.u32(plen);
  o.u8(name.length);
  o.bytes(name);
  for (const p of node.props) {
    o.u8(p.t.charCodeAt(0));
    switch (p.t) {
      case 'S': {
        const b = typeof p.v === 'string' ? enc.encode(p.v) : p.v;
        o.u32(b.length);
        o.bytes(b);
        break;
      }
      case 'R':
        o.u32(p.v.length);
        o.bytes(p.v);
        break;
      case 'I':
        o.i32(p.v);
        break;
      case 'L':
        o.i64(p.v);
        break;
      case 'D':
        o.f64(p.v);
        break;
      case 'C':
        o.u8(p.v ? 1 : 0);
        break;
      case 'i':
      case 'd':
        o.u32(p.v.length);
        o.u32(0); // encoding: raw
        o.u32(p.v.byteLength);
        o.bytes(new Uint8Array(p.v.buffer, p.v.byteOffset, p.v.byteLength));
        break;
    }
  }
  for (const c of node.children) writeNode(o, c);
  if (needsSentinel(node)) o.zeros(SENTINEL);
  if (o.pos !== end) throw new Error(`FBX writer size mismatch in ${node.name}`);
}

const FILE_ID = new Uint8Array([0x28, 0xb3, 0x2a, 0xeb, 0xb6, 0x24, 0xcc, 0xc2, 0xbf, 0xc8, 0xb0, 0x2a, 0xa9, 0x2b, 0xfc, 0xf1]);
const FOOT_ID = new Uint8Array([0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e]);
const FOOT_MAGIC = new Uint8Array([0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b]);
const VERSION = 7400;

export function writeFbx(meshes: FbxMesh[], materials: FbxMaterial[], creator = 'MyAssets FBX writer'): Uint8Array {
  let nextId = 1000000n;
  const id = () => nextId++;
  const objects: Node[] = [];
  const connections: Node[] = [];
  const C = (kind: 'OO' | 'OP', child: bigint, parent: bigint, prop?: string) =>
    connections.push(n('C', [S(kind), L(child), L(parent), ...(prop ? [S(prop)] : [])]));

  // Materials, textures and videos (videos de-duplicated by file name).
  const matIds = materials.map(() => id());
  const videos = new Map<string, bigint>();
  let textureCount = 0;
  materials.forEach((m, mi) => {
    objects.push(
      n('Material', [L(matIds[mi]), objName(m.name, 'Material'), S('')], [
        n('Version', [I(102)]),
        n('ShadingModel', [S('Phong')]),
        n('MultiLayer', [I(0)]),
        n('Properties70', [], [
          P('DiffuseColor', 'Color', '', 'A', D(m.color[0]), D(m.color[1]), D(m.color[2])),
          P('Diffuse', 'Vector3D', 'Vector', '', D(m.color[0]), D(m.color[1]), D(m.color[2])),
          P('EmissiveColor', 'Color', '', 'A', D(m.emissive[0]), D(m.emissive[1]), D(m.emissive[2])),
          P('Emissive', 'Vector3D', 'Vector', '', D(m.emissive[0]), D(m.emissive[1]), D(m.emissive[2])),
          P('Opacity', 'double', 'Number', '', D(m.opacity)),
          P('TransparencyFactor', 'Number', '', 'A', D(1 - m.opacity)),
          P('SpecularFactor', 'Number', '', 'A', D(0.2)),
          P('Shininess', 'Number', '', 'A', D(20)),
        ]),
      ]),
    );
    const slots: [FbxTexture | undefined, string][] = [
      [m.diffuseMap, 'DiffuseColor'],
      [m.normalMap, 'NormalMap'],
      [m.emissiveMap, 'EmissiveColor'],
    ];
    for (const [tex, slot] of slots) {
      if (!tex) continue;
      let vid = videos.get(tex.file);
      if (vid === undefined) {
        vid = id();
        videos.set(tex.file, vid);
        objects.push(
          n('Video', [L(vid), objName(tex.file, 'Video'), S('Clip')], [
            n('Type', [S('Clip')]),
            n('Properties70', [], [P('Path', 'KString', 'XRefUrl', '', S(tex.file))]),
            n('UseMipMap', [I(0)]),
            n('Filename', [S(tex.file)]),
            n('RelativeFilename', [S(tex.file)]),
            n('Content', [{ t: 'R', v: tex.bytes }]),
          ]),
        );
      }
      const tid = id();
      textureCount++;
      objects.push(
        n('Texture', [L(tid), objName(tex.file, 'Texture'), S('')], [
          n('Type', [S('TextureVideoClip')]),
          n('Version', [I(202)]),
          n('TextureName', [objName(tex.file, 'Texture')]),
          n('Properties70', [], [P('UseMaterial', 'bool', '', '', I(1))]),
          n('Media', [objName(tex.file, 'Video')]),
          n('FileName', [S(tex.file)]),
          n('RelativeFilename', [S(tex.file)]),
          n('ModelUVTranslation', [D(0), D(0)]),
          n('ModelUVScaling', [D(1), D(1)]),
          n('Texture_Alpha_Source', [S('None')]),
          n('Cropping', [I(0), I(0), I(0), I(0)]),
        ]),
      );
      C('OP', tid, matIds[mi], slot);
      C('OO', vid, tid);
    }
  });

  // Geometry + model per mesh.
  for (const mesh of meshes) {
    const gid = id();
    const mid = id();
    const vcount = mesh.positions.length / 3;
    const tris = mesh.indices.length / 3;
    const polyIdx = new Int32Array(mesh.indices.length);
    for (let t = 0; t < tris; t++) {
      polyIdx[t * 3] = mesh.indices[t * 3];
      polyIdx[t * 3 + 1] = mesh.indices[t * 3 + 1];
      polyIdx[t * 3 + 2] = ~mesh.indices[t * 3 + 2];
    }
    const layers: Node[] = [];
    const layerRefs: Node[] = [];
    if (mesh.normals) {
      layers.push(
        n('LayerElementNormal', [I(0)], [
          n('Version', [I(101)]),
          n('Name', [S('')]),
          n('MappingInformationType', [S('ByVertice')]),
          n('ReferenceInformationType', [S('Direct')]),
          n('Normals', [{ t: 'd', v: Float64Array.from(mesh.normals) }]),
        ]),
      );
      layerRefs.push(n('LayerElement', [], [n('Type', [S('LayerElementNormal')]), n('TypedIndex', [I(0)])]));
    }
    if (mesh.uvs) {
      layers.push(
        n('LayerElementUV', [I(0)], [
          n('Version', [I(101)]),
          n('Name', [S('UVMap')]),
          n('MappingInformationType', [S('ByPolygonVertex')]),
          n('ReferenceInformationType', [S('IndexToDirect')]),
          n('UV', [{ t: 'd', v: Float64Array.from(mesh.uvs) }]),
          n('UVIndex', [{ t: 'i', v: Int32Array.from(mesh.indices) }]),
        ]),
      );
      layerRefs.push(n('LayerElement', [], [n('Type', [S('LayerElementUV')]), n('TypedIndex', [I(0)])]));
    }
    const perTri = mesh.triangleMaterial ?? new Int32Array(tris);
    const allSame = perTri.every((v) => v === perTri[0]);
    layers.push(
      n('LayerElementMaterial', [I(0)], [
        n('Version', [I(101)]),
        n('Name', [S('')]),
        n('MappingInformationType', [S(allSame ? 'AllSame' : 'ByPolygon')]),
        n('ReferenceInformationType', [S('IndexToDirect')]),
        n('Materials', [{ t: 'i', v: allSame ? new Int32Array([perTri[0] ?? 0]) : perTri }]),
      ]),
    );
    layerRefs.push(n('LayerElement', [], [n('Type', [S('LayerElementMaterial')]), n('TypedIndex', [I(0)])]));
    objects.push(
      n('Geometry', [L(gid), objName(mesh.name, 'Geometry'), S('Mesh')], [
        n('Properties70', [], [P('Primary Visibility', 'bool', '', '', I(1))]),
        n('GeometryVersion', [I(124)]),
        n('Vertices', [{ t: 'd', v: Float64Array.from(mesh.positions) }]),
        n('PolygonVertexIndex', [{ t: 'i', v: polyIdx }]),
        ...layers,
        n('Layer', [I(0)], [n('Version', [I(100)]), ...layerRefs]),
      ]),
    );
    objects.push(
      n('Model', [L(mid), objName(mesh.name, 'Model'), S('Mesh')], [
        n('Version', [I(232)]),
        n('Properties70', [], [
          P('Lcl Translation', 'Lcl Translation', '', 'A', D(0), D(0), D(0)),
          P('Lcl Rotation', 'Lcl Rotation', '', 'A', D(0), D(0), D(0)),
          P('Lcl Scaling', 'Lcl Scaling', '', 'A', D(1), D(1), D(1)),
          P('DefaultAttributeIndex', 'int', 'Integer', '', I(0)),
          P('InheritType', 'enum', '', '', I(1)),
        ]),
        n('MultiLayer', [I(0)]),
        n('MultiTake', [I(0)]),
        n('Shading', [{ t: 'C', v: true }]),
        n('Culling', [S('CullingOff')]),
      ]),
    );
    C('OO', mid, 0n);
    C('OO', gid, mid);
    for (const mi of mesh.materials) C('OO', matIds[mi], mid);
    void vcount;
  }

  const count = (type: string, k: number): Node => n('ObjectType', [S(type)], [n('Count', [I(k)])]);
  const root: Node[] = [
    n('FBXHeaderExtension', [], [
      n('FBXHeaderVersion', [I(1003)]),
      n('FBXVersion', [I(VERSION)]),
      n('EncryptionType', [I(0)]),
      n('CreationTimeStamp', [], [
        n('Version', [I(1000)]), n('Year', [I(1970)]), n('Month', [I(1)]), n('Day', [I(1)]),
        n('Hour', [I(10)]), n('Minute', [I(0)]), n('Second', [I(0)]), n('Millisecond', [I(0)]),
      ]),
      n('Creator', [S(creator)]),
    ]),
    n('FileId', [{ t: 'R', v: FILE_ID }]),
    n('CreationTime', [S('1970-01-01 10:00:00:000')]),
    n('Creator', [S(creator)]),
    n('GlobalSettings', [], [
      n('Version', [I(1000)]),
      n('Properties70', [], [
        P('UpAxis', 'int', 'Integer', '', I(1)),
        P('UpAxisSign', 'int', 'Integer', '', I(1)),
        P('FrontAxis', 'int', 'Integer', '', I(2)),
        P('FrontAxisSign', 'int', 'Integer', '', I(1)),
        P('CoordAxis', 'int', 'Integer', '', I(0)),
        P('CoordAxisSign', 'int', 'Integer', '', I(1)),
        P('OriginalUpAxis', 'int', 'Integer', '', I(1)),
        P('OriginalUpAxisSign', 'int', 'Integer', '', I(1)),
        P('UnitScaleFactor', 'double', 'Number', '', D(100)),
        P('OriginalUnitScaleFactor', 'double', 'Number', '', D(100)),
        P('AmbientColor', 'ColorRGB', 'Color', '', D(0), D(0), D(0)),
        P('DefaultCamera', 'KString', '', '', S('Producer Perspective')),
        P('TimeMode', 'enum', '', '', I(11)),
        P('TimeSpanStart', 'KTime', 'Time', '', L(0n)),
        P('TimeSpanStop', 'KTime', 'Time', '', L(46186158000n)),
        P('CustomFrameRate', 'double', 'Number', '', D(-1)),
      ]),
    ]),
    n('Documents', [], [
      n('Count', [I(1)]),
      n('Document', [L(id()), S('Scene'), S('Scene')], [
        n('Properties70', [], [P('ActiveAnimStackName', 'KString', '', '', S(''))]),
        n('RootNode', [L(0n)]),
      ]),
    ]),
    n('References'),
    n('Definitions', [], [
      n('Version', [I(100)]),
      n('Count', [I(1 + meshes.length * 2 + materials.length + textureCount + videos.size)]),
      count('GlobalSettings', 1),
      count('Model', meshes.length),
      count('Geometry', meshes.length),
      count('Material', materials.length),
      ...(textureCount ? [count('Texture', textureCount), count('Video', videos.size)] : []),
    ]),
    n('Objects', [], objects),
    n('Connections', [], connections),
    n('Takes', [], [n('Current', [S('')])]),
  ];

  const header = concat([enc.encode('Kaydara FBX Binary  '), new Uint8Array([0, 0x1a, 0])]);
  const bodySize = root.reduce((s, x) => s + nodeSize(x), 0);
  const preFooter = header.length + 4 + bodySize + SENTINEL + FOOT_ID.length + 4;
  let pad = ((preFooter + 15) & ~15) - preFooter;
  if (pad === 0) pad = 16;
  const total = preFooter + pad + 4 + 120 + FOOT_MAGIC.length;
  const o = new Out(total);
  o.bytes(header);
  o.u32(VERSION);
  for (const x of root) writeNode(o, x);
  o.zeros(SENTINEL);
  o.bytes(FOOT_ID);
  o.zeros(4);
  o.zeros(pad);
  o.u32(VERSION);
  o.zeros(120);
  o.bytes(FOOT_MAGIC);
  if (o.pos !== total) throw new Error('FBX writer footer size mismatch');
  return o.buf;
}