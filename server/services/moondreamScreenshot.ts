import { spawn } from "child_process";
import * as path from "path";
import { PYTHON_BIN } from "../lib/pythonBin";

interface AnalysisResult {
  success: boolean;
  fields?: Record<string, any>;
  confidence?: string;
  validation?: {
    passed: boolean;
    summary: string;
    issues: Array<{ field: string; severity: string; message: string }>;
  };
  error?: string;
  method?: string;
  modelUsed?: string;
}

const SCRIPT_PATH = path.join(
  process.cwd(),
  "server",
  "python",
  "ocr",
  "moondream_analyzer.py"
);

const TRY_TIMEOUT_MS = 30_000; // Local mode needs more time for first run

export function isMoondreamAvailable(): boolean {
  // Available if either cloud key OR local mode enabled
  return Boolean(process.env.MOONDREAM_API_KEY?.trim() || process.env.MOONDREAM_LOCAL?.trim());
}

export async function analyzeScreenshotWithMoondream(
  base64Image: string,
  fetchImpl: typeof fetch = fetch
): Promise<AnalysisResult> {
  const apiKey = process.env.MOONDREAM_API_KEY?.trim();
  const useLocal = process.env.MOONDREAM_LOCAL?.trim() === "true";

  if (!apiKey && !useLocal) {
    return { success: false, method: "moondream", error: "Neither MOONDREAM_API_KEY nor MOONDREAM_LOCAL=true set" };
  }

  return new Promise((resolve) => {
    const env: Record<string, string> = { ...process.env } as Record<string, string>;
    if (apiKey) env.MOONDREAM_API_KEY = apiKey;
    if (useLocal) env.MOONDREAM_LOCAL = "true";

    const child = spawn(PYTHON_BIN, [SCRIPT_PATH], { env });

    let stdout = "";
    let stderr = "";

    child.stdin.write(base64Image);
    child.stdin.end();

    child.stdout.on("data", (data) => { stdout += data.toString(); });
    child.stderr.on("data", (data) => { stderr += data.toString(); });

    let settled = false;
    const settle = (result: AnalysisResult) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    child.on("close", (code) => {
      if (stdout.trim()) {
        try {
          const result = JSON.parse(stdout.trim());
          if (result.success && result.fields) {
            result.method = "moondream";
            result.modelUsed = useLocal ? "moondream2-local" : "moondream2-cloud";
          }
          settle(result);
          return;
        } catch (e) {
          console.error("[Moondream] JSON parse error:", e);
        }
      }
      if (code !== 0 || stderr.trim()) {
        console.error("[Moondream] Python error (exit code", code, "):", stderr);
        settle({
          success: false,
          method: "moondream",
          error: stderr.trim() || "Moondream analysis failed",
        });
        return;
      }
      settle({
        success: false,
        method: "moondream",
        error: "No output from Moondream analyzer",
      });
    });

    child.on("error", (err) => {
      console.error("[Moondream] Spawn error:", err);
      settle({
        success: false,
        method: "moondream",
        error: `Failed to start Moondream process: ${err.message}`,
      });
    });

    setTimeout(() => {
      try { child.kill(); } catch {}
      settle({
        success: false,
        method: "moondream",
        error: useLocal ? "Moondream local analysis timed out (30s)" : "Moondream cloud analysis timed out (15s)",
      });
    }, TRY_TIMEOUT_MS);
  });
}