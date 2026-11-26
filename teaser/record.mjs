import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const ROOT = resolve(import.meta.dirname);
const OUT_DIR = join(ROOT, "out");
const WIDTH = 1080;
const HEIGHT = 1920;
const DURATION_MS = 11200;
const PAD_MS = 400;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function serve() {
  return new Promise((resolveServer) => {
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        let path = url.pathname === "/" ? "/index.html" : url.pathname;
        const filePath = join(ROOT, decodeURIComponent(path));
        if (!filePath.startsWith(ROOT)) {
          res.writeHead(403).end("Forbidden");
          return;
        }
        const data = await readFile(filePath);
        res.writeHead(200, { "Content-Type": MIME[extname(filePath)] || "application/octet-stream" });
        res.end(data);
      } catch {
        res.writeHead(404).end("Not found");
      }
    });
    server.listen(0, "127.0.0.1", () => resolveServer(server));
  });
}

async function ensureOutDir() {
  await mkdir(OUT_DIR, { recursive: true });
}

function run(cmd, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit" });
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${cmd} exited with ${code}`));
    });
  });
}

async function synthesizeAudio(wavPath) {
  // Layered cinematic bed + impacts via ffmpeg
  const filter = [
    "sine=f=55:d=11.2",
    "sine=f=82.4:d=11.2",
    "sine=f=110:d=0.7",
    "sine=f=146.8:d=0.8",
    "sine=f=220:d=1.2",
    "sine=f=98:d=1.1",
    "sine=f=65.4:d=2.6",
    "sine=f=196:d=1.6",
    "anoisesrc=d=0.4:color=pink:r=48000",
    "anoisesrc=d=0.55:color=pink:r=48000",
    "anoisesrc=d=0.55:color=brown:r=48000",
  ].join("|");

  // Build a more controllable mix with adelay
  await run("ffmpeg", [
    "-y",
    "-f", "lavfi", "-i", "sine=frequency=55:sample_rate=48000:duration=11.2",
    "-f", "lavfi", "-i", "sine=frequency=82.4:sample_rate=48000:duration=11.2",
    "-f", "lavfi", "-i", "sine=frequency=196:sample_rate=48000:duration=0.9",
    "-f", "lavfi", "-i", "anoisesrc=color=pink:sample_rate=48000:duration=0.45",
    "-f", "lavfi", "-i", "sine=frequency=329.6:sample_rate=48000:duration=1.0",
    "-f", "lavfi", "-i", "anoisesrc=color=brown:sample_rate=48000:duration=0.55",
    "-f", "lavfi", "-i", "sine=frequency=65.4:sample_rate=48000:duration=2.8",
    "-f", "lavfi", "-i", "sine=frequency=392:sample_rate=48000:duration=1.4",
    "-filter_complex",
    [
      "[0]volume=0.12[a0]",
      "[1]volume=0.05[a1]",
      "[2]adelay=120|120,afade=t=in:st=0:d=0.05,afade=t=out:st=0.55:d=0.35,volume=0.09[a2]",
      "[3]adelay=200|200,afade=t=out:st=0.15:d=0.3,volume=0.16[a3]",
      "[4]adelay=2300|2300,afade=t=in:st=0:d=0.08,afade=t=out:st=0.7:d=0.3,volume=0.05[a4]",
      "[5]adelay=2200|2200,afade=t=out:st=0.12:d=0.42,volume=0.18[a5]",
      "[3]adelay=5900|5900,afade=t=out:st=0.12:d=0.28,volume=0.14[a6]",
      "[6]adelay=7850|7850,afade=t=in:st=0:d=0.05,afade=t=out:st=1.8:d=1.0,volume=0.14[a7]",
      "[7]adelay=8400|8400,afade=t=in:st=0:d=0.08,afade=t=out:st=0.8:d=0.6,volume=0.04[a8]",
      "[5]adelay=7850|7850,afade=t=out:st=0.15:d=0.4,volume=0.2[a9]",
      "[a0][a1][a2][a3][a4][a5][a6][a7][a8][a9]amix=inputs=10:normalize=0:dropout_transition=0,alimiter=limit=0.9[aout]",
    ].join(";"),
    "-map", "[aout]",
    "-t", "11.2",
    wavPath,
  ]);
}

async function main() {
  await ensureOutDir();
  const server = await serve();
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/index.html?autoplay=1`;

  const browser = await chromium.launch({
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });

  const context = await browser.newContext({
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 1,
    recordVideo: {
      dir: OUT_DIR,
      size: { width: WIDTH, height: HEIGHT },
    },
  });

  const page = await context.newPage();
  await page.goto(url, { waitUntil: "networkidle" });
  await page.evaluate(async () => {
    if (typeof window.__startTeaser === "function") await window.__startTeaser();
  });
  await page.waitForTimeout(DURATION_MS + PAD_MS);

  const videoPath = await page.video().path();
  await context.close();
  await browser.close();
  server.close();

  const webmPath = join(OUT_DIR, "teaser-raw.webm");
  const wavPath = join(OUT_DIR, "teaser-audio.wav");
  const exportDir = join(ROOT, "exports");
  await mkdir(exportDir, { recursive: true });
  const mp4Path = join(exportDir, "tapworthy-eternal-sbi-teaser-9x16.mp4");
  const previewPath = join(exportDir, "tapworthy-eternal-sbi-teaser-preview.jpg");

  await run("mv", [videoPath, webmPath]);
  await synthesizeAudio(wavPath);

  await run("ffmpeg", [
    "-y",
    "-i", webmPath,
    "-i", wavPath,
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-profile:v", "high",
    "-level", "4.2",
    "-crf", "16",
    "-preset", "slow",
    "-r", "30",
    "-c:a", "aac",
    "-b:a", "192k",
    "-shortest",
    "-movflags", "+faststart",
    mp4Path,
  ]);

  await run("ffmpeg", [
    "-y",
    "-ss", "9.4",
    "-i", mp4Path,
    "-frames:v", "1",
    "-q:v", "2",
    previewPath,
  ]);

  console.log(JSON.stringify({
    webmPath,
    wavPath,
    mp4Path,
    previewPath,
    exists: {
      mp4: existsSync(mp4Path),
      preview: existsSync(previewPath),
    },
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
