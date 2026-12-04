import ariaAgent from '../../assets/images/aria-agent.png'

function ChatHeader() {
  return (
    <header className="flex items-center justify-between gap-3 px-5 py-4 sm:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <img
          src={ariaAgent}
          alt=""
          className="size-10 shrink-0 rounded-full object-cover object-top ring-2 ring-brand-100 dark:ring-brand-900/60"
        />
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-ink">ARIA</h2>
          <p className="truncate text-xs text-muted">AI Assistant</p>
        </div>
      </div>

      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 ring-1 ring-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-400 dark:ring-emerald-900/60">
        <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden />
        Online
      </span>
    </header>
  )
}

export default ChatHeader
