import "dotenv/config";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { store, DEFAULT_CONFIG } from "./store.js";
import { bus } from "./bus.js";
import { getLLM, activeModel, brainReady } from "./llm.js";
import { transcribe } from "./gemini.js";
import { twilioRouter, handleRelaySocket, dialOut, checkTwilio, twilioReady } from "./twilio.js";
import { handleWebCallSocket } from "./webcall.js";
import { createCampaign, setCampaignStatus, startCampaignEngine, insideCallingHours } from "./campaigns.js";
import { freeSlots } from "./tools.js";
import { VOICES, LANGUAGES, voiceById, voiceFor, synthesize, prosodyFor } from "./voices.js";
import { securityHeaders, sameOrigin, isAuthed, passwordSet, hashPassword, verifyPassword, createSession, endSession, endAllSessions, allow, limiter } from "./security.js";
import { GEMINI_VOICES, geminiVoiceById, geminiSpeak, stripVocalTags, expressiveStatus } from "./tts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SECRET_KEYS = ["anthropicApiKey", "geminiApiKey", "twilioAuthToken"];
const CRLF = String.fromCharCode(13, 10);
// localhost, plus friendly names like switchboard.localhost (browsers send those to this computer too).
const LOCAL_HOSTS = /^((?:[a-z0-9-]+\.)*localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
export const FRIENDLY_HOST = "switchboard.localhost";

export function createApp({ dial = dialOut } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.use(securityHeaders);

  // The dashboard is for this computer only. When the server is reachable through a
  // tunnel (ngrok, cloudflared) for Twilio, only the Twilio endpoints answer from outside.
  app.use((req, res, next) => {
    if (LOCAL_HOSTS.test(req.headers.host || "") || req.path.startsWith("/twilio/")) return next();
    res.status(404).end();
  });

  app.use("/twilio", twilioRouter());
  app.use(express.json({ limit: "1mb" }));
  // no-cache: the browser re-checks files so updates show up without a hard refresh
  app.use(express.static(path.join(__dirname, "..", "public"), { setHeaders: (res) => res.setHeader("Cache-Control", "no-cache") }));
  // The in-browser speech detector (Silero VAD) and the engine that runs it.
  const vendor = (dir) => express.static(path.join(__dirname, "..", "node_modules", ...dir), { index: false, maxAge: "7d" });
  app.use("/vendor/vad", vendor(["@ricky0123", "vad-web", "dist"]));
  app.use("/vendor/ort", vendor(["onnxruntime-web", "dist"]));

  // ---- security gate for the dashboard API
  app.use("/api", (req, res, next) => {
    if (req.method !== "GET" && !sameOrigin(req)) return res.status(403).json({ error: "Blocked: request came from another website." });
    if (req.path.startsWith("/auth/") || isAuthed(req)) return next();
    res.status(401).json({ error: "Log in first.", login: true });
  });

  app.get("/api/auth/status", (req, res) => {
    res.json({ passwordSet: passwordSet(), authed: isAuthed(req), promptDismissed: !!store.config.passwordPromptDismissed });
  });
  app.post("/api/auth/login", (req, res) => {
    const ip = req.socket.remoteAddress;
    if (!allow("login", ip, 5, 60_000) || !allow("login-hour", ip, 20, 3600_000)) {
      return res.status(429).json({ error: "Too many tries. Wait a few minutes and try again." });
    }
    if (!passwordSet()) return res.json({ ok: true });
    if (!verifyPassword(String(req.body?.password || ""), store.config.dashboardPasswordHash)) {
      return res.status(401).json({ error: "That password isn't right." });
    }
    createSession(res);
    res.json({ ok: true });
  });
  app.post("/api/auth/logout", (req, res) => {
    endSession(req, res);
    res.json({ ok: true });
  });
  app.post("/api/auth/password", (req, res) => {
    if (!isAuthed(req)) return res.status(401).json({ error: "Log in first.", login: true });
    if (!allow("pw-change", req.socket.remoteAddress, 5, 60_000)) return res.status(429).json({ error: "Too many tries. Wait a minute." });
    const { current = "", next = "" } = req.body || {};
    if (passwordSet() && !verifyPassword(String(current), store.config.dashboardPasswordHash)) {
      return res.status(401).json({ error: "Your current password isn't right." });
    }
    if (next === "") {
      store.updateConfig({ dashboardPasswordHash: "" });
      endAllSessions();
      return res.json({ ok: true, passwordSet: false });
    }
    if (String(next).length < 8) return res.status(400).json({ error: "Use at least 8 characters." });
    store.updateConfig({ dashboardPasswordHash: hashPassword(String(next)), passwordPromptDismissed: true });
    endAllSessions(); // log out everywhere else
    createSession(res);
    res.json({ ok: true, passwordSet: true });
  });
  app.post("/api/auth/dismiss", (req, res) => {
    if (!isAuthed(req)) return res.status(401).json({ error: "Log in first.", login: true });
    store.updateConfig({ passwordPromptDismissed: true });
    res.json({ ok: true });
  });

  const publicConfig = () => {
    const c = { ...store.config };
    for (const k of SECRET_KEYS) c[k] = c[k] ? `••••${String(c[k]).slice(-4)}` : "";
    delete c.dashboardPasswordHash;
    return c;
  };

  app.get("/api/state", (req, res) => {
    const calls = store.db.calls;
    const today = new Date().toISOString().slice(0, 10);
    const todays = calls.filter((c) => c.startedAt.startsWith(today));
    res.json({
      config: publicConfig(),
      ready: { brain: brainReady(), phone: twilioReady() },
      backend: getLLM().name,
      webhookUrl: store.config.publicUrl ? `${store.config.publicUrl.replace(/\/+$/, "")}/twilio/voice` : "",
      insideHours: insideCallingHours(),
      stats: {
        callsToday: todays.length,
        liveCalls: calls.filter((c) => !c.endedAt).length,
        booked: store.db.appointments.filter((a) => a.status === "booked").length,
        openMessages: store.db.messages.filter((m) => !m.done).length,
      },
    });
  });

  app.put("/api/config", (req, res) => {
    const patch = {};
    for (const [k, v] of Object.entries(req.body || {})) {
      if (!(k in DEFAULT_CONFIG) || k === "dashboardPasswordHash" || k === "passwordPromptDismissed") continue;
      if (SECRET_KEYS.includes(k) && typeof v === "string" && v.startsWith("••••")) continue; // unchanged mask
      const def = DEFAULT_CONFIG[k];
      if (typeof def === "number") {
        const n = Number(v);
        if (!Number.isFinite(n)) return res.status(400).json({ error: `${k} must be a number` });
        patch[k] = n;
      } else if (typeof def === "boolean") patch[k] = !!v;
      else if (Array.isArray(def)) patch[k] = Array.isArray(v) ? v.map(Number).filter((n) => n >= 0 && n <= 6) : def;
      else patch[k] = String(v ?? "").trim();
    }
    if (patch.openHour !== undefined && patch.closeHour !== undefined && patch.openHour >= patch.closeHour) {
      return res.status(400).json({ error: "Closing time must be after opening time." });
    }
    if (patch.timezone) {
      try {
        new Intl.DateTimeFormat("en", { timeZone: patch.timezone });
      } catch {
        return res.status(400).json({ error: `"${patch.timezone}" isn't a time zone name, like Asia/Karachi.` });
      }
    }
    if (patch.convLanguage !== undefined && !LANGUAGES[patch.convLanguage]) {
      return res.status(400).json({ error: "Pick English, Urdu, or the Urdu + English mix." });
    }
    if (patch.voiceEngine !== undefined && !["gemini", "microsoft", "browser"].includes(patch.voiceEngine)) {
      return res.status(400).json({ error: "Unknown voice engine." });
    }
    if (patch.geminiVoice !== undefined && !geminiVoiceById(patch.geminiVoice)) {
      return res.status(400).json({ error: "That voice isn't available." });
    }
    if (patch.webVoice !== undefined && !voiceById(patch.webVoice)) {
      return res.status(400).json({ error: "That voice isn't available." });
    }
    if (patch.publicUrl && !/^https:\/\//.test(patch.publicUrl)) {
      return res.status(400).json({ error: "The public URL must start with https://" });
    }
    store.updateConfig(patch);
    res.json({ config: publicConfig() });
  });

  // ---- natural voice for the browser test line
  app.get("/api/voices", (req, res) => {
    const cfg = store.config;
    res.json({
      voices: VOICES,
      geminiVoices: GEMINI_VOICES,
      languages: LANGUAGES,
      engine: cfg.voiceEngine,
      current: voiceFor(cfg).id,
      geminiVoice: geminiVoiceById(cfg.geminiVoice)?.id || "Sulafat",
      listen: LANGUAGES[cfg.convLanguage]?.listen || "en-US",
      // Browser speech recognition is good at English but unreliable for Urdu; Gemini listens instead.
      listenWith: cfg.geminiApiKey || process.env.LLM_BACKEND === "mock" ? "gemini" : "browser",
      expressive: expressiveStatus(),
    });
  });
  app.get("/api/tts", limiter("tts", 150, 60_000, "Too many voice requests. Wait a minute."), async (req, res) => {
    const cfg = store.config;
    const raw = String(req.query.text || "").trim().slice(0, 1200);
    if (!raw) return res.status(400).json({ error: "Nothing to say" });
    const engine = req.query.engine === "gemini" ? "gemini" : "microsoft";

    if (engine === "gemini") {
      const gv = geminiVoiceById(String(req.query.voice || "")) || geminiVoiceById(cfg.geminiVoice) || GEMINI_VOICES[0];
      const mood = String(req.query.mood || "").slice(0, 80);
      const style = [cfg.voiceStyle, mood].filter(Boolean).join("; right now: ");
      try {
        // Always her own voice; another voice is used only if this one fails outright.
        const { buffer, mime } = await geminiSpeak(raw, { voice: gv.id, style });
        res.set({ "Content-Type": mime, "Cache-Control": "no-store", "X-Voice": "gemini" });
        return res.end(buffer);
      } catch (err) {
        // Free limit hit or language not supported: fall back to the Microsoft voice so the call keeps going.
        console.warn("[tts] expressive voice unavailable, using Microsoft voice:", err?.message);
        res.set("X-Voice-Fallback", err?.code === "rate" ? "rate-limit" : "error");
      }
    }
    const text = stripVocalTags(raw);
    const voice = engine === "gemini" ? voiceFor(cfg) : voiceById(String(req.query.voice || "")) || voiceFor(cfg);
    let started = false;
    try {
      for await (const chunk of synthesize(text, voice.id, prosodyFor(req.query.mood))) {
        if (!started) {
          res.set({ "Content-Type": "audio/mpeg", "Cache-Control": "no-store" });
          started = true;
        }
        if (!res.write(chunk)) await new Promise((r) => res.once("drain", r));
        if (res.destroyed) return;
      }
      res.end();
    } catch (err) {
      console.error("[tts]", err?.message || err);
      if (!started) res.status(502).json({ error: "The voice service didn't answer. Check your internet connection." });
      else res.end();
    }
  });

  // ---- listening: Gemini turns recorded speech into text (used for Urdu and mixed speech)
  app.post(
    "/api/transcribe",
    limiter("transcribe", 40, 60_000, "Too many voice clips. Wait a minute."),
    express.raw({ type: "audio/wav", limit: "4mb" }),
    async (req, res) => {
      const wav = req.body;
      if (!Buffer.isBuffer(wav) || wav.length < 1000 || wav.toString("ascii", 0, 4) !== "RIFF") {
        return res.status(400).json({ error: "Send a short WAV recording." });
      }
      if (!store.config.geminiApiKey && process.env.LLM_BACKEND !== "mock") {
        return res.status(400).json({ error: "Urdu listening uses your free Gemini key. Add it in Setup." });
      }
      try {
        const lang = LANGUAGES[String(req.query.lang)] ? String(req.query.lang) : store.config.convLanguage;
        // What Sofia just said helps tell similar words apart ("fee" vs "feed").
        const context = decodeURIComponent(String(req.get("X-Context") || "")).slice(0, 400);
        const text = process.env.LLM_BACKEND === "mock" ? "[mock transcript]" : await transcribe(wav, lang, { context });
        res.json({ text });
      } catch (err) {
        console.error("[transcribe]", err?.message);
        res.status(502).json({ error: "Couldn't understand that clip. Try again." });
      }
    },
  );

  app.post("/api/test/brain", async (req, res) => {
    try {
      const t0 = Date.now();
      const reply = await getLLM().ping();
      res.json({ ok: true, reply, ms: Date.now() - t0, model: activeModel() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.post("/api/test/phone", async (req, res) => {
    try {
      res.json({ ok: true, ...(await checkTwilio()) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // ---- calls
  app.get("/api/calls", (req, res) => {
    res.json(
      store.db.calls.slice(0, 200).map(({ transcript, ...c }) => ({
        ...c,
        lastLine: transcript.filter((t) => t.role === "agent" || t.role === "caller").at(-1)?.text || "",
        turns: transcript.length,
      })),
    );
  });
  app.get("/api/calls/:id", (req, res) => {
    const c = store.getCall(req.params.id);
    c ? res.json(c) : res.status(404).json({ error: "Call not found" });
  });
  app.post("/api/calls/outbound", async (req, res) => {
    try {
      const { to, contactName, goal } = req.body || {};
      const call = await dial({ to: String(to || "").replace(/[^\d+]/g, ""), contactName, goal });
      res.json({ ok: true, callId: call.id });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- appointments & messages
  app.get("/api/appointments", (req, res) => {
    res.json([...store.db.appointments].sort((a, b) => a.start.localeCompare(b.start)));
  });
  app.get("/api/availability/:date", (req, res) => res.json(freeSlots(req.params.date)));
  app.patch("/api/appointments/:id", (req, res) => {
    const a = store.db.appointments.find((x) => x.id === req.params.id);
    if (!a) return res.status(404).json({ error: "Not found" });
    if (["booked", "cancelled", "done"].includes(req.body?.status)) a.status = req.body.status;
    store.save();
    res.json(a);
  });
  app.get("/api/messages", (req, res) => res.json(store.db.messages));
  app.patch("/api/messages/:id", (req, res) => {
    const m = store.db.messages.find((x) => x.id === req.params.id);
    if (!m) return res.status(404).json({ error: "Not found" });
    m.done = !!req.body?.done;
    store.save();
    res.json(m);
  });

  // ---- campaigns
  app.get("/api/campaigns", (req, res) => res.json(store.db.campaigns));
  app.post("/api/campaigns", (req, res) => {
    try {
      res.json(createCampaign(req.body || {}));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
  app.post("/api/campaigns/:id/:action(start|pause)", (req, res) => {
    try {
      if (req.params.action === "start" && !twilioReady() && !process.env.CAMPAIGN_FAKE_DIAL) {
        throw new Error("Connect a Twilio number in Setup before starting a campaign.");
      }
      res.json(setCampaignStatus(req.params.id, req.params.action === "start" ? "running" : "paused"));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ---- live feed (Server-Sent Events)
  app.get("/api/events", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.flushHeaders();
    const send = (type) => (payload) => {
      const { call, campaign, ...rest } = payload;
      const slim = call ? { ...call, transcript: undefined } : undefined;
      res.write(`event: ${type}\ndata: ${JSON.stringify({ ...rest, call: slim, campaign })}\n\n`);
    };
    const handlers = Object.fromEntries(
      ["call:started", "call:transcript", "call:ended", "call:summary", "campaign:updated"].map((t) => [t, send(t)]),
    );
    for (const [t, h] of Object.entries(handlers)) bus.on(t, h);
    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => {
      clearInterval(ping);
      for (const [t, h] of Object.entries(handlers)) bus.off(t, h);
    });
  });

  return app;
}

// Port 80 lets the address be just http://switchboard.localhost; if something else already
// uses it, fall back to 3000.
const DEFAULT_PORTS = process.env.PORT ? [Number(process.env.PORT)] : [80, 3000, 3001, 3002];

export function startServer({ port, dial = dialOut, campaignIntervalMs } = {}) {
  const ports = port === undefined ? DEFAULT_PORTS : [port];
  const app = createApp({ dial });
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://x");
    const local = LOCAL_HOSTS.test(req.headers.host || "");
    if (url.pathname === "/relay") {
      wss.handleUpgrade(req, socket, head, (ws) => handleRelaySocket(ws, url));
    } else if (url.pathname === "/webcall" && local) {
      // Only this dashboard (same origin, logged in) may open a test call.
      if (!sameOrigin(req) || !isAuthed(req)) {
        socket.write("HTTP/1.1 403 Forbidden" + CRLF + CRLF);
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => handleWebCallSocket(ws));
    } else {
      socket.destroy();
    }
  });
  const stopCampaigns = startCampaignEngine(dial, campaignIntervalMs);
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryNext = () => {
      server.once("error", (err) => {
        if ((err.code === "EADDRINUSE" || err.code === "EACCES") && attempt < ports.length - 1) {
          attempt++;
          tryNext();
        } else reject(err);
      });
      server.listen(ports[attempt], onListening);
    };
    const onListening = () => {
      server.removeAllListeners("error");
      resolve({
        server,
        port: server.address().port,
        close: () =>
          new Promise((r) => {
            stopCampaigns();
            for (const c of wss.clients) c.terminate();
            store.flush();
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    };
    tryNext();
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { port } = await startServer();
  const url = `http://${FRIENDLY_HOST}${port === 80 ? "" : `:${port}`}`;
  const brain = brainReady() ? `${store.config.brain === "claude" ? "Claude" : "Gemini"} (${activeModel()})` : "not connected yet - open the dashboard and go to Setup";
  console.log(`\n  Switchboard is running:  ${url}`);
  console.log(`  (also works at http://localhost:${port})`);
  if (process.env.OPEN_BROWSER !== "0" && process.platform === "win32") {
    // Open in Google Chrome (best microphone and speech support); default browser only if Chrome isn't installed.
    const { exec, spawn } = await import("node:child_process");
    const fs = await import("node:fs");
    const chrome = [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    ].find((p) => p && fs.existsSync(p));
    if (chrome) spawn(chrome, [url], { detached: true, stdio: "ignore" }).unref();
    else exec(`start "" "${url}"`);
  }
  console.log(`  Brain: ${getLLM().name === "mock" ? "mock (test mode)" : brain}`);
  console.log(`  Phone line: ${twilioReady() ? `${store.config.twilioNumber} -> ${store.config.publicUrl}/twilio/voice` : "not connected yet (browser test line works without it)"}\n`);
}
