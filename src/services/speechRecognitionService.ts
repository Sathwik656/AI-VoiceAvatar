export interface SpeechRecognitionAlternative {
  readonly transcript: string
  readonly confidence: number
}

export interface SpeechRecognitionResult {
  readonly isFinal: boolean
  readonly length: number
  item(index: number): SpeechRecognitionAlternative
  [index: number]: SpeechRecognitionAlternative
}

export interface SpeechRecognitionResultList {
  readonly length: number
  item(index: number): SpeechRecognitionResult
  [index: number]: SpeechRecognitionResult
}

export interface SpeechRecognitionEvent extends Event {
  readonly resultIndex: number
  readonly results: SpeechRecognitionResultList
}

export type SpeechRecognitionErrorCode =
  | 'no-speech'
  | 'aborted'
  | 'audio-capture'
  | 'network'
  | 'not-allowed'
  | 'service-not-allowed'
  | 'bad-grammar'
  | 'language-not-supported'
  | string

export interface SpeechRecognitionErrorEvent extends Event {
  readonly error: SpeechRecognitionErrorCode
  readonly message: string
}

export interface SpeechRecognitionInstance extends EventTarget {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  start(): void
  stop(): void
  abort(): void
  onstart: ((this: SpeechRecognitionInstance, ev: Event) => void) | null
  onend: ((this: SpeechRecognitionInstance, ev: Event) => void) | null
  onerror: ((this: SpeechRecognitionInstance, ev: SpeechRecognitionErrorEvent) => void) | null
  onresult: ((this: SpeechRecognitionInstance, ev: SpeechRecognitionEvent) => void) | null
  onaudiostart: ((this: SpeechRecognitionInstance, ev: Event) => void) | null
  onaudioend: ((this: SpeechRecognitionInstance, ev: Event) => void) | null
  onspeechstart: ((this: SpeechRecognitionInstance, ev: Event) => void) | null
  onspeechend: ((this: SpeechRecognitionInstance, ev: Event) => void) | null
}

export type SpeechRecognitionConstructor = new () => SpeechRecognitionInstance

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionConstructor
    webkitSpeechRecognition?: SpeechRecognitionConstructor
  }
}

export type SpeechRecognitionConfig = {
  lang?: string
  continuous?: boolean
  interimResults?: boolean
  maxAlternatives?: number
}

export type MappedSpeechError = {
  message: string
  fatal: boolean
}

export function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') {
    return null
  }
  return window.SpeechRecognition ?? window.webkitSpeechRecognition ?? null
}

export function isSpeechRecognitionSupported(): boolean {
  return getSpeechRecognitionConstructor() !== null
}

export function createSpeechRecognition(
  config: SpeechRecognitionConfig = {}
): SpeechRecognitionInstance {
  const RecognitionCtor = getSpeechRecognitionConstructor()

  if (!RecognitionCtor) {
    throw new Error(
      'Speech recognition is not supported in this browser. Please use Chrome, Edge, or Safari.'
    )
  }

  const recognition = new RecognitionCtor()
  recognition.lang = config.lang ?? 'en-US'
  recognition.continuous = config.continuous ?? true
  recognition.interimResults = config.interimResults ?? true
  recognition.maxAlternatives = config.maxAlternatives ?? 1

  return recognition
}

export function mapSpeechRecognitionError(
  errorCode: SpeechRecognitionErrorCode
): MappedSpeechError {
  switch (errorCode) {
    case 'not-allowed':
    case 'service-not-allowed':
      return {
        message:
          'Microphone permission was denied. Please allow microphone access in your browser settings.',
        fatal: true,
      }
    case 'audio-capture':
      return {
        message:
          'No microphone was detected or it is unavailable. Please check your audio device.',
        fatal: true,
      }
    case 'network':
      return {
        message:
          'A network error interrupted speech recognition. Please check your internet connection.',
        fatal: true,
      }
    case 'language-not-supported':
      return {
        message: 'English (en-US) speech recognition is not supported on this browser.',
        fatal: true,
      }
    case 'bad-grammar':
      return {
        message: 'Speech recognition failed due to a configuration error.',
        fatal: true,
      }
    case 'no-speech':
      return {
        message: 'No speech detected. Speak whenever you are ready.',
        fatal: false,
      }
    case 'aborted':
      return {
        message: '',
        fatal: false,
      }
    default:
      return {
        message: 'Speech recognition stopped unexpectedly. Please try again.',
        fatal: true,
      }
  }
}
