import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { encodePng, keyOutBackdrop, type RgbaImage } from "./sticker-image";

// Host TTS. Keep the verified Korean voice and let Muse select its en-US voice.
const KOREAN_VOICE = "avocado_v2:MAI_03_ko_kr";

// One contract group for both host capabilities (the build generates the
// @space/privileged descriptors from this single definePrivilegedContracts).
export const privilegedContracts = definePrivilegedContracts({
  synthesizeKoreanSpeech: {
    request: z.object({
      text: z.string().trim().min(1).max(200),
      // "word" = lone vocabulary item, read as a Korean chunk (see
      // spokenText); "sentence" = example/collocation, read as-is.
      kind: z.enum(["word", "sentence"]),
    }),
    response: z.object({ dataBase64: z.string().min(1) }),
    timeoutMs: 60_000,
  },
  synthesizeEnglishSpeech: {
    request: z.object({ text: z.string().trim().min(1).max(200) }),
    response: z.object({ dataBase64: z.string().min(1) }),
    timeoutMs: 60_000,
  },
  // CapWords-style die-cut stickers: Muse's own image-edit model (the
  // bundled /opt/hatch/bin/media-generation CLI, same backend as the
  // image_gen tool) extracts the single named object from the user's photo
  // onto a flat magenta or green backdrop with a white outline.
  // sticker-image.ts keys it to alpha, then the action caches the PNG.
  cutOutSticker: {
    request: z.object({
      photoBase64: z.string().min(100).max(12_000_000),
      mimeType: z.enum(["image/jpeg", "image/png"]),
      korean: z.string().trim().min(1).max(60),
      chinese: z.string().trim().min(1).max(100),
      x: z.number().min(0).max(100),
      y: z.number().min(0).max(100),
    }),
    response: z.object({ dataBase64: z.string().min(1) }),
    timeoutMs: 240_000,
  },
});

// The TTS voice code-switches isolated loanwords to English even with a
// Korean voice and --language ko (쇼핑백 alone came out as "shopping
// bag"; verified 2026-12-27 by ASR: English decoding beat Korean for the
// bare word, Korean won clearly once a copula was attached). A lone word
// is therefore read as a Korean chunk — 쇼핑백이에요 / 모니터예요 — which
// locks the pronunciation to Korean and matches the chunk-based learning
// style. Sentences already carry Korean grammatical context.
function spokenText(text: string, kind: "word" | "sentence"): string {
  const t = text.trim();
  if (kind !== "word") return t;
  const bare = t.replace(/[.!?。！？…]+$/u, "");
  if (!bare || /(이에요|예요|입니다)$/u.test(bare)) return t;
  const last = bare.charCodeAt(bare.length - 1);
  const hasBatchim = last >= 0xac00 && last <= 0xd7a3 && (last - 0xac00) % 28 !== 0;
  return `${bare}${hasBatchim ? "이에요" : "예요"}.`;
}

async function synthesize(text: string, language: "ko" | "en"): Promise<string> {
  const voice = language === "ko" ? ["ko-KR", "--voice", KOREAN_VOICE] : ["en-US"];
  const outputPath = join(tmpdir(), `pai-zhao-tts-${randomUUID()}.mp3`);
  try {
    await run("/opt/hatch/bin/tts", [
      "speak", "--language", ...voice, "--format", "mp3",
      "--output", outputPath, "--text-stdin",
    ], 50_000, text);
    const bytes = await readFile(outputPath);
    if (bytes.length === 0) throw new Error("tts produced an empty file");
    return bytes.toString("base64");
  } finally {
    await unlink(outputPath).catch(() => undefined);
  }
}

function run(command: string, args: string[], timeoutMs: number, input = ""): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    if (timeoutMs <= 0) return reject(new Error("Media deadline exceeded"));
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      // Wait for close before finally removes files still in use.
    }, timeoutMs);
    child.stdin.on("error", () => { /* A failed process can close stdin early. */ });
    child.stdin.end(input);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-65_536);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-1024);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${command} timed out`));
      else if (code === 0) resolve({ stdout });
      else reject(new Error(`${command} exited ${code}: ${stderr.slice(0, 200)}`));
    });
  });
}

function cutoutPrompt(korean: string, chinese: string, x: number, y: number, green: boolean): string {
  const screen = green ? "green #00FF00" : "magenta #FF00FF";
  return [
    `Extract ONLY the ${chinese} (${korean}) located around ${Math.round(x)}% from the left and ${Math.round(y)}% from the top of this photo, as a die-cut sticker.`,
    "Keep that exact object: same shape, angle, colors, materials and details as in the photo. Remove every other object and the entire background.",
    `Place it centered on completely flat solid ${screen}. No gradient, shadow, floor, text or watermark.`,
    `Use exactly the same ${screen} inside all holes, including handles and loops. Add a thin white outline along BOTH outer and inner edges.`,
  ].join(" ");
}

/** Decode a webp/png/jpeg file to raw RGBA via GraphicsMagick, ffmpeg fallback. */
async function decodeToRgba(imagePath: string, workDir: string, deadline: number): Promise<RgbaImage> {
  const budget = (ms: number) => Math.min(ms, deadline - Date.now());
  const rawPath = join(workDir, "decoded.rgba");
  try {
    const { stdout } = await run("gm", ["identify", "-format", "%w %h", imagePath], budget(30_000));
    const [w = 0, h = 0] = stdout.trim().split(/\s+/).map(Number);
    if (!w || !h) throw new Error("gm identify gave no size");
    await run("gm", ["convert", imagePath, "-depth", "8", `rgba:${rawPath}`], budget(60_000));
    const data = await readFile(rawPath);
    if (data.length < w * h * 4) throw new Error("gm rgba output truncated");
    return { width: w, height: h, data: new Uint8Array(data.subarray(0, w * h * 4)) };
  } catch {
    // ffmpeg fallback: dimensions from ffprobe, pixels as rawvideo.
    const { stdout } = await run(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", imagePath],
      budget(30_000),
    );
    const [w = 0, h = 0] = stdout.trim().split(",").map(Number);
    if (!w || !h) throw new Error("ffprobe gave no size");
    await run(
      "ffmpeg",
      ["-v", "error", "-y", "-i", imagePath, "-f", "rawvideo", "-pix_fmt", "rgba", rawPath],
      budget(60_000),
    );
    const data = await readFile(rawPath);
    if (data.length < w * h * 4) throw new Error("ffmpeg rgba output truncated");
    return { width: w, height: h, data: new Uint8Array(data.subarray(0, w * h * 4)) };
  }
}

async function cutOutSticker(args: {
  photoBase64: string;
  mimeType: "image/jpeg" | "image/png";
  korean: string;
  chinese: string;
  x: number;
  y: number;
}): Promise<string> {
  const workDir = await mkdtemp(join(tmpdir(), "pai-zhao-sticker-"));
  try {
    const photoPath = join(workDir, args.mimeType === "image/png" ? "photo.png" : "photo.jpg");
    await writeFile(photoPath, Buffer.from(args.photoBase64, "base64"));

    // One retry when the model ignores the magenta backdrop or the keying
    // coverage looks wrong; a clean cutout usually lands in ~6s.
    const deadline = Date.now() + 225_000;
    const preferGreen = /粉色|粉红|玫红|紫色|品红|분홍|핑크|보라|자주색|pink|purple|magenta|violet/i.test(args.chinese + args.korean);
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 15_000) break;
      const green = attempt === 0 ? preferGreen : !preferGreen;
      try {
        const { stdout } = await run(
          "/opt/hatch/bin/media-generation",
          [
            "--image-gen",
            "--input-image",
            photoPath,
            "--output-dir",
            workDir,
            "--size",
            "1024x1024",
            "--timeout-secs",
            String(Math.min(90, Math.floor(remaining / 1000) - 10)),
            cutoutPrompt(args.korean, args.chinese, args.x, args.y, green),
          ],
          Math.min(110_000, remaining - 5_000),
        );
        const jsonLine = stdout
          .trim()
          .split("\n")
          .reverse()
          .find((line) => line.trim().startsWith("{"));
        const parsed = jsonLine ? (JSON.parse(jsonLine) as { media_paths?: string[] }) : null;
        const cutoutPath = parsed?.media_paths?.[0];
        if (!cutoutPath) throw new Error("media-generation returned no image");
        const rgba = await decodeToRgba(cutoutPath, workDir, deadline);
        const sticker = keyOutBackdrop(rgba, green ? "green" : "magenta");
        if (!sticker) throw new Error("backdrop keying failed");
        return Buffer.from(encodePng(sticker)).toString("base64");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError ?? new Error("sticker cutout failed");
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const privilegedHandlers = definePrivilegedHandlers(privilegedContracts, {
  synthesizeKoreanSpeech: async ({ text, kind }) => ({
    dataBase64: await synthesize(spokenText(text, kind), "ko"),
  }),
  synthesizeEnglishSpeech: async ({ text }) => ({
    dataBase64: await synthesize(text, "en"),
  }),
  cutOutSticker: async (args) => ({
    dataBase64: await cutOutSticker(args),
  }),
});
