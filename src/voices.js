// Free natural voices (Microsoft Edge neural text-to-speech) and the languages the agent speaks.
import { EdgeTTS } from "node-edge-tts";
import { geminiVoiceById } from "./tts.js";

export const LANGUAGES = {
  en: { label: "English", listen: "en-US" },
  ur: { label: "Urdu", listen: "ur-PK" },
  mix: { label: "Urdu + English mix", listen: "ur-PK" },
};

export const VOICES = [
  { id: "en-US-AvaNeural", label: "Ava (American, female)", lang: "en", gender: "female" },
  { id: "en-US-AndrewNeural", label: "Andrew (American, male)", lang: "en", gender: "male" },
  { id: "en-US-EmmaNeural", label: "Emma (American, female)", lang: "en", gender: "female" },
  { id: "en-US-BrianNeural", label: "Brian (American, male)", lang: "en", gender: "male" },
  { id: "en-GB-SoniaNeural", label: "Sonia (British, female)", lang: "en", gender: "female" },
  { id: "en-GB-RyanNeural", label: "Ryan (British, male)", lang: "en", gender: "male" },
  { id: "en-IN-NeerjaNeural", label: "Neerja (South Asian English, female)", lang: "en", gender: "female" },
  { id: "en-IN-PrabhatNeural", label: "Prabhat (South Asian English, male)", lang: "en", gender: "male" },
  { id: "ur-PK-UzmaNeural", label: "Uzma (Urdu, female)", lang: "ur", gender: "female" },
  { id: "ur-PK-AsadNeural", label: "Asad (Urdu, male)", lang: "ur", gender: "male" },
];

export const voiceById = (id) => VOICES.find((v) => v.id === id);

// The voice actually used: the chosen one if it fits the language, otherwise a sensible default.
export function voiceFor(cfg) {
  const v = voiceById(cfg.webVoice);
  const wantUrdu = cfg.convLanguage === "ur" || cfg.convLanguage === "mix";
  if (v && (v.lang === "ur") === wantUrdu) return v;
  return wantUrdu ? VOICES.find((x) => x.id === "ur-PK-UzmaNeural") : VOICES[0];
}

// An Urdu voice reads your words aloud and stumbles over English letters, so everything is
// written in Urdu script, including English words, spelled the way Pakistanis say them.
const URDU_SPELLING =
  "Write every word in Urdu script, never Roman Urdu and never English letters, because an Urdu voice reads your words aloud and mispronounces English letters. Write English words the way people in Pakistan say them, in Urdu script: اپائنٹمنٹ, بکنگ, کنفرم, چیک اپ, ٹائم, کلینک, ڈاکٹر, فیس, ٹیسٹ. Write names in Urdu script too.";

export function languageRules(cfg) {
  const g = cfg.voiceEngine === "gemini" ? geminiVoiceById(cfg.geminiVoice) : null;
  const v = g || voiceFor(cfg);
  const verb = v.gender === "male" ? 'masculine forms ("رہا ہوں", "سکتا ہوں")' : 'feminine forms ("رہی ہوں", "سکتی ہوں")';
  switch (cfg.convLanguage) {
    case "ur":
      return `Language: speak Urdu. ${URDU_SPELLING} Use polite "آپ". You speak as a ${v.gender === "male" ? "man" : "woman"}, so use ${verb}. Say times and numbers in Urdu words, like "دس بجے". If the caller only speaks English, switch to simple English.`;
    case "mix":
      return `Language: talk the way people in Pakistan naturally do on the phone: Urdu with everyday English words mixed in (appointment, booking, confirm, time slot). ${URDU_SPELLING} Use polite "آپ". You speak as a ${v.gender === "male" ? "man" : "woman"}, so use ${verb}. If the caller only speaks English, reply in English.`;
    default:
      return "Language: speak English. If the caller speaks Urdu, you may answer in simple Urdu written in Urdu script.";
  }
}

// ---- synthesis, with a small cache so greetings and repeated lines are instant
const cache = new Map();
const CACHE_MAX = 80;

// The standard voice can't act, but speed and pitch can carry the tone the agent picked.
export function prosodyFor(mood = "") {
  const m = String(mood).toLowerCase();
  if (/sorry|apolog|sad|concern|empath|sympath/.test(m)) return { rate: "-7%", pitch: "-4Hz" };
  if (/calm|reassur|gentle|soft|patient|serious/.test(m)) return { rate: "-5%", pitch: "-2Hz" };
  if (/excit|thrill|delight/.test(m)) return { rate: "+9%", pitch: "+14Hz" };
  if (/cheer|happy|upbeat|bright|warm|welcom|friendly|glad/.test(m)) return { rate: "+5%", pitch: "+9Hz" };
  return { rate: "+2%", pitch: "+4Hz" };
}

export async function* synthesize(text, voiceId, { rate = "default", pitch = "default" } = {}) {
  const key = `${voiceId}|${rate}|${pitch}|${text}`;
  if (cache.has(key)) {
    yield cache.get(key);
    return;
  }
  const tts = new EdgeTTS({
    voice: voiceId,
    lang: voiceId.slice(0, 5),
    outputFormat: "audio-24khz-48kbitrate-mono-mp3",
    timeout: 15000,
    rate,
    pitch,
  });
  const parts = [];
  for await (const chunk of tts.streamAudio(text)) {
    if (!Buffer.isBuffer(chunk)) continue;
    parts.push(chunk);
    yield chunk;
  }
  cache.set(key, Buffer.concat(parts));
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}
