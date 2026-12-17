'use client';

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useCreatorScope } from './creatorContext';
import { readCreatorData, writeCreatorData } from './creatorStorage';

export { readCreatorData, writeCreatorData };

function hasStorage() {
  try {
    return !!globalThis.indexedDB;
  } catch {
    return false;
  }
}

const initial = { saving: false, saved: false, error: '', dirty: false };

export function useCreatorDraft<T>(
  name: string,
  value: T,
  restore: (value: T) => void | Promise<void>,
  { busy = false, empty = false }: { busy?: boolean; empty?: boolean } = {},
) {
  const scope = useCreatorScope();
  const enabled = !!scope.trim() && hasStorage();
  const key = useMemo(() => ({ scope, name, enabled }), [scope, name, enabled]);
  const [status, setStatus] = useState({ ...initial, key: null as typeof key | null });
  const ready = !enabled || status.key === key;
  const { saving, saved, error, dirty } = status.key === key ? status : initial;
  const current = useRef({ value, empty, restore });
  const session = useRef<{
    key: typeof key;
    last?: { value: T; empty: boolean };
    blocked: boolean;
    pending?: Promise<void>;
  } | null>(null);

  useLayoutEffect(() => {
    current.current = { value, empty, restore };
  }, [value, empty, restore]);

  useLayoutEffect(() => {
    const active: NonNullable<typeof session.current> = { key, blocked: !key.enabled };
    session.current = active;
    const start = current.current;
    async function load() {
      try {
        const stored = key.enabled ? await readCreatorData<T>(key.scope, key.name) : undefined;
        if (session.current !== active) return;
        if (stored !== undefined) await current.current.restore(stored);
        else active.last = start;
        if (session.current === active) setStatus({ ...initial, key, saved: stored !== undefined });
      } catch {
        if (session.current !== active) return;
        // Never overwrite an unreadable draft with defaults or a partial restore.
        active.blocked = true;
        setStatus({
          ...initial,
          key,
          error: 'Entwurf konnte nicht geladen werden. Lokales Speichern ist gesperrt.',
        });
      }
    }
    void load();
    return () => {
      session.current = null;
    };
  }, [key]);

  const save = useCallback(async () => {
    const active = session.current;
    if (!active?.last || active.key !== key) return;
    const next = current.current;
    if (active.blocked) {
      setStatus((previous) => ({
        ...previous,
        dirty: !next.empty,
        error:
          previous.error ||
          (key.scope.trim()
            ? 'Lokaler Browserspeicher ist nicht verfügbar.'
            : 'Keine Persona ausgewählt.'),
      }));
      return;
    }
    if (next.empty && !saved && !active.pending && !dirty) return;
    const pending = writeCreatorData(key.scope, key.name, next.empty ? undefined : next.value);
    active.pending = pending;
    setStatus({ ...initial, key, saving: true, dirty: true });
    try {
      await pending;
      if (session.current === active && active.pending === pending) {
        setStatus({ ...initial, key, saved: !next.empty });
      }
    } catch (cause) {
      if (session.current === active && active.pending === pending) {
        const message =
          (cause instanceof DOMException || cause instanceof Error) &&
          cause.name === 'QuotaExceededError'
            ? 'Nicht genügend lokaler Speicherplatz für den Entwurf.'
            : 'Entwurf konnte nicht lokal gespeichert werden.';
        setStatus({ ...initial, key, error: message, dirty: true });
      }
    } finally {
      if (active.pending === pending) active.pending = undefined;
    }
  }, [key, saved, dirty]);

  useLayoutEffect(() => {
    const active = session.current;
    if (!ready || !active) return;
    // Baseline a restored snapshot only after React commits the caller's state.
    const last = active.last;
    active.last = { value, empty };
    if (!last || (empty === last.empty && (empty || Object.is(value, last.value)))) return;
    void save();
  }, [ready, value, empty, save]);

  useLayoutEffect(() => {
    if (!busy && !dirty) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy, dirty]);

  return { ready, saving, error, saved, save };
}
