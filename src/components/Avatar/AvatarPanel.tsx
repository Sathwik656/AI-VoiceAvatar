import { Loader2, Play, Square, UserRound, Volume2 } from 'lucide-react'
import type { UseLiveAvatarResult } from '../../hooks/useLiveAvatar'
import type { PlaybackTarget } from '../../types/speech'

export type AvatarState = 'idle' | 'thinking' | 'speaking'

type AvatarPanelProps = {
  /** The one live avatar session, owned by the Dashboard so ARIA's voice can use it. */
  avatar: UseLiveAvatarResult
  state?: AvatarState
  /** Where ARIA's voice is playing right now; `browser` means the avatar is not the one speaking. */
  voiceTarget?: PlaybackTarget | null
}

const startButtonClass =
  'inline-flex items-center gap-2 rounded-full bg-brand-600 px-5 py-2.5 text-sm font-medium text-white shadow-lg shadow-slate-950/30 transition-colors hover:bg-brand-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-300 disabled:cursor-not-allowed disabled:bg-slate-600/80 disabled:text-slate-300'

function AvatarPanel({ avatar, state = 'idle', voiceTarget = null }: AvatarPanelProps) {
  const { status, error, notice, audioBlocked, audioChannel, videoRef, start, stop, enableAudio } = avatar

  const isConnected = status === 'CONNECTED'
  const isConnecting = status === 'CONNECTING'
  const isDisconnecting = status === 'DISCONNECTING'
  const isBusy = isConnecting || isDisconnecting
  // ARIA speaks through the browser while the avatar's audio channel is unavailable, or while a reply is playing there.
  const showBrowserVoice = voiceTarget === 'browser' || (isConnected && audioChannel === 'unavailable')

  return (
    <aside className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-slate-200/80 bg-panel shadow-sm transition-colors duration-200 dark:border-slate-800">
      <div className="flex shrink-0 items-center justify-between border-b border-slate-100 px-5 py-4 dark:border-slate-800">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-brand-700 dark:text-brand-400">
            Caelix Analytics
          </p>
          <p className="mt-0.5 text-sm text-muted">AI Agent workspace</p>
        </div>
      </div>

      <div
        className="avatar-stage relative min-h-[280px] flex-1 overflow-hidden bg-[radial-gradient(ellipse_at_center,_#1e3a5f_0%,_#0b1220_55%,_#05080f_100%)]"
        data-state={state}
        data-avatar="aria"
        data-avatar-status={status}
      >
        <div
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_35%,rgba(59,130,246,0.28),transparent_58%)]"
          aria-hidden
        />
        <div
          className="pointer-events-none absolute bottom-8 left-1/2 size-72 -translate-x-1/2 rounded-full bg-brand-500/25 blur-3xl"
          aria-hidden
        />

        {/* Live avatar video. Always mounted so the stream can attach as soon as it arrives.
            It carries the avatar's voice, so it is not hard-coded muted: the session code
            unmutes it and falls back to muted playback if the browser refuses sound. */}
        <video
          ref={videoRef}
          className={`pointer-events-none absolute inset-0 h-full w-full select-none object-cover object-top transition-opacity duration-300 ${
            isConnected ? 'opacity-100' : 'opacity-0'
          }`}
          autoPlay
          playsInline
          disablePictureInPicture
          disableRemotePlayback
          controlsList="nodownload nofullscreen noremoteplayback"
          tabIndex={-1}
          aria-label="Live ARIA avatar"
        />

        {/* Start / connecting / error state, shown until the video is live. */}
        {!isConnected && (
          <div className="absolute inset-x-0 top-0 bottom-32 z-10 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <div className="flex size-14 items-center justify-center rounded-full bg-white/10 text-white/80 ring-1 ring-white/20">
              {isBusy ? <Loader2 className="size-6 animate-spin" aria-hidden /> : <UserRound className="size-6" aria-hidden />}
            </div>

            <p className="text-sm font-medium text-white/90" role="status" aria-live="polite">
              {isConnecting && 'Connecting to ARIA…'}
              {isDisconnecting && 'Disconnecting…'}
              {!isBusy && (status === 'ERROR' ? 'Could not start the avatar' : 'Live avatar is off')}
            </p>

            {status === 'ERROR' && error && (
              <p className="max-w-xs text-xs leading-relaxed text-red-200" role="alert">
                {error}
              </p>
            )}
            {status === 'IDLE' && notice && (
              <p className="max-w-xs text-xs leading-relaxed text-white/70">{notice}</p>
            )}

            <button type="button" onClick={() => void start()} disabled={isBusy} className={startButtonClass}>
              {isBusy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Play className="size-4" aria-hidden />}
              {isConnecting ? 'Connecting…' : isDisconnecting ? 'Disconnecting…' : status === 'ERROR' ? 'Try again' : 'Start Avatar'}
            </button>
          </div>
        )}

        {(showBrowserVoice || (isConnected && audioBlocked)) && (
          <div className="absolute left-3 top-3 z-20 flex flex-col items-start gap-2">
            {isConnected && audioBlocked && (
              <button
                type="button"
                onClick={() => void enableAudio()}
                className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/90 px-3 py-1.5 text-xs font-medium text-slate-950 ring-1 ring-white/30 backdrop-blur transition-colors hover:bg-amber-400 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-300"
              >
                <Volume2 className="size-3" aria-hidden />
                Enable sound
              </button>
            )}
            {showBrowserVoice && (
              <span
                className="inline-flex items-center gap-1.5 rounded-full bg-slate-950/70 px-3 py-1.5 text-xs font-medium text-white/90 ring-1 ring-white/20 backdrop-blur"
                role="status"
              >
                <Volume2 className="size-3" aria-hidden />
                Voice via browser
              </span>
            )}
          </div>
        )}

        {isConnected && (
          <button
            type="button"
            onClick={() => void stop()}
            className="absolute right-3 top-3 z-20 inline-flex items-center gap-1.5 rounded-full bg-slate-950/70 px-3 py-1.5 text-xs font-medium text-white ring-1 ring-white/20 backdrop-blur transition-colors hover:bg-slate-950/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-300"
          >
            <Square className="size-3 fill-current" aria-hidden />
            Stop Avatar
          </button>
        )}

        <div className="absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-slate-950/80 via-slate-950/35 to-transparent px-4 pb-4 pt-16 sm:px-5 sm:pb-5">
          <div className="rounded-2xl border border-white/70 bg-white/95 p-4 shadow-lg shadow-slate-950/20 backdrop-blur-md transition-colors duration-200 sm:p-5 dark:border-slate-700/70 dark:bg-slate-900/90">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold tracking-tight text-ink">ARIA</h2>
                <p className="text-sm font-medium text-brand-700 dark:text-brand-400">AI Assistant</p>
              </div>
              <span className="mt-1 inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                <span className="relative flex size-2">
                  <span className="absolute inline-flex size-full rounded-full bg-emerald-400 opacity-60" />
                  <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
                </span>
              </span>
            </div>
          </div>
        </div>
      </div>
    </aside>
  )
}

export default AvatarPanel
