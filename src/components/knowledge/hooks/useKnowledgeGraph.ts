'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { KnowledgeGraphApiPayload } from '@/components/knowledge/graph/types';

interface UseKnowledgeGraphResult {
  payload: KnowledgeGraphApiPayload | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

export function useKnowledgeGraph(
  selectedPersonaId: string | null,
  asOf = '',
): UseKnowledgeGraphResult {
  const [payload, setPayload] = useState<KnowledgeGraphApiPayload | null>(null);
  const scope = JSON.stringify([selectedPersonaId, asOf]);
  const [loadedScope, setLoadedScope] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestSequenceRef = useRef(0);

  const load = useCallback(async () => {
    requestSequenceRef.current += 1;
    const requestSequence = requestSequenceRef.current;
    abortRef.current?.abort();

    if (!selectedPersonaId) {
      setLoading(false);
      setPayload(null);
      setError(null);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        personaId: selectedPersonaId,
        limit: '500',
        edgeLimit: '3000',
      });
      if (asOf) params.set('asOf', asOf);
      const response = await fetch(`/api/knowledge/graph?${params.toString()}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (requestSequence !== requestSequenceRef.current) return;
      const data = (await response.json()) as {
        ok?: boolean;
        error?: string;
        graph?: KnowledgeGraphApiPayload['graph'];
        stats?: KnowledgeGraphApiPayload['stats'];
      };
      if (requestSequence !== requestSequenceRef.current) return;
      if (!response.ok || !data.ok || !data.graph || !data.stats) {
        setPayload(null);
        setError(String(data.error || 'Knowledge Graph konnte nicht geladen werden.'));
        return;
      }
      setLoadedScope(scope);
      setPayload({
        graph: data.graph,
        stats: data.stats,
      });
    } catch (fetchError) {
      if (fetchError instanceof Error && fetchError.name === 'AbortError') return;
      if (requestSequence !== requestSequenceRef.current) return;
      setPayload(null);
      setError('Knowledge Graph konnte nicht geladen werden.');
    } finally {
      if (requestSequence === requestSequenceRef.current) {
        setLoading(false);
      }
    }
  }, [selectedPersonaId, asOf, scope]);

  useEffect(() => {
    // Start after the effect returns; the loader sets state.
    void Promise.resolve().then(load);
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  return {
    payload: loadedScope === scope ? payload : null,
    loading,
    error,
    reload: load,
  };
}
