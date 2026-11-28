// LLM access. The real backend is Claude via the official SDK.
// A scripted mock backend (LLM_BACKEND=mock) exists only so the test suite can
// exercise the full call pipeline without spending tokens.
import Anthropic from "@anthropic-ai/sdk";
import { EventEmitter } from "node:events";
import { store } from "./store.js";
import { freeSlots } from "./tools.js";
import { geminiLLM } from "./gemini.js";

const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5"]);

let cached = { key: null, client: null };
function client() {
  const key = store.config.anthropicApiKey;
  if (!key) throw new Error("Add your Anthropic API key in Setup before making calls.");
  if (cached.key !== key) cached = { key, client: new Anthropic({ apiKey: key, maxRetries: 2 }) };
  return cached.client;
}

function withFallbacks(params) {
  // Server-side fallbacks keep a call going if the primary model declines a turn.
  if (FALLBACK_MODELS.has(params.model)) {
    return { ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };
  }
  return params;
}

export const realLLM = {
  name: "claude",
  // Returns the SDK MessageStream: .on('text'), .finalMessage(), .abort()
  stream(params, { signal } = {}) {
    return client().beta.messages.stream(withFallbacks(params), { signal });
  },
  async create(params) {
    return client().messages.create(params);
  },
  async ping() {
    const r = await client().messages.create({
      model: store.config.model,
      max_tokens: 64,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "Reply with the single word: ready" }],
    });
    return r.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
  },
};

// ---------------------------------------------------------------- mock
// Deterministic "brain" used by tests. Mimics MessageStream's surface.
class MockStream extends EventEmitter {
  constructor(message, { signal, delayMs = 15 } = {}) {
    super();
    this.aborted = false;
    this._done = new Promise((resolve, reject) => {
      const words = message.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("")
        .split(/(?<=\s)/);
      let i = 0;
      const abortErr = () => Object.assign(new Error("aborted"), { name: "APIUserAbortError" });
      const onAbort = () => {
        this.aborted = true;
        clearInterval(timer);
        reject(abortErr());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setInterval(() => {
        if (this.aborted) return;
        if (i < words.length) {
          this.emit("text", words[i++]);
        } else {
          clearInterval(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(message);
        }
      }, delayMs);
    });
    this._done.catch(() => {});
  }
  abort() {
    this.aborted = true;
  }
  finalMessage() {
    return this._done;
  }
}

let toolSeq = 0;
function mockReply(params) {
  const msgs = params.messages;
  const last = msgs[msgs.length - 1];
  const text = (s) => ({ role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: s }] });
  const tool = (say, name, input) => ({
    role: "assistant",
    stop_reason: "tool_use",
    content: [...(say ? [{ type: "text", text: say }] : []), { type: "tool_use", id: `toolu_mock_${++toolSeq}`, name, input }],
  });

  // After a tool result, speak about it.
  if (Array.isArray(last.content) && last.content[0]?.type === "tool_result") {
    const r = last.content[0];
    const body = typeof r.content === "string" ? r.content : JSON.stringify(r.content);
    if (body.includes('"booked":true')) return text("You're all set. I've booked that for you. Anything else I can help with?");
    if (body.includes('"slots"')) {
      const slots = JSON.parse(body).slots || [];
      return text(slots.length ? `I have ${slots[0]} or ${slots[1] || slots[0]} open. Which works better?` : "That day is fully booked, sorry.");
    }
    if (body.includes('"saved":true')) return text("Got it, I've passed your message to the team.");
    return text("Done.");
  }
  const u = (typeof last.content === "string" ? last.content : "").toLowerCase();
  let tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  for (let d = 1; d < 9 && !freeSlots(tomorrow).open; d++) tomorrow = new Date(Date.now() + 86400000 * (d + 1)).toISOString().slice(0, 10);
  if (u.includes("bye") || u.includes("that's all")) return tool("Thanks for calling, have a great day. Goodbye!", "end_call", { reason: "caller finished" });
  if (u.includes("availability") || u.includes("open slots")) return tool("Let me check.", "check_availability", { date: tomorrow });
  if (u.includes("book")) {
    const slots = freeSlots(tomorrow).slots?.length ? freeSlots(tomorrow).slots : ["10:00"];
    return tool("One moment while I book that.", "book_appointment", { name: "Test Caller", date: tomorrow, time: slots[0], phone: "", reason: "cleaning" });
  }
  if (u.includes("message")) return tool("", "take_message", { name: "Test Caller", callback_number: "", message: "Please call back about billing.", urgent: false });
  if (u.includes("long")) return text("Sure. ".concat("This is a deliberately long answer that keeps going so it can be interrupted. ".repeat(12)));
  return text(`You said: ${u || "nothing"}. How else can I help?`);
}

export const mockLLM = {
  name: "mock",
  stream(params, opts) {
    return new MockStream(mockReply(params), opts);
  },
  async create(params) {
    if (params.output_config?.format) {
      return {
        stop_reason: "end_turn",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              summary: "Caller booked a cleaning appointment.",
              outcome: "appointment_booked",
              sentiment: "positive",
              follow_up: "",
              caller_name: "Test Caller",
            }),
          },
        ],
      };
    }
    return { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] };
  },
  async ping() {
    return "ready (mock)";
  },
};

export function getLLM() {
  if (process.env.LLM_BACKEND === "mock") return mockLLM;
  return store.config.brain === "claude" ? realLLM : geminiLLM;
}

// The model id for whichever brain is switched on.
export function activeModel(cfg = store.config) {
  return cfg.brain === "claude" ? cfg.model : cfg.geminiModel;
}

export function brainReady(cfg = store.config) {
  if (process.env.LLM_BACKEND === "mock") return true;
  return cfg.brain === "claude" ? !!cfg.anthropicApiKey : !!cfg.geminiApiKey;
}
