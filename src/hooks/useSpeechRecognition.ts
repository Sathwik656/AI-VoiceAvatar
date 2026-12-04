import { useCallback, useEffect, useRef, useState } from 'react'
import {
  createSpeechRecognition,
  isSpeechRecognitionSupported,
  mapSpeechRecognitionError,
  type SpeechRecognitionErrorEvent,
  type SpeechRecognitionEvent,
  type SpeechRecognitionInstance,
} from '../services/speechRecognitionService'

export type UseSpeechRecognitionOptions = {
  onFinalTranscript: (transcript: string) => void | Promise<void>
  isProcessing?: boolean
  lang?: string
  silenceTimeoutMs?: number
}

export type UseSpeechRecognitionReturn = {
  isListening: boolean
  isRecognizing: boolean
  isListeningPaused: boolean
  transcript: string
  interimTranscript: string
  speechRecognitionError: string | null
  isSupported: boolean
  startListening: () => void
  stopListening: () => void
  pauseListening: () => void
  resumeListening: () => void
  toggleListening: () => void
  clearError: () => void
}

const DEFAULT_SILENCE_TIMEOUT_MS = 900
const RESTART_DELAY_MS = 150
const RAPID_END_THRESHOLD_MS = 300
const MAX_CONSECUTIVE_RAPID_ENDS = 3
const MAX_CONSECUTIVE_NO_SPEECH = 3
const DUPLICATE_SUBMISSION_WINDOW_MS = 300

export function useSpeechRecognition({
  onFinalTranscript,
  isProcessing = false,
  lang = 'en-US',
  silenceTimeoutMs = DEFAULT_SILENCE_TIMEOUT_MS,
}: UseSpeechRecognitionOptions): UseSpeechRecognitionReturn {
  const isSupported = isSpeechRecognitionSupported()

  const [isListening, setIsListening] = useState(false)
  const [isRecognizing, setIsRecognizing] = useState(false)
  const [isListeningPaused, setIsListeningPaused] = useState(false)
  const [transcript, setTranscript] = useState('')
  const [interimTranscript, setInterimTranscript] = useState('')
  const [speechRecognitionError, setSpeechRecognitionError] = useState<string | null>(null)

  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null)
  const shouldKeepListeningRef = useRef(false)
  const isPausedRef = useRef(false)
  const fatalErrorRef = useRef(false)
  const isSubmittingRef = useRef(false)
  const isProcessingRef = useRef(isProcessing)
  const onFinalTranscriptRef = useRef(onFinalTranscript)

  const processedIndicesRef = useRef<Set<number>>(new Set())
  const pendingFinalTranscriptRef = useRef('')
  const currentInterimRef = useRef('')
  const silenceTimerRef = useRef<number | null>(null)
  const restartTimerRef = useRef<number | null>(null)
  const sessionStartTimeRef = useRef(0)
  const hadActivityInSessionRef = useRef(false)
  const rapidEndCountRef = useRef(0)
  const noSpeechCountRef = useRef(0)
  const lastSubmittedRef = useRef<{ text: string; timestamp: number } | null>(null)

  useEffect(() => {
    onFinalTranscriptRef.current = onFinalTranscript
  }, [onFinalTranscript])

  useEffect(() => {
    isProcessingRef.current = isProcessing
  }, [isProcessing])

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current !== null) {
      window.clearTimeout(silenceTimerRef.current)
      silenceTimerRef.current = null
    }
  }, [])

  const clearRestartTimer = useCallback(() => {
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current)
      restartTimerRef.current = null
    }
  }, [])

  const resetTranscriptState = useCallback(() => {
    pendingFinalTranscriptRef.current = ''
    currentInterimRef.current = ''
    setTranscript('')
    setInterimTranscript('')
  }, [])

  const flushTranscript = useCallback(() => {
    clearSilenceTimer()

    if (isProcessingRef.current || isSubmittingRef.current) {
      return
    }

    const finalText = pendingFinalTranscriptRef.current.trim()
    if (!finalText) {
      return
    }

    const now = Date.now()
    if (
      lastSubmittedRef.current &&
      lastSubmittedRef.current.text === finalText &&
      now - lastSubmittedRef.current.timestamp < DUPLICATE_SUBMISSION_WINDOW_MS
    ) {
      resetTranscriptState()
      return
    }

    lastSubmittedRef.current = { text: finalText, timestamp: now }
    isSubmittingRef.current = true
    resetTranscriptState()

    Promise.resolve(onFinalTranscriptRef.current(finalText)).finally(() => {
      isSubmittingRef.current = false
    })
  }, [clearSilenceTimer, resetTranscriptState])

  const scheduleSilenceFlush = useCallback(
    (delayMs: number = silenceTimeoutMs) => {
      clearSilenceTimer()
      if (!pendingFinalTranscriptRef.current.trim()) {
        return
      }
      silenceTimerRef.current = window.setTimeout(() => {
        silenceTimerRef.current = null
        if (!currentInterimRef.current.trim()) {
          flushTranscript()
        }
      }, delayMs)
    },
    [clearSilenceTimer, flushTranscript, silenceTimeoutMs]
  )

  useEffect(() => {
    if (
      !isProcessing &&
      shouldKeepListeningRef.current &&
      pendingFinalTranscriptRef.current.trim() &&
      !currentInterimRef.current.trim()
    ) {
      scheduleSilenceFlush(250)
    }
  }, [isProcessing, scheduleSilenceFlush])

  const teardownInstance = useCallback(
    (abort = false) => {
      clearSilenceTimer()
      clearRestartTimer()

      const instance = recognitionRef.current
      recognitionRef.current = null

      if (!instance) return

      instance.onstart = null
      instance.onaudiostart = null
      instance.onspeechstart = null
      instance.onspeechend = null
      instance.onresult = null
      instance.onerror = null
      instance.onend = null

      try {
        if (abort) {
          instance.abort()
        } else {
          instance.stop()
        }
      } catch {
        // Ignore errors when stopping an already-ended recognition instance
      }
    },
    [clearRestartTimer, clearSilenceTimer]
  )

  const startSession = useCallback(() => {
    if (!shouldKeepListeningRef.current || fatalErrorRef.current || isPausedRef.current) {
      return
    }

    if (recognitionRef.current !== null) {
      return
    }

    let instance: SpeechRecognitionInstance
    try {
      instance = createSpeechRecognition({
        lang,
        continuous: true,
        interimResults: true,
        maxAlternatives: 1,
      })
    } catch (err) {
      shouldKeepListeningRef.current = false
      fatalErrorRef.current = true
      setIsListening(false)
      setIsRecognizing(false)
      setSpeechRecognitionError(
        err instanceof Error
          ? err.message
          : 'Speech recognition is not supported in this browser.'
      )
      return
    }

    recognitionRef.current = instance
    processedIndicesRef.current.clear()
    sessionStartTimeRef.current = Date.now()
    hadActivityInSessionRef.current = false

    // Diagnostics: the browser reports each step of capture. Logged (never the words)
    // so "no speech detected" can be traced to the step that did not happen.
    let audioCaptureStarted = false

    instance.onstart = () => {
      if (recognitionRef.current !== instance) return
      console.info('[stt] recognition started')
      setIsListening(true)
    }

    instance.onaudiostart = () => {
      if (recognitionRef.current !== instance) return
      audioCaptureStarted = true
      console.info('[stt] the browser is capturing microphone audio')
    }

    instance.onspeechstart = () => {
      if (recognitionRef.current !== instance) return
      console.info('[stt] speech detected')
      clearSilenceTimer()
      hadActivityInSessionRef.current = true
      rapidEndCountRef.current = 0
      noSpeechCountRef.current = 0
      setIsRecognizing(true)
      setSpeechRecognitionError(null)
    }

    instance.onspeechend = () => {
      if (recognitionRef.current !== instance) return
      setIsRecognizing(false)
      if (pendingFinalTranscriptRef.current.trim() && !currentInterimRef.current.trim()) {
        scheduleSilenceFlush(350)
      }
    }

    instance.onresult = (event: SpeechRecognitionEvent) => {
      if (recognitionRef.current !== instance) return

      hadActivityInSessionRef.current = true
      rapidEndCountRef.current = 0
      noSpeechCountRef.current = 0
      setSpeechRecognitionError(null)

      let interimChunk = ''
      let receivedNewFinal = false

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]
        if (!result || result.length === 0) continue

        const text = result[0]?.transcript ?? ''
        if (result.isFinal) {
          if (!processedIndicesRef.current.has(i)) {
            processedIndicesRef.current.add(i)
            const trimmed = text.trim()
            if (trimmed) {
              pendingFinalTranscriptRef.current = pendingFinalTranscriptRef.current
                ? `${pendingFinalTranscriptRef.current} ${trimmed}`
                : trimmed
              receivedNewFinal = true
            }
          }
        } else {
          interimChunk += text
        }
      }

      const trimmedInterim = interimChunk.trim()
      currentInterimRef.current = trimmedInterim
      setInterimTranscript(trimmedInterim)
      setTranscript(pendingFinalTranscriptRef.current)
      setIsRecognizing(Boolean(trimmedInterim))

      if (trimmedInterim) {
        // User is still speaking; wait until interim speech finalizes
        clearSilenceTimer()
      } else if (receivedNewFinal || pendingFinalTranscriptRef.current.trim()) {
        scheduleSilenceFlush()
      }
    }

    instance.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (recognitionRef.current !== instance) return

      const mapped = mapSpeechRecognitionError(event.error)

      if (event.error === 'aborted') {
        return
      }
      console.warn(
        `[stt] error: ${event.error} (audio capture ${audioCaptureStarted ? 'was' : 'was NOT'} started)`
      )

      if (event.error === 'no-speech') {
        setIsRecognizing(false)
        if (isProcessingRef.current) {
          return
        }
        noSpeechCountRef.current += 1
        if (noSpeechCountRef.current >= MAX_CONSECUTIVE_NO_SPEECH) {
          fatalErrorRef.current = true
          shouldKeepListeningRef.current = false
          clearSilenceTimer()
          clearRestartTimer()
          setIsListening(false)
          setSpeechRecognitionError(
            'No speech detected. Click the microphone to start listening again.'
          )
        } else {
          // Capture was running but no sound reached it: the input device is the usual cause.
          setSpeechRecognitionError(
            audioCaptureStarted
              ? 'No speech detected. The microphone is on but heard nothing: check that the right input device is selected and not muted (Windows sound settings and the browser site settings).'
              : mapped.message
          )
        }
        return
      }

      if (mapped.fatal) {
        fatalErrorRef.current = true
        shouldKeepListeningRef.current = false
        clearSilenceTimer()
        clearRestartTimer()
        setIsListening(false)
        setIsRecognizing(false)
        setSpeechRecognitionError(mapped.message)
      } else if (mapped.message) {
        setSpeechRecognitionError(mapped.message)
      }
    }

    instance.onend = () => {
      if (recognitionRef.current !== instance) return

      recognitionRef.current = null
      setIsRecognizing(false)

      // Temporary TTS pause: keep listening intent, do not auto-restart yet
      if (isPausedRef.current) {
        return
      }

      if (shouldKeepListeningRef.current && pendingFinalTranscriptRef.current.trim()) {
        flushTranscript()
      }

      const sessionDuration = Date.now() - sessionStartTimeRef.current
      if (!hadActivityInSessionRef.current && sessionDuration < RAPID_END_THRESHOLD_MS) {
        rapidEndCountRef.current += 1
      } else {
        rapidEndCountRef.current = 0
      }

      if (rapidEndCountRef.current >= MAX_CONSECUTIVE_RAPID_ENDS) {
        fatalErrorRef.current = true
        shouldKeepListeningRef.current = false
        setIsListening(false)
        setSpeechRecognitionError(
          'Speech recognition ended unexpectedly. Please check your microphone and try again.'
        )
        return
      }

      if (shouldKeepListeningRef.current && !fatalErrorRef.current) {
        clearRestartTimer()
        restartTimerRef.current = window.setTimeout(() => {
          restartTimerRef.current = null
          startSession()
        }, RESTART_DELAY_MS)
      } else {
        setIsListening(false)
      }
    }

    try {
      instance.start()
    } catch (err) {
      if (recognitionRef.current === instance) {
        recognitionRef.current = null
      }
      shouldKeepListeningRef.current = false
      fatalErrorRef.current = true
      setIsListening(false)
      setIsRecognizing(false)
      setSpeechRecognitionError(
        err instanceof Error
          ? err.message
          : 'Unable to start speech recognition. Please try again.'
      )
    }
  }, [clearRestartTimer, clearSilenceTimer, flushTranscript, lang, scheduleSilenceFlush])

  const startListening = useCallback(() => {
    if (!isSupported) {
      setSpeechRecognitionError(
        'Speech recognition is not supported in this browser. Please use Chrome, Edge, or Safari.'
      )
      return
    }

    if (shouldKeepListeningRef.current || recognitionRef.current !== null) {
      return
    }

    fatalErrorRef.current = false
    isPausedRef.current = false
    rapidEndCountRef.current = 0
    noSpeechCountRef.current = 0
    shouldKeepListeningRef.current = true
    setIsListeningPaused(false)
    setSpeechRecognitionError(null)
    resetTranscriptState()
    setIsListening(true)
    startSession()
  }, [isSupported, resetTranscriptState, startSession])

  const stopListening = useCallback(() => {
    shouldKeepListeningRef.current = false
    isPausedRef.current = false
    fatalErrorRef.current = false
    rapidEndCountRef.current = 0
    noSpeechCountRef.current = 0
    teardownInstance(false)
    resetTranscriptState()
    setIsListening(false)
    setIsListeningPaused(false)
    setIsRecognizing(false)
  }, [resetTranscriptState, teardownInstance])

  /**
   * Temporarily stop capturing audio without ending the user's listening session.
   * Used while ARIA is speaking so TTS is not transcribed as a new question.
   */
  const pauseListening = useCallback(() => {
    if (!shouldKeepListeningRef.current || isPausedRef.current) {
      return
    }

    isPausedRef.current = true
    setIsListeningPaused(true)
    clearSilenceTimer()
    clearRestartTimer()
    resetTranscriptState()
    teardownInstance(true)
    setIsRecognizing(false)
  }, [clearRestartTimer, clearSilenceTimer, resetTranscriptState, teardownInstance])

  /**
   * Resume recognition only if the user still has an active listening session
   * and has not manually stopped the microphone / hit a fatal error.
   */
  const resumeListening = useCallback(() => {
    if (!shouldKeepListeningRef.current || fatalErrorRef.current) {
      isPausedRef.current = false
      setIsListeningPaused(false)
      return
    }

    if (!isPausedRef.current) {
      return
    }

    isPausedRef.current = false
    setIsListeningPaused(false)
    setIsListening(true)
    startSession()
  }, [startSession])

  const toggleListening = useCallback(() => {
    if (shouldKeepListeningRef.current || isListening) {
      stopListening()
    } else {
      startListening()
    }
  }, [isListening, startListening, stopListening])

  const clearError = useCallback(() => {
    setSpeechRecognitionError(null)
  }, [])

  useEffect(() => {
    return () => {
      shouldKeepListeningRef.current = false
      isPausedRef.current = false
      teardownInstance(true)
    }
  }, [teardownInstance])

  return {
    isListening,
    isRecognizing,
    isListeningPaused,
    transcript,
    interimTranscript,
    speechRecognitionError,
    isSupported,
    startListening,
    stopListening,
    pauseListening,
    resumeListening,
    toggleListening,
    clearError,
  }
}
