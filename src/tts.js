// Expressive voice: Gemini text-to-speech (free tier, same key as the brain).
// It reads emotion from a "style" note and inline tags like <laugh> or <short pause>.
import { GoogleGenAI } from "@google/genai";
import { store } from "./store.js";

export const GEMINI_VOICES = [
  { id: "Sulafat", label: "Sulafat (warm, female)", gender: "female" },
  { id: "Aoede", label: "Aoede (breezy, female)", gender: "female" },
  { id: "Kore", label: "Kore (firm, female)", gender: "female" },
  { id: "Leda", label: "Leda (youthful, female)", gender: "female" },
  { id: "Vindemiatrix", label: "Vindemiatrix (gentle, female)", gender: "female" },
  { id: "Achird", label: "Achird (friendly, male)", gender: "male" },
  { id: "Puck", label: "Puck (upbeat, male)", gender: "male" },
  { id: "Charon", label: "Charon (calm, male)", gender: "male" },
  { id: "Algieba", label: "Algieba (smooth, male)", gender: "male" },
  { id: "Iapetus", label: "Iapetus (clear, male)", gender: "male" },
];
export const geminiVoiceById = (id) => GEMINI_VOICES.find((v) => v.id === id);

export const VOCAL_TAGS = ["laugh", "sigh", "short pause", "long pause", "gasp", "breath"];
const TAG_RE = new RegExp(`<\\s*(?:${VOCAL_TAGS.join("|")})\\s*>`, "gi");
export const stripVocalTags = (text) => text.replace(TAG_RE, " ").replace(/\s{2,}/g, " ").trim();

let cached = { key: null, client: null };
function client() {
  const key = store.config.geminiApiKey;
  if (!key) throw Object.assign(new Error("No Gemini key"), { code: "nokey" });
  if (cached.key !== key) cached = { key, client: new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: "v1beta" } }) };
  return cached.client;
}

// The free tier allows only a few expressive-voice requests a day (10 at the time of writing).
// When Google says the limit is reached, believe it: stop asking until the time it gives,
// instead of retrying (retries were what made replies take a minute).
let restingUntil = 0;
let restingReason = "";
export const geminiTtsResting = () => Date.now() < restingUntil;
export const expressiveStatus = () =>
  geminiTtsResting() ? { available: false, resetsAt: new Date(restingUntil).toISOString(), reason: restingReason } : { available: true };

function retryDelayMs(message) {
  const m = String(message).match(/retry in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:([\d.]+)s)?/i);
  if (!m) return 60_000;
  const ms = ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000;
  return Math.min(Math.max(ms, 30_000), 24 * 3600_000);
}

const cache = new Map();

export async function geminiSpeak(text, { voice, style, model = "gemini-3.8-flash-lite-tts" } = {}) {
  if (geminiTtsResting()) throw Object.assign(new Error("Expressive voice is resting after hitting the free limit"), { code: "rate" });
  const key = `${voice}|${style}|${text}`;
  if (cache.has(key)) return cache.get(key);
  let res;
  try {
    res = await client().interactions.create({
      model,
      input: [
        {
          type: "user_input",
          content: [{ type: "text", text, ...(style ? { annotations: [{ type: "speech_metadata", style }] } : {}) }],
        },
      ],
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice }] },
      store: false,
    }, { retries: { strategy: "none" }, timeout_ms: 20_000 });
  } catch (err) {
    const status = err?.status || err?.statusCode || err?.code;
    if (status === 429 || /429|quota|rate limit/i.test(String(err?.message))) {
      restingUntil = Date.now() + retryDelayMs(err?.message);
      restingReason = /per day/i.test(String(err?.message)) ? "daily" : "minute";
      console.warn(`[tts] expressive voice limit reached; using the standard voice until ${new Date(restingUntil).toLocaleTimeString()}`);
      throw Object.assign(new Error("Gemini voice free limit reached"), { code: "rate" });
    }
    throw err;
  }
  const audio = res.output_audio;
  if (!audio?.data) throw new Error("Gemini returned no audio");
  const out = { buffer: Buffer.from(audio.data, "base64"), mime: audio.mime_type || "audio/wav" };
  cache.set(key, out);
  if (cache.size > 60) cache.delete(cache.keys().next().value);
  return out;
}
