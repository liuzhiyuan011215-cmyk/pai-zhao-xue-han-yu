import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";

// Muse's own TTS (the bundled /opt/hatch/bin/tts CLI) with a Korean voice.
// The user's phone has no Korean system voice, so pronunciation audio is
// synthesized here on the host and cached by the action as a blob; the
// client just plays the MP3. Text goes in over stdin, never through a
// shell, and voice/language are fixed.
const KOREAN_VOICE = "avocado_v2:MAI_03_ko_kr";

export const speechContracts = definePrivilegedContracts({
  synthesizeKoreanSpeech: {
    request: z.object({ text: z.string().trim().min(1).max(200) }),
    response: z.object({ dataBase64: z.string().min(1) }),
    timeoutMs: 60_000,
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

export const speechHandlers = definePrivilegedHandlers(speechContracts, {
  synthesizeKoreanSpeech: async ({ text }) => ({
    dataBase64: await synthesize(text),
  }),
});
