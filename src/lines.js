// The fixed lines the agent says (greeting, outbound opener, voicemail) must be in the
// language she's set to speak: Urdu when Urdu (or the mix) is chosen, English when English.
// If the saved line is written in the other language, a matching version is used instead.
import { voiceFor } from "./voices.js";
import { geminiVoiceById } from "./tts.js";

const URDU_LETTERS = /[؀-ۿ]/;
const URDU_NAMES = { Sofia: "صوفیہ", "Roshan Smile Clinic": "روشن سمائل کلینک" };

function speakerGender(cfg) {
  if (cfg.voiceEngine === "gemini") return geminiVoiceById(cfg.geminiVoice)?.gender || "female";
  if (cfg.voiceEngine === "microsoft") return voiceFor(cfg)?.gender || "female";
  return "female";
}

export function lineTemplates(lang, agent, business, gender = "female") {
  const f = gender !== "male";
  const raha = f ? "رہی" : "رہا";
  const sakta = f ? "سکتی" : "سکتا";
  if (lang === "ur" || lang === "mix") {
    // Names written in Urdu letters so the whole greeting is Urdu (and reads naturally).
    agent = URDU_NAMES[agent] || agent;
    business = URDU_NAMES[business] || business;
    return {
      greeting: `السلام علیکم! ${business} میں کال کرنے کا شکریہ، میں ${agent} بات کر ${raha} ہوں۔ میں آپ کی کیا مدد کر ${sakta} ہوں؟`,
      outboundOpener: `السلام علیکم{name_part}، میں ${business} سے ${agent} بات کر ${raha} ہوں۔ کیا آپ کے پاس ایک منٹ ہے؟`,
      voicemailMessage: `السلام علیکم، میں ${business} سے ${agent} بات کر ${raha} ہوں۔ معذرت، آپ سے بات نہیں ہو سکی۔ جب موقع ملے تو ہمیں واپس کال کر لیجیے گا۔ شکریہ۔`,
    };
  }
  return {
    greeting: `Assalam o Alaikum! Thanks for calling ${business}, this is ${agent}. How can I help you today?`,
    outboundOpener: `Assalam o Alaikum{name_part}, this is ${agent} calling from ${business}. Do you have a quick minute?`,
    voicemailMessage: `Assalam o Alaikum, this is ${agent} from ${business}. Sorry we missed you. Please call us back when you have a moment. Thank you, and have a good day.`,
  };
}

// The line to actually say: the owner's own wording when it's in the right language,
// otherwise the ready-made line in that language.
export function lineFor(cfg, key) {
  const wantsUrdu = cfg.convLanguage === "ur" || cfg.convLanguage === "mix";
  const saved = String(cfg[key] || "").trim();
  if (saved && URDU_LETTERS.test(saved) === wantsUrdu) return saved;
  return lineTemplates(cfg.convLanguage, cfg.agentName, cfg.businessName, speakerGender(cfg))[key];
}
