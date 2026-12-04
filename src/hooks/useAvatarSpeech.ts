import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { SpeechResponseController } from '../services/speechResponseController'
import { synthesizeSpeech } from '../services/geminiTTS'
import type { PlaybackTarget, ResponseId, SpeechStage } from '../types/speech'
import type { UseLiveAvatarResult } from './useLiveAvatar'

export interface UseAvatarSpeechOptions {
  /** The one live avatar. Its existing session is reused; nothing new is opened. */
  avatar: UseLiveAvatarResult
  /** ARIA starts / stops producing speech (the microphone is paused in between). */
  onSpeakingStart?: () => void
  onSpeakingEnd?: () => void
}

export interface UseAvatarSpeechResult {
  stage: SpeechStage
  /** True while audio is being generated or played (avatar or browser). */
  isSpeaking: boolean
  /** Where the current segment plays; null while audio is being generated. */
  target: PlaybackTarget | null
  responseId: ResponseId | null
  currentSpeakingMessageId: string | null
  /** 1-based number of the segment in progress, and how many there are (1 for a short reply). */
  segmentNumber: number
  segmentCount: number
  speechError: string | null
  /** Non-error information, e.g. "speaking through your browser". */
  speechNotice: string | null
  speak: (text: string, messageId: string) => Promise<void>
  stopSpeaking: () => void
  clearError: () => void
}

/**
 * React binding for ARIA's voice: Gemini text-to-speech, played by the live avatar
 * when it can take audio and by the browser otherwise (see SpeechResponseController).
 */
export function useAvatarSpeech({ avatar, onSpeakingStart, onSpeakingEnd }: UseAvatarSpeechOptions): UseAvatarSpeechResult {
  const avatarRef = useRef(avatar)
  avatarRef.current = avatar
  const callbacksRef = useRef({ onSpeakingStart, onSpeakingEnd })
  callbacksRef.current = { onSpeakingStart, onSpeakingEnd }

  const [controller] = useState(
    () =>
      new SpeechResponseController({
        avatar: {
          getAudioChannelStatus: () => avatarRef.current.getAudioChannelStatus(),
          speakAudio: (base64Pcm, signal) => avatarRef.current.speakAudio(base64Pcm, signal),
          interrupt: () => avatarRef.current.interrupt(),
          subscribeSpeech: (listener) => avatarRef.current.subscribeSpeech(listener),
        },
        isAvatarConnected: () => avatarRef.current.status === 'CONNECTED',
        synthesize: (text, signal, meta) =>
          synthesizeSpeech(text, {
            signal,
            prepared: meta?.prepared,
            perfId: meta?.messageId,
          }),
        onSpeakingStart: () => callbacksRef.current.onSpeakingStart?.(),
        onSpeakingEnd: () => callbacksRef.current.onSpeakingEnd?.(),
      })
  )
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

  useEffect(() => {
    const detach = controller.attach()
    return () => {
      detach()
      controller.dispose()
    }
  }, [controller])

  // The avatar session ended (Stop Avatar, Sandbox timeout, lost connection): stop what was being
  // sent to it and finish the response in the browser. Only a CONNECTED -> not CONNECTED change counts:
  // CONNECTING (a new session starting) must not disturb a response the browser is already playing.
  const avatarStatus = avatar.status
  const previousStatus = useRef(avatarStatus)
  useEffect(() => {
    if (previousStatus.current === 'CONNECTED' && avatarStatus !== 'CONNECTED') controller.avatarDisconnected()
    previousStatus.current = avatarStatus
  }, [avatarStatus, controller])

  const speak = useCallback((text: string, messageId: string) => controller.speak(text, messageId), [controller])
  const stopSpeaking = useCallback(() => controller.stop(), [controller])
  const clearError = useCallback(() => controller.clearError(), [controller])

  const isSpeaking = snapshot.stage === 'generating_audio' || snapshot.stage === 'speaking'

  return {
    stage: snapshot.stage,
    isSpeaking,
    target: snapshot.target,
    responseId: snapshot.responseId,
    currentSpeakingMessageId: isSpeaking ? snapshot.messageId : null,
    segmentNumber: snapshot.segmentNumber,
    segmentCount: snapshot.segmentCount,
    speechError: snapshot.error,
    speechNotice: snapshot.notice,
    speak,
    stopSpeaking,
    clearError,
  }
}
