import React, { useState } from 'react';
import { useInboxSearch } from '../hooks/useInboxSearch';
import { ConversationTitleForm, InboxSearchOptions } from './InboxSearchOptions';
import { formatDateTime } from '@/shared/lib/dateFormat';
import type { Conversation } from '@/shared/domain/types';
import { getPlatformMeta } from '@/modules/chat/uiUtils';
import InboxFilters from '@/modules/chat/components/InboxFilters';

interface ChatConversationListProps {
  conversations: Conversation[];
  activeConversationId: string | null;
  onSelectConversation: (id: string) => void;
  onNewConversation: (title?: string) => Promise<boolean>;
  onRenameConversation: (id: string, title: string) => Promise<void>;
  onDeleteConversation: (id: string) => void;
  channelFilter: string;
  onChannelFilterChange: (value: string) => void;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  availableChannels: string[];
}

const ChatConversationList: React.FC<ChatConversationListProps> = ({
  conversations,
  activeConversationId,
  onSelectConversation,
  onNewConversation,
  onRenameConversation,
  onDeleteConversation,
  channelFilter,
  onChannelFilterChange,
  searchQuery,
  onSearchQueryChange,
  availableChannels,
}) => {
  const search = useInboxSearch(conversations, searchQuery, channelFilter);
  const [editing, setEditing] = useState<string | null>(null);
  const [createError, setCreateError] = useState(false);
  async function create(title?: string) {
    setCreateError(false);
    if (!(await onNewConversation(title))) {
      if (title) throw new Error('Chat konnte nicht erstellt werden.');
      setCreateError(true);
      return;
    }
    onChannelFilterChange('All');
    onSearchQueryChange('');
    if (search.expanded) search.toggle();
  }
  return (
    <div
      data-testid="chat-conversation-list"
      aria-label="Conversation list"
      className="flex h-full w-64 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950/50 max-lg:w-full max-lg:border-r-0"
    >
      <div className="flex h-16 items-center justify-between border-b border-zinc-800 px-4">
        <h3 className="text-xs font-bold tracking-widest text-zinc-400 uppercase">Conversations</h3>
        <button
          type="button"
          data-testid="chat-new-conversation"
          onClick={() => void create()}
          title="Neue Conversation"
          aria-label="Neue Conversation"
          className="flex h-8 w-8 items-center justify-center rounded-lg border border-violet-500/20 bg-violet-600/10 text-violet-400 transition-all hover:border-violet-500/40 hover:bg-violet-600/20 active:scale-90"
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
          </svg>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {createError && (
          <p role="alert" className="p-2 text-xs text-rose-300">
            Chat konnte nicht erstellt werden.
          </p>
        )}
        <InboxFilters
          channels={availableChannels}
          activeChannel={channelFilter}
          searchQuery={searchQuery}
          onChannelChange={onChannelFilterChange}
          onSearchChange={onSearchQueryChange}
        />
        <InboxSearchOptions search={search} create={create} />
        <div className="space-y-1 p-2">
          {search.items.length === 0 && !search.failed && !search.loading && (
            <div className="px-4 py-8 text-center">
              <span className="text-[10px] tracking-widest text-zinc-600 uppercase">
                Keine Conversations
              </span>
            </div>
          )}
          {search.items.map((conversation) => {
            const meta = getPlatformMeta(conversation.channelType);
            const isActive = conversation.id === activeConversationId;
            return (
              <div
                key={conversation.id}
                className={`w-full rounded-xl px-3 py-3 text-left transition-all ${
                  isActive
                    ? 'border border-zinc-700 bg-zinc-800/80 shadow-md'
                    : 'border border-transparent hover:bg-zinc-900/50'
                }`}
              >
                {editing === conversation.id && !conversation.readOnly ? (
                  <ConversationTitleForm
                    initial={conversation.title}
                    cancel={() => setEditing(null)}
                    save={async (title) => {
                      await onRenameConversation(conversation.id, title);
                      setEditing(null);
                    }}
                  />
                ) : (
                  <div className="flex items-start gap-1">
                    <button
                      type="button"
                      data-testid="chat-conversation-select"
                      disabled={conversation.readOnly}
                      onClick={() => onSelectConversation(conversation.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="mb-1 flex items-center justify-between">
                        <div className="flex items-center space-x-2">
                          <span className="text-sm">{meta.icon}</span>
                          <span
                            className={`text-[10px] font-black tracking-wider uppercase ${meta.text}`}
                          >
                            {conversation.channelType}
                          </span>
                        </div>
                        <span className="font-mono text-[9px] text-zinc-600">
                          {new Date(conversation.updatedAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>
                      <div className="truncate pl-6 text-xs font-medium text-zinc-300">
                        {conversation.title || 'Untitled Chat'}
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={conversation.readOnly}
                      aria-label={`Umbenennen ${conversation.title}`}
                      title="Umbenennen"
                      className="h-7 w-6 shrink-0 text-zinc-400 hover:text-violet-300 disabled:hidden"
                      onClick={() => setEditing(conversation.id)}
                    >
                      <svg
                        className="mx-auto h-4 w-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                        aria-hidden="true"
                      >
                        <path d="M15 5l4 4M4 20l5-1L21 7a2.8 2.8 0 0 0-4-4L5 15z" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      disabled={conversation.readOnly}
                      onClick={() => onDeleteConversation(conversation.id)}
                      title="Conversation löschen"
                      className="mt-0.5 h-6 w-6 shrink-0 rounded-md border border-zinc-700/80 text-zinc-500 transition-colors hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-300 disabled:hidden"
                      aria-label={`Delete conversation ${conversation.title}`}
                    >
                      <svg
                        className="mx-auto h-3.5 w-3.5"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M6 7h12m-9 0V5h6v2m-7 0l1 12h6l1-12"
                        />
                      </svg>
                    </button>
                  </div>
                )}
                {search.expanded && (
                  <div className="mt-1 text-[10px] break-all text-zinc-400">
                    <div>
                      {formatDateTime(conversation.updatedAt)} ·{' '}
                      {conversation.personaId || 'Ohne Persona'}
                    </div>
                    <div>{conversation.id}</div>
                    {conversation.readOnly && <span>Nur lesen</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export default ChatConversationList;
