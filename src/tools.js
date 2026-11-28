// The things the agent can actually *do* during a call.
// Times are stored as local wall-clock strings in the business time zone ("YYYY-MM-DD HH:mm").
import { store } from "./store.js";

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function nowInZone(tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      weekday: "long",
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${hour}:${parts.minute}`,
    weekday: parts.weekday,
    hour: Number(hour),
  };
}

function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function freeSlots(dateStr, cfg = store.config) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return { error: "date must be YYYY-MM-DD" };
  const today = nowInZone(cfg.timezone);
  if (dateStr < today.date) return { date: dateStr, open: false, reason: "That date is in the past.", slots: [] };
  const wd = weekdayOf(dateStr);
  if (!cfg.openDays.includes(wd)) {
    return { date: dateStr, weekday: DAY_NAMES[wd], open: false, reason: "Closed that day.", slots: [] };
  }
  const taken = new Set(
    store.db.appointments.filter((a) => a.status === "booked" && a.start.startsWith(dateStr)).map((a) => a.start.slice(11)),
  );
  const slots = [];
  for (let m = cfg.openHour * 60; m + cfg.slotMinutes <= cfg.closeHour * 60; m += cfg.slotMinutes) {
    const t = `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
    if (dateStr === today.date && toMinutes(t) <= toMinutes(today.time) + 30) continue;
    if (!taken.has(t)) slots.push(t);
  }
  return { date: dateStr, weekday: DAY_NAMES[wd], open: true, slots };
}

export const TOOL_DEFS = [
  {
    name: "check_availability",
    description:
      "List the free appointment start times for one calendar date. Call this before offering or booking a time. Dates are YYYY-MM-DD in the business's local time.",
    input_schema: {
      type: "object",
      properties: { date: { type: "string", description: "YYYY-MM-DD" } },
      required: ["date"],
      additionalProperties: false,
    },
  },
  {
    name: "book_appointment",
    description:
      "Book an appointment once the caller has agreed on a specific date and time and given their name. Read the details back to the caller before booking.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Caller's full name" },
        date: { type: "string", description: "YYYY-MM-DD" },
        time: { type: "string", description: "HH:mm, 24-hour, must be one of the free slots" },
        phone: { type: "string", description: "Callback number if different from the caller ID; empty otherwise" },
        reason: { type: "string", description: "What the appointment is for" },
      },
      required: ["name", "date", "time", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "find_appointments",
    description:
      "Look up the caller's own upcoming appointments, to confirm, move or cancel them. For privacy, ask for the full name on the booking and the last 4 digits of the phone number it was booked with, unless the caller is calling from that number.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Full name on the booking" },
        phone_last4: { type: "string", description: "Last 4 digits of the booking's phone number, or empty if not given" },
      },
      required: ["name", "phone_last4"],
      additionalProperties: false,
    },
  },
  {
    name: "cancel_appointment",
    description: "Cancel a booked appointment by its id (from find_appointments). Confirm with the caller first.",
    input_schema: {
      type: "object",
      properties: { appointment_id: { type: "string" } },
      required: ["appointment_id"],
      additionalProperties: false,
    },
  },
  {
    name: "take_message",
    description:
      "Leave a message for the team when the caller needs something you can't do yourself (a callback, a question for a specific person, a complaint).",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        callback_number: { type: "string" },
        message: { type: "string", description: "The message, written clearly for a colleague" },
        urgent: { type: "boolean" },
      },
      required: ["name", "message", "urgent"],
      additionalProperties: false,
    },
  },
  {
    name: "transfer_to_human",
    description:
      "Hand the call to a person on the team. Use only when the caller asks for a human or the situation clearly needs one. Tell the caller you're connecting them first.",
    input_schema: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "end_call",
    description:
      "Hang up. Use after you've said goodbye and the caller has nothing else, or if it's a wrong number, a voicemail or spam. Say your goodbye in the same reply, before calling this.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
      required: ["reason"],
      additionalProperties: false,
    },
  },
];

const str = (v) => (typeof v === "string" ? v.trim() : "");

// Returns { result: string|object, action?: {type:'end'|'transfer', reason} }
export async function runTool(name, input, ctx) {
  const cfg = store.config;
  input = input && typeof input === "object" ? input : {};
  switch (name) {
    case "check_availability": {
      return { result: freeSlots(str(input.date), cfg) };
    }
    case "book_appointment": {
      const date = str(input.date);
      const time = str(input.time);
      const name = str(input.name);
      if (!name) return { error: "Ask for the caller's name first." };
      const avail = freeSlots(date, cfg);
      if (avail.error) return { error: avail.error };
      if (!avail.open || !avail.slots.includes(time)) {
        return { error: `${time} on ${date} is not free. Free times that day: ${avail.slots.slice(0, 8).join(", ") || "none"}.` };
      }
      const appt = store.addAppointment({
        name,
        start: `${date} ${time}`,
        phone: str(input.phone) || ctx.call.from || "",
        reason: str(input.reason),
        callId: ctx.call.id,
      });
      ctx.note?.(`Booked ${appt.name} for ${appt.start}`);
      return { result: { booked: true, appointment_id: appt.id, when: appt.start, name: appt.name } };
    }
    case "find_appointments": {
      // Privacy: only show bookings that clearly belong to this caller.
      const name = str(input.name).toLowerCase().replace(/\s+/g, " ");
      const last4 = str(input.phone_last4).replace(/\D/g, "").slice(-4);
      const callerDigits = String(ctx.call.from || "").replace(/\D/g, "");
      const today = nowInZone(cfg.timezone).date;
      const digitsOf = (p) => String(p || "").replace(/\D/g, "");
      const hits = store.db.appointments.filter((a) => {
        if (a.status !== "booked" || a.start.slice(0, 10) < today) return false;
        const apptDigits = digitsOf(a.phone);
        const fromSameNumber = callerDigits.length >= 7 && apptDigits.length >= 7 && apptDigits.slice(-9) === callerDigits.slice(-9);
        const nameMatches = name.length >= 3 && a.name.toLowerCase().replace(/\s+/g, " ") === name;
        return fromSameNumber || (nameMatches && last4.length === 4 && apptDigits.endsWith(last4));
      });
      if (!hits.length) {
        return {
          result: {
            found: [],
            note: "Nothing matched. Bookings are only shared with their owner: ask for the exact full name on the booking and the last 4 digits of the phone number used to book.",
          },
        };
      }
      for (const a of hits) ctx.verified?.add(a.id);
      return { result: { found: hits.map((a) => ({ appointment_id: a.id, name: a.name, when: a.start, reason: a.reason })) } };
    }
    case "cancel_appointment": {
      const appt = store.db.appointments.find((a) => a.id === str(input.appointment_id));
      if (!appt || !ctx.verified?.has(appt.id)) {
        return { error: "Look the booking up with find_appointments first (it checks the caller owns it)." };
      }
      appt.status = "cancelled";
      store.save();
      ctx.note?.(`Cancelled ${appt.name}'s ${appt.start} appointment`);
      return { result: { cancelled: true, when: appt.start } };
    }
    case "take_message": {
      const msg = store.addMessage({
        name: str(input.name),
        callbackNumber: str(input.callback_number) || ctx.call.from || "",
        message: str(input.message),
        urgent: !!input.urgent,
        callId: ctx.call.id,
      });
      ctx.note?.(`Message from ${msg.name || "caller"}`);
      return { result: { saved: true } };
    }
    case "transfer_to_human": {
      if (!ctx.canTransfer) {
        return { error: "No one is available to take a transfer right now. Offer to take a message instead." };
      }
      return { result: { transferring: true }, action: { type: "transfer", reason: str(input.reason) } };
    }
    case "end_call": {
      return { result: { ending: true }, action: { type: "end", reason: str(input.reason) } };
    }
    default:
      return { error: `Unknown tool ${name}` };
  }
}
