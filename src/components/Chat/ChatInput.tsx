import { AlertCircle, Info, Mic, SendHorizontal, Sparkles, Volume2, X } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import type { PlaybackTarget, VoiceStage } from '../../types/speech'

type ChatInputProps = {
  /** Message to send when user submits */
  onSend: (message: string) => void
  /** Toggle automatic Speech-to-Text listening */
  onMicClick?: () => void
  /** Dismiss speech recognition error banner */
  onClearSpeechError?: () => void
  disabled?: boolean
  isListening?: boolean
  isRecognizing?: boolean
  isListeningPaused?: boolean
  transcript?: string
  interimTranscript?: string
  speechRecognitionError?: string | null
  isSpeechSupported?: boolean
  isSpeaking?: boolean
  isSpeechPaused?: boolean
  /** Which part of the reply is in progress (text, voice generation, avatar speaking). */
  voiceStage?: VoiceStage
  /** Where the voice plays (avatar or browser); null while audio is being generated. */
  voiceTarget?: PlaybackTarget | null
  speechError?: string | null
  /** Non-error information about the voice (e.g. it is playing in the browser). */
  speechNotice?: string | null
  onClearVoiceError?: () => void
}

function ChatInput({
  onSend,
  onMicClick,
  onClearSpeechError,
  disabled = false,
  isListening = false,
  isRecognizing = false,
  isListeningPaused = false,
  transcript = '',
  interimTranscript = '',
  speechRecognitionError = null,
  isSpeechSupported = true,
  isSpeaking = false,
  isSpeechPaused = false,
  voiceStage = 'idle',
  voiceTarget = null,
  speechError = null,
  speechNotice = null,
  onClearVoiceError,
}: ChatInputProps) {
  const [input, setInput] = useState('')

  const liveTranscript = [transcript, interimTranscript].filter(Boolean).join(' ').trim()
  const isMicDisabled = !onMicClick || (disabled && !isListening)
  const showListeningBanner = isListening && !isSpeaking
  // Writing the answer, making its voice, and playing it are three different things.
  const speakingLabel =
    voiceStage === 'generating_audio'
      ? 'Preparing voice...'
      : voiceTarget === 'browser'
        ? 'ARIA is speaking through your browser...'
        : 'ARIA is speaking...'

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = input.trim()
    if (!trimmed || disabled) return
    onSend?.(trimmed)
    setInput('')
  }

  return (
    <div className="border-t border-slate-100 bg-panel px-4 py-4 transition-colors duration-200 sm:px-6 dark:border-slate-800">
      {speechRecognitionError ? (
        <div
          role="alert"
          className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="size-4 shrink-0 text-rose-500 dark:text-rose-400" aria-hidden />
            <span className="break-words">{speechRecognitionError}</span>
          </div>
          {onClearSpeechError ? (
            <button
              type="button"
              onClick={onClearSpeechError}
              aria-label="Dismiss voice input error"
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg text-rose-500 transition-colors hover:bg-rose-100 hover:text-rose-700 dark:text-rose-400 dark:hover:bg-rose-900/50 dark:hover:text-rose-200"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}

      {speechError ? (
        <div
          role="alert"
          className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="size-4 shrink-0 text-amber-500 dark:text-amber-400" aria-hidden />
            <span className="break-words">{speechError}</span>
          </div>
          {onClearVoiceError ? (
            <button
              type="button"
              onClick={onClearVoiceError}
              aria-label="Dismiss speech playback error"
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg text-amber-600 transition-colors hover:bg-amber-100 hover:text-amber-800 dark:text-amber-400 dark:hover:bg-amber-900/50 dark:hover:text-amber-200"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}

      {speechNotice && !speechError ? (
        <div
          role="status"
          className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-300"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Info className="size-4 shrink-0 text-slate-400 dark:text-slate-500" aria-hidden />
            <span className="break-words">{speechNotice}</span>
          </div>
          {onClearVoiceError ? (
            <button
              type="button"
              onClick={onClearVoiceError}
              aria-label="Dismiss voice notice"
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
      ) : null}

      {isSpeaking || voiceStage === 'interrupted' ? (
        <div
          aria-live="polite"
          className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-brand-100 bg-brand-50/70 px-3.5 py-2.5 text-xs dark:border-brand-800/70 dark:bg-brand-950/70"
        >
          <div className="flex items-center gap-2 font-medium text-brand-800 dark:text-brand-200">
            <Volume2 className="size-3.5 text-brand-600 dark:text-brand-400" aria-hidden />
            <span>
              {voiceStage === 'interrupted'
                ? 'ARIA speech interrupted'
                : isSpeechPaused
                  ? 'ARIA speech paused'
                  : speakingLabel}
            </span>
          </div>
          {isListening || isListeningPaused ? (
            <span className="text-[11px] text-brand-600/80 dark:text-brand-300/90">Mic resumes after speech</span>
          ) : null}
        </div>
      ) : null}

      {showListeningBanner ? (
        <div
          aria-live="polite"
          className="mb-2.5 flex flex-col gap-1 rounded-xl border border-brand-100 bg-brand-50/70 px-3.5 py-2.5 text-xs dark:border-brand-800/70 dark:bg-brand-950/70"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium text-brand-800 dark:text-brand-200">
              {disabled ? (
                <>
                  <Sparkles className="size-3.5 animate-pulse text-brand-600 dark:text-brand-400" aria-hidden />
                  <span>Processing recognized question...</span>
                </>
              ) : (
                <>
                  <span className="relative flex size-2.5" aria-hidden>
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-rose-400 opacity-75" />
                    <span className="relative inline-flex size-2.5 rounded-full bg-rose-500" />
                  </span>
                  <span>
                    {isRecognizing || liveTranscript
                      ? 'Listening — capturing speech...'
                      : 'Listening — speak now...'}
                  </span>
                </>
              )}
            </div>
            <span className="text-[11px] text-brand-600/80 dark:text-brand-300/90">Click mic to stop</span>
          </div>

          {liveTranscript ? (
            <p className="text-xs leading-relaxed text-slate-700 dark:text-slate-100">
              {transcript ? <span>{transcript}</span> : null}
              {transcript && interimTranscript ? ' ' : null}
              {interimTranscript ? (
                <span className="italic text-slate-500 dark:text-slate-300">{interimTranscript}</span>
              ) : null}
            </p>
          ) : null}
        </div>
      ) : null}

      <form
        onSubmit={handleSubmit}
        className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-slate-50/80 p-2 shadow-sm transition-colors focus-within:border-brand-300 focus-within:bg-white focus-within:ring-2 focus-within:ring-brand-100 dark:border-slate-700 dark:bg-slate-900/70 dark:focus-within:border-brand-500 dark:focus-within:bg-slate-900 dark:focus-within:ring-brand-900/40"
        data-chat-input
      >
        <button
          type="button"
          onClick={onMicClick}
          disabled={isMicDisabled}
          aria-label={isListening ? 'Stop voice input' : 'Start voice input'}
          aria-pressed={isListening}
          title={
            !isSpeechSupported
              ? 'Speech recognition is not supported in this browser'
              : isListening
                ? 'Stop voice input'
                : 'Start voice input'
          }
          className={`relative inline-flex size-10 shrink-0 items-center justify-center rounded-xl transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
            isListening
              ? 'bg-rose-50 text-rose-600 ring-2 ring-rose-200 hover:bg-rose-100 dark:bg-rose-950/60 dark:text-rose-400 dark:ring-rose-800 dark:hover:bg-rose-950'
              : 'text-slate-500 hover:bg-white hover:text-brand-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-brand-400'
          }`}
        >
          {isListening && !isSpeaking ? (
            <span
              className="pointer-events-none absolute inset-0 animate-ping rounded-xl bg-rose-400/25"
              aria-hidden
            />
          ) : null}
          <Mic className="relative size-5" strokeWidth={isListening ? 2 : 1.75} />
        </button>

        <input
          type="text"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder={
            isSpeaking
              ? speakingLabel
              : isListening
                ? 'Listening for voice input, or type here...'
                : 'Ask ARIA anything...'
          }
          disabled={disabled}
          aria-label="Message ARIA"
          className="min-w-0 flex-1 bg-transparent px-1 text-sm text-ink outline-none placeholder:text-slate-400 disabled:cursor-not-allowed dark:placeholder:text-slate-500"
        />

        <button
          type="submit"
          disabled={disabled || !input.trim()}
          aria-label="Send message"
          title="Send message"
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-600 text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-600"
        >
          <SendHorizontal className="size-4" strokeWidth={2} />
        </button>
      </form>
      <p className="mt-2 px-1 text-center text-[11px] text-slate-400 dark:text-slate-500">
        Type a message or click the microphone to speak with ARIA.
      </p>
    </div>
  )
}

export default ChatInput
