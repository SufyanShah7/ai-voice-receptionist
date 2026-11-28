// Tiny JSON-file persistence. No native deps, survives restarts, easy to inspect.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const DATA_DIR = process.env.DATA_DIR || path.resolve("data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");

export const DEFAULT_CONFIG = {
  // Who the agent is
  agentName: "Sofia",
  businessName: "Roshan Smile Clinic",
  role:
    "You are the front-desk receptionist. You answer questions, book, move and cancel appointments, and take messages for the doctors.",
  knowledge:
    "This is a made-up sample clinic. Replace these details with your own.\nAddress: [your clinic address], Lahore.\n" +
    "Doctors: [Doctor 1] (general dentistry) and [Doctor 2] (braces and implants).\n" +
    "Services: check-up and cleaning Rs 3,500; fillings from Rs 5,000; root canal from Rs 18,000; teeth whitening Rs 20,000; braces consultation free.\n" +
    "Payment: cash, bank transfer, JazzCash and Easypaisa. Most corporate health panels accepted; bring your card.\n" +
    "New patients should arrive 10 minutes early. Emergencies are seen the same day when possible.",
  greeting: "Assalam o Alaikum! Thanks for calling Roshan Smile Clinic, this is Sofia. How can I help you today?",
  outboundOpener: "Assalam o Alaikum{name_part}, this is Sofia calling from Roshan Smile Clinic. Do you have a quick minute?",
  voicemailMessage:
    "Assalam o Alaikum, this is Sofia from Roshan Smile Clinic. Sorry we missed you. Please call us back when you have a moment. Thank you, and have a good day.",
  // Language the agent speaks ("en", "ur" or "mix") and its test-line voice
  convLanguage: "en",
  // Test-line voice engine: "gemini" (expressive, free tier), "microsoft" (neural) or "browser"
  voiceEngine: "gemini",
  geminiVoice: "Sulafat",
  voiceStyle: "warm, friendly and natural, like a helpful receptionist who enjoys her job",
  webVoice: "en-US-AvaNeural",
  // Hours used by check_availability and campaign calling windows
  timezone: "Asia/Karachi",
  openHour: 10,
  closeHour: 20,
  openDays: [1, 2, 3, 4, 5, 6], // Mon-Sat
  slotMinutes: 30,
  transferNumber: "",
  // Brain: "gemini" (free tier) or "claude"
  brain: "gemini",
  geminiApiKey: "",
  geminiModel: "gemini-3.5-flash-lite",
  anthropicApiKey: "",
  model: "claude-opus-5-5",
  effort: "low",
  // Phone line (Twilio)
  twilioAccountSid: "",
  twilioAuthToken: "",
  twilioNumber: "",
  publicUrl: "",
  language: "en-US",
  ttsProvider: "",
  voice: "",
  detectVoicemail: true,
  // Campaigns
  campaignGapSeconds: 20,
  // Security (set through the password endpoints only, never through the settings form)
  dashboardPasswordHash: "",
  passwordPromptDismissed: false,
};

// Secrets are encrypted on disk (AES-256-GCM) with a key kept in a separate file, so the
// settings file on its own doesn't reveal them if it's copied, shared or screenshotted.
export const SECRET_FIELDS = ["anthropicApiKey", "geminiApiKey", "twilioAuthToken"];
const KEY_FILE = path.join(DATA_DIR, ".secret.key");
function secretKey() {
  ensureDir();
  try {
    const k = Buffer.from(fs.readFileSync(KEY_FILE, "utf8").trim(), "hex");
    if (k.length === 32) return k;
  } catch {}
  const k = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, k.toString("hex"), { mode: 0o600 });
  return k;
}
function encrypt(text) {
  if (!text) return "";
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", secretKey(), iv);
  const data = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return `enc:v1:${iv.toString("hex")}:${c.getAuthTag().toString("hex")}:${data.toString("hex")}`;
}
function decrypt(value) {
  if (typeof value !== "string" || !value.startsWith("enc:v1:")) return value || "";
  try {
    const [, , iv, tag, data] = value.split(":");
    const d = crypto.createDecipheriv("aes-256-gcm", secretKey(), Buffer.from(iv, "hex"));
    d.setAuthTag(Buffer.from(tag, "hex"));
    return Buffer.concat([d.update(Buffer.from(data, "hex")), d.final()]).toString("utf8");
  } catch {
    console.warn("[store] couldn't decrypt a saved key (was the .secret.key file deleted?). Enter it again in Setup.");
    return "";
  }
}

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  ensureDir();
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// Earlier versions shipped other sample clinics ("Maya at Northside Dental", then
// "Shifa Dental Clinic"). If the owner never changed them, move to the current made-up
// sample; anything the owner wrote themselves is kept.
const OLD_SAMPLE_NAMES = /Northside Dental|Shifa Dental Clinic|Noorbagh Dental Care/g;
function migrateSampleBusiness(cfg) {
  const fresh = DEFAULT_CONFIG;
  const oldBusiness = ["Northside Dental", "Shifa Dental Clinic", "Noorbagh Dental Care"].includes(cfg.businessName);
  if (cfg.agentName !== "Maya" && !oldBusiness) return false;
  const swap = (v) => String(v).replace(OLD_SAMPLE_NAMES, fresh.businessName).replace(/\bMaya\b/g, fresh.agentName);
  for (const k of ["agentName", "businessName", "role", "greeting", "outboundOpener", "voicemailMessage"]) {
    if (typeof cfg[k] === "string") cfg[k] = swap(cfg[k]);
  }
  // Untouched English sample lines get the new Pakistani versions.
  if (/^Thanks for calling .+, this is Sofia\. How can I help you today\?$/.test(cfg.greeting)) cfg.greeting = fresh.greeting;
  if (/^Hi\{name_part\}, this is Sofia calling from /.test(cfg.outboundOpener)) cfg.outboundOpener = fresh.outboundOpener;
  if (/^Hi, this is Sofia from .+ Sorry we missed you\./.test(cfg.voicemailMessage)) cfg.voicemailMessage = fresh.voicemailMessage;
  if (/^Address: (214 Harbor Street|12-B Main Boulevard)/.test(cfg.knowledge || "")) {
    cfg.knowledge = fresh.knowledge;
    cfg.role = fresh.role;
    if (cfg.timezone === "America/New_York") {
      Object.assign(cfg, { timezone: fresh.timezone, openHour: fresh.openHour, closeHour: fresh.closeHour, openDays: [...fresh.openDays] });
    }
  }
  return true;
}

const ENV_KEYS = {
  anthropicApiKey: "ANTHROPIC_API_KEY",
  geminiApiKey: "GEMINI_API_KEY",
  twilioAccountSid: "TWILIO_ACCOUNT_SID",
  twilioAuthToken: "TWILIO_AUTH_TOKEN",
  twilioNumber: "TWILIO_NUMBER",
  publicUrl: "PUBLIC_URL",
  model: "CLAUDE_MODEL",
};

const emptyDb = () => ({ calls: [], appointments: [], messages: [], campaigns: [] });

class Store {
  constructor() {
    ensureDir();
    this.db = { ...emptyDb(), ...readJson(DB_FILE, {}) };
    const saved = readJson(CONFIG_FILE, {});
    this.config = { ...DEFAULT_CONFIG, ...saved };
    for (const k of SECRET_FIELDS) this.config[k] = decrypt(this.config[k]);
    if (migrateSampleBusiness(this.config)) this._writeConfig();
    // Older versions saved keys in plain text: re-save them encrypted.
    if (SECRET_FIELDS.some((k) => saved[k] && !String(saved[k]).startsWith("enc:v1:"))) this._writeConfig();
    // Environment variables win over saved settings, so secrets can live in .env.
    for (const [k, envName] of Object.entries(ENV_KEYS)) if (process.env[envName]) this.config[k] = process.env[envName];
    this._timer = null;
  }

  save() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 150);
  }

  flush() {
    clearTimeout(this._timer);
    writeJsonAtomic(DB_FILE, this.db);
  }

  updateConfig(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_CONFIG)) continue;
      this.config[k] = v;
    }
    this._writeConfig();
    return this.config;
  }

  _writeConfig() {
    const onDisk = { ...this.config };
    for (const k of SECRET_FIELDS) onDisk[k] = encrypt(onDisk[k]);
    // Keys that came from .env are never copied into the settings file.
    for (const [k, envName] of Object.entries(ENV_KEYS)) if (process.env[envName] && onDisk[k] && this.config[k] === process.env[envName]) onDisk[k] = "";
    writeJsonAtomic(CONFIG_FILE, onDisk);
  }

  id(prefix) {
    return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
  }

  // ---- calls
  createCall(fields) {
    const call = {
      id: this.id("call"),
      startedAt: new Date().toISOString(),
      endedAt: null,
      status: "ringing",
      channel: "phone",
      direction: "inbound",
      from: "",
      to: "",
      contactName: "",
      transcript: [],
      summary: null,
      ...fields,
    };
    this.db.calls.unshift(call);
    this.save();
    return call;
  }
  getCall(id) {
    return this.db.calls.find((c) => c.id === id || c.callSid === id);
  }
  updateCall(id, patch) {
    const c = this.getCall(id);
    if (!c) return null;
    Object.assign(c, patch);
    this.save();
    return c;
  }

  // ---- appointments & messages
  addAppointment(a) {
    const appt = { id: this.id("appt"), createdAt: new Date().toISOString(), status: "booked", ...a };
    this.db.appointments.push(appt);
    this.save();
    return appt;
  }
  addMessage(m) {
    const msg = { id: this.id("msg"), createdAt: new Date().toISOString(), done: false, ...m };
    this.db.messages.unshift(msg);
    this.save();
    return msg;
  }
}

export const store = new Store();
