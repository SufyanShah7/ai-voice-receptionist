// Checks the "is this just her own voice coming back through the mic?" rule from public/app.js,
// using the exact code shipped to the browser.
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const grab = (start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error("couldn't find " + start);
  return src.slice(a, b + end.length);
};
const code = [
  grab("  const norm = (w) =>", ";\n"),
  grab("  function close(a, b) {", "\n  }\n"),
  grab("  function isEcho(text,", "\n  }\n"),
].join("\n");

const make = new Function("state", `
  let { agentFull, heard, lastAgentText, speaking } = state;
  const isSpeaking = () => speaking;
  const herRecently = () => true;
  ${code}
  return isEcho;
`);

const cases = [
  // her words coming back (from the screenshot): must be ignored
  ["Assalam o Alaikum! Thanks for calling Roshan Smile Clinic, this is Sofia. How can I help you today?", "Thanks for calling Roshan Smile Clinic. This is Sophia. How can I help you today?", true],
  ["Hi there! I'm Sofia, the receptionist here. Were you looking to book an appointment or did you have a question about our services?", "Were you looking to book an appointment or did you have a question about our services?", true],
  ["السلام علیکم! روشن سمائل کلینک میں کال کرنے کا شکریہ، میں صوفیہ بات کر رہی ہوں۔ میں آپ کی کیا مدد کر سکتی ہوں؟", "اسلام علیکم۔ روشن سمائل کلینک میں کال کرنے کا شکریہ، میں صوفیہ بات کر رہی ہوں۔ میں آپ کی کیا مدد کر سکتی ہوں؟", true],
  // real answers from the caller: must get through
  ["Were you looking to book an appointment or did you have a question about our services?", "Yes, I want to book an appointment", false],
  ["Were you looking to book an appointment or did you have a question about our services?", "I'd like to book an appointment for tomorrow", false],
  ["Which time suits you, ten or three?", "three please", false],
  ["Shall I book it for you?", "yes", false],
  ["کیا میں آپ کی اپائنٹمنٹ بک کر دوں؟", "جی ہاں، کل تین بجے کر دیں", false],
];
let failed = 0;
for (const [hers, heardText, expected] of cases) {
  const isEcho = make({ agentFull: "", heard: "", lastAgentText: hers, speaking: false });
  const got = isEcho(heardText);
  const ok = got === expected;
  if (!ok) failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${expected ? "ignore" : "accept"}: ${heardText}`);
}
assert.equal(failed, 0, `${failed} echo case(s) wrong`);
console.log("\necho rule: all cases correct\n");
