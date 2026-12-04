import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { AvatarController } from '../services/liveAvatarController'
import type { AvatarAudioChannelStatus, AvatarSpeechEvent, AvatarStatus } from '../services/liveAvatarService'

export interface UseLiveAvatarResult {
  status: AvatarStatus
  /** Set while `status` is ERROR. */
  error: string | null
  /** A non-error message, for example when a Sandbox session ends on its own. */
  notice: string | null
  /** True while the browser blocks the avatar's sound (call `enableAudio` from a click). */
  audioBlocked: boolean
  /** Whether ARIA's voice can be sent to the avatar (`unavailable` = connected without an audio channel). */
  audioChannel: 'unknown' | 'available' | 'unavailable'
  /** Attach to the `<video>` element that shows the avatar. */
  videoRef: RefObject<HTMLVideoElement | null>
  start: () => Promise<void>
  stop: () => Promise<void>
  /**
   * The avatar's audio channel (Phase 2B). It always uses the one existing session;
   * nothing here ever creates a session.
   */
  getAudioChannelStatus: () => AvatarAudioChannelStatus
  speakAudio: (base64Pcm: string, signal?: AbortSignal) => Promise<void>
  interrupt: () => void
  enableAudio: () => Promise<void>
  subscribeSpeech: (listener: (event: AvatarSpeechEvent) => void) => () => void
}

/**
 * React binding for the live avatar state machine (see AvatarController).
 *
 * Nothing starts on mount, so Strict Mode's extra mount/unmount in development
 * cannot create a session. On unmount, or when the tab is closed, any session
 * is released and the server is asked to stop it.
 */
export function useLiveAvatar(): UseLiveAvatarResult {
  const [controller] = useState(() => new AvatarController())
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const videoRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    // Closing the tab: ask the server to stop the session without waiting for React.
    const onPageHide = () => controller.shutdown({ keepalive: true })
    window.addEventListener('pagehide', onPageHide)

    return () => {
      window.removeEventListener('pagehide', onPageHide)
      controller.shutdown()
    }
  }, [controller])

  const start = useCallback(() => controller.start(videoRef.current), [controller])
  const stop = useCallback(() => controller.stop(), [controller])
  const speakAudio = useCallback((base64Pcm: string, signal?: AbortSignal) => controller.speakAudio(base64Pcm, signal), [controller])
  const interrupt = useCallback(() => controller.interrupt(), [controller])
  const enableAudio = useCallback(() => controller.enableAudio(), [controller])

  return {
    ...snapshot,
    videoRef,
    start,
    stop,
    getAudioChannelStatus: controller.getAudioChannelStatus,
    speakAudio,
    interrupt,
    enableAudio,
    subscribeSpeech: controller.subscribeSpeech,
  }
}
