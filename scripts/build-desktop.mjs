import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function createIconPng(size = 256) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const half = size / 2;
  const radius = size * 0.44;
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const idx = row + 1 + x * 4;
      const dx = x - half;
      const dy = y - half;
      const ax = Math.abs(dx);
      const ay = Math.abs(dy);
      const corner = size * 0.22;
      const box = size * 0.44 - corner;
      const distCorner = Math.hypot(Math.max(ax - box, 0), Math.max(ay - box, 0));
      if (distCorner > corner) {
        raw[idx + 3] = 0;
        continue;
      }
      const r = Math.hypot(dx, dy);
      const grad = (x + y) / (size * 2);
      let R = Math.round(24 + grad * 28);
      let G = Math.round(35 + grad * 48);
      let B = Math.round(86 + grad * 130);
      // 雷达双环 + 中心高亮探测点
      if (Math.abs(r - radius * 0.68) < size * 0.025 || Math.abs(r - radius * 0.38) < size * 0.02) {
        R = 124;
        G = 156;
        B = 255;
      }
      if (r < size * 0.075) {
        R = 81;
        G = 207;
        B = 102;
      }
      raw[idx] = R;
      raw[idx + 1] = G;
      raw[idx + 2] = B;
      raw[idx + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const idat = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const jsFile of [
  ...readdirSync(join("src", "ui")).filter((f) => f.endsWith(".js")).map((f) => join("src", "ui", f)),
  join("desktop", "main.mjs"), join("desktop", "preload.cjs"),
]) {
  execFileSync(process.execPath, ["--check", jsFile], { stdio: "inherit" });
}

execFileSync(process.execPath, [join("node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], {
  stdio: "inherit",
});

if (existsSync(join("web", "package.json")) && existsSync(join("web", "node_modules"))) {
  execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["--prefix", "web", "run", "build"], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

mkdirSync(join("dist", "ui"), { recursive: true });
for (const file of readdirSync(join("src", "ui")).filter((f) => !f.endsWith(".ts"))) {
  copyFileSync(join("src", "ui", file), join("dist", "ui", file));
}

if (!existsSync(join("desktop", "icon.png"))) {
  mkdirSync("desktop", { recursive: true });
  writeFileSync(join("desktop", "icon.png"), createIconPng(512));
}

console.log("Desktop build completed -> dist/ + desktop/icon.png");
