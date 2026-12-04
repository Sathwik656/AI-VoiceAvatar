import type { ReactNode } from 'react'

type DashboardLayoutProps = {
  avatar: ReactNode
  chat: ReactNode
}

function DashboardLayout({ avatar, chat }: DashboardLayoutProps) {
  return (
    <div className="flex min-h-dvh flex-col bg-surface transition-colors duration-200 md:h-dvh md:min-h-0 md:overflow-hidden">
      <div className="mx-auto grid w-full max-w-[1600px] flex-1 gap-3 p-3 sm:gap-4 sm:p-4 md:min-h-0 md:grid-cols-2 md:gap-5 md:overflow-hidden md:p-5 lg:grid-cols-[minmax(300px,0.9fr)_minmax(0,1.3fr)]">
        <section className="h-[min(420px,58vh)] overflow-hidden md:h-auto md:min-h-0">
          {avatar}
        </section>
        <section className="min-h-[520px] md:min-h-0 md:overflow-hidden">
          {chat}
        </section>
      </div>
    </div>
  )
}

export default DashboardLayout