import { useEffect, useState } from 'react';
import {
  speechStorageKey,
  storeSpeechModel,
  validModel,
  type SpeechModel,
} from '../master/avatar/speechModel';
import { useCreatorScope } from './creatorContext';

type State = {
  // Retain the exact version we showed. An external write may already have
  // changed storage even though its event is still waiting in the task queue.
  snapshot?: string | null;
  active?: SpeechModel;
  previous?: { model?: SpeechModel };
  error?: string;
};

function current(speechKey: string): State {
  let snapshot: string | null | undefined;
  try {
    snapshot = localStorage.getItem(speechKey);
    if (snapshot) {
      const parsed: unknown = JSON.parse(snapshot);
      if (validModel(parsed)) return { snapshot, active: parsed };
    }
  } catch {
    // Match Master: unavailable storage and invalid profiles use the standard.
  }
  return { snapshot };
}

// The owner is Creator, not the conditional training tab. Only the immediately
// preceding activation is reversible; no history is written to browser storage.
export function useSpeechActivation(enabled = true) {
  const scope = useCreatorScope();
  const speechKey = speechStorageKey(scope);
  const [state, setState] = useState<State>(() => (enabled ? current(speechKey) : {}));
  useEffect(() => {
    if (!enabled) return;
    function sync(event: Event) {
      if (event instanceof StorageEvent && event.key !== null && event.key !== speechKey) return;
      const next = current(speechKey);
      setState((last) => (last.snapshot === next.snapshot ? last : next));
    }
    window.addEventListener(speechKey, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(speechKey, sync);
      window.removeEventListener('storage', sync);
    };
  }, [enabled, speechKey]);

  function apply(model?: SpeechModel, undo = false) {
    try {
      if (state.snapshot !== localStorage.getItem(speechKey)) {
        setState({
          ...current(speechKey),
          error: 'Das Master-Profil hat sich geändert. Prüfe den aktuellen Stand vor dem Ersetzen.',
        });
        return;
      }
      storeSpeechModel(model, scope);
      setState({
        snapshot: model ? JSON.stringify(model) : null,
        active: model,
        previous: undo ? undefined : { model: state.active },
      });
    } catch {
      setState({ ...state, error: 'Das Profil konnte nicht im Browser gespeichert werden.' });
    }
  }
  return { active: state.active, previous: state.previous, error: state.error, apply };
}

export type SpeechActivation = ReturnType<typeof useSpeechActivation>;
