// End-to-end tests: real server, real WebSockets, real HTTP. Only the model is scripted
// (LLM_BACKEND=mock) so tests are free and deterministic. Run: npm test
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import WebSocket from "ws";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "switchboard-test-"));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  LLM_BACKEND: "mock",
  CAMPAIGN_IGNORE_HOURS: "1",
  CAMPAIGN_FAKE_DIAL: "1",
  ANTHROPIC_API_KEY: "",
  PUBLIC_URL: "https://agent.example.test",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test-auth-token",
  TWILIO_NUMBER: "+15005550006",
});

const { startServer } = await import("../src/server.js");
const { store } = await import("../src/store.js");
const { parseContacts } = await import("../src/campaigns.js");
const { finishCall, startCall } = await import("../src/calls.js");

// Business open every day, all day, so availability tests don't depend on when they run.
store.updateConfig({ openDays: [0, 1, 2, 3, 4, 5, 6], openHour: 0, closeHour: 24, campaignGapSeconds: 0, transferNumber: "+15005550001", timezone: "UTC" });

// Fake dialer: behaves like Twilio — creates the call, then the "callee" answers and hangs up.
const dialed = [];
async function fakeDial({ to, contactName, goal, campaignId }) {
  const call = startCall({ direction: "outbound", to, contactName, goal, campaignId, status: "queued", channel: "phone" });
  dialed.push(to);
  setTimeout(() => {
    if (to.endsWith("0000")) return finishCall(call.id, "no-answer");
    call.transcript.push({ role: "caller", text: "Hello?", at: new Date().toISOString() });
    finishCall(call.id, "completed");
  }, 50);
  return call;
}

const srv = await startServer({ port: 0, dial: fakeDial, campaignIntervalMs: 100 });
const base = `http://localhost:${srv.port}`;
const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push([true, name]);
    console.log(`  ok    ${name}  (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push([false, name]);
    console.log(`  FAIL  ${name}\n        ${err.stack.split("\n").slice(0, 3).join("\n        ")}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(40);
  }
  throw new Error("timed out waiting for condition");
}
const json = (r) => r.json();

function client(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  ws.on("message", (d) => inbox.push(JSON.parse(d.toString())));
  return {
    ws,
    inbox,
    open: () => new Promise((res, rej) => (ws.once("open", res), ws.once("error", rej))),
    send: (o) => ws.send(JSON.stringify(o)),
    waitFor: (pred, ms) => until(() => inbox.find(pred), ms),
    take() {
      return inbox.splice(0);
    },
  };
}

function twilioSign(url, params, token = "test-auth-token") {
  const data = Object.keys(params).sort().reduce((a, k) => a + k + params[k], url);
  return crypto.createHmac("sha1", token).update(data).digest("base64");
}
async function twilioPost(pathAndQuery, params, { sign = true, host } = {}) {
  const body = new URLSearchParams(params);
  const headers = { "Content-Type": "application/x-www-form-urlencoded" };
  if (sign) headers["X-Twilio-Signature"] = twilioSign(`https://agent.example.test${pathAndQuery}`, params);
  if (host) headers.Host = host;
  return fetch(base + pathAndQuery, { method: "POST", headers, body });
}

console.log("\nSwitchboard test suite\n");

await test("dashboard state loads and hides secrets", async () => {
  const s = await fetch(base + "/api/state").then(json);
  assert.equal(s.backend, "mock");
  assert.equal(s.ready.phone, true);
  assert.match(s.config.twilioAuthToken, /^••••oken$/);
  assert.equal(s.webhookUrl, "https://agent.example.test/twilio/voice");
});

await test("dashboard is not reachable through the public tunnel, Twilio endpoints are", async () => {
  const http = await import("node:http");
  const status = await new Promise((res) =>
    http.get({ host: "127.0.0.1", port: srv.port, path: "/api/state", headers: { Host: "abc.ngrok.app" } }, (r) => res(r.statusCode)),
  );
  assert.equal(status, 404);
  const tw = await new Promise((res) => {
    const req = http.request(
      { host: "127.0.0.1", port: srv.port, path: "/twilio/status", method: "POST", headers: { Host: "abc.ngrok.app", "Content-Type": "application/x-www-form-urlencoded" } },
      (r) => res(r.statusCode),
    );
    req.end("CallStatus=ringing");
  });
  assert.equal(tw, 403); // reachable, but rejected because it isn't signed by Twilio
});

await test("settings validate input", async () => {
  const bad = await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ timezone: "Mars/Base" }) });
  assert.equal(bad.status, 400);
  const ok = await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentName: "Sofia", twilioAuthToken: "••••oken" }) });
  assert.equal(ok.status, 200);
  assert.equal(store.config.twilioAuthToken, "test-auth-token"); // mask didn't overwrite the real token
});

let webCallId;
await test("browser line: greeting, streamed reply, tool use and booking", async () => {
  const c = client(`ws://localhost:${srv.port}/webcall`);
  await c.open();
  c.send({ type: "start" });
  const say = await c.waitFor((m) => m.type === "say");
  assert.match(say.text, /Roshan Smile Clinic/);
  webCallId = (await c.waitFor((m) => m.type === "started")).callId;

  c.send({ type: "prompt", text: "Hi there", turnId: 1 });
  await c.waitFor((m) => m.type === "turn_end" && m.turnId === 1);
  const tokens = c.inbox.filter((m) => m.type === "token" && m.turnId === 1);
  assert.ok(tokens.length > 3, "reply should stream as many small tokens");
  assert.match(tokens.map((t) => t.token).join(""), /You said: hi there/);

  c.send({ type: "prompt", text: "What availability do you have?", turnId: 2 });
  await c.waitFor((m) => m.type === "turn_end" && m.turnId === 2);
  const said = c.inbox.filter((m) => m.turnId === 2 && m.type === "token").map((m) => m.token).join("");
  assert.match(said, /Let me check\..*I have \d\d:\d\d/s);

  const before = store.db.appointments.length;
  c.send({ type: "prompt", text: "Please book the first one", turnId: 3 });
  await c.waitFor((m) => m.type === "turn_end" && m.turnId === 3);
  assert.equal(store.db.appointments.length, before + 1);
  assert.equal(store.db.appointments.at(-1).name, "Test Caller");
  c.ws.close();
});

await test("browser line: caller interrupts a long answer (barge-in)", async () => {
  const c = client(`ws://localhost:${srv.port}/webcall`);
  await c.open();
  c.send({ type: "start" });
  const { callId } = await c.waitFor((m) => m.type === "started");
  c.send({ type: "prompt", text: "Tell me something long", turnId: 1 });
  await c.waitFor((m) => m.type === "token" && m.turnId === 1);
  await sleep(60);
  c.send({ type: "interrupt", heard: "Sure. This is a deliberately" });
  await sleep(100);
  c.send({ type: "prompt", text: "Actually never mind", turnId: 2 });
  await c.waitFor((m) => m.type === "turn_end" && m.turnId === 2);
  assert.ok(!c.inbox.some((m) => m.type === "turn_end" && m.turnId === 1), "interrupted turn must not complete");
  const call = store.getCall(callId);
  const cut = call.transcript.find((t) => t.interrupted);
  assert.equal(cut?.text, "Sure. This is a deliberately");
  c.send({ type: "hangup" });
  await c.waitFor((m) => m.type === "ended");
});

await test("browser line: goodbye ends the call and a summary is written", async () => {
  const c = client(`ws://localhost:${srv.port}/webcall`);
  await c.open();
  c.send({ type: "start" });
  const { callId } = await c.waitFor((m) => m.type === "started");
  c.send({ type: "prompt", text: "Ok bye", turnId: 1 });
  const ending = await c.waitFor((m) => m.type === "ending");
  assert.equal(ending.action, "end");
  c.send({ type: "hangup" });
  const call = await until(() => store.getCall(callId)?.summary && store.getCall(callId));
  assert.equal(call.status, "completed");
  assert.equal(call.summary.outcome, "appointment_booked"); // mock summary
  assert.ok(call.durationSec >= 0);
});

await test("phone: unsigned Twilio webhook is rejected", async () => {
  const r = await twilioPost("/twilio/voice", { CallSid: "CAbad", From: "+15551234567", To: "+15005550006" }, { sign: false });
  assert.equal(r.status, 403);
});

await test("phone: inbound call -> ConversationRelay TwiML -> live conversation -> hang up", async () => {
  const r = await twilioPost("/twilio/voice", { CallSid: "CA111", From: "+15551234567", To: "+15005550006", Direction: "inbound" });
  assert.equal(r.status, 200);
  const xml = await r.text();
  assert.match(xml, /<Connect action="https:\/\/agent\.example\.test\/twilio\/handoff\?callId=call_/);
  assert.match(xml, /<ConversationRelay url="wss:\/\/agent\.example\.test\/relay\?callId=call_\w+&amp;t=\w{32}"/);
  assert.match(xml, /welcomeGreeting="Assalam o Alaikum! Thanks for calling Roshan Smile Clinic/);

  const relayUrl = xml.match(/url="([^"]+)"/)[1].replace(/&amp;/g, "&").replace("wss://agent.example.test", `ws://localhost:${srv.port}`);
  // A forged token must be refused.
  const forged = new WebSocket(relayUrl.replace(/t=\w+/, "t=deadbeef"));
  const code = await new Promise((res) => forged.on("close", (c) => res(c)));
  assert.equal(code, 1008);

  const tw = client(relayUrl);
  await tw.open();
  tw.send({ type: "setup", callSid: "CA111", from: "+15551234567", to: "+15005550006" });
  tw.send({ type: "prompt", voicePrompt: "Can I leave a message for the office", lang: "en-US", last: true });
  await tw.waitFor((m) => m.type === "text" && m.last === true);
  assert.equal(store.db.messages[0].callbackNumber, "+15551234567", "caller ID is used as the callback number");

  tw.take();
  tw.send({ type: "prompt", voicePrompt: "That's all, bye", last: true });
  const end = await tw.waitFor((m) => m.type === "end", 10000);
  assert.equal(JSON.parse(end.handoffData).action, "end");
  const spoken = tw.inbox.filter((m) => m.type === "text").map((m) => m.token).join("");
  assert.match(spoken, /Goodbye!/);

  const callId = new URL(relayUrl).searchParams.get("callId");
  const st = await twilioPost(`/twilio/status?callId=${callId}`, { CallSid: "CA111", CallStatus: "completed" });
  assert.equal(st.status, 204);
  const call = await until(() => store.getCall(callId)?.summary && store.getCall(callId));
  assert.equal(call.status, "completed");
  assert.ok(call.transcript.some((t) => t.role === "tool" && t.text.startsWith("take_message")));
  tw.ws.close();
});

await test("phone: interrupt keeps only what the caller heard", async () => {
  const r = await twilioPost("/twilio/voice", { CallSid: "CA222", From: "+15557654321", To: "+15005550006" });
  const xml = await r.text();
  const relayUrl = xml.match(/url="([^"]+)"/)[1].replace(/&amp;/g, "&").replace("wss://agent.example.test", `ws://localhost:${srv.port}`);
  const callId = new URL(relayUrl).searchParams.get("callId");
  const tw = client(relayUrl);
  await tw.open();
  tw.send({ type: "prompt", voicePrompt: "Give me the long version", last: true });
  await tw.waitFor((m) => m.type === "text" && !m.last);
  tw.send({ type: "interrupt", utteranceUntilInterrupt: "Sure. This is", durationUntilInterruptMs: 900 });
  await sleep(120);
  assert.equal(store.getCall(callId).transcript.find((t) => t.interrupted)?.text, "Sure. This is");
  tw.send({ type: "dtmf", digit: "1" });
  await tw.waitFor((m) => m.type === "text" && m.last === true);
  assert.ok(store.getCall(callId).transcript.some((t) => t.text.includes("pressed 1")));
  tw.ws.close();
});

await test("phone: voicemail gets the voicemail message, then hangs up", async () => {
  const call = startCall({ direction: "outbound", to: "+15550001111", status: "queued", channel: "phone" });
  const r = await twilioPost(`/twilio/voice?callId=${call.id}`, { CallSid: "CA333", AnsweredBy: "machine_end_beep" });
  const xml = await r.text();
  assert.match(xml, /<Say>Assalam o Alaikum, this is Sofia from Roshan Smile Clinic\. Sorry we missed you/);
  assert.match(xml, /<Hangup\/>/);
  await twilioPost(`/twilio/status?callId=${call.id}`, { CallSid: "CA333", CallStatus: "completed" });
  const done = await until(() => store.getCall(call.id)?.summary && store.getCall(call.id));
  assert.equal(done.status, "voicemail");
  assert.equal(done.summary.outcome, "voicemail");
});

await test("phone: transfer hand-off dials the team number", async () => {
  const call = startCall({ direction: "inbound", from: "+15550002222", status: "in-progress", channel: "phone" });
  const r = await twilioPost(`/twilio/handoff?callId=${call.id}`, { CallSid: "CA444", HandoffData: JSON.stringify({ action: "transfer", reason: "asked for a person" }) });
  assert.match(await r.text(), /<Dial callerId="\+15005550006">\+15005550001<\/Dial>/);
});

await test("campaign: contact list parsing", async () => {
  const { contacts, errors } = parseContacts("name,phone\nAyesha Khan, +92 300 1234567\n+1 (415) 555-0123\nBob, 12345\nnobody here");
  assert.deepEqual(contacts.map((c) => c.phone), ["+923001234567", "+14155550123"]);
  assert.equal(contacts[0].name, "Ayesha Khan");
  assert.equal(errors.length, 2);
});

await test("campaign: runs on its own, retries no-answers, records outcomes", async () => {
  const created = await fetch(base + "/api/campaigns", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Recall", goal: "Remind patients it's time for a check-up and offer to book one.", contactsText: "Ali, +15550101111\nSara, +15550100000\nJon, +15550102222" }),
  }).then(json);
  const id = created.campaign.id;
  const started = await fetch(`${base}/api/campaigns/${id}/start`, { method: "POST" });
  assert.equal(started.status, 200);
  process.env.CAMPAIGN_RETRY_MS = "50";
  const c = await until(() => {
    const x = store.db.campaigns.find((y) => y.id === id);
    return x.status === "finished" && x;
  }, 8000);
  assert.deepEqual(c.contacts.map((x) => x.status), ["done", "failed", "done"]);
  assert.equal(c.contacts[1].attempts, 2, "no-answer is retried once");
  assert.equal(dialed.filter((n) => n === "+15550100000").length, 2);
  assert.ok(c.contacts[0].summary.length > 0);
});

await test("live feed streams call events", async () => {
  const ctrl = new AbortController();
  const res = await fetch(base + "/api/events", { signal: ctrl.signal });
  const reader = res.body.getReader();
  const c = client(`ws://localhost:${srv.port}/webcall`);
  await c.open();
  c.send({ type: "start" });
  let buf = "";
  await until(async () => {
    const { value } = await reader.read();
    buf += new TextDecoder().decode(value);
    return buf.includes("event: call:transcript");
  });
  assert.match(buf, /event: call:started/);
  ctrl.abort();
  c.ws.close();
});

await test("free Gemini brain: stream parsing, tool calls, thought signatures, abort", async () => {
  const { geminiLLM, _setTestClient } = await import("../src/gemini.js");
  let lastRequest = null;
  const ev = (o) => o;
  const scripts = [
    [
      ev({ event_type: "interaction.created", interaction: { id: "i1", status: "in_progress" } }),
      ev({ event_type: "step.start", index: 0, step: { type: "thought" } }),
      ev({ event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "SIG123" } }),
      ev({ event_type: "step.stop", index: 0 }),
      ev({ event_type: "step.start", index: 1, step: { type: "function_call", id: "fc_1", name: "check_availability", arguments: {} } }),
      ev({ event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: '{"date":' } }),
      ev({ event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: '"2030-01-07"}' } }),
      ev({ event_type: "step.stop", index: 1 }),
      ev({ event_type: "interaction.completed", interaction: { id: "i1", status: "requires_action" } }),
    ],
    [
      ev({ event_type: "step.start", index: 0, step: { type: "model_output", content: [] } }),
      ev({ event_type: "step.delta", index: 0, delta: { type: "text", text: "I have nine " } }),
      ev({ event_type: "step.delta", index: 0, delta: { type: "text", text: "or ten open." } }),
      ev({ event_type: "step.stop", index: 0 }),
      ev({ event_type: "interaction.completed", interaction: { id: "i2", status: "completed" } }),
    ],
  ];
  _setTestClient({
    interactions: {
      create: async (params, opts) => {
        lastRequest = params;
        const events = scripts.shift() || [];
        const signal = opts?.fetchOptions?.signal;
        return (async function* () {
          for (const e of events) {
            await sleep(5);
            if (signal?.aborted) throw new Error("fetch aborted");
            yield e;
          }
        })();
      },
    },
  });
  const params = {
    model: "gemini-3.5-flash-lite",
    max_tokens: 2048,
    system: [{ type: "text", text: "Be nice." }],
    tools: [{ name: "check_availability", description: "d", input_schema: { type: "object", properties: {} } }],
    messages: [{ role: "user", content: "Any slots?" }],
  };
  const m1 = await geminiLLM.stream(params).finalMessage();
  assert.equal(m1.stop_reason, "tool_use");
  assert.deepEqual(m1.content[0], { type: "tool_use", id: "fc_1", name: "check_availability", input: { date: "2030-01-07" } });
  assert.equal(lastRequest.store, false);
  assert.equal(lastRequest.generation_config.thinking_level, "minimal");
  assert.equal(lastRequest.tools[0].type, "function");

  // Second round: history must replay the thought signature and send the function result.
  const s = geminiLLM.stream({
    ...params,
    messages: [...params.messages, { role: "assistant", content: m1.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "fc_1", content: '{"slots":["09:00"]}' }] }],
  });
  let streamed = "";
  s.on("text", (t) => (streamed += t));
  const m2 = await s.finalMessage();
  assert.equal(streamed, "I have nine or ten open.");
  assert.equal(m2.stop_reason, "end_turn");
  assert.equal(lastRequest.input[1].type, "thought");
  assert.equal(lastRequest.input[1].signature, "SIG123");
  assert.deepEqual(lastRequest.input[3], { type: "function_result", call_id: "fc_1", name: "check_availability", result: '{"slots":["09:00"]}' });

  // Abort mid-stream surfaces as a user abort, which the engine treats as barge-in.
  scripts.push(Array.from({ length: 50 }, (_, i) => ({ event_type: "step.delta", index: 0, delta: { type: "text", text: "word " } })));
  scripts.at(-1).unshift({ event_type: "step.start", index: 0, step: { type: "model_output", content: [] } });
  const ctrl = new AbortController();
  const s3 = geminiLLM.stream(params, { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 40);
  await assert.rejects(s3.finalMessage(), (e) => e.name === "APIUserAbortError");
  _setTestClient(null);
});

await test("languages: Urdu and mix modes change the prompt, voice and fixed phrases", async () => {
  const { buildSystemPrompt } = await import("../src/agent.js");
  const { voiceFor } = await import("../src/voices.js");
  const bad = await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ convLanguage: "fr" }) });
  assert.equal(bad.status, 400);
  await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ convLanguage: "mix", webVoice: "ur-PK-AsadNeural", voiceEngine: "microsoft" }) });
  const prompt = buildSystemPrompt(store.config, {})[0].text;
  assert.match(prompt, /Urdu with everyday English words/);
  assert.match(prompt, /never Roman Urdu/);
  assert.match(prompt, /رہا ہوں/, "male voice uses masculine verb forms");
  const v = await fetch(base + "/api/voices").then(json);
  assert.equal(v.current, "ur-PK-AsadNeural");
  assert.equal(v.listen, "ur-PK");
  // An English voice can't be used for Urdu: falls back to the Urdu voice.
  assert.equal(voiceFor({ convLanguage: "ur", webVoice: "en-US-AvaNeural" }).id, "ur-PK-UzmaNeural");
  // Gemini hold phrase is spoken in Urdu.
  const c = client(`ws://localhost:${srv.port}/webcall`);
  await c.open();
  c.send({ type: "start" });
  await c.waitFor((m) => m.type === "started");
  c.send({ type: "prompt", text: "I want to leave a message", turnId: 1 });
  await c.waitFor((m) => m.type === "turn_end" && m.turnId === 1);
  assert.match(c.inbox.filter((m) => m.type === "token").map((m) => m.token).join(""), /^ایک منٹ۔/);
  c.ws.close();
  await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ convLanguage: "en", webVoice: "en-US-AvaNeural", voiceEngine: "gemini" }) });
});

await test("natural voice: English and Urdu speech come back as audio (needs internet)", async () => {
  for (const [voice, text] of [["en-US-AvaNeural", "Hello there."], ["ur-PK-UzmaNeural", "السلام علیکم"]]) {
    const r = await fetch(`${base}/api/tts?voice=${voice}&text=${encodeURIComponent(text)}`);
    assert.equal(r.status, 200, `${voice} failed`);
    assert.equal(r.headers.get("content-type"), "audio/mpeg");
    assert.ok((await r.arrayBuffer()).byteLength > 2000);
  }
  assert.equal((await fetch(`${base}/api/tts?text=`)).status, 400);
});

await test("emotion: tone note is taken off the start and vocal tags only reach the expressive voice", async () => {
  const { speechFilter } = await import("../src/agent.js");
  for (const keep of [true, false]) {
    let out = "", mood = "";
    const f = speechFilter({ keepTags: keep, onMood: (m) => (mood = m), emit: (t) => (out += t) });
    for (const c of ["[warm an", "d cheerful] Sure", "! <la", "ugh> Done."]) f.push(c);
    f.flush();
    assert.equal(mood, "warm and cheerful");
    assert.equal(out, keep ? "Sure! <laugh> Done." : "Sure! Done.");
  }
});

await test("privacy: callers only get their own bookings", async () => {
  const { runTool } = await import("../src/tools.js");
  const day = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const appt = store.addAppointment({ name: "Ali Khan", start: `${day} 11:00`, phone: "+923001234567", reason: "cleaning" });
  const stranger = { call: { id: "x", from: "+15550009999" }, verified: new Set() };
  let r = await runTool("find_appointments", { name: "Ali Khan", phone_last4: "" }, stranger);
  assert.equal(r.result.found.length, 0, "name alone is not enough");
  r = await runTool("cancel_appointment", { appointment_id: appt.id }, stranger);
  assert.ok(r.error, "can't cancel without proving ownership");
  r = await runTool("find_appointments", { name: "ali khan", phone_last4: "4567" }, stranger);
  assert.equal(r.result.found[0].appointment_id, appt.id);
  r = await runTool("cancel_appointment", { appointment_id: appt.id }, stranger);
  assert.equal(r.result.cancelled, true);
  const owner = { call: { id: "y", from: "+92 300 1234567" }, verified: new Set() };
  store.addAppointment({ name: "Ali Khan", start: `${day} 12:00`, phone: "+923001234567", reason: "check-up" });
  r = await runTool("find_appointments", { name: "", phone_last4: "" }, owner);
  assert.equal(r.result.found.length, 1, "calling from the booked number is enough");
});

await test("security: headers, other websites blocked, keys encrypted on disk", async () => {
  const r = await fetch(base + "/");
  assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  const evil = await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ agentName: "Hacked" }) });
  assert.equal(evil.status, 403);
  assert.notEqual(store.config.agentName, "Hacked");
  const ws = new WebSocket(`ws://localhost:${srv.port}/webcall`, { headers: { Origin: "https://evil.example" } });
  const outcome = await new Promise((res) => (ws.on("open", () => res("open")), ws.on("error", () => res("blocked"))));
  assert.equal(outcome, "blocked");
  await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ geminiApiKey: "AIza-test-secret-123" }) });
  store.flush();
  const onDisk = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");
  assert.ok(!onDisk.includes("AIza-test-secret-123"), "key must not be stored in plain text");
  assert.match(onDisk, /"geminiApiKey": "enc:v1:/);
  const sneaky = await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dashboardPasswordHash: "" }) });
  assert.equal(sneaky.status, 200);
  assert.ok(!(await fetch(base + "/api/state").then(json)).config.dashboardPasswordHash);
});

await test("security: dashboard password, login, lockout", async () => {
  const set = await fetch(base + "/api/auth/password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ next: "correct horse" }) });
  assert.equal(set.status, 200);
  const cookie = set.headers.get("set-cookie").split(";")[0];
  assert.match(set.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(base + "/api/state")).status, 401, "locked without a session");
  assert.equal((await fetch(base + "/api/state", { headers: { Cookie: cookie } })).status, 200);
  const blocked = await new Promise((res) => {
    const w = new WebSocket(`ws://localhost:${srv.port}/webcall`);
    w.on("open", () => res("open"));
    w.on("error", () => res("blocked"));
  });
  assert.equal(blocked, "blocked", "test line needs a session too");
  const wrong = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "nope" }) });
  assert.equal(wrong.status, 401);
  const good = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "correct horse" }) });
  assert.equal(good.status, 200);
  for (let i = 0; i < 4; i++) await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "guess" + i }) });
  const locked = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "correct horse" }) });
  assert.equal(locked.status, 429, "too many tries get slowed down");
  assert.ok(!fs.readFileSync(path.join(dataDir, "config.json"), "utf8").includes("correct horse"));
  // Remove the password again (needs the current one).
  const off = await fetch(base + "/api/auth/password", { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ current: "correct horse", next: "" }) });
  assert.equal(off.status, 200);
  assert.equal((await fetch(base + "/api/state")).status, 200);
});

await test("greeting is in Urdu when she speaks Urdu, English when English", async () => {
  const say = async () => {
    const c = client(`ws://localhost:${srv.port}/webcall`);
    await c.open();
    c.send({ type: "start" });
    const m = await c.waitFor((x) => x.type === "say");
    c.send({ type: "hangup" });
    c.ws.close();
    return m.text;
  };
  await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ convLanguage: "ur" }) });
  const ur = await say();
  assert.match(ur, /^السلام علیکم/);
  assert.ok(!/[A-Za-z]/.test(ur.replace(/[\u0600-\u06FF\s،۔؟!]/g, "")), "Urdu greeting has no English letters: " + ur);
  await fetch(base + "/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ convLanguage: "en" }) });
  const en = await say();
  assert.match(en, /^Assalam o Alaikum! Thanks for calling Roshan Smile Clinic, this is Sofia/);
});

await srv.close();
fs.rmSync(dataDir, { recursive: true, force: true });
const failed = results.filter(([ok]) => !ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
