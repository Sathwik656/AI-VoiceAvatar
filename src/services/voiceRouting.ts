import type { PlaybackTarget, SpeechStage } from '../types/speech'
import type { VoiceProvider } from './voiceProvider'

/**
 * What the UI shows about the voice, whichever provider produced it. The Gemini
 * source comes from `useAvatarSpeech`; the browser source is built here from
 * `useWebSpeech`, so the chat and the avatar panel need no provider-specific code.
 */
export interface SpeechSource {
  stage: SpeechStage
  isSpeaking: boolean
  /** Where the voice plays: the avatar, or the browser. Null while nothing is playing. */
  target: PlaybackTarget | null
  currentSpeakingMessageId: string | null
  segmentNumber: number
  segmentCount: number
  speechError: string | null
  speechNotice: string | null
}

export interface BrowserSpeechState {
  stage: SpeechStage
  messageId: string | null
  error: string | null
}

/** The browser voice as a SpeechSource. It is one utterance, so there is one segment. */
export function toBrowserSource(state: BrowserSpeechState): SpeechSource {
  const isSpeaking = state.stage === 'speaking'
  return {
    stage: state.stage,
    isSpeaking,
    // The browser voice is never the avatar: `browser` keeps the avatar from showing as speaking.
    target: isSpeaking ? 'browser' : null,
    currentSpeakingMessageId: isSpeaking ? state.messageId : null,
    segmentNumber: 1,
    segmentCount: 1,
    speechError: state.error,
    speechNotice: null,
  }
}

/** The state of the selected provider only. The other provider's state is never shown. */
export function selectVoiceView(provider: VoiceProvider, gemini: SpeechSource, browser: SpeechSource): SpeechSource {
  return provider === 'webspeech' ? browser : gemini
}
