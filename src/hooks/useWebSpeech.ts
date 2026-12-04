import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { WebSpeechController } from '../services/webSpeechController'
import { createBrowserSpeechPort, isWebSpeechSupported } from '../services/webSpeechService'
import type { SpeechStage } from '../types/speech'

export interface UseWebSpeechOptions {
  /** The microphone is paused while the browser speaks. */
  onSpeakingStart?: () => void
  onSpeakingEnd?: () => void
}

export interface UseWebSpeechResult {
  stage: SpeechStage
  messageId: string | null
  error: string | null
  /** True only while the browser is speaking. */
  isSpeaking: boolean
  isSupported: boolean
  speak: (text: string, messageId: string) => Promise<void>
  stopSpeaking: () => void
  clearError: () => void
}

/** React binding for the browser's speech synthesis (see WebSpeechController). */
export function useWebSpeech({ onSpeakingStart, onSpeakingEnd }: UseWebSpeechOptions): UseWebSpeechResult {
  const callbacksRef = useRef({ onSpeakingStart, onSpeakingEnd })
  callbacksRef.current = { onSpeakingStart, onSpeakingEnd }

  const [controller] = useState(
    () =>
      new WebSpeechController({
        port: createBrowserSpeechPort(),
        onSpeakingStart: () => callbacksRef.current.onSpeakingStart?.(),
        onSpeakingEnd: () => callbacksRef.current.onSpeakingEnd?.(),
      })
  )
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

  // Unmount (or React Strict Mode's simulated unmount): stop speech and release timers.
  useEffect(() => () => controller.dispose(), [controller])

  const speak = useCallback(
    (text: string, messageId: string) => {
      controller.speak(text, messageId)
      return Promise.resolve()
    },
    [controller]
  )
  const stopSpeaking = useCallback(() => controller.stop(), [controller])
  const clearError = useCallback(() => controller.clearError(), [controller])

  return {
    stage: snapshot.stage,
    messageId: snapshot.messageId,
    error: snapshot.error,
    isSpeaking: snapshot.stage === 'speaking',
    isSupported: isWebSpeechSupported(),
    speak,
    stopSpeaking,
    clearError,
  }
}
