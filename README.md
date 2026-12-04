# ARIA – Voice-AI Business Assistant

![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8.4-646CFF?logo=vite&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4.3-06B6D4?logo=tailwindcss&logoColor=white)

An interactive, voice-enabled AI business assistant (**ARIA**) built for **Caelix Analytics** with **React**, **TypeScript**, **Vite**, **Tailwind CSS**, **Google Gemini**, and the **HeyGen LiveAvatar Web SDK**. ARIA answers grounded analytics questions from structured airline sales data, supports hands-free continuous Speech-to-Text, and speaks replies through either **Gemini TTS + LiveAvatar** (with automatic browser `<audio>` fallback) or the browser's **Web Speech API**.

---

## Table of Contents

- [Features](#features)
- [Architecture Overview](#architecture-overview)
- [Project Structure](#project-structure)
- [Getting Started](#getting-started)
- [Environment Variables](#environment-variables)
- [Available Scripts](#available-scripts)
- [Deployment](#deployment)
- [Tech Stack](#tech-stack)
- [License](#license)

---

## Features

- **Live Interactive Avatar (`@heygen/liveavatar-web-sdk`)**: Connects to a HeyGen LiveAvatar LITE session via server-issued session tokens and streams synchronized lip-sync audio through `repeatAudio()`.
- **Dual Voice Output Providers**:
  - **Gemini TTS (Default)**: Server-side `/api/gemini-tts` synthesis (`gemini-3.8-flash-lite-tts`, voice `Kore`) validated as 24 kHz / 16-bit / mono PCM, played through the LiveAvatar or automatically wrapped as WAV for browser `<audio>` fallback when the avatar is off or its audio channel is unavailable.
  - **Web Speech API**: Browser-native `SpeechSynthesis` option selectable from the chat header, with female English voice preference and independent playback controls.
- **Hands-Free Voice Input (Speech-to-Text)**: Continuous `en-US` `SpeechRecognition` with live interim transcription, automatic silence-based submission, duplicate-event guards, and automatic mic pause/resume while ARIA speaks.
- **Low-Latency Voice Pipeline**:
  - Fast-path single-segment synthesis for short replies (`<= 220` chars) and compact lead-segment sizing (`<= 180` chars) with one-ahead prefetch for multi-sentence responses.
  - Honest UI stage indicators (`Preparing voice...`, `ARIA is speaking...`, `Interrupted`) and dev-only `performance.now()` timing logs (`[voice-perf]`).
- **Guarded Analytics & Grounded Q&A**:
  - Classifies user intent (`CONVERSATIONAL`, `CONVERSATION_RECALL`, `IN_SCOPE`, `NEED_CLARIFICATION`, `OUT_OF_SCOPE`) before querying the Caelix Airline Sales dataset (`papaparse`).
  - Supports multi-turn follow-up resolution and in-session conversation recall without leaking raw records or fabricating unsupported metrics.
- **Dark & Light Theme**: Persistent theme toggle in the chat header (`localStorage` + `prefers-color-scheme` support) with zero-flash initial load.

---

## Architecture Overview

1. **Question Guard & Grounding** (`src/services/guardedChatService.ts`)
   `User Input (Text or STT)` → `classifyBusinessQuestion` → `processBusinessQuery` (deterministic JS calculations on CSV data) → `generateGroundedResponse` (Gemini).
2. **Voice Input** (`src/hooks/useSpeechRecognition.ts`, `src/services/speechRecognitionService.ts`)
   Captures continuous speech, displays interim transcripts, and dispatches finalized utterances through the same `handleSend` pipeline as typed messages.
3. **Voice Output Routing** (`src/hooks/useVoiceOutput.ts`)
   Routes assistant replies to either:
   - **Gemini TTS + LiveAvatar** (`useAvatarSpeech` → `SpeechResponseController` → `textSegmenter` → `/api/gemini-tts` → `audioProcessor` → `AvatarPlayback` / `BrowserAudioPlayer`)
   - **Web Speech API** (`useWebSpeech` → `WebSpeechController` → `webSpeechService`)
4. **Serverless Endpoints** (`api/`, `server/`)
   Keep `AVATAR_API_KEY`, `AVATAR_ID`, and server-side `GEMINI_API_KEY` out of the client bundle. Vite serves these handlers locally in `npm run dev`, and Vercel serves `api/` in production.

---

## Project Structure

```text
Voice-AI/
├── api/                         # Vercel serverless entrypoints (/api/gemini-tts, /api/liveavatar/*)
├── server/
│   ├── geminiTts/               # Server-side Gemini TTS config, API client, and request handler
│   └── liveavatar/              # Server-side LiveAvatar token/stop handlers and HTTP guards
├── public/                      # Static assets (favicon)
├── scripts/                     # Offline & live verification scripts (.mjs)
├── src/
│   ├── assets/                  # Avatar portrait and static media
│   ├── components/
│   │   ├── Avatar/              # AvatarPanel (video stream, status, audio unlock)
│   │   ├── Chat/                # ChatHeader, ChatPanel, ChatWindow, ChatInput, MessageBubble, VoiceProviderSelector
│   │   └── Layout/              # Responsive DashboardLayout
│   ├── data/                    # Caelix Airline Sales dataset (CSV)
│   ├── hooks/                   # useLiveAvatar, useAvatarSpeech, useWebSpeech, useVoiceOutput, useSpeechRecognition, useTheme
│   ├── pages/                   # Dashboard.tsx
│   ├── services/                # Gemini chat/TTS, guardrails, dataset query, LiveAvatar, audio queue, Web Speech
│   ├── styles/                  # Tailwind CSS v4 theme tokens & dark mode variables
│   ├── types/                   # Shared TypeScript interfaces
│   ├── utils/                   # audioProcessor, textSegmenter, voicePerf
│   ├── App.tsx                  # Root component
│   └── main.tsx                 # Entry point
├── .env.example                 # Environment variable template
├── index.html                   # HTML shell with pre-paint theme script
├── package.json                 # Dependencies and scripts
├── tsconfig.app.json            # App TypeScript configuration
└── vite.config.ts               # Vite & local API middleware configuration
```

---

## Getting Started

### Prerequisites

- **Node.js** `18+` (recommended `20+`)
- **npm**
- A modern Chromium/Safari browser (Chrome, Edge, or Safari) for Web Speech API `SpeechRecognition` and WebRTC LiveAvatar playback

### Installation

1. **Clone the repository**
   ```bash
   git clone <repository-url>
   cd Voice-AI
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Configure environment variables**
   ```bash
   cp .env.example .env
   ```
   Fill in your API keys in `.env` (see [Environment Variables](#environment-variables)). Never commit `.env` or `.env.local`.

4. **Start the development server**
   ```bash
   npm run dev
   ```
   Open the local URL printed by Vite (typically `http://localhost:5173`).

---

## Environment Variables

See [`.env.example`](.env.example) for the complete template:

| Variable | Scope | Required | Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `VITE_GEMINI_API_KEY` | Browser (dev) | Yes (for client chat) | — | Gemini API key used by the browser-side chat/query services during development |
| `GEMINI_API_KEY` | Server only | Recommended for prod | Falls back to `VITE_GEMINI_API_KEY` | Server-side Gemini API key read by `/api/gemini-tts` |
| `GEMINI_TTS_MODEL` | Server only | No | `gemini-3.8-flash-lite-tts` | Gemini TTS model ID |
| `GEMINI_TTS_VOICE` | Server only | No | `Kore` | Prebuilt Gemini TTS voice name |
| `AVATAR_ID` | Server only | Yes (for LiveAvatar) | — | HeyGen LiveAvatar ID (Sandbox avatar ID when Sandbox mode is active) |
| `AVATAR_API_KEY` | Server only | Yes (for LiveAvatar) | — | HeyGen LiveAvatar API key read by `/api/liveavatar/*` |

---

## Available Scripts

| Script | Command | Description |
| :--- | :--- | :--- |
| **Dev Server** | `npm run dev` | Start Vite dev server with HMR and local `/api/*` handlers |
| **Production Build** | `npm run build` | Run `tsc -b` type-checking and `vite build` to `dist/` |
| **Preview** | `npm run preview` | Preview the production `dist/` bundle locally |
| **Verify Data** | `npm run verify:data` | Validate Caelix Airline Sales CSV parsing and schema |
| **Verify Guardrail** | `npm run verify:guardrail` | Offline tests for business scope classification |
| **Verify Guardrail (Live)** | `npm run verify:guardrail:live` | Live Gemini API tests for business scope classification |
| **Verify Query** | `npm run verify:query` | Offline tests for dataset query planning and calculations |
| **Verify Query (Live)** | `npm run verify:query:live` | Live Gemini API tests for dataset query planning |
| **Verify Chat** | `npm run verify:chat` | Offline end-to-end tests for guarded chat, follow-ups, and recall |
| **Verify Chat (Live)** | `npm run verify:chat:live` | Live Gemini API tests for guarded chat scenarios |
| **Verify Avatar** | `npm run verify:avatar` | Offline tests for LiveAvatar session lifecycle and token handlers |
| **Verify Speech** | `npm run verify:speech` | Offline tests for PCM/WAV processing, SDK chunking, and `/api/gemini-tts` |
| **Verify Reliability** | `npm run verify:reliability` | Offline tests for segmentation, audio queue, fallback, and interruption |
| **Verify Voice Output** | `npm run verify:voice-output` | Offline tests for voice provider switching and Web Speech routing |
| **Verify Latency** | `node scripts/verify-voice-latency.mjs` | Offline tests for lead-segment fast-start, stage honesty, and perf tracing |

---

## Deployment

This project is structured for **Vercel** deployment:

1. Push the repository to GitHub (ensure `.env` and `.env.local` remain git-ignored).
2. Import the repository in **Vercel**.
3. Add all required keys (`AVATAR_ID`, `AVATAR_API_KEY`, `GEMINI_API_KEY`, and optionally `GEMINI_TTS_MODEL`, `GEMINI_TTS_VOICE`, `VITE_GEMINI_API_KEY`) under **Project → Settings → Environment Variables**.
4. Deploy with the default Vite build command (`npm run build`) and output directory (`dist`).

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Tailwind CSS v4, Lucide React
- **Build & Tooling**: Vite 8
- **AI & Voice**: Google GenAI SDK (`@google/genai`), Gemini Interactions TTS API, HeyGen LiveAvatar Web SDK (`@heygen/liveavatar-web-sdk` `0.0.20`), Web Speech API (`SpeechRecognition` & `SpeechSynthesis`)
- **Data Processing**: PapaParse (`papaparse`)

---

## License

This project is private and proprietary. All rights reserved.
