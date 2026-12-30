import { Box, ExternalLink, Grid3X3, RotateCcw, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { FilePreviewData } from "../../../../shared/api.js";
import { formatBytes } from "../../../../shared/browser.js";
import { parseModel3D, type ParsedMesh3D } from "../../../../shared/model3d.js";
import { Button, Skeleton } from "../../../components/ui.js";
import { useT } from "../../../i18n/index.js";

export interface Model3DViewerHandle {
  resetView: () => void;
}

interface Camera {
  yaw: number;
  pitch: number;
  distance: number;
  panX: number;
  panY: number;
}

const DEFAULT_CAMERA: Camera = { yaw: 0.65, pitch: 0.42, distance: 2.4, panX: 0, panY: 0 };

function parseCssHexRgb(color: string, fallback: [number, number, number]): [number, number, number] {
  const clean = color.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(clean);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(clean);
  if (rgb) return [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255];
  return fallback;
}

function renderSoftware3D(
  ctx: CanvasRenderingContext2D,
  mesh: ParsedMesh3D,
  cam: Camera,
  width: number,
  height: number,
  wireframe: boolean,
  bgColor: string,
  accentRgb: [number, number, number],
): void {
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, width, height);

  const cosY = Math.cos(cam.yaw);
  const sinY = Math.sin(cam.yaw);
  const cosP = Math.cos(cam.pitch);
  const sinP = Math.sin(cam.pitch);
  const scale = Math.min(width, height) * 0.42;
  const cx = width * 0.5 + cam.panX * width * 0.35;
  const cy = height * 0.5 + cam.panY * height * 0.35;
  const [mx, my, mz] = mesh.center;
  const invR = 1 / mesh.radius;

  // Software fallback caps rendered triangles at 30k so huge meshes stay responsive even without WebGL.
  const stride = Math.max(1, Math.ceil(mesh.triangleCount / 30_000));
  const tris: Array<{ z: number; pts: [number, number, number, number, number, number]; shade: number; col: [number, number, number] }> = [];
  const { positions, normals, colors } = mesh;

  for (let t = 0; t < mesh.triangleCount; t += stride) {
    const base = t * 9;
    let avgZ = 0;
    const pts: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];
    for (let k = 0; k < 3; k += 1) {
      const px = (positions[base + k * 3] - mx) * invR;
      const py = (positions[base + k * 3 + 1] - my) * invR;
      const pz = (positions[base + k * 3 + 2] - mz) * invR;
      const rx = px * cosY - pz * sinY;
      const rz1 = px * sinY + pz * cosY;
      const ry = py * cosP - rz1 * sinP;
      const rz = py * sinP + rz1 * cosP;
      const persp = 2.4 / Math.max(0.4, cam.distance - rz);
      pts[k * 2] = cx + rx * scale * persp;
      pts[k * 2 + 1] = cy - ry * scale * persp;
      avgZ += rz;
    }
    const nx = normals[base];
    const ny = normals[base + 1];
    const nz = normals[base + 2];
    const rnx = nx * cosY - nz * sinY;
    const rnz1 = nx * sinY + nz * cosY;
    const rny = ny * cosP - rnz1 * sinP;
    const rnz = ny * sinP + rnz1 * cosP;
    const light = Math.max(0.18, Math.min(1, 0.35 + Math.abs(rnx * 0.4 + rny * 0.65 + rnz * 0.64) * 0.72));
    const col: [number, number, number] = colors
      ? [colors[base], colors[base + 1], colors[base + 2]]
      : accentRgb;
    tris.push({ z: avgZ / 3, pts, shade: light, col });
  }

  tris.sort((a, b) => a.z - b.z);
  for (const tri of tris) {
    ctx.beginPath();
    ctx.moveTo(tri.pts[0], tri.pts[1]);
    ctx.lineTo(tri.pts[2], tri.pts[3]);
    ctx.lineTo(tri.pts[4], tri.pts[5]);
    ctx.closePath();
    const r = Math.round(tri.col[0] * tri.shade * 255);
    const g = Math.round(tri.col[1] * tri.shade * 255);
    const b = Math.round(tri.col[2] * tri.shade * 255);
    if (!wireframe) {
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fill();
    } else {
      ctx.strokeStyle = `rgb(${r},${g},${b})`;
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
  }
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function mat4ModelView(cam: Camera, center: [number, number, number], radius: number): Float32Array {
  const s = 1 / radius;
  const cy = Math.cos(cam.yaw);
  const sy = Math.sin(cam.yaw);
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  // R = Rx(pitch) * Ry(yaw)
  const r00 = cy;
  const r01 = 0;
  const r02 = -sy;
  const r10 = sp * sy;
  const r11 = cp;
  const r12 = sp * cy;
  const r20 = cp * sy;
  const r21 = -sp;
  const r22 = cp * cy;
  const tx = -(r00 * center[0] + r01 * center[1] + r02 * center[2]) * s + cam.panX;
  const ty = -(r10 * center[0] + r11 * center[1] + r12 * center[2]) * s - cam.panY;
  const tz = -(r20 * center[0] + r21 * center[1] + r22 * center[2]) * s - cam.distance;
  return new Float32Array([
    r00 * s, r10 * s, r20 * s, 0,
    r01 * s, r11 * s, r21 * s, 0,
    r02 * s, r12 * s, r22 * s, 0,
    tx, ty, tz, 1,
  ]);
}

const VERT_SRC = `
attribute vec3 aPos;
attribute vec3 aNorm;
uniform mat4 uProj;
uniform mat4 uMV;
varying vec3 vNorm;
void main() {
  vNorm = normalize(mat3(uMV) * aNorm);
  gl_Position = uProj * uMV * vec4(aPos, 1.0);
}
`;

const FRAG_SRC = `
precision mediump float;
varying vec3 vNorm;
uniform vec3 uColor;
void main() {
  vec3 n = normalize(vNorm);
  vec3 l1 = normalize(vec3(0.45, 0.72, 0.65));
  vec3 l2 = normalize(vec3(-0.6, -0.3, 0.5));
  float diff = max(abs(dot(n, l1)), 0.0) * 0.72 + max(dot(n, l2), 0.0) * 0.22;
  float hemi = 0.24 + 0.14 * (n.y * 0.5 + 0.5);
  vec3 col = uColor * clamp(hemi + diff, 0.16, 1.15);
  gl_FragColor = vec4(col, 1.0);
}
`;

function buildWireframeBuffers(mesh: ParsedMesh3D): { positions: Float32Array; normals: Float32Array; vertexCount: number } {
  const triCount = Math.floor(mesh.vertexCount / 3);
  const edgeVerts = triCount * 6;
  const positions = new Float32Array(edgeVerts * 3);
  const normals = new Float32Array(edgeVerts * 3);
  const copyVert = (srcIdx: number, dstIdx: number) => {
    const s = srcIdx * 3;
    const d = dstIdx * 3;
    positions[d] = mesh.positions[s];
    positions[d + 1] = mesh.positions[s + 1];
    positions[d + 2] = mesh.positions[s + 2];
    normals[d] = mesh.normals[s];
    normals[d + 1] = mesh.normals[s + 1];
    normals[d + 2] = mesh.normals[s + 2];
  };
  for (let t = 0; t < triCount; t += 1) {
    const v0 = t * 3;
    const v1 = v0 + 1;
    const v2 = v0 + 2;
    const out = t * 6;
    copyVert(v0, out);
    copyVert(v1, out + 1);
    copyVert(v1, out + 2);
    copyVert(v2, out + 3);
    copyVert(v2, out + 4);
    copyVert(v0, out + 5);
  }
  return { positions, normals, vertexCount: edgeVerts };
}

function createWebGlRenderer(
  gl: WebGLRenderingContext,
  canvas: HTMLCanvasElement,
  mesh: ParsedMesh3D,
  getCamera: () => Camera,
  wireframe: boolean,
  bgRgb: [number, number, number],
  colorRgb: [number, number, number],
): { draw: () => void; dispose: () => void } {
  const compile = (type: number, src: string) => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  const wire = wireframe ? buildWireframeBuffers(mesh) : null;
  const posData = wire ? wire.positions : mesh.positions;
  const normData = wire ? wire.normals : mesh.normals;
  const drawCount = wire ? wire.vertexCount : mesh.vertexCount;
  const posBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, posData, gl.STATIC_DRAW);
  const normBuf = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
  gl.bufferData(gl.ARRAY_BUFFER, normData, gl.STATIC_DRAW);

  const aPos = gl.getAttribLocation(prog, "aPos");
  const aNorm = gl.getAttribLocation(prog, "aNorm");
  const uProj = gl.getUniformLocation(prog, "uProj");
  const uMV = gl.getUniformLocation(prog, "uMV");
  const uColor = gl.getUniformLocation(prog, "uColor");

  const draw = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(bgRgb[0], bgRgb[1], bgRgb[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.enableVertexAttribArray(aNorm);
    gl.vertexAttribPointer(aNorm, 3, gl.FLOAT, false, 0, 0);
    gl.uniformMatrix4fv(uProj, false, mat4Perspective((45 * Math.PI) / 180, w / h, 0.05, 50));
    gl.uniformMatrix4fv(uMV, false, mat4ModelView(getCamera(), mesh.center, mesh.radius));
    gl.uniform3fv(uColor, colorRgb);
    gl.drawArrays(wireframe ? gl.LINES : gl.TRIANGLES, 0, drawCount);
  };
  const dispose = () => {
    gl.deleteBuffer(posBuf);
    gl.deleteBuffer(normBuf);
    gl.deleteProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
  };
  return { draw, dispose };
}

/**
 * Interactive 3D mesh viewer for STL, OBJ, and GLB files. Uses WebGL when available and falls back
 * transparently to a shaded Canvas 2D software renderer so headless/restricted GPUs still render.
 */
export function Model3DViewer({
  data,
  mediaSrc,
  onOpenDefault,
  viewerRef,
}: {
  data: FilePreviewData;
  mediaSrc: string | null;
  onOpenDefault: () => void;
  viewerRef?: Ref<Model3DViewerHandle>;
}) {
  const t = useT();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [mesh, setMesh] = useState<ParsedMesh3D | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wireframe, setWireframe] = useState(false);
  const [autoRotate, setAutoRotate] = useState(false);
  const [rendererKind, setRendererKind] = useState<"webgl" | "2d">("webgl");
  const cameraRef = useRef<Camera>({ ...DEFAULT_CAMERA });
  const dragRef = useRef<{ pointerId: number; button: number; shift: boolean; x: number; y: number } | null>(null);
  const drawRef = useRef<() => void>(() => undefined);

  const resetView = useCallback(() => {
    cameraRef.current = { ...DEFAULT_CAMERA };
    drawRef.current();
  }, []);

  useImperativeHandle(viewerRef, () => ({ resetView }), [resetView]);

  // Load and parse 3D geometry
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setMesh(null);
    cameraRef.current = { ...DEFAULT_CAMERA };
    const loadBytes = async (): Promise<Uint8Array> => {
      if (data.bytes) return data.bytes;
      if (!mediaSrc) throw new Error("No media stream available for this 3D file.");
      const res = await fetch(mediaSrc, { signal: controller.signal });
      if (!res.ok) throw new Error(`Could not load 3D file (${res.status}).`);
      return new Uint8Array(await res.arrayBuffer());
    };
    void loadBytes()
      .then((bytes) => {
        if (controller.signal.aborted) return;
        const parsed = parseModel3D(bytes, data.path);
        setMesh(parsed);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [data.path, data.bytes, mediaSrc]);

  // Render pipeline (WebGL with automatic 2D fallback)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !mesh) return;
    const style = getComputedStyle(document.documentElement);
    const bgHex = style.getPropertyValue("--bg-deep") || "#050506";
    const bgRgb = parseCssHexRgb(bgHex, [0.02, 0.02, 0.03]);
    const fgRgb = parseCssHexRgb(style.getPropertyValue("--accent") || "#ff6b35", [0.95, 0.45, 0.25]);
    const baseRgb: [number, number, number] = [
      mesh.colors ? mesh.colors[0] : (fgRgb[0] * 0.35 + 0.58),
      mesh.colors ? mesh.colors[1] : (fgRgb[1] * 0.35 + 0.58),
      mesh.colors ? mesh.colors[2] : (fgRgb[2] * 0.35 + 0.62),
    ];

    let gl: WebGLRenderingContext | null = null;
    try {
      gl = canvas.getContext("webgl", { antialias: true, preserveDrawingBuffer: false });
    } catch {
      gl = null;
    }

    let cleanup: () => void = () => undefined;

    if (gl) {
      setRendererKind("webgl");
      const renderer = createWebGlRenderer(gl, canvas, mesh, () => cameraRef.current, wireframe, bgRgb, wireframe ? fgRgb : baseRgb);
      drawRef.current = renderer.draw;
      renderer.draw();
      cleanup = renderer.dispose;
    } else {
      setRendererKind("2d");
      const ctx2d = canvas.getContext("2d");
      const draw = () => {
        if (!ctx2d) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
        const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        renderSoftware3D(ctx2d, mesh, cameraRef.current, w, h, wireframe, bgHex.trim() || "#050506", wireframe ? fgRgb : baseRgb);
      };
      drawRef.current = draw;
      draw();
    }

    const observer = new ResizeObserver(() => drawRef.current());
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      cleanup();
    };
  }, [mesh, wireframe]);

  // Optional auto-rotate loop
  useEffect(() => {
    if (!autoRotate || !mesh) return;
    let raf = 0;
    const step = () => {
      cameraRef.current.yaw += 0.012;
      drawRef.current();
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [autoRotate, mesh]);

  return (
    <div className="viewer-3d-wrap">
      <div className="viewer-subbar">
        <Button size="sm" variant="ghost" icon={Grid3X3} pressed={wireframe} onClick={() => setWireframe((v) => !v)}>
          {t("viewer.wireframe")}
        </Button>
        <Button size="sm" variant="ghost" icon={RefreshCw} pressed={autoRotate} onClick={() => setAutoRotate((v) => !v)}>
          {t("viewer.autoRotate")}
        </Button>
        <Button size="sm" variant="ghost" icon={RotateCcw} tip={t("viewer.resetView")} onClick={resetView} />
        <span className="grow" />
        {mesh && (
          <span className="viewer-meta-pill mono" data-testid="viewer-3d-stats">
            {mesh.format.toUpperCase()} · {mesh.triangleCount.toLocaleString()} tris
          </span>
        )}
        <span className="viewer-meta-pill mono">{formatBytes(data.size)}</span>
      </div>

      <div className="viewer-3d-stage">
        {loading && (
          <div style={{ padding: 18, width: "100%" }}>
            <Skeleton rows={5} />
          </div>
        )}
        {!loading && error && (
          <div className="dock-message">
            <Box size={26} className="accent-text" />
            <strong style={{ color: "var(--fg)" }}>{data.name}</strong>
            <span>{error}</span>
            <Button size="sm" variant="primary" icon={ExternalLink} onClick={onOpenDefault}>
              {t("terminal.link.openDefaultApp")}
            </Button>
          </div>
        )}
        {!loading && !error && mesh && (
          <>
            <canvas
              ref={canvasRef}
              className="viewer-3d-canvas"
              data-testid="viewer-3d-canvas"
              data-renderer={rendererKind}
              onContextMenu={(event) => event.preventDefault()}
              onDoubleClick={resetView}
              onWheel={(event) => {
                event.preventDefault();
                cameraRef.current.distance = Math.min(12, Math.max(0.7, cameraRef.current.distance * Math.exp(event.deltaY * 0.0012)));
                drawRef.current();
              }}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                dragRef.current = { pointerId: event.pointerId, button: event.button, shift: event.shiftKey, x: event.clientX, y: event.clientY };
              }}
              onPointerMove={(event) => {
                const drag = dragRef.current;
                if (!drag || drag.pointerId !== event.pointerId) return;
                const dx = event.clientX - drag.x;
                const dy = event.clientY - drag.y;
                drag.x = event.clientX;
                drag.y = event.clientY;
                if (drag.button === 2 || drag.shift) {
                  cameraRef.current.panX += dx * 0.004;
                  cameraRef.current.panY += dy * 0.004;
                } else {
                  cameraRef.current.yaw += dx * 0.01;
                  cameraRef.current.pitch = Math.max(-1.45, Math.min(1.45, cameraRef.current.pitch + dy * 0.01));
                }
                drawRef.current();
              }}
              onPointerUp={(event) => {
                if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
              }}
              onPointerCancel={(event) => {
                if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
              }}
            />
            <div className="viewer-3d-hint faint">{t("viewer.model3dHint")}</div>
          </>
        )}
      </div>
    </div>
  );
}
