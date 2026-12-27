import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { encodePng, keyOutBackdrop, type RgbaImage } from "./sticker-image";

// Muse's own TTS (the bundled /opt/hatch/bin/tts CLI) with a Korean voice.
// The user's phone has no Korean system voice, so pronunciation audio is
// synthesized here on the host and cached by the action as a blob; the
// client just plays the MP3. Text goes in over stdin, never through a
// shell, and voice/language are fixed.
const KOREAN_VOICE = "avocado_v2:MAI_03_ko_kr";

// One contract group for both host capabilities (the build generates the
// @space/privileged descriptors from this single definePrivilegedContracts).
export const privilegedContracts = definePrivilegedContracts({
  synthesizeKoreanSpeech: {
    request: z.object({ text: z.string().trim().min(1).max(200) }),
    response: z.object({ dataBase64: z.string().min(1) }),
    timeoutMs: 60_000,
  },
  // CapWords-style die-cut stickers: Muse's own image-edit model (the
  // bundled /opt/hatch/bin/media-generation CLI, same backend as the
  // image_gen tool) extracts the single named object from the user's photo
  // onto a flat magenta backdrop with a thin white sticker outline;
  // sticker-image.ts then keys the backdrop out to a transparent PNG. The
  // action caches the PNG in ctx.blobs on the word row, so each word is
  // cut out once, ever.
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

async function synthesize(text: string): Promise<string> {
  const outputPath = join(tmpdir(), `pai-zhao-tts-${randomUUID()}.mp3`);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "/opt/hatch/bin/tts",
        [
          "speak",
          "--language",
          "ko",
          "--voice",
          KOREAN_VOICE,
          "--format",
          "mp3",
          "--output",
          outputPath,
          "--text-stdin",
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdout.on("data", () => undefined);
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`tts exited ${code}: ${stderr.slice(0, 200)}`));
      });
      child.stdin.end(text);
    });
    const bytes = await readFile(outputPath);
    if (bytes.length === 0) throw new Error("tts produced an empty file");
    return bytes.toString("base64");
  } finally {
    await unlink(outputPath).catch(() => undefined);
  }
}

function run(command: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${command} timed out`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} exited ${code}: ${stderr.slice(0, 200)}`));
    });
  });
}

function cutoutPrompt(korean: string, chinese: string, x: number, y: number, retry: boolean): string {
  return [
    `Extract ONLY the ${chinese} (${korean}) located around ${Math.round(x)}% from the left and ${Math.round(y)}% from the top of this photo, as a die-cut sticker.`,
    "Keep that exact object: same shape, angle, colors, materials and details as in the photo. Remove every other object and the entire background.",
    "Place the object centered, filling most of the frame, on a completely flat solid pure magenta background (hex #FF00FF): no gradient, no shadow, no floor, no text, no watermark.",
    "Add a thin clean white sticker outline around the object's silhouette, separating it from the magenta background.",
    retry
      ? "Important: every pixel outside the white outline must be the same flat solid magenta color, with nothing else in the image."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Decode a webp/png/jpeg file to raw RGBA via GraphicsMagick, ffmpeg fallback. */
async function decodeToRgba(imagePath: string, workDir: string): Promise<RgbaImage> {
  const rawPath = join(workDir, "decoded.rgba");
  try {
    const { stdout } = await run("gm", ["identify", "-format", "%w %h", imagePath], 30_000);
    const [w = 0, h = 0] = stdout.trim().split(/\s+/).map(Number);
    if (!w || !h) throw new Error("gm identify gave no size");
    await run("gm", ["convert", imagePath, "-depth", "8", `rgba:${rawPath}`], 60_000);
    const data = await readFile(rawPath);
    if (data.length < w * h * 4) throw new Error("gm rgba output truncated");
    return { width: w, height: h, data: new Uint8Array(data.subarray(0, w * h * 4)) };
  } catch {
    // ffmpeg fallback: dimensions from ffprobe, pixels as rawvideo.
    const { stdout } = await run(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", imagePath],
      30_000,
    );
    const [w = 0, h = 0] = stdout.trim().split(",").map(Number);
    if (!w || !h) throw new Error("ffprobe gave no size");
    await run(
      "ffmpeg",
      ["-v", "error", "-y", "-i", imagePath, "-f", "rawvideo", "-pix_fmt", "rgba", rawPath],
      60_000,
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
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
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
            "90",
            cutoutPrompt(args.korean, args.chinese, args.x, args.y, attempt > 0),
          ],
          120_000,
        );
        const jsonLine = stdout
          .trim()
          .split("\n")
          .reverse()
          .find((line) => line.trim().startsWith("{"));
        const parsed = jsonLine ? (JSON.parse(jsonLine) as { media_paths?: string[] }) : null;
        const cutoutPath = parsed?.media_paths?.[0];
        if (!cutoutPath) throw new Error("media-generation returned no image");
        const rgba = await decodeToRgba(cutoutPath, workDir);
        const sticker = keyOutBackdrop(rgba);
        if (!sticker) throw new Error("backdrop keying failed");
        return Buffer.from(encodePng(sticker)).toString("base64");
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError ?? new Error("sticker cutout failed");
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const privilegedHandlers = definePrivilegedHandlers(privilegedContracts, {
  synthesizeKoreanSpeech: async ({ text }) => ({
    dataBase64: await synthesize(text),
  }),
  cutOutSticker: async (args) => ({
    dataBase64: await cutOutSticker(args),
  }),
});
