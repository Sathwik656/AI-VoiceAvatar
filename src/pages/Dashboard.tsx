import { useState, useRef, useCallback } from 'react'
import AvatarPanel from '../components/Avatar/AvatarPanel'
import ChatPanel from '../components/Chat/ChatPanel'
import DashboardLayout from '../components/Layout/DashboardLayout'
import type { ChatMessage } from '../components/Chat/MessageBubble'
import { useLiveAvatar } from '../hooks/useLiveAvatar'
import { useVoiceOutput } from '../hooks/useVoiceOutput'
import { useSpeechRecognition } from '../hooks/useSpeechRecognition'
import { useTheme } from '../hooks/useTheme'
import { createChatSession, type Chat } from '../services/geminiService'
import { toTranscript } from '../services/conversationRecallService'
import { runGuardedConversation } from '../services/guardedChatService'
import { markVoicePerf, startVoicePerfTrace } from '../utils/voicePerf'
import type { VoiceStage } from '../types/speech'
import type { ConversationTurn } from '../types/datasetQuery'

function isSpeakableAssistantResponse(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  // Skip setup/runtime error messages shown in the chat bubble
  if (trimmed.startsWith('⚠️')) return false
  return true
}

function Dashboard() {
  const { theme, toggleTheme } = useTheme()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [isThinking, setIsThinking] = useState(false)

  // The same list as `messages`, readable synchronously inside async handlers. It
  // is the in-memory conversation history for this session (user and assistant
  // messages in order, including replies, clarifications and rejections). It is
  // only used to answer questions about the conversation itself, and is emptied
  // by Clear. Nothing is persisted.
  const messagesRef = useRef<ChatMessage[]>([])
  const appendMessage = useCallback((message: ChatMessage) => {
    messagesRef.current = [...messagesRef.current, message]
    setMessages(messagesRef.current)
  }, [])

  // Use ref to persist the chat session across renders
  const chatSessionRef = useRef<Chat | null>(null)
  const isThinkingRef = useRef(false)
  // Recent successfully answered business queries (validated plans + calculated
  // results), used only to resolve follow-ups such as "What about 2025?" or
  // "Compare both". Rejected, conversational or failed messages never change it.
  const conversationHistoryRef = useRef<ConversationTurn[]>([])
  // Bumped when the conversation is cleared so a late response is not added to it.
  const conversationEpochRef = useRef(0)

  const pauseListeningRef = useRef<() => void>(() => { })
  const resumeListeningRef = useRef<() => void>(() => { })

  // Initialize chat session on first render
  const getChatSession = useCallback(() => {
    if (!chatSessionRef.current) {
      try {
        chatSessionRef.current = createChatSession()
      } catch (err) {
        // Add error message to chat as assistant message
        const errorAssistantMessage: ChatMessage = {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: `⚠️ ${err instanceof Error ? err.message : 'Failed to initialize ARIA'}`,
        }
        appendMessage(errorAssistantMessage)
        return null
      }
    }
    return chatSessionRef.current
  }, [appendMessage])

  // The one live avatar session. Gemini TTS voices replies through it; the Web Speech
  // option (chosen in the chat header) speaks with the browser and leaves the avatar alone.
  const avatar = useLiveAvatar()

  const {
    stage: speechStage,
    isSpeaking,
    currentSpeakingMessageId,
    target: voiceTarget,
    speechError,
    speechNotice,
    speak,
    stopSpeaking,
    clearError: clearVoiceError,
    provider: voiceProvider,
    setProvider: setVoiceProvider,
    webSpeechSupported,
  } = useVoiceOutput({
    avatar,
    onSpeakingStart: () => {
      pauseListeningRef.current()
    },
    onSpeakingEnd: () => {
      resumeListeningRef.current()
    },
  })

  const handleSend = useCallback(async (content: string) => {
    const trimmed = content.trim()
    if (!trimmed || isThinkingRef.current) return

    const chat = getChatSession()
    if (!chat) return

    const newUserMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content: trimmed,
    }

    isThinkingRef.current = true
    const epoch = conversationEpochRef.current
    const assistantMessageId = crypto.randomUUID()
    startVoicePerfTrace(assistantMessageId)
    // Everything said before this message (the new message itself is not part of it).
    const priorTranscript = toTranscript(messagesRef.current)
    appendMessage(newUserMessage)
    setIsThinking(true)

    try {
      // Guarded workflow: classify -> query dataset -> grounded answer. Text and
      // voice questions both arrive here, so both are guarded identically. Rejected
      // or failed questions never reach answer generation and there is no fallback.
      const response = await runGuardedConversation({
        question: trimmed,
        chat,
        history: conversationHistoryRef.current,
        transcript: priorTranscript,
      })

      // The conversation was cleared while this request was running: drop it.
      if (epoch !== conversationEpochRef.current) return
      markVoicePerf(assistantMessageId, 'llmResponseReceived')

      conversationHistoryRef.current = response.nextHistory

      // Technical failures use the existing "⚠️ ..." convention and are never spoken.
      const content = response.isError ? `⚠️ ${response.text}` : response.text

      const newAssistantMessage: ChatMessage = {
        id: assistantMessageId,
        role: 'assistant',
        content,
      }

      markVoicePerf(assistantMessageId, 'messageDisplayed')
      appendMessage(newAssistantMessage)
      if (isSpeakableAssistantResponse(content)) {
        void speak(content, newAssistantMessage.id)
      }
    } catch {
      if (epoch !== conversationEpochRef.current) return

      // Defensive only: the guarded workflow resolves instead of throwing.
      const errorAssistantMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '⚠️ Something went wrong while processing your question. Please try again.',
      }
      appendMessage(errorAssistantMessage)
    } finally {
      isThinkingRef.current = false
      setIsThinking(false)
    }
  }, [appendMessage, getChatSession, speak])

  const {
    isListening,
    isRecognizing,
    isListeningPaused,
    transcript,
    interimTranscript,
    speechRecognitionError,
    isSupported: isSpeechSupported,
    stopListening,
    pauseListening,
    resumeListening,
    toggleListening,
    clearError: clearSpeechError,
  } = useSpeechRecognition({
    onFinalTranscript: handleSend,
    isProcessing: isThinking || isSpeaking,
    lang: 'en-US',
  })

  pauseListeningRef.current = pauseListening
  resumeListeningRef.current = resumeListening

  const handleMicClick = useCallback(() => {
    toggleListening()
  }, [toggleListening])

  const handleSpeakAgain = useCallback(
    (message: ChatMessage) => {
      if (message.role !== 'assistant' || !isSpeakableAssistantResponse(message.content)) {
        return
      }
      void speak(message.content, message.id)
    },
    [speak]
  )

  const handleClear = useCallback(() => {
    stopSpeaking()
    clearVoiceError()
    stopListening()
    clearSpeechError()
    // Clear the displayed messages and the in-memory conversation history together.
    messagesRef.current = []
    setMessages([])
    // Reset chat session to clear conversation history
    chatSessionRef.current = null
    conversationHistoryRef.current = []
    conversationEpochRef.current += 1
    // Re-initialize on next message
    getChatSession()
  }, [
    clearSpeechError,
    clearVoiceError,
    getChatSession,
    stopListening,
    stopSpeaking,
  ])

  // What the user can tell apart: writing the answer, generating its voice, the avatar speaking.
  const voiceStage: VoiceStage = isThinking ? 'generating_response' : speechStage
  const avatarState =
    speechStage === 'speaking' && voiceTarget === 'avatar' ? 'speaking' : isThinking || speechStage === 'generating_audio' ? 'thinking' : 'idle'

  return (
    <DashboardLayout
      avatar={<AvatarPanel avatar={avatar} state={avatarState} voiceTarget={voiceTarget} />}
      chat={
        <ChatPanel
          messages={messages}
          onSend={handleSend}
          onClear={handleClear}
          isThinking={isThinking}
          theme={theme}
          onToggleTheme={toggleTheme}
          onMicClick={handleMicClick}
          onClearSpeechError={clearSpeechError}
          isListening={isListening}
          isRecognizing={isRecognizing}
          isListeningPaused={isListeningPaused}
          transcript={transcript}
          interimTranscript={interimTranscript}
          speechRecognitionError={speechRecognitionError}
          isSpeechSupported={isSpeechSupported}
          isSpeaking={isSpeaking}
          voiceStage={voiceStage}
          canPauseSpeaking={false}
          currentSpeakingMessageId={currentSpeakingMessageId}
          voiceTarget={voiceTarget}
          speechError={speechError}
          speechNotice={speechNotice}
          onStopSpeaking={stopSpeaking}
          onSpeakAgain={handleSpeakAgain}
          onClearVoiceError={clearVoiceError}
          voiceProvider={voiceProvider}
          onVoiceProviderChange={setVoiceProvider}
          webSpeechSupported={webSpeechSupported}
        />
      }
    />
  )
}

export default Dashboard
