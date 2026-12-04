import { Moon, Pause, Play, Square, Sun, Trash2, Volume2 } from 'lucide-react'
import type { Theme } from '../../hooks/useTheme'
import ChatHeader from './ChatHeader'
import ChatInput from './ChatInput'
import ChatWindow from './ChatWindow'
import type { PlaybackTarget, VoiceStage } from '../../types/speech'
import type { VoiceProvider } from '../../services/voiceProvider'
import VoiceProviderSelector from './VoiceProviderSelector'
import type { ChatMessage } from './MessageBubble'

type ChatPanelProps = {
  messages?: ChatMessage[]
  onSend: (message: string) => void
  onClear: () => void
  isThinking: boolean
  theme?: Theme
  onToggleTheme?: () => void
  onMicClick?: () => void
  onClearSpeechError?: () => void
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
  /** False when the voice cannot be paused (the avatar can only be stopped). */
  canPauseSpeaking?: boolean
  currentSpeakingMessageId?: string | null
  /** Where the voice plays right now (avatar or browser); null while audio is being generated. */
  voiceTarget?: PlaybackTarget | null
  speechError?: string | null
  /** Non-error information about the voice (e.g. it is playing in the browser). */
  speechNotice?: string | null
  onStopSpeaking?: () => void
  onPauseSpeaking?: () => void
  onResumeSpeaking?: () => void
  onSpeakAgain?: (message: ChatMessage) => void
  onClearVoiceError?: () => void
  /** The voice output engine: Gemini TTS (default) or the browser's Web Speech API. */
  voiceProvider?: VoiceProvider
  onVoiceProviderChange?: (provider: VoiceProvider) => void
  webSpeechSupported?: boolean
}

/**
 * Chat shell kept separate from the avatar so Gemini, STT/TTS,
 * and animation state can be wired independently.
 */
function ChatPanel({
  messages = [],
  onSend,
  onClear,
  isThinking,
  theme = 'light',
  onToggleTheme,
  onMicClick,
  onClearSpeechError,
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
  canPauseSpeaking = true,
  currentSpeakingMessageId = null,
  voiceTarget = null,
  speechError = null,
  speechNotice = null,
  onStopSpeaking,
  onPauseSpeaking,
  onResumeSpeaking,
  onSpeakAgain,
  onClearVoiceError,
  voiceProvider = 'gemini',
  onVoiceProviderChange,
  webSpeechSupported = true,
}: ChatPanelProps) {
  return (
    <div className="flex h-full min-h-[520px] flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-panel shadow-sm transition-colors duration-200 md:min-h-0 dark:border-slate-800">
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 pr-3 dark:border-slate-800">
        <ChatHeader />
        <div className="flex shrink-0 items-center gap-1">
          {onVoiceProviderChange ? (
            <VoiceProviderSelector
              value={voiceProvider}
              onChange={onVoiceProviderChange}
              webSpeechSupported={webSpeechSupported}
            />
          ) : null}
          {isSpeaking ? (
            <>
              {!canPauseSpeaking ? null : isSpeechPaused ? (
                <button
                  type="button"
                  onClick={onResumeSpeaking}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-brand-700 transition-colors hover:bg-brand-50 dark:text-brand-400 dark:hover:bg-brand-900/40"
                  title="Resume speaking"
                >
                  <Play className="size-3.5" aria-hidden />
                  Resume
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onPauseSpeaking}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                  title="Pause speaking"
                >
                  <Pause className="size-3.5" aria-hidden />
                  Pause
                </button>
              )}
              <button
                type="button"
                onClick={onStopSpeaking}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/50"
                title="Stop speaking"
              >
                <Square className="size-3.5" aria-hidden />
                Stop
              </button>
            </>
          ) : null}

          {!isSpeaking && isListeningPaused ? (
            <span className="inline-flex items-center gap-1.5 px-2 text-[11px] font-medium text-brand-700 dark:text-brand-400">
              <Volume2 className="size-3.5" aria-hidden />
              Mic paused
            </span>
          ) : null}

          {onToggleTheme ? (
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="inline-flex size-8 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              {theme === 'dark' ? (
                <Sun className="size-4" aria-hidden />
              ) : (
                <Moon className="size-4" aria-hidden />
              )}
            </button>
          ) : null}

          <button
            onClick={onClear}
            className="flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            title="Clear Conversation"
          >
            <Trash2 className="size-4" />
            Clear
          </button>
        </div>
      </div>
      <ChatWindow
        messages={messages}
        isThinking={isThinking}
        currentSpeakingMessageId={currentSpeakingMessageId}
        onSpeakAgain={onSpeakAgain}
      />
      <ChatInput
        onSend={onSend}
        onMicClick={onMicClick}
        onClearSpeechError={onClearSpeechError}
        disabled={isThinking}
        isListening={isListening}
        isRecognizing={isRecognizing}
        isListeningPaused={isListeningPaused}
        transcript={transcript}
        interimTranscript={interimTranscript}
        speechRecognitionError={speechRecognitionError}
        isSpeechSupported={isSpeechSupported}
        isSpeaking={isSpeaking}
        isSpeechPaused={isSpeechPaused}
        voiceStage={voiceStage}
        voiceTarget={voiceTarget}
        speechError={speechError}
        speechNotice={speechNotice}
        onClearVoiceError={onClearVoiceError}
      />
    </div>
  )
}

export default ChatPanel
