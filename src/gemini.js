// Free brain option: Google Gemini (free tier, no card) via the Interactions API.
// The conversation engine speaks Anthropic's message format; this adapter translates
// to Gemini "steps" and back, so agent.js doesn't care which brain is plugged in.
import { EventEmitter } from "node:events";
import { GoogleGenAI } from "@google/genai";
import { store } from "./store.js";

let cached = { key: null, client: null };
let testClient = null;
export function _setTestClient(c) {
  testClient = c; // used by the test suite to replay recorded event streams
}
function client() {
  if (testClient) return testClient;
  const key = store.config.geminiApiKey;
  if (!key) throw new Error("Add your free Gemini API key in Setup before making calls.");
  if (cached.key !== key) cached = { key, client: new GoogleGenAI({ apiKey: key }) };
  return cached.client;
}

// Gemini 4 models don't support "minimal" thinking; the flash-lite models do and are fastest.
function thinkingLevel(model) {
  return /^gemini-4/.test(model) ? "low" : "minimal";
}

const systemText = (system) => (Array.isArray(system) ? system.map((b) => b.text).join("\n\n") : system || "");

const toolsFor = (tools = []) =>
  tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.input_schema }));

// Anthropic-style messages -> Gemini input steps
export function toSteps(messages) {
  const names = new Map(); // tool_use id -> tool name
  const steps = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (typeof m.content === "string") {
        steps.push({ type: "user_input", content: [{ type: "text", text: m.content }] });
        continue;
      }
      for (const b of m.content) {
        if (b.type === "tool_result") {
          steps.push({
            type: "function_result",
            call_id: b.tool_use_id,
            name: names.get(b.tool_use_id),
            result: typeof b.content === "string" ? b.content : JSON.stringify(b.content),
            ...(b.is_error ? { is_error: true } : {}),
          });
        } else if (b.type === "text") {
          steps.push({ type: "user_input", content: [{ type: "text", text: b.text }] });
        }
      }
    } else {
      if (typeof m.content === "string") {
        if (m.content) steps.push({ type: "model_output", content: [{ type: "text", text: m.content }] });
        continue;
      }
      for (const b of m.content) if (b.type === "tool_use") names.set(b.id, b.name);
      if (m.content._geminiSteps) {
        // Replay exactly what Gemini returned (thought signatures must come back unchanged).
        steps.push(...m.content._geminiSteps);
        continue;
      }
      for (const b of m.content) {
        if (b.type === "text" && b.text) steps.push({ type: "model_output", content: [{ type: "text", text: b.text }] });
        if (b.type === "tool_use") steps.push({ type: "function_call", id: b.id, name: b.name, arguments: b.input || {} });
      }
    }
  }
  return steps;
}

// Gemini output steps -> Anthropic-style assistant message
function toMessage(steps, status) {
  const content = [];
  for (const s of steps) {
    if (!s) continue;
    if (s.type === "model_output") {
      const text = (s.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
      if (text) content.push({ type: "text", text });
    } else if (s.type === "function_call") {
      content.push({ type: "tool_use", id: s.id, name: s.name, input: s.arguments || {} });
    }
  }
  Object.defineProperty(content, "_geminiSteps", { value: steps.filter(Boolean), enumerable: false });
  const hasTool = content.some((b) => b.type === "tool_use");
  return {
    role: "assistant",
    content,
    stop_reason: hasTool ? "tool_use" : status === "incomplete" ? "max_tokens" : "end_turn",
  };
}

class GeminiStream extends EventEmitter {
  constructor(params, { signal } = {}) {
    super();
    this._done = this._run(params, signal);
    this._done.catch(() => {});
  }
  finalMessage() {
    return this._done;
  }
  async _run(params, signal) {
    const abortErr = () => Object.assign(new Error("aborted"), { name: "APIUserAbortError" });
    if (signal?.aborted) throw abortErr();
    const stream = await client()
      .interactions.create(
        {
          model: params.model,
          input: toSteps(params.messages),
          system_instruction: systemText(params.system),
          tools: toolsFor(params.tools),
          store: false,
          stream: true,
          generation_config: { thinking_level: thinkingLevel(params.model), max_output_tokens: Math.max(params.max_tokens || 0, 4096) },
        },
        { fetchOptions: { signal } },
      )
      .catch((err) => {
        if (signal?.aborted) throw abortErr();
        throw err;
      });

    const steps = [];
    const args = [];
    let status = "completed";
    try {
      for await (const ev of stream) {
        if (signal?.aborted) throw abortErr();
        switch (ev.event_type) {
          case "step.start": {
            const s = structuredClone(ev.step || {});
            if (s.type === "model_output") {
              s.content = s.content || [];
              const initial = s.content.filter((c) => c.type === "text").map((c) => c.text).join("");
              s.content = [{ type: "text", text: initial }];
              if (initial) this.emit("text", initial);
            }
            steps[ev.index] = s;
            args[ev.index] = "";
            break;
          }
          case "step.delta": {
            const s = steps[ev.index];
            const d = ev.delta || {};
            if (!s) break;
            if (d.type === "text" && s.type === "model_output") {
              s.content[0].text += d.text || "";
              if (d.text) this.emit("text", d.text);
            } else if (d.type === "arguments_delta") {
              args[ev.index] += d.arguments || "";
            } else if (d.type === "thought_signature") {
              s.signature = d.signature;
            } else if (d.type === "thought_summary") {
              // not spoken; kept off the wire to save tokens
            }
            break;
          }
          case "step.stop": {
            const s = steps[ev.index];
            if (s?.type === "function_call" && args[ev.index]) {
              try {
                s.arguments = JSON.parse(args[ev.index]);
              } catch {
                s.arguments = {};
              }
            }
            break;
          }
          case "interaction.completed":
            status = ev.interaction?.status || status;
            break;
          case "interaction.status_update":
            if (ev.status) status = ev.status;
            break;
          case "error":
            throw new Error(ev.error?.message || "Gemini returned an error");
        }
      }
    } catch (err) {
      if (signal?.aborted) throw abortErr();
      throw err;
    }
    if (status === "failed" || status === "cancelled") throw new Error(`Gemini interaction ${status}`);
    return toMessage(steps, status);
  }
}

export const geminiLLM = {
  name: "gemini",
  stream(params, opts) {
    return new GeminiStream(params, opts);
  },
  async create(params) {
    const fmt = params.output_config?.format;
    const res = await client().interactions.create({
      model: params.model,
      input: toSteps(params.messages),
      ...(params.system ? { system_instruction: systemText(params.system) } : {}),
      store: false,
      generation_config: { thinking_level: thinkingLevel(params.model) },
      ...(fmt ? { response_format: { type: "text", mime_type: "application/json", schema: fmt.schema } } : {}),
    });
    return { stop_reason: "end_turn", content: [{ type: "text", text: res.output_text || "" }] };
  },
  async ping() {
    const res = await client().interactions.create({
      model: store.config.geminiModel,
      input: "Reply with the single word: ready",
      store: false,
      generation_config: { thinking_level: thinkingLevel(store.config.geminiModel) },
    });
    return (res.output_text || "").trim();
  },
};

// ---------------------------------------------------------------- listening (speech to text)
// The browser's built-in recognizer handles English well but often can't do Urdu, so for
// Urdu and mixed Urdu/English the test line records the caller and Gemini writes it down.
const TRANSCRIBE_PROMPT = {
  en: "Transcribe this phone caller's speech exactly as spoken. They speak English, probably with a Pakistani accent; if they use Urdu words, write those in Urdu script.",
  ur: "Transcribe this phone caller's speech exactly as spoken. They speak Urdu: write it in Urdu script, never Roman Urdu. Keep any English words in English letters.",
  mix: "Transcribe this phone caller's speech exactly as spoken. They mix Urdu and English: write Urdu words in Urdu script (never Roman Urdu) and English words in English letters.",
};

// Listening uses its own model so it has its own free daily allowance, separate from the brain's.
const LISTEN_MODEL = "gemini-3.1-flash-lite";

export async function transcribe(wav, language = "en", opts = {}) {
  try {
    return await transcribeWith(LISTEN_MODEL, wav, language, opts);
  } catch (err) {
    // That model's allowance used up or unavailable: fall back to the brain's model.
    if (store.config.geminiModel && store.config.geminiModel !== LISTEN_MODEL) {
      return transcribeWith(store.config.geminiModel, wav, language, opts);
    }
    throw err;
  }
}

async function transcribeWith(model, wav, language, { context = "" } = {}) {
  const cfg = store.config;
  // Knowing where the call is and what was just asked makes similar-sounding words come out right.
  const setting = [
    `This is a phone call to ${cfg.businessName}, answered by ${cfg.agentName}.`,
    `Words and names that may come up: ${String(cfg.knowledge || "").replace(/\s+/g, " ").slice(0, 700)}`,
    context ? `${cfg.agentName} just said: "${context}"` : "",
  ].filter(Boolean).join("\n");
  const res = await client().interactions.create({
    model,
    input: [
      {
        type: "user_input",
        content: [
          { type: "audio", data: wav.toString("base64"), mime_type: "audio/wav" },
          {
            type: "text",
            text: `${setting}\n\n${TRANSCRIBE_PROMPT[language] || TRANSCRIBE_PROMPT.en} Write what the caller actually said; use the setting only to spell unclear words correctly, never to add words. Return only the words, with no quotes, labels or notes. If there is no clear speech (silence, noise, breathing), return exactly: <none>`,
          },
        ],
      },
    ],
    store: false,
    generation_config: { thinking_level: "minimal" },
  }, { retries: { strategy: "none" }, timeout_ms: 20_000 });
  const text = (res.output_text || "").trim().replace(/^["“]|["”]$/g, "");
  return /^<\s*none\s*>$/i.test(text) ? "" : text;
}
