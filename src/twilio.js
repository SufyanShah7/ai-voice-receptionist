// Real phone line via Twilio ConversationRelay.
// Twilio handles the audio (speech-to-text, text-to-speech, barge-in detection) and talks
// to us over a WebSocket in plain text. We stream Claude's tokens straight back, so the
// caller starts hearing the reply while it's still being written.
import crypto from "node:crypto";
import express from "express";
import { store } from "./store.js";
import { Conversation } from "./agent.js";
import { lineFor } from "./lines.js";
import { startCall, finishCall, liveConversations } from "./calls.js";

const xml = (s) => String(s ?? "").replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]);

export function twilioReady(cfg = store.config) {
  return !!(cfg.twilioAccountSid && cfg.twilioAuthToken && cfg.twilioNumber && cfg.publicUrl);
}

function publicBase() {
  return store.config.publicUrl.replace(/\/+$/, "");
}

function relayToken(callId) {
  return crypto.createHmac("sha256", store.config.twilioAuthToken || "dev").update(callId).digest("hex").slice(0, 32);
}

// https://www.twilio.com/docs/usage/security#validating-requests
function validTwilioSignature(req) {
  if (process.env.SKIP_TWILIO_SIGNATURE === "1") return true;
  const token = store.config.twilioAuthToken;
  const sig = req.get("X-Twilio-Signature");
  if (!token || !sig) return false;
  const url = publicBase() + req.originalUrl;
  const params = req.body || {};
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  const expected = crypto.createHmac("sha1", token).update(Buffer.from(data, "utf-8")).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireTwilio(req, res, next) {
  if (!validTwilioSignature(req)) {
    console.warn("[twilio] rejected request with a bad signature:", req.originalUrl);
    return res.status(403).send("Invalid signature");
  }
  next();
}

const twiml = (res, body) => res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);

export function twilioRouter() {
  const r = express.Router();
  r.use(express.urlencoded({ extended: false }));

  // Twilio asks what to do when a call connects (inbound ring or outbound answer).
  r.post("/voice", requireTwilio, (req, res) => {
    const cfg = store.config;
    const b = req.body;
    let call = req.query.callId ? store.getCall(String(req.query.callId)) : null;
    if (!call) {
      call = startCall({ callSid: b.CallSid, direction: "inbound", from: b.From, to: b.To, channel: "phone" });
    }
    call.status = "in-progress";
    call.answeredAt = new Date().toISOString();
    store.save();

    if (String(b.AnsweredBy || "").startsWith("machine") || b.AnsweredBy === "fax") {
      call.transcript.push({ role: "event", text: "Reached voicemail, left a message.", at: new Date().toISOString() });
      call.status = "voicemail";
      store.save();
      return twiml(res, `<Pause length="1"/><Say>${xml(lineFor(cfg, "voicemailMessage"))}</Say><Hangup/>`);
    }

    const conv = new Conversation({
      call,
      direction: call.direction,
      contactName: call.contactName,
      goal: call.goal,
      canTransfer: !!cfg.transferNumber,
      channel: "phone",
    });
    liveConversations.set(call.id, conv);
    const greeting = conv.opening();

    const wsBase = publicBase().replace(/^http/, "ws");
    const attrs = [
      `url="${xml(`${wsBase}/relay?callId=${call.id}&t=${relayToken(call.id)}`)}"`,
      `welcomeGreeting="${xml(greeting)}"`,
      `language="${xml(cfg.language || "en-US")}"`,
      `interruptible="any"`,
      `dtmfDetection="true"`,
      cfg.ttsProvider ? `ttsProvider="${xml(cfg.ttsProvider)}"` : "",
      cfg.voice ? `voice="${xml(cfg.voice)}"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    twiml(res, `<Connect action="${xml(`${publicBase()}/twilio/handoff?callId=${call.id}`)}"><ConversationRelay ${attrs}/></Connect>`);
  });

  // ConversationRelay session ended. Either the agent asked to transfer, or the call is over.
  r.post("/handoff", requireTwilio, (req, res) => {
    const cfg = store.config;
    const call = store.getCall(String(req.query.callId || ""));
    let data = {};
    try {
      data = JSON.parse(req.body.HandoffData || "{}");
    } catch {}
    if (call && data.action === "transfer" && cfg.transferNumber) {
      call.transcript.push({ role: "event", text: `Transferred to ${cfg.transferNumber}`, at: new Date().toISOString() });
      call.transferred = true;
      store.save();
      return twiml(res, `<Say>Connecting you now.</Say><Dial callerId="${xml(cfg.twilioNumber)}">${xml(cfg.transferNumber)}</Dial>`);
    }
    twiml(res, "<Hangup/>");
  });

  // Delivery status for every call (also covers outbound calls that never connected).
  r.post("/status", requireTwilio, (req, res) => {
    const call = store.getCall(String(req.query.callId || req.body.CallSid || ""));
    const s = req.body.CallStatus;
    if (call) {
      if (req.body.CallSid && !call.callSid) call.callSid = req.body.CallSid;
      if (["completed", "busy", "no-answer", "failed", "canceled"].includes(s)) {
        const final = call.status === "voicemail" ? "voicemail" : call.transferred ? "transferred" : s;
        finishCall(call.id, final);
      } else if (s && !call.endedAt) {
        call.status = s;
        store.save();
      }
    }
    res.sendStatus(204);
  });

  return r;
}

// WebSocket from Twilio ConversationRelay.
export function handleRelaySocket(ws, url) {
  const callId = url.searchParams.get("callId") || "";
  if (url.searchParams.get("t") !== relayToken(callId)) {
    ws.close(1008, "bad token");
    return;
  }
  const conv = liveConversations.get(callId);
  if (!conv) {
    ws.close(1011, "unknown call");
    return;
  }
  const send = (obj) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(obj));
  let ending = false;

  const reply = async (text) => {
    const out = await conv.respond(text, { onToken: (token) => send({ type: "text", token, last: false }) });
    if (out.interrupted) return;
    send({ type: "text", token: "", last: true });
    if (out.action && !ending) {
      ending = true;
      // Give TTS a moment to finish the goodbye before closing the session.
      const words = (out.text || "").split(/\s+/).length;
      setTimeout(() => send({ type: "end", handoffData: JSON.stringify({ action: out.action.type, reason: out.action.reason }) }), Math.min(8000, 900 + words * 330));
    }
  };

  ws.on("message", async (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (m.type) {
      case "setup":
        if (m.callSid && !conv.call.callSid) conv.call.callSid = m.callSid;
        break;
      case "prompt":
        if (m.last === false) return; // partial transcript; wait for the final one
        if (m.voicePrompt?.trim()) reply(m.voicePrompt.trim());
        break;
      case "dtmf":
        reply(`[The caller pressed ${m.digit} on their keypad.]`);
        break;
      case "interrupt":
        conv.interrupt(m.utteranceUntilInterrupt ?? "");
        break;
      case "error":
        console.error("[relay] Twilio error:", m.description);
        break;
    }
  });

  ws.on("close", () => {
    conv.interrupt();
    // The status callback is authoritative for the final status; this is the safety net.
    setTimeout(() => {
      const c = store.getCall(callId);
      if (c && !c.endedAt && !c.transferred) finishCall(callId, "completed");
    }, 15000);
  });
}

// Place an outbound call.
export async function dialOut({ to, contactName = "", goal = "", campaignId = null }) {
  const cfg = store.config;
  if (!twilioReady(cfg)) throw new Error("Connect a Twilio number and public URL in Setup before placing phone calls.");
  if (!/^\+[1-9]\d{6,14}$/.test(to)) throw new Error(`"${to}" isn't a phone number in international format, like +14155550123.`);
  const call = startCall({ direction: "outbound", from: cfg.twilioNumber, to, contactName, goal, campaignId, status: "queued", channel: "phone" });
  const form = new URLSearchParams({
    To: to,
    From: cfg.twilioNumber,
    Url: `${publicBase()}/twilio/voice?callId=${call.id}`,
    StatusCallback: `${publicBase()}/twilio/status?callId=${call.id}`,
    StatusCallbackMethod: "POST",
    Timeout: "30",
  });
  for (const ev of ["initiated", "ringing", "answered", "completed"]) form.append("StatusCallbackEvent", ev);
  if (cfg.detectVoicemail) form.set("MachineDetection", "DetectMessageEnd");

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${cfg.twilioAccountSid}/Calls.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${cfg.twilioAccountSid}:${cfg.twilioAuthToken}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    await finishCall(call.id, "failed");
    store.updateCall(call.id, { error: body.message || `Twilio error ${res.status}` });
    throw new Error(body.message || `Twilio refused the call (HTTP ${res.status}).`);
  }
  store.updateCall(call.id, { callSid: body.sid, status: body.status || "queued" });
  return call;
}

export async function checkTwilio() {
  const cfg = store.config;
  if (!cfg.twilioAccountSid || !cfg.twilioAuthToken) throw new Error("Enter your Twilio Account SID and Auth Token.");
  const auth = "Basic " + Buffer.from(`${cfg.twilioAccountSid}:${cfg.twilioAuthToken}`).toString("base64");
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${cfg.twilioAccountSid}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(cfg.twilioNumber)}`,
    { headers: { Authorization: auth } },
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `Twilio said HTTP ${res.status}`);
  const num = body.incoming_phone_numbers?.[0];
  if (!num) throw new Error(`${cfg.twilioNumber || "That number"} isn't on this Twilio account.`);
  const expected = `${publicBase()}/twilio/voice`;
  return { number: num.phone_number, voiceUrl: num.voice_url, webhookMatches: num.voice_url === expected, expectedWebhook: expected };
}
