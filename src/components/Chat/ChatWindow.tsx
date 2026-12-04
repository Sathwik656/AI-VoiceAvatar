import { useEffect, useRef } from 'react'
import { MessageSquareText, Sparkles } from 'lucide-react'
import ariaAgent from '../../assets/images/aria-agent.png'
import MessageBubble, { type ChatMessage } from './MessageBubble'

type ChatWindowProps = {
  messages?: ChatMessage[]
  isThinking: boolean
  currentSpeakingMessageId?: string | null
  onSpeakAgain?: (message: ChatMessage) => void
}

function ChatWindow({
  messages = [],
  isThinking,
  currentSpeakingMessageId = null,
  onSpeakAgain,
}: ChatWindowProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const hasMessages = messages.length > 0

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [messages, isThinking])

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6"
      role="log"
      aria-live="polite"
      aria-relevant="additions"
      data-chat-window
    >
      {!hasMessages ? (
        <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-2 py-6 text-center">
          <div className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-brand-50 text-brand-600 ring-1 ring-brand-100 dark:bg-brand-900/30 dark:text-brand-400 dark:ring-brand-800/50">
            <MessageSquareText className="size-6" strokeWidth={1.75} aria-hidden />
          </div>
          <h3 className="max-w-md text-lg font-semibold tracking-tight text-ink sm:text-xl">
            Hello! I&apos;m ARIA. How can I help you today?
          </h3>
          <p className="mt-3 max-w-sm text-sm leading-relaxed text-muted">
            Ask about revenue trends, route performance, sales reports, or any
            business question. I&apos;m here to help you explore insights across
            Caelix Analytics.
          </p>
        </div>
      ) : (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          {messages.map((message) => (
            <MessageBubble
              key={message.id}
              message={message}
              avatarSrc={message.role === 'assistant' ? ariaAgent : undefined}
              isSpeaking={currentSpeakingMessageId === message.id}
              showSpeakAgain={message.role === 'assistant'}
              onSpeakAgain={onSpeakAgain}
            />
          ))}
          {isThinking && (
            <div className="flex gap-3 justify-start">
              <img
                src={ariaAgent}
                alt=""
                className="mt-0.5 size-8 shrink-0 rounded-full object-cover object-top ring-1 ring-slate-200 dark:ring-slate-700"
              />
              <div className="flex items-center gap-2 rounded-2xl rounded-bl-md border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700/80 dark:bg-slate-800/90">
                <Sparkles className="size-4 animate-pulse text-brand-600 dark:text-brand-400" />
                <span className="text-sm text-slate-500 dark:text-slate-400">ARIA is thinking...</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default ChatWindow
