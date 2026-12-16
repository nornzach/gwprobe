import React, { useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import { X, Download, Copy, Check, Share2, Shield } from "lucide-react";
import { type ExecutiveDigest, getRadarAxes } from "../lib/scoring";
import { formatDuration } from "../lib/api";
import { formatLocaleDateTime, useI18n, type Lang } from "../lib/i18n";
import { useDialogBehavior } from "../lib/useDialogBehavior";

interface SharePosterModalProps {
  open: boolean;
  reportName: string;
  targets: string[];
  started?: string;
  digest: ExecutiveDigest;
  onClose: () => void;
  notify: (msg: string, isError?: boolean) => void;
}

type PosterStyle = "studio" | "cobalt" | "mint";

const STYLES: Record<
  PosterStyle,
  {
    labelZh: string;
    labelEn: string;
    bg0: string;
    bg1: string;
    cardBg: string;
    border: string;
    ink: string;
    muted: string;
    accent: string;
    grid: string;
  }
> = {
  studio: {
    labelZh: "极简纯白",
    labelEn: "Pure Studio",
    bg0: "#f8fafc",
    bg1: "#eef2f7",
    cardBg: "#ffffff",
    border: "#e2e8f0",
    ink: "#0f172a",
    muted: "#64748b",
    accent: "#2563eb",
    grid: "rgba(15, 23, 42, 0.05)",
  },
  cobalt: {
    labelZh: "晴空蓝调",
    labelEn: "Cobalt Sky",
    bg0: "#eff6ff",
    bg1: "#e0f2fe",
    cardBg: "#ffffff",
    border: "#bfdbfe",
    ink: "#0f172a",
    muted: "#475569",
    accent: "#0284c7",
    grid: "rgba(37, 99, 235, 0.06)",
  },
  mint: {
    labelZh: "青翠实测",
    labelEn: "Emerald Lab",
    bg0: "#ecfdf5",
    bg1: "#f0fdf4",
    cardBg: "#ffffff",
    border: "#bbf7d0",
    ink: "#0f172a",
    muted: "#475569",
    accent: "#059669",
    grid: "rgba(5, 150, 105, 0.06)",
  },
};

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function clipText(s: string, max = 28): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function drawPoster(
  canvas: HTMLCanvasElement,
  styleKey: PosterStyle,
  displayName: string,
  started: string | undefined,
  digest: ExecutiveDigest,
  lang: Lang
) {
  const isEn = lang === "en";
  const axes = getRadarAxes(lang);
  const W = 1080;
  const H = 1440;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d")!;
  const t = STYLES[styleKey];

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, t.bg0);
  bg.addColorStop(1, t.bg1);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = t.grid;
  for (let gx = 36; gx < W; gx += 36) {
    for (let gy = 36; gy < H; gy += 36) {
      ctx.beginPath();
      ctx.arc(gx, gy, 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Header
  ctx.fillStyle = t.accent;
  ctx.font = "700 22px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
  ctx.fillText(isEn ? "gwprobe · LLM Gateway Compatibility Report" : "gwprobe · LLM 网关兼容实测", 68, 82);

  const dateText = formatLocaleDateTime(lang, started ?? new Date().toISOString());
  ctx.fillStyle = t.muted;
  ctx.font = "500 19px ui-monospace, Menlo, monospace";
  ctx.fillText(dateText, W - 68 - ctx.measureText(dateText).width, 82);

  ctx.fillStyle = t.ink;
  ctx.font = "800 48px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
  ctx.fillText(clipText(displayName, 26), 68, 152, W - 136);

  // Score Card
  roundRect(ctx, 64, 192, W - 128, 256, 24);
  ctx.fillStyle = t.cardBg;
  ctx.fill();
  ctx.strokeStyle = t.border;
  ctx.lineWidth = 2;
  ctx.stroke();

  const gradeColors: Record<string, [string, string]> = {
    S: ["#059669", "#10b981"],
    A: ["#2563eb", "#0ea5e9"],
    B: ["#d97706", "#f59e0b"],
    C: ["#ea580c", "#f97316"],
    F: ["#e11d48", "#be123c"],
  };
  const [gc0, gc1] = gradeColors[digest.grade] ?? ["#2563eb", "#0ea5e9"];
  const crestGrad = ctx.createLinearGradient(100, 224, 286, 410);
  crestGrad.addColorStop(0, gc0);
  crestGrad.addColorStop(1, gc1);
  roundRect(ctx, 100, 224, 188, 188, 30);
  ctx.fillStyle = crestGrad;
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  ctx.font = "900 110px -apple-system, sans-serif";
  ctx.fillText(digest.grade, 100 + (188 - ctx.measureText(digest.grade).width) / 2, 354);
  ctx.font = "700 20px ui-monospace, monospace";
  const scTag = `${digest.score} / 100`;
  ctx.fillText(scTag, 100 + (188 - ctx.measureText(scTag).width) / 2, 394);

  ctx.fillStyle = t.ink;
  ctx.font = "800 32px -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText(digest.headline, 324, 286, W - 324 - 96);

  const kpis = [
    [isEn ? "Core Pass" : "核心通过率", `${(digest.corePassRate * 100).toFixed(1)}%`],
    [isEn ? "Slowest P50" : "最慢 P50", `${formatDuration(digest.maxP50)} · ${digest.speedLabel}`],
    digest.totalAccessFails > 0
      ? [isEn ? "Diffs / Fails" : "差异 / 失败", `${digest.totalDiffs} / ${digest.totalAccessFails}`]
      : [isEn ? "Cases / Diffs" : "实测 / 差异", `${digest.totalExecuted} / ${digest.totalDiffs}`],
  ];
  kpis.forEach(([k, v], i) => {
    const kx = 324 + i * 224;
    ctx.fillStyle = t.muted;
    ctx.font = "600 18px -apple-system, 'PingFang SC', sans-serif";
    ctx.fillText(k, kx, 354, 210);
    ctx.fillStyle = t.ink;
    ctx.font = "700 26px ui-monospace, 'PingFang SC', monospace";
    ctx.fillText(v, kx, 392, 210);
  });

  // Middle Row: Radar + 6 Scenarios
  roundRect(ctx, 64, 476, 464, 512, 24);
  ctx.fillStyle = t.cardBg;
  ctx.fill();
  ctx.strokeStyle = t.border;
  ctx.stroke();

  ctx.fillStyle = t.ink;
  ctx.font = "700 25px -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText(isEn ? "6-Axis Radar" : "六维兼容雷达", 96, 526);

  const cx = 296;
  const cy = 748;
  const radius = 128;
  const avgAxes = axes.map((_, ai) => {
    const tested = digest.routeScores
      .map((r) => r.radarAxes[ai])
      .filter((v): v is number => v != null);
    if (!tested.length) return 0;
    return Math.round(tested.reduce((s, v) => s + v, 0) / tested.length);
  });

  for (let ring = 1; ring <= 4; ring++) {
    const r = (radius * ring) / 4;
    ctx.beginPath();
    axes.forEach((_, i) => {
      const ang = -Math.PI / 2 + (i * Math.PI * 2) / axes.length;
      const px = cx + Math.cos(ang) * r;
      const py = cy + Math.sin(ang) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.strokeStyle = t.border;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  axes.forEach((label, i) => {
    const ang = -Math.PI / 2 + (i * Math.PI * 2) / axes.length;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(ang) * radius, cy + Math.sin(ang) * radius);
    ctx.strokeStyle = t.border;
    ctx.stroke();

    const lx = cx + Math.cos(ang) * (radius + 46);
    const ly = cy + Math.sin(ang) * (radius + 34);
    ctx.fillStyle = t.muted;
    ctx.font = "600 15px -apple-system, 'PingFang SC', sans-serif";
    const measured = Math.min(ctx.measureText(label).width, 130);
    ctx.fillText(label, lx - measured / 2, ly + 5, 130);
  });

  ctx.beginPath();
  avgAxes.forEach((val, i) => {
    const ang = -Math.PI / 2 + (i * Math.PI * 2) / axes.length;
    const r = (radius * Math.max(0, Math.min(100, val))) / 100;
    const px = cx + Math.cos(ang) * r;
    const py = cy + Math.sin(ang) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.closePath();
  ctx.fillStyle = `${t.accent}28`;
  ctx.fill();
  ctx.strokeStyle = t.accent;
  ctx.lineWidth = 3;
  ctx.stroke();

  roundRect(ctx, 554, 476, 462, 512, 24);
  ctx.fillStyle = t.cardBg;
  ctx.fill();
  ctx.strokeStyle = t.border;
  ctx.stroke();

  ctx.fillStyle = t.ink;
  ctx.font = "700 25px -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText(isEn ? "6 Capability Checks" : "六大维度实测", 588, 526);

  const badgeColors: Record<string, { bg: string; fg: string }> = {
    excellent: { bg: "#ecfdf5", fg: "#047857" },
    good: { bg: "#eff6ff", fg: "#1d4ed8" },
    warn: { bg: "#fffbeb", fg: "#b45309" },
    bad: { bg: "#fff1f2", fg: "#be123c" },
    untested: { bg: "#f1f5f9", fg: "#64748b" },
  };

  digest.scenarios.forEach((sc, idx) => {
    const sy = 556 + idx * 69;
    const bc = badgeColors[sc.status] ?? badgeColors.untested;

    ctx.fillStyle = t.ink;
    ctx.font = "700 22px -apple-system, 'PingFang SC', sans-serif";
    ctx.fillText(sc.title, 588, sy + 28, 260);

    ctx.fillStyle = t.muted;
    ctx.font = "500 17px ui-monospace, monospace";
    ctx.fillText(sc.total ? `${sc.passed}/${sc.total}` : "—", 588, sy + 52, 260);

    roundRect(ctx, 868, sy + 10, 118, 38, 19);
    ctx.fillStyle = bc.bg;
    ctx.fill();
    ctx.fillStyle = bc.fg;
    ctx.font = "700 17px -apple-system, 'PingFang SC', sans-serif";
    ctx.fillText(sc.statusLabel, 868 + (118 - Math.min(ctx.measureText(sc.statusLabel).width, 106)) / 2, sy + 35, 106);
  });

  // Bottom Highlights & Risk Summary
  roundRect(ctx, 64, 1016, W - 128, 280, 24);
  ctx.fillStyle = t.cardBg;
  ctx.fill();
  ctx.strokeStyle = t.border;
  ctx.stroke();

  ctx.fillStyle = "#047857";
  ctx.font = "700 23px -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText(isEn ? "Highlights" : "通过亮点", 100, 1066);
  if (digest.highlights.length > 0) {
    digest.highlights.slice(0, 3).forEach((item, i) => {
      ctx.fillStyle = t.ink;
      ctx.font = "500 20px -apple-system, 'PingFang SC', sans-serif";
      ctx.fillText(`✓  ${clipText(item, 28)}`, 100, 1116 + i * 48, 430);
    });
  } else {
    ctx.fillStyle = t.muted;
    ctx.font = "500 20px -apple-system, 'PingFang SC', sans-serif";
    ctx.fillText(isEn ? "—  No highlights yet" : "—  暂无高分亮点", 100, 1116, 430);
  }

  if (digest.pitfalls.length > 0) {
    ctx.fillStyle = "#b45309";
    ctx.font = "700 23px -apple-system, 'PingFang SC', sans-serif";
    ctx.fillText(isEn ? "Attention Needed" : "需关注项", 560, 1066);
    digest.pitfalls.slice(0, 3).forEach((item, i) => {
      ctx.fillStyle = t.ink;
      ctx.font = "500 20px -apple-system, 'PingFang SC', sans-serif";
      ctx.fillText(`!  ${clipText(item, 28)}`, 560, 1116 + i * 48, 430);
    });
  } else {
    ctx.fillStyle = "#047857";
    ctx.font = "700 23px -apple-system, 'PingFang SC', sans-serif";
    ctx.fillText(isEn ? "Risk Check" : "风险排查", 560, 1066);
    ctx.fillStyle = "#047857";
    ctx.font = "500 20px -apple-system, 'PingFang SC', sans-serif";
    ctx.fillText(isEn ? "✓  No anomalies detected" : "✓  未检出异常项", 560, 1116, 430);
  }

  ctx.fillStyle = t.muted;
  ctx.font = "600 19px -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText(isEn ? "gwprobe · Black-Box LLM Gateway Compatibility Bench" : "gwprobe · LLM 网关协议兼容实测", 68, 1372);
}

export const SharePosterModal: React.FC<SharePosterModalProps> = ({
  open,
  reportName,
  targets,
  started,
  digest,
  onClose,
  notify,
}) => {
  const { lang, tr } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [posterStyle, setPosterStyle] = useState<PosterStyle>("studio");
  const defaultTitle = targets.join(" / ") || reportName;
  const [customTitle, setCustomTitle] = useState(defaultTitle);
  const [maskName, setMaskName] = useState(false);
  const [copiedImg, setCopiedImg] = useState(false);

  useDialogBehavior(open, onClose);

  useEffect(() => {
    setCustomTitle(defaultTitle);
  }, [defaultTitle]);

  const effectiveTitle = maskName
    ? tr("受测 LLM API 网关（已脱敏）", "Tested LLM API Gateway (Redacted)")
    : customTitle || tr("LLM 网关", "LLM Gateway");

  useEffect(() => {
    if (!open || !canvasRef.current) return;
    drawPoster(canvasRef.current, posterStyle, effectiveTitle, started, digest, lang);
  }, [open, posterStyle, effectiveTitle, started, digest, lang]);

  if (!open) return null;

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const link = document.createElement("a");
    link.download = `gwprobe-${reportName}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
    notify(tr("PNG 已下载", "PNG downloaded"));
  };

  const handleCopyImage = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/png"));
      if (!blob) throw new Error();
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setCopiedImg(true);
      notify(tr("图片已复制到剪贴板", "Image copied to clipboard"));
      setTimeout(() => setCopiedImg(false), 2000);
    } catch {
      notify(tr("请使用「下载 PNG」保存图片", "Use \"Download PNG\" to save the image"), true);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="studio-card max-w-4xl w-full max-h-[92vh] overflow-y-auto rounded-2xl p-6 grid grid-cols-1 md:grid-cols-12 gap-6"
      >
        <div className="md:col-span-7 flex items-center justify-center bg-slate-100 rounded-2xl p-4 border border-slate-200">
          <canvas ref={canvasRef} className="w-full max-w-[360px] h-auto rounded-xl shadow-lg border border-slate-200" />
        </div>

        <div className="md:col-span-5 flex flex-col justify-between space-y-5">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-bold text-slate-900 text-base">
                <Share2 className="h-4 w-4 text-blue-600" />
                {tr("导出测评海报", "Export Report Poster")}
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={tr("关闭", "Close")}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-600">{tr("配色风格", "Theme")}</label>
              <div className="grid grid-cols-3 gap-2">
                {(Object.keys(STYLES) as PosterStyle[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setPosterStyle(k)}
                    className={`rounded-xl py-2 text-xs font-semibold border transition cursor-pointer ${
                      posterStyle === k
                        ? "border-blue-600 bg-blue-50 text-blue-700"
                        : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                    }`}
                  >
                    {lang === "en" ? STYLES[k].labelEn : STYLES[k].labelZh}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-600">{tr("标题", "Title")}</label>
              <input
                type="text"
                disabled={maskName}
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:opacity-50"
              />
            </div>

            <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={maskName}
                onChange={(e) => setMaskName(e.target.checked)}
                className="accent-blue-600"
              />
              <Shield className="h-4 w-4 text-emerald-600 shrink-0" />
              {tr("隐藏网关名称（脱敏）", "Redact gateway name")}
            </label>
          </div>

          <div className="space-y-2.5">
            <button
              type="button"
              onClick={handleCopyImage}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-blue-700 transition cursor-pointer"
            >
              {copiedImg ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copiedImg ? tr("已复制", "Copied") : tr("复制图片", "Copy Image")}
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 transition cursor-pointer"
            >
              <Download className="h-4 w-4" />
              {tr("下载 PNG (1080×1440)", "Download PNG (1080×1440)")}
            </button>
          </div>
        </div>
      </motion.div>
    </div>
  );
};
