'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  ChannelType,
  ChatStreamDebugState,
  CoupledChannel,
  Message,
  MessageAttachment,
} from '@/shared/domain/types';
import { NavigateView } from './navigation';
import Sidebar, { shellLanguage } from '@/components/Sidebar';
import { buildInitialShellState } from '@/modules/app-shell/useAppShellState';
import {
  loadCoupledChannelsFromStorage,
  saveCoupledChannelsToStorage,
} from '@/modules/app-shell/channelStorage';
import { STREAMING_DRAFT_ID_PREFIX } from '@/modules/app-shell/runtimeLogic';
import { getClientStorage } from '@/modules/app-shell/clientStorage';
import { useConversationSync } from '@/modules/app-shell/useConversationSync';
import { useGatewayState } from '@/modules/app-shell/useGatewayState';
import { useTaskScheduler } from '@/modules/app-shell/useTaskScheduler';
import { useAgentRuntime } from '@/modules/app-shell/useAgentRuntime';
import { useControlPlaneMetrics } from '@/modules/app-shell/useControlPlaneMetrics';
import { useChannelStateSync } from '@/modules/app-shell/useChannelStateSync';
import { useSkillsCatalog } from '@/modules/app-shell/useSkillsCatalog';
import { useConversationActions } from '@/modules/app-shell/useConversationActions';
import { useChatMessageActions } from '@/modules/app-shell/useChatMessageActions';
import AppShellHeader from '@/modules/app-shell/components/AppShellHeader';
import AppShellViewContent from '@/modules/app-shell/components/AppShellViewContent';
import { usePersona } from '@/modules/personas/PersonaContext';
import { getGatewayClient } from '@/modules/gateway/ws-client';
import { useGatewayConnection } from '@/modules/gateway/useGatewayConnection';
import { useConfirmDialog } from '@/components/shared/ConfirmDialogProvider';

const DEFAULT_CHAT_STREAM_DEBUG: ChatStreamDebugState = {
  phase: 'idle',
  transport: 'unknown',
  updatedAt: new Date(0).toISOString(),
};

interface AppProps {
  initialView: View;
}

const App: React.FC<AppProps> = ({ initialView }) => {
  const confirm = useConfirmDialog();
  const [currentView, setCurrentView] = useState<View>(
    () => buildInitialShellState(initialView).currentView,
  );
  const [isServerResponding, setIsServerResponding] = useState(false);
  const [chatStreamDebug, setChatStreamDebug] =
    useState<ChatStreamDebugState>(DEFAULT_CHAT_STREAM_DEBUG);
  const { activePersonaId, setDataEnabled, setActivePersonaDetailsEnabled } = usePersona();
  const navigate = useCallback((view: View, studio?: 'avatar') => {
    const url = new URL(window.location.href);
    url.searchParams.delete('avatar');
    url.searchParams.delete('studio');
    if (view === View.MASTER && studio) url.searchParams.set('studio', studio);
    if (view === View.CREATOR || view === View.MASTER) {
      url.searchParams.set('view', view);
    } else url.searchParams.delete('view');
    if (url.href !== window.location.href)
      window.history.replaceState(window.history.state, '', url);
    setCurrentView(view);
  }, []);
  const shouldEnableChatData = currentView === View.CHAT;
  const shouldEnableAgentRuntime = currentView === View.CHAT || currentView === View.CHANNELS;
  const shouldEnableChannelStateSync = currentView === View.CHAT || currentView === View.CHANNELS;
  const shouldEnablePersonaData = shouldEnableAgentRuntime || currentView === View.PERSONAS;
  const shouldLoadSkills = shouldEnableAgentRuntime || currentView === View.SKILLS;
  const { skills, setSkills } = useSkillsCatalog({ shouldLoadSkills });

  useEffect(() => {
    setDataEnabled(shouldEnablePersonaData);
    setActivePersonaDetailsEnabled(shouldEnableAgentRuntime);
  }, [
    setActivePersonaDetailsEnabled,
    setDataEnabled,
    shouldEnableAgentRuntime,
    shouldEnablePersonaData,
  ]);

  const [coupledChannels, setCoupledChannels] = useState<Record<string, CoupledChannel>>(() => {
    const fallbackChannels = buildInitialShellState().coupledChannels;
    return loadCoupledChannelsFromStorage(getClientStorage(), fallbackChannels);
  });

  const {
    conversations,
    setConversations,
    messages,
    setMessages,
    activeConversationId,
    setActiveConversationId,
  } = useConversationSync({ enabled: shouldEnableChatData });
  const activeConversationIdRef = useRef<string | null>(activeConversationId);
  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);
  const { gatewayState, addEventLog, updateMemoryDisplay } = useGatewayState({
    loadMemory: currentView === View.DASHBOARD,
  });
  const { state: gatewayConnectionState } = useGatewayConnection();
  const { scheduledTasks, setScheduledTasks } = useTaskScheduler({ addEventLog, setMessages });
  const controlPlaneMetricsState = useControlPlaneMetrics();
  const { isAgentTyping: isRuntimeAgentTyping, handleAgentResponse } = useAgentRuntime({
    enabled: shouldEnableAgentRuntime,
    skills,
    addEventLog,
    setMessages,
    setScheduledTasks,
    updateMemoryDisplay,
  });
  const { routeMessage, respondChatApproval } = useChatMessageActions({
    activeConversationIdRef,
    addEventLog,
    setMessages,
    handleAgentResponse,
  });
  const { handleNewConversation, handleDeleteConversation, handleRenameConversation } =
    useConversationActions({
      activeConversationId,
      activePersonaId,
      conversations,
      addEventLog,
      setConversations,
      setActiveConversationId,
      setMessages,
    });

  useEffect(() => {
    saveCoupledChannelsToStorage(getClientStorage(), coupledChannels);
  }, [coupledChannels]);

  const sendChatMessage = useCallback(
    async (
      content: string,
      platform: ChannelType,
      attachment?: MessageAttachment,
      conversationIdOverride?: string,
      personaIdOverride?: string,
    ) => {
      const resolvedConversationId = conversationIdOverride || activeConversationId;
      if (!resolvedConversationId) {
        addEventLog('SYS', 'Keine aktive Conversation verfügbar.');
        return;
      }

      const clientMessageId = crypto.randomUUID();
      const streamingMessageId = `${STREAMING_DRAFT_ID_PREFIX}${clientMessageId}`;
      const conversationIdAtSend = resolvedConversationId;
      const streamingTimestamp = new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      setChatStreamDebug({
        phase: 'running',
        transport: 'unknown',
        updatedAt: new Date().toISOString(),
      });

      setIsServerResponding(true);
      addEventLog('CHAN', `Signal via ${platform}`);
      let sawDelta = false;

      try {
        const gatewayClient = getGatewayClient();
        await gatewayClient.requestStream(
          'chat.stream',
          {
            conversationId: resolvedConversationId,
            content,
            clientMessageId,
            personaId: personaIdOverride || activePersonaId || undefined,
            attachment: attachment
              ? {
                  name: attachment.name,
                  type: attachment.type,
                  size: attachment.size,
                  url: attachment.url,
                }
              : undefined,
          },
          (delta) => {
            if (!delta) return;
            // Tool-call progress signals (never rendered as text)
            if (delta.startsWith('\x00tc:')) {
              const toolName = delta.slice(4) || null;
              setChatStreamDebug((prev) => ({ ...prev, activeToolCall: toolName }));
              return;
            }
            sawDelta = true;
            setIsServerResponding(false);
            setChatStreamDebug({
              phase: 'running',
              transport: 'live-delta',
              updatedAt: new Date().toISOString(),
            });
            if (activeConversationIdRef.current !== conversationIdAtSend) {
              return;
            }
            setMessages((previous) => {
              const index = previous.findIndex((message) => message.id === streamingMessageId);
              const currentText = index >= 0 ? previous[index].content : '';
              const draft = {
                id: streamingMessageId,
                role: 'agent' as const,
                content: `${currentText}${delta}`,
                timestamp: streamingTimestamp,
                conversationId: conversationIdAtSend,
                platform,
                streaming: true,
              };
              if (index >= 0) {
                const next = [...previous];
                next[index] = draft;
                return next;
              }
              return [...previous, draft];
            });
          },
        );
        if (sawDelta && activeConversationIdRef.current === conversationIdAtSend) {
          setMessages((previous) =>
            previous.map((message) =>
              message.id === streamingMessageId ? { ...message, streaming: false } : message,
            ),
          );
        }
        setChatStreamDebug({
          phase: 'done',
          transport: sawDelta ? 'live-delta' : 'final-only',
          activeToolCall: null,
          updatedAt: new Date().toISOString(),
        });
      } catch (error) {
        if (activeConversationIdRef.current === conversationIdAtSend) {
          setMessages((previous) =>
            previous.filter((message) => message.id !== streamingMessageId),
          );
        }
        setChatStreamDebug({
          phase: 'error',
          transport: sawDelta ? 'live-delta' : 'unknown',
          message: error instanceof Error ? error.message : 'Message dispatch failed.',
          activeToolCall: null,
          updatedAt: new Date().toISOString(),
        });
        addEventLog('SYS', error instanceof Error ? error.message : 'Message dispatch failed.');
      } finally {
        setIsServerResponding(false);
      }
    },
    [activeConversationId, activePersonaId, addEventLog, setMessages],
  );

  const handleDeleteMessage = useCallback(
    async (message: Message) => {
      const conversationId = message.conversationId || activeConversationIdRef.current;
      if (!conversationId) {
        addEventLog(
          'SYS',
          'Nachricht konnte nicht geloescht werden (keine Conversation gefunden).',
        );
        return;
      }

      const confirmed = await confirm({
        title: 'Nachricht löschen?',
        description:
          'Nachricht wirklich loeschen? Diese Aktion kann nicht rueckgaengig gemacht werden.',
        confirmLabel: 'Löschen',
        tone: 'danger',
      });
      if (!confirmed) {
        return;
      }

      try {
        const query = new URLSearchParams({
          messageId: message.id,
          conversationId,
        });
        const response = await fetch(`/api/channels/messages?${query.toString()}`, {
          method: 'DELETE',
        });
        let payload: { ok?: boolean; error?: string } = {};
        try {
          payload = (await response.json()) as { ok?: boolean; error?: string };
        } catch {
          payload = {};
        }
        if (!response.ok || !payload.ok) {
          throw new Error(payload.error || 'Nachricht konnte nicht geloescht werden.');
        }

        setMessages((previous) => previous.filter((entry) => entry.id !== message.id));
        addEventLog('SYS', 'Nachricht geloescht.');
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Nachricht konnte nicht geloescht werden.';
        addEventLog('SYS', errorMessage);
      }
    },
    [addEventLog, confirm, setMessages],
  );

  const handleUpdateCoupling = useCallback((id: string, update: Partial<CoupledChannel>) => {
    setCoupledChannels((previous) => ({ ...previous, [id]: { ...previous[id], ...update } }));
  }, []);
  useChannelStateSync({
    enabled: shouldEnableChannelStateSync,
    onUpdateCoupling: handleUpdateCoupling,
  });

  const lang = shellLanguage(currentView);
  return (
    <div lang={lang} className="flex h-dvh w-full overflow-hidden bg-[#0a0a0a] text-zinc-300">
      <a
        href="#main"
        data-testid="skip-link"
        className="absolute -top-16 left-2 z-50 rounded bg-white px-4 py-2 text-sm font-semibold text-black transition-[top] focus:top-2"
      >
        {lang === 'de' ? 'Zum Hauptinhalt' : 'Skip to main content'}
      </a>
      <Sidebar
        activeView={currentView}
        onViewChange={navigate}
        gatewayConnectionState={gatewayConnectionState}
      />
      <main
        id="main"
        tabIndex={-1}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden focus:outline-none"
      >
        <AppShellHeader
          lang={lang}
          metricsState={controlPlaneMetricsState}
          gatewayConnectionState={gatewayConnectionState}
        />
        <NavigateView.Provider value={navigate}>
          <AppShellViewContent
            currentView={currentView}
            gatewayState={gatewayState}
            controlPlaneMetricsState={controlPlaneMetricsState}
            scheduledTasks={scheduledTasks}
            skills={skills}
            setSkills={setSkills}
            messages={messages}
            conversations={conversations}
            activeConversationId={activeConversationId}
            activePersonaId={activePersonaId}
            isAgentTyping={isServerResponding || isRuntimeAgentTyping}
            chatStreamDebug={chatStreamDebug}
            onSendMessage={sendChatMessage}
            onSelectConversation={setActiveConversationId}
            onNewConversation={handleNewConversation}
            onRenameConversation={handleRenameConversation}
            onDeleteConversation={handleDeleteConversation}
            onDeleteMessage={handleDeleteMessage}
            coupledChannels={coupledChannels}
            onUpdateCoupling={handleUpdateCoupling}
            onSimulateIncoming={(content, platform) => routeMessage(content, platform, 'user')}
            onRespondApproval={respondChatApproval}
          />
        </NavigateView.Provider>
      </main>
    </div>
  );
};

export default App;
