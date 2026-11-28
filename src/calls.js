// Call lifecycle shared by phone and browser calls.
import { store } from "./store.js";
import { bus } from "./bus.js";
import { summarizeCall } from "./agent.js";

export const liveConversations = new Map(); // callId -> Conversation

export function startCall(fields) {
  const call = store.createCall(fields);
  bus.emit("call:started", { call });
  return call;
}

const TERMINAL = new Set(["completed", "busy", "no-answer", "failed", "canceled", "voicemail", "transferred"]);

export async function finishCall(callId, status = "completed") {
  const call = store.getCall(callId);
  if (!call || call.endedAt) return call;
  call.endedAt = new Date().toISOString();
  call.status = TERMINAL.has(status) ? status : "completed";
  call.durationSec = Math.max(0, Math.round((Date.parse(call.endedAt) - Date.parse(call.answeredAt || call.startedAt)) / 1000));
  const conv = liveConversations.get(call.id);
  if (conv) {
    conv.interrupt();
    conv.ended = true;
    liveConversations.delete(call.id);
  }
  store.save();
  bus.emit("call:ended", { call });

  if (call.status === "voicemail") {
    call.summary = { summary: "Reached voicemail; left the voicemail message.", outcome: "voicemail", sentiment: "neutral", follow_up: "", caller_name: "" };
  } else {
    try {
      call.summary = await summarizeCall(call);
    } catch (err) {
      console.error("[calls] summary failed:", err?.message);
      call.summary = { summary: "Summary unavailable.", outcome: "other", sentiment: "neutral", follow_up: "", caller_name: "", error: err?.message };
    }
  }
  store.save();
  bus.emit("call:summary", { call });
  return call;
}
