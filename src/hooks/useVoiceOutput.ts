import { useCallback, useRef, useState } from 'react'
import { useAvatarSpeech } from './useAvatarSpeech'
import { useWebSpeech } from './useWebSpeech'
import type { UseLiveAvatarResult } from './useLiveAvatar'
import {
  otherVoiceProvider,
  readStoredVoiceProvider,
  storeVoiceProvider,
  type VoiceProvider,
} from '../services/voiceProvider'
import { selectVoiceView, toBrowserSource, type SpeechSource } from '../services/voiceRouting'
import { markVoicePerf } from '../utils/voicePerf'

export interface UseVoiceOutputOptions {
  /** The one live avatar. Used only by the Gemini TTS provider. */
  avatar: UseLiveAvatarResult
  /** The microphone is paused while ARIA speaks, with either provider. */
  onSpeakingStart?: () => void
  onSpeakingEnd?: () => void
}

export interface UseVoiceOutputResult extends SpeechSource {
  provider: VoiceProvider
  setProvider: (provider: VoiceProvider) => void
  webSpeechSupported: boolean
  speak: (text: string, messageId: string) => Promise<void>
  stopSpeaking: () => void
  clearError: () => void
}

/**
 * Sends each assistant reply to the selected voice. The text is the same either way;
 * only the engine changes. The two providers keep their own state, and switching
 * stops the outgoing one without replaying anything.
 *
 *   reply text -> gemini:    useAvatarSpeech (Gemini TTS -> LiveAvatar), unchanged
 *              -> webspeech: useWebSpeech (browser speech synthesis), no avatar, no Gemini
 */
export function useVoiceOutput({ avatar, onSpeakingStart, onSpeakingEnd }: UseVoiceOutputOptions): UseVoiceOutputResult {
  const [provider, setProviderState] = useState<VoiceProvider>(readStoredVoiceProvider)
  const providerRef = useRef(provider)

  const gemini = useAvatarSpeech({ avatar, onSpeakingStart, onSpeakingEnd })
  const browser = useWebSpeech({ onSpeakingStart, onSpeakingEnd })

  const { speak: speakGemini, stopSpeaking: stopGemini, clearError: clearGemini } = gemini
  const { speak: speakBrowser, stopSpeaking: stopBrowser, clearError: clearBrowser } = browser

  /** Stops one provider's speech. Does nothing for a provider that is not speaking. */
  const stopProvider = useCallback(
    (which: VoiceProvider) => {
      if (which === 'webspeech') stopBrowser()
      else stopGemini()
    },
    [stopBrowser, stopGemini]
  )

  const setProvider = useCallback(
    (next: VoiceProvider) => {
      const previous = providerRef.current
      if (next === previous) return
      // Whatever the outgoing provider is still saying stops now. Nothing is replayed.
      stopProvider(previous)
      providerRef.current = next
      setProviderState(next)
      storeVoiceProvider(next)
    },
    [stopProvider]
  )

  const speak = useCallback(
    (text: string, messageId: string): Promise<void> => {
      const selected = providerRef.current
      // One voice at a time: anything the other provider is still saying is stopped first.
      stopProvider(otherVoiceProvider(selected))
      if (selected === 'webspeech') {
        markVoicePerf(messageId, 'webSpeechSpeakCalled')
        return speakBrowser(text, messageId)
      }
      return speakGemini(text, messageId)
    },
    [speakBrowser, speakGemini, stopProvider]
  )

  // Stop and Clear stop both, so nothing from either provider outlives the conversation.
  const stopSpeaking = useCallback(() => {
    stopGemini()
    stopBrowser()
  }, [stopBrowser, stopGemini])

  const clearError = useCallback(() => {
    clearGemini()
    clearBrowser()
  }, [clearBrowser, clearGemini])

  const view = selectVoiceView(provider, gemini, toBrowserSource(browser))

  return {
    ...view,
    provider,
    setProvider,
    webSpeechSupported: browser.isSupported,
    speak,
    stopSpeaking,
    clearError,
  }
}
