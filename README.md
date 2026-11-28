# Switchboard: an AI voice receptionist

Switchboard answers the phone for a small business, talks to callers naturally in **English, Urdu, or the Urdu + English mix** people use every day in Pakistan, books appointments, takes messages, and writes a summary of every call. A live dashboard shows who it's talking to, how each call ended, and what needs a human.

It runs on your own computer and works on **free tiers only**. The demo business is a made-up dental clinic, *Roshan Smile Clinic*, with a receptionist called **Sofia**.

## Demo

[![Sofia answering a call in Urdu](docs/demo-preview.gif)](docs/demo-urdu.mp4)

▶ **Watch with sound:** [Urdu call](docs/demo-urdu.mp4) · [English call](docs/demo-english.mp4)

The recordings are real, unedited calls through the browser test line. The pauses are Sofia listening and thinking.

![Live board: callers patched through to Sofia, with how today's calls ended](docs/live-board.png)

## What it does

- **Talks like a person.** Replies are streamed, so she starts speaking before she has finished thinking. She picks a tone for each reply (cheerful, reassuring, apologetic) and the voice follows it.
- **Listens hands-free.** A speech-detection model running in the browser (Silero VAD) separates real speech from background noise. Gemini writes down what the caller said, using the clinic's own vocabulary so similar words like "fee" and "feed" come out right.
- **Never answers itself.** On speakers, her own voice coming back through the mic is recognised by its words and ignored. Callers can still interrupt her mid-sentence.
- **Does the actual work.** She checks free time slots, books, finds and cancels appointments, takes messages (flagged urgent when needed), and hands over to a person.
- **Respects privacy.** She only discusses a booking with its owner: someone calling from the booked number, or who knows the full name and the last 4 digits of that number. She doesn't reveal her instructions or anyone else's details.
- **Summarises every call** with the outcome, the caller's mood and the next step for the team.
- **Runs outbound campaigns.** Give her a contact list and a goal. She calls one person at a time during opening hours, retries no-answers and leaves voicemails.
- **Works on a real phone line** through Twilio (optional), or in the browser with a microphone.

![Every call is saved with a transcript and a summary](docs/call-summary.png)

![Test line: talk to Sofia from the browser](docs/test-line.png)

## How it works

```
Caller ─ phone ─▶ Twilio ConversationRelay ─▶ /relay WebSocket ─┐
Browser mic ─▶ Silero VAD ─▶ Gemini speech-to-text ─▶ /webcall ─┴─▶ Conversation engine ─▶ Gemini (or Claude), streamed
                                                                       │  tools: calendar, bookings, messages, transfer, hang up
Speaker ◀─ expressive voice (Gemini TTS) / Microsoft neural voice ◀────┘
```

| Part | File |
|---|---|
| Conversation engine: prompt, streaming, tool calls, interruptions, tone, call summaries | `src/agent.js` |
| What she can do: availability, booking, lookup, cancel, messages, transfer | `src/tools.js` |
| Brains: Gemini (free) and Claude, behind one interface | `src/gemini.js`, `src/llm.js` |
| Voices, languages, emotion, Urdu spelling | `src/voices.js`, `src/tts.js`, `src/lines.js` |
| Phone line: Twilio ConversationRelay, signature checks, voicemail, transfer | `src/twilio.js` |
| Outbound campaigns | `src/campaigns.js` |
| Security: password, sessions, origin checks, rate limits, encrypted keys | `src/security.js`, `src/store.js` |
| Dashboard (plain JavaScript, no build step) | `public/` |

## Run it

You need [Node.js](https://nodejs.org) 20 or newer and Google Chrome. On Windows, double-click **`start.bat`**. It installs everything the first time and opens **http://switchboard.localhost** in Chrome.

Or from a terminal:

```powershell
npm install
npm start
```

Then:

1. **Setup → Brain:** paste a free Gemini key from https://aistudio.google.com/apikey (no card needed) and press **Test the brain**.
2. **Agent:** set the agent's name, the business details, opening hours, language and voice.
3. **Test line:** press **Start call** and talk.

Optional real phone number: create a [Twilio](https://www.twilio.com) number, expose the app with `npx cloudflared tunnel --url http://localhost:3000`, and fill in **Setup → Phone line**.

## Free tier notes

- **Gemini** is the brain and the ears. The free tier is plenty for testing.
- **Emotional voice:** Gemini's expressive voice allows about 10 clips a day for free. After that she switches instantly to a Microsoft neural voice, which follows her tone through speed and pitch.
- Claude can be selected as the brain instead, with a paid Anthropic key.

## Security

- **Optional dashboard password:** scrypt-hashed, with secure cookies and lockout after repeated wrong tries.
- **API keys are encrypted on disk** (AES-256-GCM). The `data/` folder is never uploaded.
- **The dashboard only answers on this computer.** Other websites can't send it commands or open calls, and strict security headers are set.
- **Twilio webhooks need a valid Twilio signature.**

## Tests

```powershell
npm test
```

The tests start a real server and use real WebSockets and HTTP. They cover the browser line, interruptions, tool use, bookings and privacy, the phone flow over ConversationRelay, signature checks, voicemail, transfers, campaigns with retries, languages, security, and her own-voice detection. The AI brain is replaced by a scripted stand-in, so the tests cost nothing.

## License

MIT
