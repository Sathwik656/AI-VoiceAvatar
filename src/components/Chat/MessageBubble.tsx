import { Volume2 } from 'lucide-react'

export type MessageRole = 'user' | 'assistant'

export type ChatMessage = {
  id: string
  role: MessageRole
  content: string
}

type MessageBubbleProps = {
  message: ChatMessage
  avatarSrc?: string
  isSpeaking?: boolean
  showSpeakAgain?: boolean
  onSpeakAgain?: (message: ChatMessage) => void
}

function MessageBubble({
  message,
  avatarSrc,
  isSpeaking = false,
  showSpeakAgain = false,
  onSpeakAgain,
}: MessageBubbleProps) {
  const isUser = message.role === 'user'
  const canReplay =
    !isUser && showSpeakAgain && Boolean(onSpeakAgain) && !message.content.trim().startsWith('⚠️')

  return (
    <div
      className={`flex w-full gap-3 ${isUser ? 'justify-end' : 'justify-start'}`}
      data-role={message.role}
    >
      {!isUser && avatarSrc ? (
        <img
          src={avatarSrc}
          alt=""
          className="mt-0.5 size-8 shrink-0 rounded-full object-cover object-top ring-1 ring-slate-200 dark:ring-slate-700"
        />
      ) : null}

      <div className={`max-w-[min(100%,36rem)] ${isUser ? '' : 'space-y-1.5'}`}>
        <div
          className={`rounded-2xl px-4 py-3 text-sm leading-relaxed ${
            isUser
              ? 'rounded-br-md bg-brand-600 text-white'
              : `rounded-bl-md border bg-white text-slate-800 shadow-sm dark:bg-slate-800/90 dark:text-slate-100 ${
                  isSpeaking
                    ? 'border-brand-300 ring-1 ring-brand-100 dark:border-brand-500/60 dark:ring-brand-500/20'
                    : 'border-slate-200 dark:border-slate-700/80'
                }`
          }`}
        >
          <p className="whitespace-pre-wrap break-words">{message.content}</p>
        </div>

        {canReplay ? (
          <button
            type="button"
            onClick={() => onSpeakAgain?.(message)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-brand-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-brand-400"
            title="Speak again"
          >
            <Volume2 className="size-3" aria-hidden />
            {isSpeaking ? 'Speaking...' : 'Speak again'}
          </button>
        ) : null}
      </div>
    </div>
  )
}

export default MessageBubble
