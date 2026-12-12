export const GEMINI_MODELS = [
  { id: "gemini-3.5-flash-lite",      label: "Gemini 3.5 Flash Lite",     desc: "Primary · works with Vertex AI key" },
  { id: "gemini-flash-latest",        label: "Gemini Flash Latest",       desc: "Fallback · works with Vertex AI key" },
  { id: "gemini-3.5-flash",           label: "Gemini 3.5 Flash",          desc: "Last resort · works with Vertex AI key" },
  { id: "gemini-3.5-flash-preview",   label: "Gemini 3.5 Flash Preview",  desc: "Preview · works with Vertex AI key" },
] as const;

export type GeminiModelId = (typeof GEMINI_MODELS)[number]["id"];
export const DEFAULT_GEMINI_MODEL: GeminiModelId = "gemini-3.5-flash-lite";

export function isValidGeminiModel(id: unknown): id is GeminiModelId {
  return typeof id === "string" && GEMINI_MODELS.some(m => m.id === id);
}
