import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { SCORE_THRESHOLDS } from "../lib/scoring";
import { useI18n } from "../lib/i18n";

export type ColumnColorMode = "score" | "risk";

export interface Matrix3DRow {
  key: string;
  label: string;
  /** null means untested / not applicable */
  values: (number | null)[];
}

interface DataMatrix3DProps {
  columns: string[];
  rows: Matrix3DRow[];
  height?: number;
  unit?: string;
  maxValue?: number;
  columnColorModes?: ColumnColorMode[];
  onCellClick?: (rowKey: string, colIndex: number) => void;
}

interface HoverTip {
  x: number;
  y: number;
  rowLabel: string;
  colLabel: string;
  value: number | null;
}

interface BarEntry {
  mesh: THREE.Mesh;
  mat: THREE.MeshStandardMaterial;
  targetH: number;
  currentH: number;
  rowKey: string;
  rowLabel: string;
  colIndex: number;
  colLabel: string;
  value: number | null;
  mode: ColumnColorMode;
}

interface SceneHandle {
  stage: THREE.Group;
  camera: THREE.PerspectiveCamera;
  dirLight: THREE.DirectionalLight;
  bars: BarEntry[];
  pickables: THREE.Mesh[];
  disposables: { dispose(): void }[];
  setRadius: (r: number) => void;
  resetHover: () => void;
  shapeKey: string;
}

function barColorHex(v: number | null, maxVal: number, mode: ColumnColorMode): number {
  if (v == null) return 0xcbd5e1;
  const pct = maxVal > 0 ? (v / maxVal) * 100 : 0;
  if (mode === "risk") {
    if (pct <= 0.1) return 0xe2e8f0;
    if (pct < 15) return 0xf59e0b;
    return 0xe11d48;
  }
  if (pct >= SCORE_THRESHOLDS.excellent) return 0x10b981;
  if (pct >= SCORE_THRESHOLDS.good) return 0x2563eb;
  if (pct >= SCORE_THRESHOLDS.warn) return 0xf59e0b;
  return 0xe11d48;
}

function makeTextSprite(
  text: string,
  color = "#334155",
  fontSize = 24,
  align: "center" | "left" = "center"
): THREE.Sprite {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  const font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
  ctx.font = font;
  const textW = Math.ceil(ctx.measureText(text).width);
  const padX = 16;
  const w = textW + padX * 2;
  const h = fontSize + 18;
  canvas.width = w;
  canvas.height = h;

  // Crisp light pill backdrop so labels stay readable from any angle
  ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
  ctx.strokeStyle = "rgba(203, 213, 225, 0.9)";
  ctx.lineWidth = 2;
  const r = 10;
  ctx.beginPath();
  ctx.moveTo(r, 1);
  ctx.lineTo(w - r, 1);
  ctx.quadraticCurveTo(w - 1, 1, w - 1, r);
  ctx.lineTo(w - 1, h - r);
  ctx.quadraticCurveTo(w - 1, h - 1, w - r, h - 1);
  ctx.lineTo(r, h - 1);
  ctx.quadraticCurveTo(1, h - 1, 1, h - r);
  ctx.lineTo(1, r);
  ctx.quadraticCurveTo(1, 1, r, 1);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillText(text, w / 2, h / 2 + 1);

  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true });
  const sprite = new THREE.Sprite(mat);
  const scale = 0.0105;
  sprite.scale.set(w * scale, h * scale, 1);
  if (align === "left") {
    sprite.center.set(0, 0.5);
  }
  return sprite;
}

export const DataMatrix3D: React.FC<DataMatrix3DProps> = ({
  columns,
  rows,
  height = 360,
  unit = "%",
  maxValue = 100,
  columnColorModes,
  onCellClick,
}) => {
  const { tr } = useI18n();
  const mountRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<SceneHandle | null>(null);
  const [hover, setHover] = useState<HoverTip | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);
  const clickRef = useRef(onCellClick);
  clickRef.current = onCellClick;

  const hasRiskCols = columnColorModes?.includes("risk") ?? false;
  const hasUntested = rows.some((r) => r.values.some((v) => v == null));

  // Effect 1: Create WebGLRenderer, scene, lights, camera, and interaction loop ONCE per mount
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    } catch {
      setWebglFailed(true);
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = container.clientWidth || 720;
    const hPx = container.clientHeight || height;
    renderer.setPixelRatio(dpr);
    renderer.setSize(width, hPx);
    renderer.setClearColor(0x000000, 0);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, width / hPx, 0.1, 100);
    const stage = new THREE.Group();
    scene.add(stage);

    const hemi = new THREE.HemisphereLight(0xffffff, 0xe2e8f0, 1.15);
    scene.add(hemi);

    const dirLight = new THREE.DirectionalLight(0xffffff, 1.05);
    dirLight.position.set(7, 13, 9);
    dirLight.castShadow = true;
    dirLight.shadow.mapSize.set(1024, 1024);
    dirLight.shadow.camera.near = 2;
    dirLight.shadow.camera.far = 36;
    dirLight.shadow.bias = -0.0005;
    scene.add(dirLight);

    const fillLight = new THREE.DirectionalLight(0x93c5fd, 0.35);
    fillLight.position.set(-8, 5, -6);
    scene.add(fillLight);

    let yaw = -0.52;
    let pitch = 0.56;
    let targetYaw = yaw;
    let targetPitch = pitch;
    let radius = 15.5;

    const updateCamera = () => {
      camera.position.set(
        Math.sin(yaw) * Math.cos(pitch) * radius + 0.65,
        Math.sin(pitch) * radius + 0.85,
        Math.cos(yaw) * Math.cos(pitch) * radius + 0.35
      );
      camera.lookAt(0.65, 0.65, 0.25);
    };
    updateCamera();

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2(-10, -10);
    let dragging = false;
    let moved = false;
    let downX = 0;
    let downY = 0;
    let prevX = 0;
    let prevY = 0;
    let hoveredIdx = -1;

    const handle: SceneHandle = {
      stage,
      camera,
      dirLight,
      bars: [],
      pickables: [],
      disposables: [],
      setRadius: (r) => {
        radius = r;
      },
      resetHover: () => {
        hoveredIdx = -1;
        setHover(null);
      },
      shapeKey: "",
    };
    handleRef.current = handle;

    const dom = renderer.domElement;
    dom.style.cursor = "grab";

    const raycastAt = (clientX: number, clientY: number) => {
      const rect = dom.getBoundingClientRect();
      pointer.x = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      pointer.y = -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(handle.pickables, false);
      if (hits.length > 0) {
        const idx = hits[0]!.object.userData.barIndex as number;
        return { idx, rect };
      }
      return { idx: -1, rect };
    };

    const onPointerDown = (e: PointerEvent) => {
      dragging = true;
      moved = false;
      downX = e.clientX;
      downY = e.clientY;
      prevX = e.clientX;
      prevY = e.clientY;
      const { idx } = raycastAt(e.clientX, e.clientY);
      hoveredIdx = idx;
      dom.style.cursor = "grabbing";
    };

    const onPointerMove = (e: PointerEvent) => {
      if (dragging) {
        const dx = e.clientX - prevX;
        const dy = e.clientY - prevY;
        if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) moved = true;
        prevX = e.clientX;
        prevY = e.clientY;
        targetYaw -= dx * 0.007;
        targetPitch = Math.max(0.24, Math.min(1.22, targetPitch + dy * 0.006));
        setHover(null);
        return;
      }
      const { idx, rect } = raycastAt(e.clientX, e.clientY);
      if (idx >= 0 && handle.bars[idx]) {
        hoveredIdx = idx;
        const b = handle.bars[idx]!;
        dom.style.cursor = clickRef.current && b.value != null ? "pointer" : "grab";
        setHover({
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
          rowLabel: b.rowLabel,
          colLabel: b.colLabel,
          value: b.value,
        });
      } else {
        hoveredIdx = -1;
        dom.style.cursor = "grab";
        setHover(null);
      }
    };

    const onPointerUp = () => {
      if (dragging && !moved && hoveredIdx >= 0) {
        const b = handle.bars[hoveredIdx];
        if (b && b.value != null) clickRef.current?.(b.rowKey, b.colIndex);
      }
      dragging = false;
      const b = hoveredIdx >= 0 ? handle.bars[hoveredIdx] : undefined;
      dom.style.cursor = b && clickRef.current && b.value != null ? "pointer" : "grab";
    };

    const onPointerLeave = () => {
      dragging = false;
      hoveredIdx = -1;
      setHover(null);
    };

    dom.addEventListener("pointerdown", onPointerDown);
    dom.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    dom.addEventListener("pointerleave", onPointerLeave);

    const ro = new ResizeObserver(() => {
      const w = container.clientWidth || 720;
      const h = container.clientHeight || height;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(container);

    let raf = 0;
    const animate = () => {
      raf = requestAnimationFrame(animate);
      yaw += (targetYaw - yaw) * 0.12;
      pitch += (targetPitch - pitch) * 0.12;
      updateCamera();

      for (let i = 0; i < handle.bars.length; i++) {
        const b = handle.bars[i]!;
        const isHov = i === hoveredIdx;
        const desiredH = isHov ? b.targetH + 0.16 : b.targetH;
        b.currentH += (desiredH - b.currentH) * 0.14;
        b.mesh.scale.y = b.currentH;
        b.mesh.position.y = b.currentH / 2;
        b.mat.emissive.setHex(isHov ? 0x1d4ed8 : 0x000000);
        b.mat.emissiveIntensity = isHov ? 0.2 : 0;
      }

      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      dom.removeEventListener("pointerdown", onPointerDown);
      dom.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      dom.removeEventListener("pointerleave", onPointerLeave);
      for (const b of handle.bars) b.mat.dispose();
      for (const d of handle.disposables) d.dispose();
      dirLight.shadow.map?.dispose();
      renderer.dispose();
      try {
        renderer.forceContextLoss();
      } catch {}
      if (dom.parentNode === container) container.removeChild(dom);
      handleRef.current = null;
      setHover(null);
    };
  }, [height]);

  // Effect 2: Update bar heights in-place or rebuild stage meshes WITHOUT recreating WebGLRenderer
  useEffect(() => {
    const h = handleRef.current;
    if (!h) return;

    const MAX_BAR_H = 2.95;
    const nCols = columns.length;
    const nRows = rows.length;
    const modesKey = (columnColorModes ?? []).join(",");
    const shapeKey = `${columns.join("\0")}||${rows.map((r) => `${r.key}:${r.label}`).join("\0")}||${modesKey}`;

    if (nCols === 0 || nRows === 0) {
      h.stage.clear();
      for (const b of h.bars) b.mat.dispose();
      for (const d of h.disposables) d.dispose();
      h.bars = [];
      h.pickables = [];
      h.disposables = [];
      h.shapeKey = "";
      h.resetHover();
      return;
    }

    // Fast path: same columns & rows (e.g. live SSE updates) -> update heights & colors in-place
    if (h.shapeKey === shapeKey && h.bars.length === nRows * nCols) {
      let bi = 0;
      for (let rIdx = 0; rIdx < nRows; rIdx++) {
        const row = rows[rIdx]!;
        for (let cIdx = 0; cIdx < nCols; cIdx++) {
          const val = row.values[cIdx] ?? null;
          const mode: ColumnColorMode = columnColorModes?.[cIdx] ?? "score";
          const entry = h.bars[bi++];
          if (!entry) continue;
          const ratio = val != null && maxValue > 0 ? Math.max(0, Math.min(1, val / maxValue)) : 0;
          entry.targetH = val == null ? 0.1 : Math.max(0.12, ratio * MAX_BAR_H);
          entry.value = val;
          entry.mode = mode;
          entry.mat.color.setHex(barColorHex(val, maxValue, mode));
        }
      }
      return;
    }

    // Rebuild stage geometry only when grid shape/labels change
    h.stage.clear();
    for (const b of h.bars) b.mat.dispose();
    for (const d of h.disposables) d.dispose();
    h.bars = [];
    h.pickables = [];
    h.disposables = [];
    h.resetHover();
    h.shapeKey = shapeKey;

    const spacingX = 1.32;
    const spacingZ = 1.42;
    const spanX = (nCols - 1) * spacingX;
    const spanZ = (nRows - 1) * spacingZ;
    const maxSpan = Math.max(spanX, spanZ, 5.2);

    const sc = maxSpan * 1.15;
    h.dirLight.shadow.camera.left = -sc;
    h.dirLight.shadow.camera.right = sc;
    h.dirLight.shadow.camera.top = sc;
    h.dirLight.shadow.camera.bottom = -sc;
    h.dirLight.shadow.camera.updateProjectionMatrix();
    h.setRadius(Math.max(15.4, maxSpan * 2.55));

    const padX = spanX + 2.2;
    const padZ = spanZ + 2.2;
    const baseGeo = new THREE.BoxGeometry(padX, 0.16, padZ);
    const baseMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.65, metalness: 0.05 });
    const baseMesh = new THREE.Mesh(baseGeo, baseMat);
    baseMesh.position.y = -0.08;
    baseMesh.receiveShadow = true;
    h.stage.add(baseMesh);

    const gridLinesMat = new THREE.LineBasicMaterial({ color: 0xdbe3ee });
    const gridPoints: THREE.Vector3[] = [];
    for (let c = 0; c < nCols; c++) {
      const x = c * spacingX - spanX / 2;
      gridPoints.push(new THREE.Vector3(x, 0.005, -padZ / 2 + 0.35), new THREE.Vector3(x, 0.005, padZ / 2 - 0.35));
    }
    for (let r = 0; r < nRows; r++) {
      const z = r * spacingZ - spanZ / 2;
      gridPoints.push(new THREE.Vector3(-padX / 2 + 0.35, 0.005, z), new THREE.Vector3(padX / 2 - 0.35, 0.005, z));
    }
    const gridGeo = new THREE.BufferGeometry().setFromPoints(gridPoints);
    h.stage.add(new THREE.LineSegments(gridGeo, gridLinesMat));

    const barGeo = new THREE.BoxGeometry(0.66, 1, 0.66);
    h.disposables.push(baseGeo, baseMat, gridGeo, gridLinesMat, barGeo);

    rows.forEach((row, rIdx) => {
      const z = rIdx * spacingZ - spanZ / 2;
      for (let cIdx = 0; cIdx < nCols; cIdx++) {
        const val = row.values[cIdx] ?? null;
        const mode: ColumnColorMode = columnColorModes?.[cIdx] ?? "score";
        const x = cIdx * spacingX - spanX / 2;
        const ratio = val != null && maxValue > 0 ? Math.max(0, Math.min(1, val / maxValue)) : 0;
        const targetH = val == null ? 0.1 : Math.max(0.12, ratio * MAX_BAR_H);
        const mat = new THREE.MeshStandardMaterial({
          color: barColorHex(val, maxValue, mode),
          roughness: 0.28,
          metalness: 0.08,
        });
        const mesh = new THREE.Mesh(barGeo, mat);
        mesh.position.set(x, 0.05, z);
        mesh.scale.set(1, 0.05, 1);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData = { barIndex: h.bars.length };
        h.stage.add(mesh);
        h.pickables.push(mesh);
        h.bars.push({
          mesh,
          mat,
          targetH,
          currentH: 0.05,
          rowKey: row.key,
          rowLabel: row.label,
          colIndex: cIdx,
          colLabel: columns[cIdx]!,
          value: val,
          mode,
        });
      }
    });

    // Column labels placed clearly in front of the base (+Z)
    columns.forEach((col, cIdx) => {
      const x = cIdx * spacingX - spanX / 2;
      const sp = makeTextSprite(col, "#334155", 22, "center");
      sp.position.set(x, 0.12, padZ / 2 + 0.85);
      h.stage.add(sp);
      if (sp.material.map) h.disposables.push(sp.material.map);
      h.disposables.push(sp.material);
    });

    // Row labels anchored left-aligned clearly OUTSIDE the +X edge so tall back-row bars never occlude them
    rows.forEach((row, rIdx) => {
      const z = rIdx * spacingZ - spanZ / 2;
      const shortLabel = row.label.length > 16 ? `${row.label.slice(0, 15)}…` : row.label;
      const sp = makeTextSprite(shortLabel, "#0f172a", 22, "left");
      sp.position.set(padX / 2 + 1.15, 0.14, z);
      h.stage.add(sp);
      if (sp.material.map) h.disposables.push(sp.material.map);
      h.disposables.push(sp.material);
    });
  }, [columns, rows, maxValue, columnColorModes]);

  if (webglFailed) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
        {tr("当前环境未启用 WebGL，可查看下方图表与能力实测矩阵。", "WebGL is unavailable in this environment. View the charts and capability matrix below.")}
      </div>
    );
  }

  const containerW = mountRef.current?.clientWidth ?? 500;

  return (
    <div
      className="relative w-full select-none overflow-hidden rounded-xl bg-gradient-to-b from-slate-50/70 to-white border border-slate-200/80"
      style={{ height }}
    >
      <div ref={mountRef} className="h-full w-full" />

      <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5 rounded-lg bg-white/92 px-2.5 py-1 text-[11px] font-medium text-slate-600 border border-slate-200/80 shadow-xs">
          {hasRiskCols ? (
            <>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-emerald-500 inline-block" />
                {tr("通过 90%+", "Pass 90%+")}
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-blue-600 inline-block" />
                75–89%
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-amber-500 inline-block" />
                {tr("需关注", "Watch")}
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-rose-600 inline-block" />
                {tr("异常偏高", "High Risk")}
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-slate-300 inline-block" />
                {tr("无异常 / 待测", "Clear / Pending")}
              </span>
            </>
          ) : (
            <>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-emerald-500 inline-block" />
                90+
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-blue-600 inline-block" />
                75–89
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-amber-500 inline-block" />
                50–74
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="h-2 w-2 rounded-xs bg-rose-600 inline-block" />
                &lt;50
              </span>
              {hasUntested && (
                <span className="inline-flex items-center gap-1">
                  <i className="h-2 w-2 rounded-xs bg-slate-300 inline-block" />
                  {tr("未测", "Untested")}
                </span>
              )}
            </>
          )}
        </div>

        <div className="rounded-lg bg-white/92 px-2.5 py-1 text-[11px] text-slate-500 border border-slate-200/80">
          {onCellClick
            ? tr("拖拽旋转 · 点击柱体下钻", "Drag to rotate · Click bar to drill down")
            : tr("拖拽旋转视角", "Drag to rotate")}
        </div>
      </div>

      {hover && (
        <div
          className="pointer-events-none absolute z-20 max-w-[240px] rounded-xl bg-white/96 border border-slate-200 px-3 py-2 shadow-lg text-xs"
          style={{
            left: Math.max(8, Math.min(hover.x + 14, containerW - 248)),
            top: Math.max(12, hover.y - 54),
          }}
        >
          <div className="font-semibold text-slate-900 truncate">{hover.rowLabel}</div>
          <div className="text-slate-500 flex items-center justify-between gap-4 mt-0.5">
            <span>{hover.colLabel}</span>
            <span className="font-mono font-bold text-blue-600">
              {hover.value == null ? tr("未测", "Untested") : `${hover.value}${unit}`}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
