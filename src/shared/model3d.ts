// Zero-dependency 3D mesh parser for STL (binary & ASCII), Wavefront OBJ, and glTF 2.0 binary (.glb).
// Pure TypeScript so it runs identically in renderer and unit tests with strict triangle/memory caps.

export interface ParsedMesh3D {
  /** Flat triangle vertex positions: `[x0,y0,z0, x1,y1,z1, x2,y2,z2, ...]`. */
  positions: Float32Array;
  /** Flat per-vertex normals matching `positions`. */
  normals: Float32Array;
  /** Optional flat RGB per-vertex colors (0..1) when present in GLB material/baseColor. */
  colors?: Float32Array;
  triangleCount: number;
  vertexCount: number;
  /** Bounding center and radius for camera framing. */
  center: [number, number, number];
  radius: number;
  format: "stl" | "obj" | "glb";
}

/** Upper bound on parsed triangles so a giant CAD sculpt never freezes the renderer. */
export const MAX_3D_TRIANGLES = 350_000;
/** Upper bound on inline 3D file bytes (30 MB). */
export const MAX_3D_BYTES = 30 * 1024 * 1024;

function computeBounds(positions: Float32Array): { center: [number, number, number]; radius: number } {
  if (positions.length < 3) return { center: [0, 0, 0], radius: 1 };
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return { center: [0, 0, 0], radius: 1 };
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = maxZ - minZ;
  const radius = Math.max(Math.hypot(dx, dy, dz) * 0.5, 1e-4);
  return { center: [cx, cy, cz], radius };
}

function faceNormal(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): [number, number, number] {
  const ux = bx - ax;
  const uy = by - ay;
  const uz = bz - az;
  const vx = cx - ax;
  const vy = cy - ay;
  const vz = cz - az;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-12) return [0, 1, 0];
  return [nx / len, ny / len, nz / len];
}

function ensureNormals(positions: Float32Array, existing?: Float32Array | null): Float32Array {
  if (existing && existing.length === positions.length) return existing;
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 9) {
    const [nx, ny, nz] = faceNormal(
      positions[i], positions[i + 1], positions[i + 2],
      positions[i + 3], positions[i + 4], positions[i + 5],
      positions[i + 6], positions[i + 7], positions[i + 8],
    );
    for (let k = 0; k < 9; k += 3) {
      normals[i + k] = nx;
      normals[i + k + 1] = ny;
      normals[i + k + 2] = nz;
    }
  }
  return normals;
}

/** Parses binary or ASCII STL buffers. */
export function parseStl(bytes: Uint8Array): ParsedMesh3D {
  if (bytes.byteLength < 15) throw new Error("STL file is empty or truncated.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Binary STL has an 80-byte header + uint32 triangle count + 50 bytes per triangle.
  const isBinary = bytes.byteLength >= 84 && 84 + view.getUint32(80, true) * 50 === bytes.byteLength;
  if (isBinary) {
    const triCount = view.getUint32(80, true);
    if (triCount === 0) throw new Error("STL model contains no triangles.");
    if (triCount > MAX_3D_TRIANGLES) throw new Error(`STL has ${triCount.toLocaleString()} triangles (limit ${MAX_3D_TRIANGLES.toLocaleString()}).`);
    const positions = new Float32Array(triCount * 9);
    const normals = new Float32Array(triCount * 9);
    let offset = 84;
    for (let t = 0; t < triCount; t += 1) {
      let nx = view.getFloat32(offset, true);
      let ny = view.getFloat32(offset + 4, true);
      let nz = view.getFloat32(offset + 8, true);
      const ax = view.getFloat32(offset + 12, true);
      const ay = view.getFloat32(offset + 16, true);
      const az = view.getFloat32(offset + 20, true);
      const bx = view.getFloat32(offset + 24, true);
      const by = view.getFloat32(offset + 28, true);
      const bz = view.getFloat32(offset + 32, true);
      const cx = view.getFloat32(offset + 36, true);
      const cy = view.getFloat32(offset + 40, true);
      const cz = view.getFloat32(offset + 44, true);
      offset += 50;
      const base = t * 9;
      positions[base] = ax; positions[base + 1] = ay; positions[base + 2] = az;
      positions[base + 3] = bx; positions[base + 4] = by; positions[base + 5] = bz;
      positions[base + 6] = cx; positions[base + 7] = cy; positions[base + 8] = cz;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen < 1e-6 || !Number.isFinite(nLen)) {
        [nx, ny, nz] = faceNormal(ax, ay, az, bx, by, bz, cx, cy, cz);
      } else {
        nx /= nLen; ny /= nLen; nz /= nLen;
      }
      for (let k = 0; k < 9; k += 3) {
        normals[base + k] = nx;
        normals[base + k + 1] = ny;
        normals[base + k + 2] = nz;
      }
    }
    const { center, radius } = computeBounds(positions);
    return { positions, normals, triangleCount: triCount, vertexCount: triCount * 3, center, radius, format: "stl" };
  }

  // ASCII STL fallback
  const text = new TextDecoder("utf-8").decode(bytes);
  const verts: number[] = [];
  const vertexRe = /^\s*vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/gm;
  for (const match of text.matchAll(vertexRe)) {
    verts.push(Number(match[1]), Number(match[2]), Number(match[3]));
    if (verts.length / 9 > MAX_3D_TRIANGLES) {
      throw new Error(`STL exceeds ${MAX_3D_TRIANGLES.toLocaleString()} triangles.`);
    }
  }
  const triCount = Math.floor(verts.length / 9);
  if (triCount === 0) throw new Error("Could not find triangle geometry in this STL file.");
  const positions = new Float32Array(verts.slice(0, triCount * 9));
  const normals = ensureNormals(positions);
  const { center, radius } = computeBounds(positions);
  return { positions, normals, triangleCount: triCount, vertexCount: triCount * 3, center, radius, format: "stl" };
}

/** Parses Wavefront OBJ text (triangulating convex polygons/quads via triangle fan). */
export function parseObj(text: string): ParsedMesh3D {
  const vList: number[] = [];
  const vnList: number[] = [];
  const outPos: number[] = [];
  const outNorm: number[] = [];
  let hasAllNormals = true;
  let triCount = 0;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0];
    if (cmd === "v" && parts.length >= 4) {
      vList.push(Number(parts[1]) || 0, Number(parts[2]) || 0, Number(parts[3]) || 0);
    } else if (cmd === "vn" && parts.length >= 4) {
      vnList.push(Number(parts[1]) || 0, Number(parts[2]) || 0, Number(parts[3]) || 0);
    } else if (cmd === "f" && parts.length >= 4) {
      const refs = parts.slice(1).map((token) => {
        const segs = token.split("/");
        const viRaw = Number(segs[0]);
        const vniRaw = segs.length >= 3 && segs[2] ? Number(segs[2]) : 0;
        const vCount = vList.length / 3;
        const vnCount = vnList.length / 3;
        const vi = viRaw < 0 ? vCount + viRaw : viRaw - 1;
        const vni = vniRaw < 0 ? vnCount + vniRaw : vniRaw > 0 ? vniRaw - 1 : -1;
        return { vi, vni };
      });
      for (let k = 1; k + 1 < refs.length; k += 1) {
        triCount += 1;
        if (triCount > MAX_3D_TRIANGLES) {
          throw new Error(`OBJ exceeds ${MAX_3D_TRIANGLES.toLocaleString()} triangles.`);
        }
        const tri = [refs[0], refs[k], refs[k + 1]];
        for (const r of tri) {
          if (r.vi < 0 || r.vi * 3 + 2 >= vList.length) {
            outPos.push(0, 0, 0);
          } else {
            outPos.push(vList[r.vi * 3], vList[r.vi * 3 + 1], vList[r.vi * 3 + 2]);
          }
          if (r.vni >= 0 && r.vni * 3 + 2 < vnList.length) {
            outNorm.push(vnList[r.vni * 3], vnList[r.vni * 3 + 1], vnList[r.vni * 3 + 2]);
          } else {
            hasAllNormals = false;
            outNorm.push(0, 0, 0);
          }
        }
      }
    }
  }
  if (triCount === 0) throw new Error("OBJ file contains no faces.");
  const positions = new Float32Array(outPos);
  const normals = ensureNormals(positions, hasAllNormals ? new Float32Array(outNorm) : null);
  const { center, radius } = computeBounds(positions);
  return { positions, normals, triangleCount: triCount, vertexCount: triCount * 3, center, radius, format: "obj" };
}

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}

interface GltfJson {
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
  materials?: Array<{ pbrMetallicRoughness?: { baseColorFactor?: number[] } }>;
  meshes?: Array<{
    primitives?: Array<{
      attributes?: { POSITION?: number; NORMAL?: number };
      indices?: number;
      material?: number;
      mode?: number;
    }>;
  }>;
}

const COMP_COUNTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const COMP_SIZES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

function readComponent(view: DataView, byteOffset: number, componentType: number): number {
  switch (componentType) {
    case 5120: return view.getInt8(byteOffset);
    case 5121: return view.getUint8(byteOffset);
    case 5122: return view.getInt16(byteOffset, true);
    case 5123: return view.getUint16(byteOffset, true);
    case 5125: return view.getUint32(byteOffset, true);
    case 5126: return view.getFloat32(byteOffset, true);
    default: return 0;
  }
}

function readAccessor(json: GltfJson, bin: Uint8Array, accessorIndex: number): Float32Array | null {
  const acc = json.accessors?.[accessorIndex];
  if (!acc || acc.bufferView === undefined) return null;
  const bv = json.bufferViews?.[acc.bufferView];
  if (!bv) return null;
  const comps = COMP_COUNTS[acc.type];
  const compSize = COMP_SIZES[acc.componentType];
  if (!comps || !compSize) return null;
  const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride && bv.byteStride >= comps * compSize ? bv.byteStride : comps * compSize;
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const out = new Float32Array(acc.count * comps);
  for (let i = 0; i < acc.count; i += 1) {
    const elemOffset = baseOffset + i * stride;
    if (elemOffset + comps * compSize > bin.byteLength) break;
    for (let c = 0; c < comps; c += 1) {
      out[i * comps + c] = readComponent(view, elemOffset + c * compSize, acc.componentType);
    }
  }
  return out;
}

/** Parses glTF 2.0 binary (`.glb`) meshes (uncompressed triangle primitives + material baseColor). */
export function parseGlb(bytes: Uint8Array): ParsedMesh3D {
  if (bytes.byteLength < 20) throw new Error("GLB file is too small.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== 0x46546c67) throw new Error("Not a valid GLB (glTF binary) file.");
  const version = view.getUint32(4, true);
  if (version !== 2) throw new Error(`Unsupported glTF version ${version}.`);

  let jsonChunk: Uint8Array | null = null;
  let binChunk: Uint8Array | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > bytes.byteLength) break;
    const slice = bytes.subarray(offset, offset + chunkLen);
    if (chunkType === 0x4e4f534a && !jsonChunk) jsonChunk = slice;
    else if (chunkType === 0x004e4942 && !binChunk) binChunk = slice;
    offset += chunkLen;
  }
  if (!jsonChunk || !binChunk) throw new Error("GLB is missing embedded JSON or binary geometry chunk.");
  const json = JSON.parse(new TextDecoder("utf-8").decode(jsonChunk)) as GltfJson;

  const outPos: number[] = [];
  const outNorm: number[] = [];
  const outCol: number[] = [];
  let hasColors = false;
  let hasAllNormals = true;
  let triCount = 0;

  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      if (prim.mode !== undefined && prim.mode !== 4) continue; // TRIANGLES only
      const posIdx = prim.attributes?.POSITION;
      if (posIdx === undefined) continue;
      const posData = readAccessor(json, binChunk, posIdx);
      if (!posData) continue;
      const normData = prim.attributes?.NORMAL !== undefined ? readAccessor(json, binChunk, prim.attributes.NORMAL) : null;
      const idxData = prim.indices !== undefined ? readAccessor(json, binChunk, prim.indices) : null;
      const baseColor = prim.material !== undefined ? json.materials?.[prim.material]?.pbrMetallicRoughness?.baseColorFactor : undefined;
      const r = baseColor && baseColor.length >= 3 ? baseColor[0] : 0.78;
      const g = baseColor && baseColor.length >= 3 ? baseColor[1] : 0.78;
      const b = baseColor && baseColor.length >= 3 ? baseColor[2] : 0.82;
      if (baseColor) hasColors = true;

      const indexCount = idxData ? idxData.length : Math.floor(posData.length / 3);
      for (let i = 0; i + 2 < indexCount; i += 3) {
        triCount += 1;
        if (triCount > MAX_3D_TRIANGLES) {
          throw new Error(`GLB exceeds ${MAX_3D_TRIANGLES.toLocaleString()} triangles.`);
        }
        for (let k = 0; k < 3; k += 1) {
          const vi = idxData ? Math.floor(idxData[i + k]) : i + k;
          if (vi * 3 + 2 < posData.length) {
            outPos.push(posData[vi * 3], posData[vi * 3 + 1], posData[vi * 3 + 2]);
          } else {
            outPos.push(0, 0, 0);
          }
          if (normData && vi * 3 + 2 < normData.length) {
            outNorm.push(normData[vi * 3], normData[vi * 3 + 1], normData[vi * 3 + 2]);
          } else {
            hasAllNormals = false;
            outNorm.push(0, 0, 0);
          }
          outCol.push(r, g, b);
        }
      }
    }
  }

  if (triCount === 0) throw new Error("No uncompressed triangle meshes found in this GLB file.");
  const positions = new Float32Array(outPos);
  const normals = ensureNormals(positions, hasAllNormals ? new Float32Array(outNorm) : null);
  const { center, radius } = computeBounds(positions);
  return {
    positions,
    normals,
    ...(hasColors ? { colors: new Float32Array(outCol) } : {}),
    triangleCount: triCount,
    vertexCount: triCount * 3,
    center,
    radius,
    format: "glb",
  };
}

/** Dispatches by file extension to the matching 3D geometry parser. */
export function parseModel3D(bytes: Uint8Array, filePath: string): ParsedMesh3D {
  if (bytes.byteLength > MAX_3D_BYTES) {
    throw new Error(`3D model is larger than ${Math.round(MAX_3D_BYTES / (1024 * 1024))} MB.`);
  }
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".stl")) return parseStl(bytes);
  if (lower.endsWith(".obj")) return parseObj(new TextDecoder("utf-8").decode(bytes));
  if (lower.endsWith(".glb")) return parseGlb(bytes);
  throw new Error("Inline 3D preview supports STL, OBJ, and binary GLB files.");
}
