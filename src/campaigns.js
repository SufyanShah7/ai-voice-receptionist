// Autonomous outbound campaigns: works through a contact list on its own, one call at a
// time, only inside business hours, retries no-answers, and records every outcome.
import { store } from "./store.js";
import { bus } from "./bus.js";
import { nowInZone } from "./tools.js";

const MAX_ATTEMPTS = 2;
const RETRY_AFTER_MS = 30 * 60 * 1000;

let dialer = null; // injected (real Twilio dialOut, or a fake in tests)
let timer = null;

export function parseContacts(text) {
  // Accepts "Name, +14155550123" or "+14155550123" per line (CSV pasted from a sheet works too).
  const contacts = [];
  const errors = [];
  for (const [i, line] of String(text || "").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const cells = line.split(/[,;\t]/).map((c) => c.trim()).filter(Boolean);
    const phoneCell = cells.find((c) => /^\+?[\d\s().-]{7,}$/.test(c));
    if (!phoneCell) {
      if (i === 0) continue; // header row
      errors.push(`Line ${i + 1}: no phone number found`);
      continue;
    }
    let phone = phoneCell.replace(/[^\d+]/g, "");
    if (!phone.startsWith("+")) phone = "+" + phone;
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
      errors.push(`Line ${i + 1}: "${phoneCell}" needs a country code, like +14155550123`);
      continue;
    }
    const name = cells.filter((c) => c !== phoneCell).join(" ");
    contacts.push({ name, phone, status: "pending", attempts: 0, callIds: [], outcome: null, summary: "" });
  }
  return { contacts, errors };
}

export function createCampaign({ name, goal, contactsText }) {
  const { contacts, errors } = parseContacts(contactsText);
  if (!contacts.length) throw new Error(errors[0] || "Add at least one contact with a phone number.");
  if (!String(goal || "").trim()) throw new Error("Describe what the agent should achieve on these calls.");
  const c = {
    id: store.id("cmp"),
    name: String(name || "").trim() || "Untitled campaign",
    goal: String(goal).trim(),
    contacts,
    status: "draft",
    createdAt: new Date().toISOString(),
    activeCallId: null,
    lastCallEndedAt: 0,
  };
  store.db.campaigns.unshift(c);
  store.save();
  return { campaign: c, errors };
}

export function insideCallingHours(cfg = store.config) {
  const now = nowInZone(cfg.timezone);
  const wd = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].indexOf(now.weekday);
  return cfg.openDays.includes(wd) && now.hour >= cfg.openHour && now.hour < cfg.closeHour;
}

function finishedIfDone(c) {
  if (c.contacts.every((x) => ["done", "failed", "skipped"].includes(x.status))) {
    c.status = "finished";
    bus.emit("campaign:updated", { campaign: c });
  }
}

async function tick() {
  const cfg = store.config;
  for (const c of store.db.campaigns) {
    if (c.status !== "running" || c.activeCallId) continue;
    if (Date.now() - (c.lastCallEndedAt || 0) < cfg.campaignGapSeconds * 1000) continue;
    if (!process.env.CAMPAIGN_IGNORE_HOURS && !insideCallingHours(cfg)) {
      if (c.waitingReason !== "hours") {
        c.waitingReason = "hours";
        bus.emit("campaign:updated", { campaign: c });
      }
      continue;
    }
    c.waitingReason = null;
    const next = c.contacts.find(
      (x) => x.status === "pending" || (x.status === "retry" && Date.now() - (x.lastAttemptAt || 0) > (Number(process.env.CAMPAIGN_RETRY_MS) || RETRY_AFTER_MS)),
    );
    if (!next) {
      finishedIfDone(c);
      continue;
    }
    next.status = "calling";
    next.attempts += 1;
    next.lastAttemptAt = Date.now();
    try {
      const call = await dialer({ to: next.phone, contactName: next.name, goal: c.goal, campaignId: c.id });
      next.callIds.push(call.id);
      c.activeCallId = call.id;
    } catch (err) {
      next.status = "failed";
      next.summary = err.message;
      c.lastCallEndedAt = Date.now();
    }
    store.save();
    bus.emit("campaign:updated", { campaign: c });
  }
}

function onCallSummary({ call }) {
  if (!call.campaignId) return;
  const c = store.db.campaigns.find((x) => x.id === call.campaignId);
  if (!c) return;
  const contact = c.contacts.find((x) => x.callIds.includes(call.id));
  if (c.activeCallId === call.id) {
    c.activeCallId = null;
    c.lastCallEndedAt = Date.now();
  }
  if (contact) {
    const unreached = ["no-answer", "busy"].includes(call.status);
    if (unreached && contact.attempts < MAX_ATTEMPTS) {
      contact.status = "retry";
    } else if (call.status === "failed" || (unreached && contact.attempts >= MAX_ATTEMPTS)) {
      contact.status = "failed";
    } else {
      contact.status = "done";
    }
    contact.outcome = call.summary?.outcome || call.status;
    contact.summary = call.summary?.summary || "";
    contact.followUp = call.summary?.follow_up || "";
  }
  finishedIfDone(c);
  store.save();
  bus.emit("campaign:updated", { campaign: c });
}

export function setCampaignStatus(id, status) {
  const c = store.db.campaigns.find((x) => x.id === id);
  if (!c) throw new Error("Campaign not found.");
  if (status === "running" && c.status === "finished") throw new Error("This campaign has already called everyone.");
  c.status = status;
  store.save();
  bus.emit("campaign:updated", { campaign: c });
  return c;
}

export function startCampaignEngine(dialFn, intervalMs = 3000) {
  dialer = dialFn;
  bus.on("call:summary", onCallSummary);
  // Recover from a restart mid-call.
  for (const c of store.db.campaigns) {
    if (c.activeCallId && store.getCall(c.activeCallId)?.endedAt) c.activeCallId = null;
  }
  timer = setInterval(() => tick().catch((e) => console.error("[campaign]", e)), intervalMs);
  return () => {
    clearInterval(timer);
    bus.off("call:summary", onCallSummary);
  };
}
