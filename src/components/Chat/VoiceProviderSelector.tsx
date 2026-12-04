import type { VoiceProvider } from '../../services/voiceProvider'

type VoiceProviderSelectorProps = {
  value: VoiceProvider
  onChange: (provider: VoiceProvider) => void
  /** False in browsers without speech synthesis: the Web Speech option is shown but disabled. */
  webSpeechSupported?: boolean
}

const OPTIONS: { value: VoiceProvider; label: string; description: string }[] = [
  {
    value: 'gemini',
    label: 'Gemini TTS',
    description: 'Natural-sounding AI-generated voice. Uses the existing Gemini TTS and LiveAvatar integration.',
  },
  {
    value: 'webspeech',
    label: 'Web Speech API',
    description:
      "Uses the browser's built-in speech synthesis. Does not use Gemini TTS quota. Does not sync with the LiveAvatar.",
  },
]

/** Voice output switch for the chat header: Gemini TTS (default) or the browser's voice. */
function VoiceProviderSelector({ value, onChange, webSpeechSupported = true }: VoiceProviderSelectorProps) {
  return (
    <div
      role="group"
      aria-label="Voice output"
      className="inline-flex shrink-0 items-center rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800"
    >
      {OPTIONS.map((option) => {
        const selected = option.value === value
        const unavailable = option.value === 'webspeech' && !webSpeechSupported
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            disabled={unavailable}
            onClick={() => onChange(option.value)}
            title={unavailable ? `${option.description} Not supported in this browser.` : option.description}
            className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-300 disabled:cursor-not-allowed disabled:opacity-50 ${
              selected
                ? 'bg-white text-brand-700 shadow-sm dark:bg-slate-700 dark:text-brand-300'
                : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
            }`}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

export default VoiceProviderSelector
