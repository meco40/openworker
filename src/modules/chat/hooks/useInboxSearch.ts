import { useEffect, useState } from 'react';
import type { Conversation } from '@/shared/domain/types';

export type InboxMatch = Conversation & { readOnly?: boolean };

interface SearchResponse {
  conversations: InboxMatch[];
  query: { includeGlobalApplied: boolean };
}

export function useInboxSearch(conversations: Conversation[], query: string, channel: string) {
  const [expanded, setExpanded] = useState(false);
  const [minutes, setMinutes] = useState('');
  const [limit, setLimit] = useState('200');
  const [includeUnknown, setIncludeUnknown] = useState(true);
  const [global, setGlobal] = useState(false);
  const [revision, setRevision] = useState(0);
  const [response, setResponse] = useState<{ key: string; data: SearchResponse | null } | null>(
    null,
  );
  const params = new URLSearchParams({
    q: query.trim(),
    limit: limit || '200',
    activeMinutes: minutes,
    includeUnknown: String(includeUnknown),
    includeGlobal: String(global),
  });
  if (channel !== 'All') params.set('channel', channel);
  const key = params.toString();
  const result = response?.key === key ? response : null;

  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch('/api/channels/inbox/search?' + key, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data.conversations) || !data.query) throw new Error();
        if (!controller.signal.aborted) {
          setResponse({ key, data });
        }
      } catch {
        if (!controller.signal.aborted) setResponse({ key, data: null });
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [expanded, key, revision, conversations]);

  function toggle() {
    setExpanded(!expanded);
    setResponse(null);

    setGlobal(false);
  }

  return {
    expanded,
    toggle,
    minutes,
    setMinutes,
    limit,
    setLimit,
    includeUnknown,
    setIncludeUnknown,
    global,
    setGlobal,
    refresh: () => setRevision((n) => n + 1),
    loading: expanded && !result,
    failed: expanded && result?.data === null,
    denied: expanded && global && result?.data?.query.includeGlobalApplied === false,
    items: expanded
      ? (result?.data?.conversations ?? []).filter((item) => global || !item.readOnly)
      : (conversations as InboxMatch[]),
  };
}
