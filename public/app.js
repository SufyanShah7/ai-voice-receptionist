// Switchboard dashboard. Plain JS, no build step.
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const main = $("#main");

const api = async (path, opts = {}) => {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.login && !path.startsWith("/api/auth/")) {
    showLogin();
    throw new Error("Log in first.");
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
};

let toastTimer;
function toast(msg, isErr = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast show${isErr ? " err" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), 3200);
}

const OUTCOME = {
  appointment_booked: ["Booked", "good"],
  appointment_changed: ["Changed booking", "good"],
  question_answered: ["Answered", "good"],
  message_taken: ["Message taken", "lamp"],
  transferred: ["Transferred", "lamp"],
  callback_requested: ["Wants a callback", "lamp"],
  not_interested: ["Not interested", ""],
  voicemail: ["Voicemail", ""],
  no_conversation: ["No conversation", ""],
  other: ["Other", ""],
};
const STATUS_TEXT = {
  queued: "Dialling", initiated: "Dialling", ringing: "Ringing", "in-progress": "On the line", completed: "Ended",
  busy: "Busy", "no-answer": "No answer", failed: "Failed", canceled: "Cancelled", voicemail: "Voicemail", transferred: "Transferred",
};

function fmtWhen(iso) {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric" });
}
function fmtDur(s) {
  if (s == null) return "";
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}
function callWho(c) {
  if (c.contactName) return c.contactName;
  if (c.channel === "web") return "Browser test call";
  return c.direction === "outbound" ? c.to : c.from || "Unknown caller";
}

// ------------------------------------------------------------------ state + live feed
let state = null;
async function refreshState() {
  state = await api("/api/state");
  const { stats, ready, config } = state;
  $("#brandSub").textContent = `${config.agentName} at ${config.businessName}`;
  $("#setupWarn").hidden = ready.brain; // the phone line is optional
  const badge = $("#msgBadge");
  badge.hidden = !stats.openMessages;
  badge.textContent = stats.openMessages;
  renderLamps(stats.liveCalls);
  $("#railFoot").innerHTML = `<strong class="num">${stats.callsToday}</strong> calls today, <strong class="num">${stats.booked}</strong> upcoming bookings`;
  return state;
}
function renderLamps(live) {
  $("#lamps").innerHTML = Array.from({ length: 6 }, (_, i) => `<span class="lamp${i < live ? " on" : ""}"></span>`).join("");
  $("#linesNote").textContent = live ? `${live} call${live > 1 ? "s" : ""} on the line` : "No one on the line";
}

const listeners = new Set();
function connectFeed() {
  const es = new EventSource("/api/events");
  for (const type of ["call:started", "call:transcript", "call:ended", "call:summary", "campaign:updated"]) {
    es.addEventListener(type, (e) => {
      const data = JSON.parse(e.data);
      for (const fn of listeners) fn(type, data);
      if (type !== "call:transcript" || data.entry?.role === "event") refreshState().catch(() => {});
    });
  }
  es.onerror = () => {
    es.close();
    setTimeout(connectFeed, 3000);
  };
}

// ------------------------------------------------------------------ router
const routes = { calls: viewCalls, test: viewTest, campaigns: viewCampaigns, bookings: viewBookings, agent: viewAgent, setup: viewSetup };
let cleanup = null;
async function route() {
  const [name, arg] = location.hash.replace(/^#\/?/, "").split("/");
  const key = routes[name] ? name : "calls";
  document.querySelectorAll(".nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === key));
  if (cleanup) cleanup();
  cleanup = null;
  listeners.clear();
  main.innerHTML = "";
  cleanup = (await routes[key](arg)) || null;
  main.focus({ preventScroll: true });
}
window.addEventListener("hashchange", route);

// ------------------------------------------------------------------ Calls
async function viewCalls(selectedId) {
  const s = state;
  main.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Live board</h1>
        <p>Who ${esc(s.config.agentName)} is talking to right now, and how every call ended.</p>
      </div>
      <div class="actions">
        <a class="btn ghost" href="#/test">Talk to ${esc(s.config.agentName)}</a>
        <button id="dialBtn">Call someone</button>
      </div>
    </div>
    <section class="board" id="board" aria-label="Live routing board"></section>
    <div class="stats" id="stats"></div>
    <div class="calls">
      <ul class="call-list" id="callList" aria-label="Call history"></ul>
      <section class="detail" id="detail" aria-live="polite"></section>
    </div>
    <dialog id="dialDlg">
      <form method="dialog" id="dialForm">
        <h2>Call someone</h2>
        <p class="muted">${esc(s.config.agentName)} places the call from your Twilio number and handles the conversation.</p>
        <label>Phone number<span class="hint">With country code, like +923001234567</span><input type="tel" name="to" required autocomplete="off"></label>
        <label>Their name <span class="hint">Optional. Used in the opening line.</span><input type="text" name="contactName"></label>
        <label>What should the call achieve?<textarea name="goal" placeholder="Confirm tomorrow's 3pm appointment, and offer to move it if it no longer works."></textarea></label>
        <div class="actions"><button type="submit" value="call">Place call</button><button type="button" class="ghost" id="dialCancel">Cancel</button></div>
      </form>
    </dialog>`;

  let calls = await api("/api/calls");
  let current = selectedId || calls[0]?.id || null;

  const list = $("#callList");
  const drawList = () => {
    if (!calls.length) {
      list.innerHTML = `<li class="empty"><h2>No calls yet</h2><p>Open the test line and talk to ${esc(s.config.agentName)} from your browser, or connect a phone number in Setup.</p></li>`;
      return;
    }
    list.innerHTML = calls
      .map((c) => {
        const live = !c.endedAt;
        const out = c.summary?.outcome;
        const dot = live ? "live" : ["failed", "busy", "no-answer"].includes(c.status) ? "bad" : out && OUTCOME[out]?.[1] === "good" ? "good" : "";
        return `<li><button class="call-item" data-id="${c.id}" aria-current="${c.id === current}">
          <span class="state-dot ${dot}"></span>
          <span><span class="who">${esc(callWho(c))}</span><span class="line">${esc(live ? STATUS_TEXT[c.status] || "On the line" : c.summary?.summary || c.lastLine || STATUS_TEXT[c.status] || "")}</span></span>
          <span class="when">${fmtWhen(c.startedAt)}<br>${c.direction === "outbound" ? "Outgoing" : "Incoming"}</span>
        </button></li>`;
      })
      .join("");
  };
  list.addEventListener("click", (e) => {
    const b = e.target.closest(".call-item");
    if (!b) return;
    current = b.dataset.id;
    history.replaceState(null, "", `#/calls/${current}`);
    drawList();
    drawDetail();
  });

  const detail = $("#detail");
  async function drawDetail() {
    if (!current) {
      detail.innerHTML = `<div class="empty"><h2>Pick a call</h2><p>The conversation and outcome show up here.</p></div>`;
      return;
    }
    const c = await api(`/api/calls/${current}`).catch(() => null);
    if (!c) return;
    const out = c.summary && OUTCOME[c.summary.outcome];
    detail.innerHTML = `
      <div class="detail-head">
        <div>
          <h2>${esc(callWho(c))}</h2>
          <div class="detail-meta">${c.direction === "outbound" ? "Outgoing" : "Incoming"} ${c.channel === "web" ? "browser call" : "call"}
            ${c.channel === "phone" ? ` · ${esc(c.direction === "outbound" ? c.to : c.from)}` : ""} · ${new Date(c.startedAt).toLocaleString()}
            ${c.durationSec != null ? ` · ${fmtDur(c.durationSec)}` : ""}</div>
        </div>
        <div>${!c.endedAt ? `<span class="chip lamp">${esc(STATUS_TEXT[c.status] || "Live")}</span>` : out ? `<span class="chip ${out[1]}">${out[0]}</span>` : `<span class="chip">${esc(STATUS_TEXT[c.status] || c.status)}</span>`}</div>
      </div>
      ${c.goal ? `<p class="muted"><strong>Goal:</strong> ${esc(c.goal)}</p>` : ""}
      ${
        c.summary
          ? `<div class="summary"><p>${esc(c.summary.summary)}</p>${c.summary.follow_up ? `<p><strong>Next step:</strong> ${esc(c.summary.follow_up)}</p>` : ""}</div>`
          : c.endedAt
            ? `<div class="summary"><p class="muted">Writing the summary…</p></div>`
            : ""
      }
      ${c.error ? `<div class="summary" style="border-left-color:var(--cord)"><p>${esc(c.error)}</p></div>` : ""}
      <div class="transcript" id="tx">${c.transcript.map(turnHtml).join("") || `<p class="muted">Nothing said yet.</p>`}</div>`;
  }

  listeners.add(async (type, data) => {
    if (type === "call:transcript" && data.callId === current) {
      const tx = $("#tx");
      if (tx) {
        if (tx.querySelector("p.muted")) tx.innerHTML = "";
        tx.insertAdjacentHTML("beforeend", turnHtml(data.entry));
      }
      return;
    }
    if (type.startsWith("call:")) {
      calls = await api("/api/calls");
      drawBoard(calls);
      refreshState().then(drawStats).catch(() => {});
      if (type === "call:started" && !current) current = data.call.id;
      drawList();
      if (data.call?.id === current) drawDetail();
    }
  });

  drawList();
  drawDetail();
  drawBoard(calls);
  drawStats();
  // keep the call timers on the board ticking
  const boardTimer = setInterval(() => calls.some((c) => !c.endedAt) && drawBoard(calls), 1000);

  const dlg = $("#dialDlg");
  $("#dialBtn").onclick = () => {
    if (!state.ready.phone) {
      toast("Connect a Twilio number in Setup first. You can test on the browser line meanwhile.", true);
      return;
    }
    dlg.showModal();
  };
  $("#dialCancel").onclick = () => dlg.close();
  $("#dialForm").onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const r = await api("/api/calls/outbound", { method: "POST", body: f });
      dlg.close();
      toast(`Calling ${f.contactName || f.to}…`);
      current = r.callId;
    } catch (err) {
      toast(err.message, true);
    }
  };
  return () => clearInterval(boardTimer);
}

// ------------------------------------------------------------------ live routing board
// Callers on the left are patched through to the agent in the middle; cords on the right
// lead to how today's calls ended. Sparks travel along a cord while a conversation is live.
function boardHtml(calls, agentName) {
  const today = new Date().toDateString();
  const todays = calls.filter((c) => new Date(c.startedAt).toDateString() === today);
  const live = calls.filter((c) => !c.endedAt).slice(0, 3);
  const count = (outs) => todays.filter((c) => outs.includes(c.summary?.outcome)).length;
  const results = [
    { label: "Booked", n: count(["appointment_booked", "appointment_changed"]), color: "#F3C46B", fill: "#2A2410", text: "#FFE2A8" },
    { label: "Message", n: count(["message_taken", "callback_requested"]), color: "#5FD3B8", fill: "#0F2B2A", text: "#CFFFF2" },
    { label: "Answered", n: count(["question_answered", "other", "not_interested"]), color: "#7FB5AE", fill: "#0D2226", text: "#E6F0EE" },
    { label: "To you", n: count(["transferred"]), color: "#FF7A59", fill: "#2A1A17", text: "#FFD2C4" },
  ];
  const lanes = [90, 220, 350];
  const ys = [70, 160, 250, 340];
  const short = (t, n) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
  const initials = (c) => {
    const name = callWho(c);
    if (/^\+?\d/.test(name)) return "+" + name.replace(/\D/g, "").slice(-2);
    return name.split(/\s+/).map((w) => w[0] || "").join("").slice(0, 2).toUpperCase();
  };
  let svg = "";
  lanes.forEach((y, i) => {
    const c = live[i];
    const d = `M190 ${y} C 380 ${y}, 380 220, 540 220`;
    if (c) {
      const secs = Math.max(0, Math.round((Date.now() - Date.parse(c.answeredAt || c.startedAt)) / 1000));
      const t = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
      svg += `<path d="${d}" fill="none" stroke="#FF7A59" stroke-width="3" opacity=".85"/>
        <path d="${d}" fill="none" stroke="#FFD2C4" stroke-width="5" stroke-linecap="round" pathLength="100" stroke-dasharray="4 96" class="cord-pulse" style="animation-delay:${i * 0.4}s"/>
        <circle cx="150" cy="${y}" r="30" fill="none" stroke="#FF7A59" stroke-width="2" class="jack-ring"/>
        <circle cx="150" cy="${y}" r="30" fill="#2A1A17" stroke="#FF7A59" stroke-width="2.5"/>
        <text x="150" y="${y + 6}" text-anchor="middle" font-weight="700" font-size="15" fill="#FFD2C4">${esc(initials(c))}</text>
        <text x="40" y="${y + 52}" font-size="14" font-weight="600" fill="#E6F0EE">${esc(short(callWho(c), 22))}</text>
        <text x="40" y="${y + 70}" font-size="12" fill="#A9C2BE">${esc(short(STATUS_TEXT[c.status] || "On the line", 18))}, ${t}</text>`;
    } else {
      svg += `<path d="${d}" fill="none" stroke="#2C4A50" stroke-width="2" stroke-dasharray="6 8"/>
        <circle cx="150" cy="${y}" r="30" fill="#0D2226" stroke="#2C4A50" stroke-width="2" stroke-dasharray="5 5"/>
        <text x="40" y="${y + 52}" font-size="13" fill="#7E9A97">Line ${i + 1} free</text>`;
    }
  });
  results.forEach((r, i) => {
    const y = ys[i];
    const d = `M660 220 C 820 220, 840 ${y + 24}, 1010 ${y + 24}`;
    const on = r.n > 0;
    svg += `<path d="${d}" fill="none" stroke="${on ? r.color : "#2C4A50"}" stroke-width="${on ? 3 : 2}" opacity="${on ? 0.85 : 1}"/>`;
    if (on && live.length) svg += `<path d="${d}" fill="none" stroke="#FFFFFF" stroke-opacity=".75" stroke-width="5" stroke-linecap="round" pathLength="100" stroke-dasharray="4 96" class="cord-slow" style="animation-delay:${i * 0.6}s"/>`;
    svg += `<rect x="1010" y="${y}" width="160" height="48" rx="14" fill="${on ? r.fill : "#0D2226"}" stroke="${on ? r.color : "#2C4A50"}" stroke-width="1.5"/>
      <text x="1030" y="${y + 29}" font-size="14" font-weight="600" fill="${on ? r.text : "#A9C2BE"}">${r.label}</text>
      <text x="1152" y="${y + 30}" font-size="16" font-weight="700" text-anchor="end" fill="${on ? r.text : "#7E9A97"}">${r.n}</text>`;
  });
  const bars = [[574, 205, 30], [586, 196, 48], [598, 200, 40], [610, 192, 56], [622, 206, 28]]
    .map(([x, y, h], i) => `<rect x="${x}" y="${y}" width="6" height="${h}" rx="3" fill="#3B2507" class="orb-bar" style="animation-delay:${i * 0.12}s"/>`)
    .join("");
  const sub = live.length ? `Talking with ${live.length}` : "Ready for the next call";
  const label = live.length
    ? `${live.length} caller${live.length > 1 ? "s" : ""} connected to ${agentName}. Today: ${results.map((r) => `${r.n} ${r.label.toLowerCase()}`).join(", ")}.`
    : `All lines free. Today: ${results.map((r) => `${r.n} ${r.label.toLowerCase()}`).join(", ")}.`;
  return `
    <div class="board-head">
      <h1>${live.length ? `${esc(agentName)} is on ${live.length} call${live.length > 1 ? "s" : ""}` : "All lines free"}</h1>
      <span class="muted">${todays.length} call${todays.length === 1 ? "" : "s"} today</span>
    </div>
    <svg viewBox="0 0 1200 440" role="img" aria-label="${esc(label)}" font-family="Sora, sans-serif">
      <defs>
        <radialGradient id="pbOrb" cx="40%" cy="35%" r="70%"><stop offset="0%" stop-color="#FFE7B8"/><stop offset="45%" stop-color="#F3C46B"/><stop offset="100%" stop-color="#B4761E"/></radialGradient>
        <filter id="pbSoft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="6"/></filter>
      </defs>
      ${svg}
      <circle cx="600" cy="220" r="95" fill="#F3C46B" opacity=".18" filter="url(#pbSoft)" class="${live.length ? "board-glow" : ""}"/>
      <circle cx="600" cy="220" r="62" fill="url(#pbOrb)" class="${live.length ? "board-orb" : ""}" opacity="${live.length ? 1 : 0.75}"/>
      ${bars}
      <text x="600" y="316" text-anchor="middle" font-size="18" font-weight="700" fill="#FFF1CF">${esc(agentName)}</text>
      <text x="600" y="336" text-anchor="middle" font-size="12" fill="#A9C2BE">${sub}</text>
    </svg>`;
}
function drawStats() {
  const el = $("#stats");
  if (!el) return;
  const st = state.stats;
  el.innerHTML = `
    <div class="stat"><b class="num">${st.callsToday}</b><span>calls today</span></div>
    <div class="stat"><b class="num">${st.liveCalls}</b><span>on the line now</span></div>
    <div class="stat"><b class="num">${st.booked}</b><span>upcoming bookings</span></div>
    <div class="stat"><b class="num">${st.openMessages}</b><span>messages to handle</span></div>`;
}
function drawBoard(calls) {
  const el = $("#board");
  if (!el) return;
  el.innerHTML = boardHtml(calls, state.config.agentName);
  el.classList.toggle("idle", !calls.some((c) => !c.endedAt));
}

function turnHtml(t) {
  if (t.role === "agent") return `<div dir="auto" class="turn agent${t.interrupted ? " cut" : ""}">${esc(t.text)}</div>`;
  if (t.role === "caller") return `<div dir="auto" class="turn caller">${esc(t.text)}</div>`;
  if (t.role === "event") return `<div class="event">${esc(t.text)}</div>`;
  if (t.role === "tool") {
    const name = t.text.split("(")[0].replace(/_/g, " ");
    return `<details class="tool"><summary>Used ${esc(name)}</summary><pre>${esc(t.text)}\n→ ${esc(JSON.stringify(t.result, null, 1))}</pre></details>`;
  }
  return "";
}

// ------------------------------------------------------------------ Test line
async function viewTest() {
  const cfg = state.config;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const speech = await api("/api/voices").catch(() => ({ voices: [], languages: {}, current: "", listen: "en-US" }));
  const listenLang = speech.listen;
  let listenWith = SR ? speech.listenWith || "browser" : "gemini";
  const engine = speech.engine || "gemini";
  const voiceId = engine === "gemini" ? speech.geminiVoice : speech.current;
  const voiceInfo = (engine === "gemini" ? speech.geminiVoices : speech.voices).find((v) => v.id === voiceId);
  const langLabel = speech.languages[cfg.convLanguage]?.label || "English";
  main.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Test line</h1>
        <p>Talk to ${esc(cfg.agentName)} exactly as a caller would. Same brain, tools and bookings as the real phone line.</p>
      </div>
    </div>
    <section class="handset">
      <div>
        <div class="orb-wrap" aria-hidden="true"><div class="orb" id="orb"><span class="orb-ring"></span><span class="orb-ring"></span><span class="orb-core"></span></div></div>
        <div class="muted">You're calling</div>
        <div class="who-big">${esc(cfg.agentName)}</div>
        <div class="muted">${esc(cfg.businessName)}</div>
        <div class="muted" style="margin-top:4px">Speaks ${esc(langLabel)}${voiceInfo ? ` in ${esc(voiceInfo.label.split(" (")[0])}'s voice` : ""} · <a href="#/agent">change</a></div>
        ${engine === "gemini" && speech.expressive && !speech.expressive.available
          ? `<p class="voice-note">The emotional voice has used its free daily limit (Google allows 10 a day). Sofia uses the standard voice until about ${new Date(speech.expressive.resetsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.</p>`
          : ""}
        <div class="status-line"><span class="big-lamp" id="bigLamp"></span><span id="statusText">Not connected</span></div>
        <div class="meter" id="meter" aria-hidden="true">${"<i></i>".repeat(28)}</div>

        <div id="preCall">
          <div class="seg" role="group" aria-label="Call type">
            <button type="button" aria-pressed="true" data-dir="inbound">Caller rings in</button>
            <button type="button" aria-pressed="false" data-dir="outbound">${esc(cfg.agentName)} calls out</button>
          </div>
          <div id="outFields" hidden>
            <label>Who ${esc(cfg.agentName)} is calling<input type="text" id="tName" placeholder="Ayesha"></label>
            <label>Goal of the call<textarea id="tGoal" placeholder="Remind them their check-up is due and offer to book one this week."></textarea></label>
          </div>
          <label class="check"><input type="checkbox" id="useMic" ${navigator.mediaDevices ? "checked" : "disabled"}>
            <span>Talk with my microphone<span class="hint">Just talk naturally, in English or Urdu. You can interrupt her any time.</span></span></label>
          <button class="call-btn start" id="callBtn">Start call</button>
        </div>
        <div id="inCall" hidden>
          <button class="call-btn danger" id="hangBtn">Hang up</button>
        </div>
        ${!state.ready.brain ? `<p style="margin-top:16px;color:var(--lamp)">Add a free Gemini key in <a href="#/setup" style="color:var(--lamp)">Setup</a> first so ${esc(cfg.agentName)} can think.</p>` : ""}
      </div>
      <div>
        <div class="live-transcript" id="live" aria-live="polite">
          <p class="muted" id="liveHint">The conversation appears here as you talk.</p>
        </div>
        <form class="typebar" id="typeForm">
          <label for="typeIn" class="skip">Type a message</label>
          <input type="text" id="typeIn" dir="auto" placeholder="Or type what you'd say…" autocomplete="off" disabled>
          <button type="submit" id="typeSend" disabled>Say</button>
        </form>
      </div>
    </section>`;

  let direction = "inbound";
  main.querySelectorAll(".seg button").forEach((b) =>
    b.addEventListener("click", () => {
      direction = b.dataset.dir;
      main.querySelectorAll(".seg button").forEach((x) => x.setAttribute("aria-pressed", x === b));
      $("#outFields").hidden = direction !== "outbound";
    }),
  );

  const lamp = $("#bigLamp");
  const statusText = $("#statusText");
  const live = $("#live");
  const bars = [...$("#meter").children];
  const setMode = (mode, text) => {
    lamp.className = `big-lamp ${mode}`;
    $("#orb").className = `orb ${mode}`;
    statusText.textContent = text;
    $("#meter").classList.toggle("caller", mode === "listening");
  };
  const addTurn = (role, text, cls = "") => {
    $("#liveHint")?.remove();
    const el = document.createElement("div");
    el.className = role === "event" ? "event" : `turn ${role} ${cls}`;
    el.dir = "auto";
    el.textContent = text;
    live.appendChild(el);
    live.scrollTop = live.scrollHeight;
    return el;
  };

  // ---- session state
  let ws = null, rec = null, audioCtx = null, micStream = null, raf = 0;
  let active = false, ending = false, turnId = 0;
  let agentEl = null;           // bubble being filled for the current agent reply
  let pendingText = "";         // streamed text not yet handed to the speech engine
  let agentFull = "";           // full text of the current agent reply
  let heard = "";               // what has actually started playing
  const useNeural = engine !== "browser";
  let mood = "";          // tone the agent chose for the current reply
  let chunksThisTurn = 0; // expressive voice: first sentence alone (fast start), then the rest together
  const VOCAL = /<\s*(?:laugh|sigh|short pause|long pause|gasp|breath)\s*>\s?/gi;
  const forDisplay = (t) => t.replace(VOCAL, "");
  let interimEl = null;
  let voice = null;

  // ---- agent voice: free neural voices streamed from the server, browser voice as a fallback
  let browserVoice = null;
  function pickBrowserVoice() {
    const lang = listenLang.toLowerCase();
    const vs = speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith(lang.slice(0, 2)));
    const score = (v) => (/natural|neural|online/i.test(v.name) ? 4 : 0) + (v.lang.toLowerCase() === lang ? 1 : 0);
    browserVoice = vs.sort((a, b) => score(b) - score(a))[0] || null;
  }
  speechSynthesis.onvoiceschanged = pickBrowserVoice;
  pickBrowserVoice();

  let queue = [];      // sentences waiting to be played, each already downloading
  let playing = null;  // the sentence being played now
  const isSpeaking = () => !!playing || queue.length > 0 || speechSynthesis.speaking;

  let speechEndedAt = 0;
  let lastAgentText = ""; // her previous reply, to recognise her own voice coming back through the mic
  function onSpeechIdle() {
    if (isSpeaking()) return;
    speechEndedAt = Date.now();
    if (ending) finish();
    else if (active) setMode("listening", "Listening");
  }
  function browserSay(text, done) {
    const u = new SpeechSynthesisUtterance(text);
    if (browserVoice) u.voice = browserVoice;
    u.lang = listenLang;
    u.text = forDisplay(text);
    let finished = false;
    const end = () => {
      if (finished) return;
      finished = true;
      clearTimeout(guard);
      done();
    };
    const guard = setTimeout(end, 2500 + forDisplay(text).length * 90);
    u.onend = u.onerror = end;
    speechSynthesis.speak(u);
  }
  function playNext() {
    playing = queue.shift() || null;
    if (!playing) return onSpeechIdle();
    const item = playing;
    const clear = () => clearTimeout(item.timer);
    const next = () => {
      if (playing !== item) return;
      clear();
      playNext();
    };
    const started = () => {
      if (playing !== item || item.started) return;
      item.started = true;
      heard += (heard ? " " : "") + forDisplay(item.text);
      setMode("speaking", `${cfg.agentName} is talking`);
      // Watchdog: if playback stalls part-way, move on instead of going silent.
      clear();
      const words = forDisplay(item.text).split(/s+/).length;
      item.timer = setTimeout(next, (Math.max(4, words * 0.6) + 5) * 1000);
    };
    const fallback = () => {
      // Voice didn't arrive in time or failed: say it with the browser's own voice, never stay silent.
      if (playing !== item || item.fellBack) return;
      item.fellBack = true;
      clear();
      if (item.audio) {
        item.audio.onplaying = item.audio.onended = item.audio.onerror = null;
        item.audio.pause();
        item.audio.removeAttribute("src");
      }
      item.audio = null;
      started();
      browserSay(item.text, next);
    };
    if (item.audio) {
      item.audio.onplaying = started;
      item.audio.onended = next;
      item.audio.onerror = fallback;
      // Watchdog: only if her voice never arrives at all (a dead connection) does another voice step in.
      item.timer = setTimeout(() => !item.started && fallback(), 25000);
      item.audio.play().catch(fallback);
    } else {
      started();
      browserSay(item.text, next);
    }
  }
  function speak(text) {
    text = text.trim();
    if (!text) return;
    let audio = null;
    if (useNeural) {
      const q = new URLSearchParams({ engine, voice: voiceId, text, mood });
      audio = new Audio(`/api/tts?${q}`);
      audio.preload = "auto"; // starts downloading now, while earlier sentences play
    }
    queue.push({ text, audio });
    if (!playing) playNext();
  }
  // Speak complete sentences as soon as they arrive, so the voice starts before the reply is finished.
  function flushSentences(force = false) {
    const re = /^([\s\S]*?[.!?…۔؟])(\s+|$)/;
    let m;
    // Expressive voice: speak the first sentence right away, then send the rest in one piece
    // (fewer requests against the free limit, and the emotion carries across sentences).
    const grouping = engine === "gemini" && chunksThisTurn > 0;
    if (grouping && !force && pendingText.length < 260) return;
    if (grouping) {
      if (pendingText.trim()) speak(pendingText);
      pendingText = "";
      chunksThisTurn++;
      return;
    }
    while ((m = pendingText.match(re)) && (m[2] || force)) {
      speak(m[1]);
      pendingText = pendingText.slice(m[0].length);
      chunksThisTurn++;
      if (engine === "gemini") return flushSentences(force);
    }
    if (force && pendingText.trim()) {
      speak(pendingText);
      pendingText = "";
    }
  }
  function stopSpeaking() {
    for (const it of [playing, ...queue]) {
      if (it) clearTimeout(it.timer);
      if (it?.audio) {
        it.audio.onended = it.audio.onerror = it.audio.onplaying = null;
        it.audio.pause();
        it.audio.removeAttribute("src");
        it.audio.load();
      }
    }
    queue = [];
    playing = null;
    speechSynthesis.cancel();
    pendingText = "";
  }

  function bargeIn() {
    if (!active || (!isSpeaking() && !agentEl)) return;
    const spoken = heard;
    stopSpeaking();
    ws?.send(JSON.stringify({ type: "interrupt", heard: spoken }));
    if (agentEl) agentEl.classList.add("cut");
    if (agentEl && spoken) agentEl.textContent = spoken;
    agentEl = null;
    setMode("listening", "Listening");
  }

  function userSaid(text) {
    text = text.trim();
    if (!text || !active) return;
    if (isSpeaking() || agentEl) bargeIn();
    addTurn("caller", text);
    turnId++;
    agentEl = null;
    agentFull = "";
    heard = "";
    mood = "";
    chunksThisTurn = 0;
    ws.send(JSON.stringify({ type: "prompt", text, turnId }));
    setMode("thinking", `${cfg.agentName} is thinking`);
  }

  // Ignore the microphone picking up the agent's own voice from the speakers.
  // Her own voice coming back through the speakers: the mic picks it up and it gets written
  // down a moment later (often slightly misspelled, e.g. "Sophia" for "Sofia"). Anything heard
  // while she talks, or within a few seconds after, that mostly repeats her words is ignored.
  const herRecently = () => isSpeaking() || Date.now() - speechEndedAt < 5000;
  const norm = (w) => w.toLowerCase().replace(/ph/g, "f").replace(/[^\p{L}\p{N}]/gu, "");
  function close(a, b) {
    if (a === b) return true;
    if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
    if (Math.abs(a.length - b.length) > 1 || a.length < 4) return false;
    let i = 0, j = 0, edits = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (a.length > b.length) i++;
      else if (b.length > a.length) j++;
      else { i++; j++; }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
  }
  function isEcho(text, { recent = herRecently() } = {}) {
    if (!recent) return false;
    const words = (text.match(/[\p{L}\p{M}\p{N}']+/gu) || []).map(norm).filter(Boolean);
    if (!words.length) return true;
    const hers = ((agentFull + " " + heard + " " + lastAgentText).match(/[\p{L}\p{M}\p{N}']+/gu) || []).map(norm).filter(Boolean);
    // One word on its own ("yes", "ok") is a real answer unless she is still talking.
    if (words.length === 1) return isSpeaking() && hers.some((h) => close(words[0], h));
    // Echo = it repeats her words in the same order. A real reply may share a word or two
    // with her question, but rarely whole runs of them.
    let pairs = 0, matched = 0;
    for (let i = 0; i < words.length - 1; i++) {
      pairs++;
      for (let j = 0; j < hers.length - 1; j++) {
        if (close(words[i], hers[j]) && close(words[i + 1], hers[j + 1])) {
          matched++;
          break;
        }
      }
    }
    return matched / pairs >= 0.6;
  }


  function startRecognition() {
    if (!SR || !$("#useMic").checked || listenWith !== "browser") return;
    rec = new SR();
    rec.lang = listenLang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const text = r[0].transcript;
        if (r.isFinal) {
          interimEl?.remove();
          interimEl = null;
          if (!isEcho(text)) userSaid(text);
        } else interim += text;
      }
      if (interim.trim() && !isEcho(interim)) {
        // Barge-in once the caller clearly says something that isn't her own words.
        if (isSpeaking() && interim.trim().split(/\s+/).length >= 3) bargeIn();
        if (!interimEl) interimEl = addTurn("caller", "", "interim");
        interimEl.textContent = "Listening…";
        live.scrollTop = live.scrollHeight;
      }
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed") {
        toast("Microphone blocked. Allow it in the browser's address bar, or type instead.", true);
        rec = null;
      } else if (["language-not-supported", "network", "service-not-allowed", "audio-capture"].includes(e.error)) {
        // The browser can't listen in this language: let Gemini listen instead.
        const r0 = rec;
        rec = null;
        try { r0.abort(); } catch {}
        listenWith = "gemini";
        addTurn("event", "Switched to Gemini listening, which understands Urdu better.");
        startVad();
      }
    };
    rec.onend = () => {
      if (active && rec) try { rec.start(); } catch {}
    };
    try { rec.start(); } catch {}
  }

  // ---- Gemini listening (Urdu and the mix)
  // A small speech-detection model (Silero VAD) runs in the browser. It tells speech apart from
  // noise, music or a fan, and hands over each finished sentence. Gemini writes it down.
  // Her own voice coming back through the speakers is recognised by its words and ignored.
  let vad = null;
  let segmentStartedWhileSpeaking = false;
  let segmentBubble = null;
  const loadScript = (src) =>
    new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const el = document.createElement("script");
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new Error("Couldn't load " + src));
      document.head.appendChild(el);
    });
  async function startVad() {
    if (listenWith !== "gemini" || !micStream || vad) return;
    try {
      await loadScript("/vendor/ort/ort.wasm.min.js");
      await loadScript("/vendor/vad/bundle.min.js");
      vad = await window.vad.MicVAD.new({
        model: "v5",
        baseAssetPath: "/vendor/vad/",
        onnxWASMBasePath: "/vendor/ort/",
        audioContext: audioCtx,
        getStream: async () => micStream,
        pauseStream: async () => {},
        resumeStream: async () => micStream,
        positiveSpeechThreshold: 0.55,
        negativeSpeechThreshold: 0.4,
        redemptionMs: 950, // you can pause briefly mid-sentence; she answers about a second after you finish
        preSpeechPadMs: 300,
        minSpeechMs: 300,
        onSpeechStart: () => {
          if (!active) return;
          segmentStartedWhileSpeaking = isSpeaking();
          if (!segmentStartedWhileSpeaking) {
            segmentBubble = addTurn("caller", "Listening…", "interim");
            setMode("listening", "Hearing you");
          }
        },
        onVADMisfire: () => {
          segmentBubble?.remove();
          segmentBubble = null;
          if (active && !isSpeaking()) setMode("listening", "Listening");
        },
        onSpeechEnd: (audio) => {
          if (!active) return;
          const bubble = segmentBubble;
          segmentBubble = null;
          const seconds = audio.length / 16000;
          // While she's talking, a short sound is almost always her own voice: don't spend a request on it.
          if (segmentStartedWhileSpeaking && seconds < 1) return bubble?.remove();
          sendClip(audio, bubble, segmentStartedWhileSpeaking);
        },
      });
      vad.start();
    } catch (err) {
      console.error("[listening]", err);
      toast("Listening couldn't start. You can still type to her.", true);
    }
  }
  async function sendClip(audio, bubble, duringHerSpeech) {
    if (!bubble && !duringHerSpeech) bubble = addTurn("caller", "Understanding…", "interim");
    if (bubble) bubble.textContent = "Understanding…";
    if (!isSpeaking()) setMode("thinking", "Understanding you…");
    const herTurnAtStart = turnId;
    try {
      const res = await fetch(`/api/transcribe?lang=${encodeURIComponent(cfg.convLanguage || "")}`, {
        method: "POST",
        headers: { "Content-Type": "audio/wav", "X-Context": encodeURIComponent(forDisplay(lastAgentText || agentFull).slice(-300)) },
        body: encodeWav16k(audio),
      });
      const data = await res.json().catch(() => ({}));
      bubble?.remove();
      if (!active) return;
      if (!res.ok) {
        if (!isSpeaking()) setMode("listening", "Listening");
        return toast(data.error || "Couldn't understand that. Try again.", true);
      }
      const text = (data.text || "").trim();
      if (!text || isEcho(text, { recent: duringHerSpeech || herRecently() }) || herTurnAtStart !== turnId) {
        if (!isSpeaking()) setMode("listening", "Listening");
        return;
      }
      userSaid(text);
    } catch {
      bubble?.remove();
      if (active && !isSpeaking()) setMode("listening", "Listening");
      toast("Couldn't reach the server to listen.", true);
    }
  }
  // The detector already gives 16 kHz mono audio; wrap it as a 16-bit WAV.
  function encodeWav16k(samples) {
    const buf = new ArrayBuffer(44 + samples.length * 2);
    const v = new DataView(buf);
    const str = (off, t) => [...t].forEach((ch, i) => v.setUint8(off + i, ch.charCodeAt(0)));
    str(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE"); str(12, "fmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, "data"); v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
      const x = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  async function startMeter() {
    if (!navigator.mediaDevices?.getUserMedia || !$("#useMic").checked) return;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      audioCtx = new AudioContext();
      const an = audioCtx.createAnalyser();
      an.fftSize = 64;
      const source = audioCtx.createMediaStreamSource(micStream);
      source.connect(an);
      startVad();
      const data = new Uint8Array(an.frequencyBinCount);
      const tick = () => {
        an.getByteFrequencyData(data);
        const speaking = isSpeaking();
        bars.forEach((b, i) => {
          let v = data[Math.min(data.length - 1, i + 1)] / 255;
          if (speaking) v = Math.max(v * 0.3, 0.18 + 0.55 * Math.abs(Math.sin(Date.now() / 120 + i * 0.7)) * Math.random());
          b.style.height = `${Math.max(6, v * 100)}%`;
          b.classList.toggle("hot", v > 0.22);
        });
        raf = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      /* no mic: transcript and typing still work */
    }
  }

  function finish() {
    if (!active) return;
    active = false;
    ending = false;
    ws?.readyState === 1 && ws.send(JSON.stringify({ type: "hangup" }));
    setTimeout(() => ws?.close(), 300);
    try { rec?.abort(); } catch {}
    if (vad) {
      vad.destroy().catch?.(() => {});
      vad = null;
    }
    segmentBubble?.remove();
    segmentBubble = null;
    rec = null;
    stopSpeaking();
    cancelAnimationFrame(raf);
    micStream?.getTracks().forEach((t) => t.stop());
    audioCtx?.close().catch(() => {});
    bars.forEach((b) => ((b.style.height = "8%"), b.classList.remove("hot")));
    setMode("", "Call ended");
    addTurn("event", "Call ended. It's saved under Calls with a summary.");
    $("#preCall").hidden = false;
    $("#inCall").hidden = true;
    $("#callBtn").textContent = "Call again";
    $("#typeIn").disabled = $("#typeSend").disabled = true;
  }

  $("#callBtn").onclick = () => {
    live.innerHTML = "";
    setMode("thinking", "Connecting…");
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/webcall`);
    ws.onopen = () => {
      active = true;
      ws.send(JSON.stringify({ type: "start", direction, contactName: $("#tName")?.value || "", goal: $("#tGoal")?.value || "" }));
      $("#preCall").hidden = true;
      $("#inCall").hidden = false;
      $("#typeIn").disabled = $("#typeSend").disabled = false;
      startMeter();
      startRecognition();
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === "say") {
        mood = "warm and welcoming";
        chunksThisTurn = 1; // greeting goes out in one piece
        addTurn("agent", m.text);
        heard = "";
        agentFull = m.text;
        lastAgentText = m.text;
        speak(m.text);
      } else if (m.type === "token") {
        if (m.turnId !== turnId) return; // a reply we already talked over
        if (!agentEl) agentEl = addTurn("agent", "");
        agentFull += m.token;
        agentEl.textContent = forDisplay(agentFull).trimStart();
        live.scrollTop = live.scrollHeight;
        pendingText += m.token;
        flushSentences();
      } else if (m.type === "mood") {
        if (m.turnId === turnId) mood = m.mood;
      } else if (m.type === "turn_end") {
        if (m.turnId !== turnId) return;
        flushSentences(true);
        lastAgentText = forDisplay(agentFull);
        agentEl = null;
        if (!isSpeaking()) setMode("listening", "Listening");
      } else if (m.type === "ending") {
        ending = true;
        if (!isSpeaking()) setTimeout(finish, 400);
      }
    };
    ws.onclose = () => active && finish();
    ws.onerror = () => toast("Couldn't reach the server. Is it still running?", true);
  };
  $("#hangBtn").onclick = finish;
  $("#typeForm").onsubmit = (e) => {
    e.preventDefault();
    const v = $("#typeIn").value;
    $("#typeIn").value = "";
    userSaid(v);
  };

  return () => finish();
}

// ------------------------------------------------------------------ Campaigns
async function viewCampaigns() {
  main.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Campaigns</h1>
        <p>Give ${esc(state.config.agentName)} a list of people and a goal. It calls them one at a time during opening hours, tries no-answers again later, and writes down how each call went.</p>
      </div>
    </div>
    <div class="grid-2" style="align-items:start">
      <form class="panel" id="newCampaign">
        <h2>New campaign</h2>
        <label>Name<input type="text" name="name" placeholder="Check-up reminders, March"></label>
        <label>Goal for each call<span class="hint">What ${esc(state.config.agentName)} should try to achieve, in plain words.</span>
          <textarea name="goal" required placeholder="Remind them they're due for a check-up and offer to book a time this week or next."></textarea></label>
        <label>Who to call<span class="hint">One per line: name, phone number with country code. Pasting from a spreadsheet works.</span>
          <textarea name="contactsText" required style="min-height:140px" placeholder="Ayesha Khan, +923001234567&#10;Daniel Park, +14155550123"></textarea></label>
        <button type="submit">Create campaign</button>
      </form>
      <div id="campList"></div>
    </div>`;

  const draw = async () => {
    const list = await api("/api/campaigns");
    const el = $("#campList");
    if (!el) return;
    if (!list.length) {
      el.innerHTML = `<div class="panel empty"><h2>No campaigns yet</h2><p>Create one on the left. Nothing is dialled until you press Start.</p></div>`;
      return;
    }
    el.innerHTML = list
      .map((c) => {
        const done = c.contacts.filter((x) => ["done", "failed", "skipped"].includes(x.status)).length;
        const pct = Math.round((done / c.contacts.length) * 100);
        const statusLabel = { draft: "Not started", running: c.waitingReason === "hours" ? "Waiting for opening hours" : "Calling", paused: "Paused", finished: "Finished" }[c.status];
        return `<section class="panel campaign">
          <div class="campaign-head">
            <div><h2>${esc(c.name)}</h2><div class="muted">${esc(statusLabel)} · ${done} of ${c.contacts.length} reached or finished</div></div>
            <div class="actions">
              ${c.status === "running" ? `<button class="ghost small" data-act="pause" data-id="${c.id}">Pause</button>` : c.status !== "finished" ? `<button class="small" data-act="start" data-id="${c.id}">${c.status === "paused" ? "Resume" : "Start calling"}</button>` : ""}
            </div>
          </div>
          <div class="progress" aria-label="${pct}% done"><span style="width:${pct}%"></span></div>
          <p class="muted" style="margin-top:12px">${esc(c.goal)}</p>
          <table><thead><tr><th>Contact</th><th>Status</th><th>Result</th></tr></thead><tbody>
          ${c.contacts
            .map((x) => {
              const o = OUTCOME[x.outcome];
              const st = { pending: "Waiting", calling: "On the call", retry: "Try again later", done: "Reached", failed: "Couldn't reach", skipped: "Skipped" }[x.status];
              const lastCall = x.callIds?.at(-1);
              return `<tr><td><strong>${esc(x.name || "No name")}</strong><br><span class="muted num">${esc(x.phone)}</span></td>
                <td>${esc(st)}${x.attempts > 1 ? ` <span class="muted">(${x.attempts} tries)</span>` : ""}</td>
                <td>${o ? `<span class="chip ${o[1]}">${o[0]}</span> ` : ""}${esc(x.summary || "")}${lastCall ? ` <a href="#/calls/${lastCall}">Open call</a>` : ""}</td></tr>`;
            })
            .join("")}
          </tbody></table>
        </section>`;
      })
      .join("");
  };
  $("#campList").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    try {
      await api(`/api/campaigns/${b.dataset.id}/${b.dataset.act}`, { method: "POST" });
      toast(b.dataset.act === "start" ? "Campaign started" : "Campaign paused");
      draw();
    } catch (err) {
      toast(err.message, true);
    }
  });
  $("#newCampaign").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api("/api/campaigns", { method: "POST", body: Object.fromEntries(new FormData(e.target)) });
      e.target.reset();
      toast(r.errors.length ? `Created. Skipped ${r.errors.length} line(s): ${r.errors[0]}` : `Created with ${r.campaign.contacts.length} contacts`, !!r.errors.length);
      draw();
    } catch (err) {
      toast(err.message, true);
    }
  };
  listeners.add((type) => (type === "campaign:updated" || type === "call:summary") && draw());
  await draw();
}

// ------------------------------------------------------------------ Bookings & messages
async function viewBookings() {
  main.innerHTML = `
    <div class="page-head"><div><h1>Bookings &amp; messages</h1>
      <p>What ${esc(state.config.agentName)} booked and the messages it took for your team.</p></div></div>
    <div class="grid-2" style="align-items:start">
      <section class="panel"><h2>Appointments</h2><div id="appts"></div></section>
      <section class="panel"><h2>Messages</h2><div id="msgs"></div></section>
    </div>`;
  const draw = async () => {
    const [appts, msgs] = await Promise.all([api("/api/appointments"), api("/api/messages")]);
    const now = new Date().toISOString().slice(0, 16).replace("T", " ");
    $("#appts").innerHTML = appts.length
      ? `<table><thead><tr><th>When</th><th>Who</th><th></th></tr></thead><tbody>${appts
          .map((a) => {
            const past = a.start < now || a.status !== "booked";
            return `<tr class="${past ? "past" : ""}"><td class="num">${esc(a.start)}</td>
              <td><strong>${esc(a.name)}</strong><br><span class="muted">${esc(a.reason)}${a.phone ? ` · ${esc(a.phone)}` : ""}</span></td>
              <td>${a.status === "booked" ? `<button class="ghost small" data-cancel="${a.id}">Cancel</button>` : `<span class="chip">${a.status === "cancelled" ? "Cancelled" : "Done"}</span>`}</td></tr>`;
          })
          .join("")}</tbody></table>`
      : `<p class="muted">No bookings yet. They appear here the moment ${esc(state.config.agentName)} books one on a call.</p>`;
    $("#msgs").innerHTML = msgs.length
      ? msgs
          .map(
            (m) => `<div style="padding:10px 0;border-bottom:1px solid var(--rule);${m.done ? "opacity:.55" : ""}">
            <div style="display:flex;justify-content:space-between;gap:12px"><strong>${esc(m.name || "Caller")}${m.urgent ? ` <span class="chip bad">Urgent</span>` : ""}</strong>
            <label class="check" style="margin:0"><input type="checkbox" data-msg="${m.id}" ${m.done ? "checked" : ""}> Handled</label></div>
            <p style="margin:4px 0">${esc(m.message)}</p>
            <div class="muted" style="font-size:.88rem">${m.callbackNumber ? `Call back on ${esc(m.callbackNumber)} · ` : ""}${fmtWhen(m.createdAt)} · <a href="#/calls/${m.callId}">Open call</a></div></div>`,
          )
          .join("")
      : `<p class="muted">No messages.</p>`;
  };
  const wrap = main.querySelector(".grid-2");
  wrap.addEventListener("click", async (e) => {
    const id = e.target.dataset?.cancel;
    if (!id) return;
    if (!confirm("Cancel this appointment? The slot opens up for other callers.")) return;
    await api(`/api/appointments/${id}`, { method: "PATCH", body: { status: "cancelled" } });
    toast("Appointment cancelled");
    draw();
  });
  wrap.addEventListener("change", async (e) => {
    const id = e.target.dataset?.msg;
    if (!id) return;
    await api(`/api/messages/${id}`, { method: "PATCH", body: { done: e.target.checked } });
    refreshState();
    draw();
  });
  listeners.add((type) => type === "call:transcript" && draw());
  await draw();
}

// ------------------------------------------------------------------ Agent
// Ready-made opening lines per language, so switching to Urdu doesn't leave English greetings behind.
function lineTemplates(lang, agent, business, gender) {
  const f = gender !== "male";
  const raha = f ? "رہی" : "رہا";
  const sakta = f ? "سکتی" : "سکتا";
  if (lang === "ur") {
    return {
      greeting: `${business} میں کال کرنے کا شکریہ، میں ${agent} بات کر ${raha} ہوں۔ میں آپ کی کیا مدد کر ${sakta} ہوں؟`,
      outboundOpener: `السلام علیکم{name_part}، میں ${business} سے ${agent} بات کر ${raha} ہوں۔ کیا آپ کے پاس ایک منٹ ہے؟`,
      voicemailMessage: `السلام علیکم، میں ${business} سے ${agent} بات کر ${raha} ہوں۔ معذرت، آپ سے بات نہیں ہو سکی۔ جب موقع ملے تو ہمیں واپس کال کر لیجیے گا۔ شکریہ۔`,
    };
  }
  if (lang === "mix") {
    return {
      greeting: `السلام علیکم! ${business} میں call کرنے کا شکریہ، میں ${agent} بات کر ${raha} ہوں۔ بتائیے، میں آپ کی کیا help کر ${sakta} ہوں؟`,
      outboundOpener: `السلام علیکم{name_part}، میں ${business} سے ${agent} بات کر ${raha} ہوں۔ کیا آپ کے پاس ایک minute ہے؟`,
      voicemailMessage: `السلام علیکم، میں ${business} سے ${agent} بات کر ${raha} ہوں۔ Sorry، آپ سے بات نہیں ہو سکی۔ جب time ملے تو please ہمیں call back کر لیجیے گا۔ شکریہ۔`,
    };
  }
  return {
    greeting: `Thanks for calling ${business}, this is ${agent}. How can I help you today?`,
    outboundOpener: `Hi{name_part}, this is ${agent} calling from ${business}. Do you have a quick minute?`,
    voicemailMessage: `Hi, this is ${agent} from ${business}. Sorry we missed you. Please call us back when you have a moment. Thanks, and have a great day.`,
  };
}

async function viewAgent() {
  const c = state.config;
  const speech = await api("/api/voices").catch(() => ({ voices: [], languages: {}, current: "" }));
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  main.innerHTML = `
    <div class="page-head"><div><h1>Agent</h1><p>Who ${esc(c.agentName)} is, what it knows, and when you're open. Changes apply to the next call.</p></div></div>
    <form id="agentForm">
      <section class="panel">
        <h2>Identity</h2>
        <div class="row">
          <label>Agent's name<input type="text" name="agentName" value="${esc(c.agentName)}" required></label>
          <label>Business name<input type="text" name="businessName" value="${esc(c.businessName)}" required></label>
        </div>
        <label>Job description<span class="hint">What the agent is there to do, in your own words.</span><textarea name="role">${esc(c.role)}</textarea></label>
      </section>
      <section class="panel">
        <h2>Language and voice</h2>
        <div class="row">
          <label>Speaks<select name="convLanguage" id="langSel">${Object.entries(speech.languages)
            .map(([k, v]) => `<option value="${k}" ${c.convLanguage === k ? "selected" : ""}>${esc(v.label)}</option>`)
            .join("")}</select>
            <span class="hint">The mix is how most people in Pakistan talk on the phone: Urdu with English words.</span></label>
          <label>Voice type<select name="voiceEngine" id="engineSel">
            <option value="gemini" ${c.voiceEngine === "gemini" ? "selected" : ""}>Expressive, with emotion (Gemini, free)</option>
            <option value="microsoft" ${c.voiceEngine === "microsoft" ? "selected" : ""}>Clear and fast (Microsoft, free)</option>
            <option value="browser" ${c.voiceEngine === "browser" ? "selected" : ""}>Your browser's own voice (the original)</option>
          </select><span class="hint">Used on the test line. If the expressive voice hits its free daily limit, it switches to the Microsoft one by itself.</span></label>
        </div>
        <div class="row">
          <label id="voiceWrap">Voice<select id="voiceSel"></select></label>
          <input type="hidden" name="geminiVoice" value="${esc(c.geminiVoice)}">
          <input type="hidden" name="webVoice" value="${esc(c.webVoice)}">
        </div>
        <label id="styleWrap">How it should sound<span class="hint">Describe the personality of the voice. The agent adds the right emotion for each moment on top of this.</span>
          <input type="text" name="voiceStyle" value="${esc(c.voiceStyle)}"></label>
        <div class="actions"><button type="button" class="ghost" id="previewVoice">Hear this voice</button><span class="result" id="voiceNote"></span></div>
      </section>
      <section class="panel">
        <h2>What it says</h2>
        <label>Answering the phone<textarea name="greeting" dir="auto" style="min-height:96px">${esc(c.greeting)}</textarea></label>
        <label>Opening line when it calls someone<span class="hint">{name_part} becomes " Ayesha" when the name is known, or nothing.</span><textarea name="outboundOpener" dir="auto" style="min-height:96px">${esc(c.outboundOpener)}</textarea></label>
        <label>Voicemail message<textarea name="voicemailMessage" dir="auto" style="min-height:96px">${esc(c.voicemailMessage)}</textarea></label>
      </section>
      <section class="panel">
        <h2>What it knows</h2>
        <label>Business information<span class="hint">Prices, address, policies, FAQs. The agent only states facts from here and from its tools.</span>
          <textarea name="knowledge" style="min-height:200px">${esc(c.knowledge)}</textarea></label>
      </section>
      <section class="panel">
        <h2>Hours and bookings</h2>
        <div class="row">
          <label>Time zone<span class="hint">Like Asia/Karachi or America/New_York</span><input type="text" name="timezone" value="${esc(c.timezone)}"></label>
          <label>Opens at (hour)<input type="number" min="0" max="23" name="openHour" value="${c.openHour}"></label>
          <label>Closes at (hour)<input type="number" min="1" max="24" name="closeHour" value="${c.closeHour}"></label>
          <label>Appointment length (minutes)<input type="number" min="5" max="240" step="5" name="slotMinutes" value="${c.slotMinutes}"></label>
        </div>
        <label>Open days<div class="days">${dayNames
          .map((d, i) => `<label><input type="checkbox" name="openDays" value="${i}" ${c.openDays.includes(i) ? "checked" : ""}>${d}</label>`)
          .join("")}</div></label>
        <label>Transfer calls to<span class="hint">A person's number for "let me speak to someone". Leave empty and the agent takes a message instead.</span>
          <input type="tel" name="transferNumber" value="${esc(c.transferNumber)}" placeholder="+923001234567"></label>
      </section>
      <div class="actions" style="margin-top:16px"><button type="submit">Save agent</button><a href="#/test">Try it on the test line</a></div>
    </form>`;
  const form = $("#agentForm");
  const langSel = $("#langSel");
  const voiceSel = $("#voiceSel");
  const engineSel = $("#engineSel");
  const isUrdu = (lang) => lang === "ur" || lang === "mix";
  const fillVoices = () => {
    const eng = engineSel.value;
    $("#voiceWrap").hidden = eng === "browser";
    $("#styleWrap").hidden = eng !== "gemini";
    if (eng === "gemini") {
      voiceSel.innerHTML = speech.geminiVoices.map((v) => `<option value="${v.id}" ${v.id === form.geminiVoice.value ? "selected" : ""}>${esc(v.label)}</option>`).join("");
    } else {
      const list = speech.voices.filter((v) => (v.lang === "ur") === isUrdu(langSel.value));
      if (!list.some((v) => v.id === form.webVoice.value)) form.webVoice.value = list[0]?.id || "";
      voiceSel.innerHTML = list.map((v) => `<option value="${v.id}" ${v.id === form.webVoice.value ? "selected" : ""}>${esc(v.label)}</option>`).join("");
    }
  };
  fillVoices();
  voiceSel.addEventListener("change", () => {
    if (engineSel.value === "gemini") form.geminiVoice.value = voiceSel.value;
    else form.webVoice.value = voiceSel.value;
  });
  const gender = () => {
    if (engineSel.value === "gemini") return speech.geminiVoices.find((v) => v.id === form.geminiVoice.value)?.gender || "female";
    return speech.voices.find((v) => v.id === form.webVoice.value)?.gender || "female";
  };
  const templates = (lang, g = gender()) => lineTemplates(lang, form.agentName.value.trim() || c.agentName, form.businessName.value.trim() || c.businessName, g);
  // Swap the opening lines only if they're still one of our templates (never overwrite the user's own words).
  const swapLines = (fromLang, fromGender) => {
    const old = templates(fromLang, fromGender);
    const neu = templates(langSel.value);
    let swapped = false;
    for (const k of ["greeting", "outboundOpener", "voicemailMessage"]) {
      const cur = form[k].value.trim();
      const known = [old[k], lineTemplates("en", c.agentName, c.businessName)[k]];
      if (!cur || known.includes(cur)) {
        form[k].value = neu[k];
        swapped = true;
      }
    }
    if (swapped) $("#voiceNote").textContent = "Opening lines updated to match. Press Save agent to keep them.";
  };
  let lastLang = langSel.value;
  let lastGender = gender();
  engineSel.addEventListener("change", () => {
    fillVoices();
    if (isUrdu(langSel.value)) swapLines(lastLang, lastGender);
    lastGender = gender();
  });
  langSel.addEventListener("change", () => {
    fillVoices();
    swapLines(lastLang, lastGender);
    lastLang = langSel.value;
    lastGender = gender();
  });
  voiceSel.addEventListener("change", () => {
    if (isUrdu(langSel.value)) swapLines(lastLang, lastGender);
    lastGender = gender();
  });
  let previewAudio = null;
  $("#previewVoice").onclick = () => {
    previewAudio?.pause();
    const text = isUrdu(langSel.value) ? form.greeting.value || templates(langSel.value).greeting : form.greeting.value || templates("en").greeting;
    const sample = text.replace("{name_part}", "");
    if (engineSel.value === "browser") {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(sample);
      u.lang = speech.languages[langSel.value]?.listen || "en-US";
      speechSynthesis.speak(u);
      return;
    }
    const q = new URLSearchParams({ engine: engineSel.value, voice: voiceSel.value, text: sample, mood: "warm and welcoming" });
    previewAudio = new Audio(`/api/tts?${q}`);
    $("#voiceNote").textContent = "Playing…";
    previewAudio.onended = () => ($("#voiceNote").textContent = "");
    previewAudio.onerror = () => ($("#voiceNote").textContent = "Couldn't reach the voice service. Check your internet connection.");
    previewAudio.play().catch(() => {});
  };

  $("#agentForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries([...fd.entries()].filter(([k]) => k !== "openDays"));
    body.openDays = fd.getAll("openDays").map(Number);
    try {
      await api("/api/config", { method: "PUT", body });
      await refreshState();
      toast("Agent saved");
    } catch (err) {
      toast(err.message, true);
    }
  };
}

// ------------------------------------------------------------------ Setup
async function viewSetup() {
  const c = state.config;
  const secure = (await api("/api/auth/status")).passwordSet;
  const models = [
    ["claude-opus-5-5", "Claude Opus 5.5 — smartest (default)"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5 — balanced"],
    ["claude-haiku-5-5", "Claude Haiku 5.5 — fastest replies, lowest cost"],
  ];
  const gModels = [
    ["gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite — fastest (recommended)"],
    ["gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite — fast"],
    ["gemini-4-hydrogen", "Gemini 4 Hydrogen — smarter, slower"],
  ];
  main.innerHTML = `
    <div class="page-head"><div><h1>Setup</h1><p>Two connections: a brain so the agent can think, and a phone number so people can reach it.</p></div></div>

    <form class="panel" id="brainForm">
      <h2>Brain ${state.ready.brain ? `<span class="chip good">Connected</span>` : `<span class="chip lamp">Needed</span>`}</h2>
      <div class="seg light" role="group" aria-label="Which brain">
        <button type="button" data-brain="gemini" aria-pressed="${c.brain !== "claude"}">Google Gemini (free)</button>
        <button type="button" data-brain="claude" aria-pressed="${c.brain === "claude"}">Claude (paid)</button>
      </div>
      <input type="hidden" name="brain" value="${c.brain === "claude" ? "claude" : "gemini"}">
      <div data-for="gemini" ${c.brain === "claude" ? "hidden" : ""}>
        <ol class="steps">
          <li>Open <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a> and sign in with your Google account. No card needed.</li>
          <li>Click <strong>Create API key</strong>, then copy it.</li>
          <li>Paste it below and press Save, then Test the brain.</li>
        </ol>
        <label>Gemini API key<input type="password" name="geminiApiKey" value="${esc(c.geminiApiKey)}" placeholder="Paste your key" autocomplete="off"></label>
        <label>Model<select name="geminiModel">${gModels.map(([v, l]) => `<option value="${v}" ${c.geminiModel === v ? "selected" : ""}>${l}</option>`).join("")}</select>
          <span class="hint">The free tier has a daily request limit. Each reply uses one or two requests.</span></label>
      </div>
      <div data-for="claude" ${c.brain === "claude" ? "" : "hidden"}>
        <p class="muted">Get a key at console.anthropic.com → API keys. It needs prepaid credit.</p>
        <label>Anthropic API key<input type="password" name="anthropicApiKey" value="${esc(c.anthropicApiKey)}" placeholder="sk-ant-…" autocomplete="off"></label>
        <div class="row">
          <label>Model<select name="model">${models.map(([v, l]) => `<option value="${v}" ${c.model === v ? "selected" : ""}>${l}</option>`).join("")}</select>
            <span class="hint">On the phone, speed matters. If replies feel slow, try Haiku.</span></label>
          <label>Thinking effort<select name="effort">${["low", "medium", "high"].map((v) => `<option ${c.effort === v ? "selected" : ""}>${v}</option>`).join("")}</select>
            <span class="hint">Low keeps phone replies quick.</span></label>
        </div>
      </div>
      <p class="muted" style="font-size:.9rem">Your key stays on this computer.</p>
      <div class="actions"><button type="submit">Save</button><button type="button" class="ghost" id="testBrain">Test the brain</button><span class="result" id="brainResult"></span></div>
    </form>

    <form class="panel" id="securityForm">
      <h2>Security ${secure ? `<span class="chip good">Password on</span>` : `<span class="chip lamp">No password</span>`}</h2>
      <p class="muted">${secure ? "The dashboard asks for your password. Your keys are stored encrypted, and other websites can't control the agent." : "Without a password, anyone using this computer can open the dashboard. Your keys are still stored encrypted, and other websites still can't control the agent."}</p>
      ${secure ? `<label>Current password<input type="password" name="current" autocomplete="current-password"></label>` : ""}
      <div class="row">
        <label>${secure ? "New password" : "Password"}<span class="hint">At least 8 characters.</span><input type="password" name="next" autocomplete="new-password"></label>
        <label>Type it again<input type="password" name="again" autocomplete="new-password"></label>
      </div>
      <div class="actions">
        <button type="submit">${secure ? "Change password" : "Set password"}</button>
        ${secure ? `<button type="button" class="ghost" id="removePw">Remove password</button><button type="button" class="ghost" id="logoutBtn">Log out</button>` : ""}
        <span class="result" id="secResult"></span>
      </div>
    </form>

    <form class="panel" id="phoneForm">
      <h2>Phone line ${state.ready.phone ? `<span class="chip good">Connected</span>` : `<span class="chip">Optional</span>`}</h2>
      <p class="muted">Real calls go through Twilio. The browser test line works without any of this.</p>
      <ol class="steps">
        <li>Create a Twilio account and buy a phone number with voice. Copy the Account SID and Auth Token from the Twilio console.</li>
        <li>Make this computer reachable from the internet: run <code>npx cloudflared tunnel --url http://localhost:${location.port || 3000}</code> (or <code>ngrok http ${location.port || 3000}</code>) and paste the https address below.</li>
        <li>Save, then in Twilio open your number and set “A call comes in” to Webhook, HTTP POST, with the address shown under the form.</li>
      </ol>
      <div class="row">
        <label>Account SID<input type="text" name="twilioAccountSid" value="${esc(c.twilioAccountSid)}" placeholder="AC…" autocomplete="off"></label>
        <label>Auth token<input type="password" name="twilioAuthToken" value="${esc(c.twilioAuthToken)}" autocomplete="off"></label>
      </div>
      <div class="row">
        <label>Twilio phone number<input type="tel" name="twilioNumber" value="${esc(c.twilioNumber)}" placeholder="+14155550123"></label>
        <label>Public address of this computer<input type="url" name="publicUrl" value="${esc(c.publicUrl)}" placeholder="https://something.trycloudflare.com"></label>
      </div>
      <div class="row">
        <label>Call language<input type="text" name="language" value="${esc(c.language)}"><span class="hint">en-US, en-GB, ur-PK…</span></label>
        <label>Voice provider<select name="ttsProvider">${[["", "Twilio default"], ["ElevenLabs", "ElevenLabs"], ["Google", "Google"], ["Amazon", "Amazon"]]
          .map(([v, l]) => `<option value="${v}" ${c.ttsProvider === v ? "selected" : ""}>${l}</option>`)
          .join("")}</select></label>
        <label>Voice<input type="text" name="voice" value="${esc(c.voice)}" placeholder="Provider's voice name or ID"><span class="hint">Empty uses the provider's default.</span></label>
      </div>
      <label class="check"><input type="checkbox" name="detectVoicemail" ${c.detectVoicemail ? "checked" : ""}><span>Detect voicemail on outgoing calls and leave the voicemail message</span></label>
      ${state.webhookUrl ? `<label>Paste this into Twilio as the voice webhook<div class="copy"><code id="hook">${esc(state.webhookUrl)}</code><button type="button" class="ghost small" id="copyHook">Copy</button></div></label>` : ""}
      <div class="actions"><button type="submit">Save</button><button type="button" class="ghost" id="testPhone">Check the line</button><span class="result" id="phoneResult"></span></div>
    </form>

    <form class="panel" id="campForm">
      <h2>Campaign pacing</h2>
      <label style="max-width:320px">Seconds between campaign calls<input type="number" min="0" name="campaignGapSeconds" value="${c.campaignGapSeconds}"></label>
      <button type="submit">Save</button>
    </form>`;

  const save = (form, extra = {}) => async (e) => {
    e.preventDefault();
    const body = { ...Object.fromEntries(new FormData(form)), ...extra(form) };
    try {
      await api("/api/config", { method: "PUT", body });
      await refreshState();
      toast("Saved");
      viewSetup();
    } catch (err) {
      toast(err.message, true);
    }
  };
  const brainForm = $("#brainForm");
  brainForm.querySelectorAll("[data-brain]").forEach((b) =>
    b.addEventListener("click", () => {
      brainForm.brain.value = b.dataset.brain;
      brainForm.querySelectorAll("[data-brain]").forEach((x) => x.setAttribute("aria-pressed", x === b));
      brainForm.querySelectorAll("[data-for]").forEach((d) => (d.hidden = d.dataset.for !== b.dataset.brain));
    }),
  );
  brainForm.onsubmit = save(brainForm, () => ({}));
  const phoneForm = $("#phoneForm");
  phoneForm.onsubmit = save(phoneForm, (f) => ({ detectVoicemail: f.detectVoicemail.checked }));
  const campForm = $("#campForm");
  campForm.onsubmit = save(campForm, () => ({}));

  const sec = $("#securityForm");
  const secMsg = (text, ok) => {
    $("#secResult").className = `result ${ok ? "ok" : "err"}`;
    $("#secResult").textContent = text;
  };
  sec.onsubmit = async (e) => {
    e.preventDefault();
    if (!sec.next.value) return secMsg("Type a new password.");
    if (sec.next.value !== sec.again.value) return secMsg("The two passwords don't match.");
    try {
      await api("/api/auth/password", { method: "POST", body: { current: sec.current?.value || "", next: sec.next.value } });
      toast(secure ? "Password changed" : "Password set");
      viewSetup();
    } catch (err) {
      secMsg(err.message);
    }
  };
  $("#removePw")?.addEventListener("click", async () => {
    if (!sec.current.value) return secMsg("Type your current password first.");
    if (!confirm("Remove the password? Anyone using this computer will be able to open the dashboard.")) return;
    try {
      await api("/api/auth/password", { method: "POST", body: { current: sec.current.value, next: "" } });
      toast("Password removed");
      viewSetup();
    } catch (err) {
      secMsg(err.message);
    }
  });
  $("#logoutBtn")?.addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" });
    location.reload();
  });

  $("#copyHook")?.addEventListener("click", () => navigator.clipboard.writeText($("#hook").textContent).then(() => toast("Copied")));
  $("#testBrain").onclick = async () => {
    const out = $("#brainResult");
    out.className = "result";
    out.textContent = "Asking the brain…";
    try {
      const r = await api("/api/test/brain", { method: "POST" });
      out.className = "result ok";
      out.textContent = `Working. ${r.model} answered "${r.reply}" in ${(r.ms / 1000).toFixed(1)}s.`;
    } catch (err) {
      out.className = "result err";
      out.textContent = err.message;
    }
  };
  $("#testPhone").onclick = async () => {
    const out = $("#phoneResult");
    out.className = "result";
    out.textContent = "Checking with Twilio…";
    try {
      const r = await api("/api/test/phone", { method: "POST" });
      out.className = r.webhookMatches ? "result ok" : "result err";
      out.textContent = r.webhookMatches
        ? `${r.number} is ready. Calls to it will reach ${state.config.agentName}.`
        : `${r.number} found, but its voice webhook is "${r.voiceUrl || "empty"}". Set it to ${r.expectedWebhook}`;
    } catch (err) {
      out.className = "result err";
      out.textContent = err.message;
    }
  };
}

// ------------------------------------------------------------------ security: login + password
function showLogin() {
  if (document.body.classList.contains("locked")) return;
  document.body.classList.add("locked");
  if (cleanup) cleanup();
  cleanup = null;
  document.querySelector(".shell").hidden = true;
  const wrap = document.createElement("div");
  wrap.className = "login";
  wrap.innerHTML = `
    <form class="login-card" id="loginForm">
      <span class="brand-lamp" aria-hidden="true"></span>
      <h1>Switchboard is locked</h1>
      <p class="muted">Enter your dashboard password.</p>
      <label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label>
      <div class="actions"><button type="submit">Unlock</button><span class="result err" id="loginErr"></span></div>
    </form>`;
  document.body.appendChild(wrap);
  $("#loginForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api("/api/auth/login", { method: "POST", body: { password: e.target.password.value } });
      location.reload();
    } catch (err) {
      $("#loginErr").textContent = err.message;
      e.target.password.select();
    }
  };
}

function passwordPrompt() {
  const dlg = document.createElement("dialog");
  dlg.innerHTML = `
    <form method="dialog" id="pwPrompt">
      <h2>Lock your dashboard</h2>
      <p class="muted">Anyone who uses this computer can open the dashboard, read your calls and use your key. Set a password so only you can.</p>
      <label>New password<span class="hint">At least 8 characters.</span><input type="password" name="next" minlength="8" autocomplete="new-password" required></label>
      <label>Type it again<input type="password" name="again" autocomplete="new-password" required></label>
      <div class="actions"><button type="submit">Set password</button><button type="button" class="ghost" id="pwLater">Not now</button><span class="result err" id="pwErr"></span></div>
    </form>`;
  document.body.appendChild(dlg);
  dlg.showModal();
  dlg.querySelector("#pwLater").onclick = async () => {
    await api("/api/auth/dismiss", { method: "POST" }).catch(() => {});
    dlg.close();
    toast("You can set a password any time in Setup.");
  };
  dlg.querySelector("#pwPrompt").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.next.value !== f.again.value) return ($("#pwErr").textContent = "The two passwords don't match.");
    try {
      await api("/api/auth/password", { method: "POST", body: { next: f.next.value } });
      dlg.close();
      toast("Password set. The dashboard is now locked to you.");
    } catch (err) {
      $("#pwErr").textContent = err.message;
    }
  };
}

// ------------------------------------------------------------------ boot
const auth = await api("/api/auth/status");
if (auth.passwordSet && !auth.authed) {
  showLogin();
} else {
  await refreshState();
  connectFeed();
  if (!location.hash) location.hash = state.ready.brain ? "#/calls" : "#/setup";
  else route();
  if (!auth.passwordSet && !auth.promptDismissed && state.ready.brain) passwordPrompt();
}
