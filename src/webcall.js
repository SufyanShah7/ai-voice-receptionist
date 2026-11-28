// Browser test line: the dashboard talks to the exact same Conversation engine over a
// WebSocket. The browser does speech-to-text and text-to-speech locally.
import { store } from "./store.js";
import { Conversation } from "./agent.js";
import { startCall, finishCall, liveConversations } from "./calls.js";

export function handleWebCallSocket(ws) {
  let conv = null;
  let call = null;
  const send = (obj) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(obj));

  const hangup = (status = "completed") => {
    if (call && !call.endedAt) finishCall(call.id, status);
  };

  ws.on("message", async (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (m.type === "start" && !conv) {
      const direction = m.direction === "outbound" ? "outbound" : "inbound";
      call = startCall({
        channel: "web",
        direction,
        from: direction === "inbound" ? "Browser test line" : "",
        to: direction === "outbound" ? "Browser test line" : "",
        contactName: String(m.contactName || "").slice(0, 80),
        goal: String(m.goal || "").slice(0, 500),
        status: "in-progress",
        answeredAt: new Date().toISOString(),
      });
      conv = new Conversation({
        call,
        direction,
        contactName: call.contactName,
        goal: call.goal,
        canTransfer: false,
        channel: "web",
        expressive: store.config.voiceEngine === "gemini",
      });
      liveConversations.set(call.id, conv);
      send({ type: "started", callId: call.id, agentName: store.config.agentName, businessName: store.config.businessName });
      send({ type: "say", text: conv.opening() });
      return;
    }
    if (!conv) return;
    if (m.type === "prompt" && typeof m.text === "string" && m.text.trim()) {
      const turnId = m.turnId ?? null;
      const out = await conv.respond(m.text.trim().slice(0, 2000), {
        onToken: (token) => send({ type: "token", token, turnId }),
        onMood: (mood) => send({ type: "mood", mood, turnId }),
      });
      if (out.interrupted) return;
      send({ type: "turn_end", turnId, action: out.action, error: out.error || null });
      if (out.action) {
        send({ type: "ending", reason: out.action.reason, action: out.action.type });
      }
    } else if (m.type === "interrupt") {
      conv.interrupt(typeof m.heard === "string" ? m.heard : undefined);
    } else if (m.type === "hangup") {
      hangup();
      send({ type: "ended" });
    }
  });

  ws.on("close", () => hangup());
}
