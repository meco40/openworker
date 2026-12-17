// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useMasterSpeech } from '@/modules/master/hooks/useMasterSpeech';

class MockRecognition {
  static instances: MockRecognition[] = [];

  lang = '';
  continuous = true;
  interimResults = true;
  onresult: ((event: ReturnType<typeof resultEvent>) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;

  start = vi.fn<() => void>();
  stop = vi.fn<() => void>();
  abort = vi.fn<() => void>();

  constructor() {
    MockRecognition.instances.push(this);
  }
}

class MockUtterance {
  lang = '';
  text: string;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

function resultEvent(text: string, isFinal = true) {
  return {
    resultIndex: 0,
    results: [{ isFinal, 0: { transcript: text } }],
  };
}

const synthesis = {
  speak: vi.fn<(utterance: MockUtterance) => void>(),
  cancel: vi.fn<() => void>(),
};

function renderSpeech(active = true) {
  const onDictation = vi.fn<(text: string) => void>();
  const hook = renderHook(({ enabled, callback }) => useMasterSpeech(enabled, callback), {
    initialProps: { enabled: active, callback: onDictation },
  });

  return { ...hook, onDictation };
}

describe('useMasterSpeech', () => {
  beforeEach(() => {
    MockRecognition.instances = [];
    vi.stubGlobal('SpeechRecognition', MockRecognition);
    vi.stubGlobal('webkitSpeechRecognition', null);
    vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance);
    vi.stubGlobal('speechSynthesis', synthesis);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('erkennt die Browserfunktionen und startet nichts automatisch', () => {
    const { result, onDictation } = renderSpeech();

    expect(result.current).toMatchObject({
      listening: false,
      speaking: false,
      canDictate: true,
      canSpeak: true,
      error: null,
    });
    expect(MockRecognition.instances).toHaveLength(0);
    expect(synthesis.speak).not.toHaveBeenCalled();
    expect(synthesis.cancel).not.toHaveBeenCalled();
    expect(onDictation).not.toHaveBeenCalled();
  });

  it('übergibt ausschließlich bestätigtes deutsches Diktat und keine Duplikate', () => {
    const { result, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;

    expect(session.lang).toBe('de-DE');
    expect(session.continuous).toBe(false);
    expect(session.interimResults).toBe(false);
    expect(session.start).toHaveBeenCalledOnce();
    expect(result.current.listening).toBe(true);

    act(() => session.onresult?.(resultEvent('Vorläufig', false)));
    expect(onDictation).not.toHaveBeenCalled();

    act(() => {
      session.onresult?.(resultEvent('  Guten Morgen  '));
      session.onresult?.(resultEvent('  Guten Morgen  '));
    });

    expect(onDictation).toHaveBeenCalledExactlyOnceWith('Guten Morgen');
    expect(synthesis.speak).not.toHaveBeenCalled();

    act(() => session.onend?.());
    expect(result.current.listening).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('verarbeitet mehrere finale Ergebnisse und ignoriert leere Transkripte', () => {
    const { result, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;

    act(() => {
      session.onresult?.({
        resultIndex: 0,
        results: [
          { isFinal: true, 0: { transcript: ' Hallo ' } },
          { isFinal: true, 0: { transcript: '  ' } },
          { isFinal: true, 0: { transcript: ' Welt ' } },
          { isFinal: false, 0: { transcript: 'Vorläufig' } },
        ],
      });
    });

    expect(onDictation).toHaveBeenCalledExactlyOnceWith('Hallo Welt');
  });

  it('akzeptiert das finale Ergebnis nach manuellem Aufnahmeende', () => {
    const { result, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;

    act(() => result.current.toggleDictation());
    expect(session.stop).toHaveBeenCalledOnce();
    expect(session.abort).not.toHaveBeenCalled();

    act(() => {
      session.onresult?.(resultEvent('Fertiger Satz'));
      session.onend?.();
    });

    expect(onDictation).toHaveBeenCalledExactlyOnceWith('Fertiger Satz');
    expect(result.current.listening).toBe(false);
  });

  it('verwendet den aktuellen Callback ohne Neustart der Aufnahme', () => {
    const { result, rerender, onDictation } = renderSpeech();
    const updatedCallback = vi.fn<(text: string) => void>();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;

    rerender({ enabled: true, callback: updatedCallback });
    act(() => session.onresult?.(resultEvent('Aktuell')));

    expect(MockRecognition.instances).toHaveLength(1);
    expect(session.abort).not.toHaveBeenCalled();
    expect(onDictation).not.toHaveBeenCalled();
    expect(updatedCallback).toHaveBeenCalledExactlyOnceWith('Aktuell');
  });

  it('unterstützt webkitSpeechRecognition', () => {
    vi.stubGlobal('SpeechRecognition', null);
    vi.stubGlobal('webkitSpeechRecognition', MockRecognition);

    const { result } = renderSpeech();

    expect(result.current.canDictate).toBe(true);
    act(() => result.current.toggleDictation());
    expect(MockRecognition.instances[0]!.start).toHaveBeenCalledOnce();
  });

  it('meldet fehlende Browserfunktionen erst bei einer Nutzeraktion', () => {
    vi.stubGlobal('SpeechRecognition', null);
    vi.stubGlobal('SpeechSynthesisUtterance', null);
    vi.stubGlobal('speechSynthesis', null);

    const { result } = renderSpeech();

    expect(result.current.canDictate).toBe(false);
    expect(result.current.canSpeak).toBe(false);
    expect(result.current.error).toBeNull();

    act(() => result.current.toggleDictation());
    expect(result.current.error).toContain('Spracherkennung');
    expect(result.current.listening).toBe(false);

    act(() => result.current.speak('Hallo'));
    expect(result.current.error).toContain('Sprachausgabe');
    expect(result.current.speaking).toBe(false);

    act(() => result.current.stop());
    expect(result.current.error).toBeNull();
  });

  it.each([
    ['not-allowed', 'Mikrofonzugriff'],
    ['service-not-allowed', 'Mikrofonzugriff'],
    ['audio-capture', 'Mikrofon'],
    ['no-speech', 'keine Sprache'],
    ['network', 'Netzwerk'],
    ['language-not-supported', 'Deutsche Spracherkennung'],
  ])('beendet die Aufnahme bei %s und erlaubt einen neuen Versuch', (code, message) => {
    const { result, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;

    act(() => {
      session.onerror?.({ error: code });
      session.onend?.();
      session.onresult?.(resultEvent('Veraltet'));
    });

    expect(result.current.listening).toBe(false);
    expect(result.current.error).toContain(message);
    expect(onDictation).not.toHaveBeenCalled();

    act(() => result.current.toggleDictation());
    expect(result.current.error).toBeNull();
    expect(result.current.listening).toBe(true);
    expect(MockRecognition.instances).toHaveLength(2);
  });

  it('fängt synchron verweigerten Mikrofonzugriff ab', () => {
    class DeniedRecognition extends MockRecognition {
      override start = vi.fn<() => void>(() => {
        throw new DOMException('Permission denied', 'NotAllowedError');
      });
    }

    vi.stubGlobal('SpeechRecognition', DeniedRecognition);
    const { result } = renderSpeech();

    act(() => result.current.toggleDictation());

    expect(result.current.listening).toBe(false);
    expect(result.current.error).toContain('Mikrofonzugriff');
  });

  it('ignoriert verspätete Ereignisse einer abgebrochenen Aufnahme', () => {
    const { result, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const first = MockRecognition.instances[0]!;
    const lateResult = first.onresult;
    const lateError = first.onerror;
    const lateEnd = first.onend;

    act(() => result.current.stop());
    expect(first.abort).toHaveBeenCalledOnce();

    act(() => result.current.toggleDictation());

    act(() => {
      lateResult?.(resultEvent('Veraltet'));
      lateError?.({ error: 'not-allowed' });
      lateEnd?.();
    });

    expect(onDictation).not.toHaveBeenCalled();
    expect(result.current.listening).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('liest nur manuell angeforderten Text auf Deutsch vor', () => {
    const { result, onDictation } = renderSpeech();

    act(() => result.current.speak('   '));
    expect(synthesis.speak).not.toHaveBeenCalled();

    act(() => result.current.speak('  Guten Tag  '));
    const speech = synthesis.speak.mock.calls[0]![0];

    expect(speech.text).toBe('Guten Tag');
    expect(speech.lang).toBe('de-DE');
    expect(result.current.speaking).toBe(true);
    expect(result.current.listening).toBe(false);
    expect(onDictation).not.toHaveBeenCalled();

    act(() => speech.onend?.());
    expect(result.current.speaking).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('ersetzt laufende Sprachausgabe und ignoriert alte Ereignisse', () => {
    const { result } = renderSpeech();

    act(() => result.current.speak('Erster Text'));
    const first = synthesis.speak.mock.calls[0]![0];
    const lateEnd = first.onend;
    const lateError = first.onerror;

    act(() => result.current.speak('Zweiter Text'));

    expect(synthesis.cancel).toHaveBeenCalledOnce();
    expect(synthesis.speak).toHaveBeenCalledTimes(2);

    act(() => {
      lateEnd?.();
      lateError?.({ error: 'synthesis-failed' });
    });

    expect(result.current.speaking).toBe(true);
    expect(result.current.error).toBeNull();

    act(() => result.current.stop());
    expect(synthesis.cancel).toHaveBeenCalledTimes(2);
    expect(result.current.speaking).toBe(false);
  });

  it('meldet Fehler der Sprachausgabe und setzt den Status zurück', () => {
    const { result } = renderSpeech();

    act(() => result.current.speak('Hallo'));
    const speech = synthesis.speak.mock.calls[0]![0];

    act(() => speech.onerror?.({ error: 'synthesis-failed' }));

    expect(result.current.speaking).toBe(false);
    expect(result.current.error).toContain('Sprachausgabe');

    synthesis.speak.mockImplementationOnce(() => {
      throw new Error('Unavailable');
    });

    act(() => result.current.speak('Neuer Versuch'));
    expect(result.current.speaking).toBe(false);
    expect(result.current.error).toContain('Sprachausgabe');
  });

  it('verhindert gleichzeitige Aufnahme und Sprachausgabe', () => {
    const { result, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;
    const lateResult = session.onresult;

    act(() => result.current.speak('Antwort'));

    expect(session.abort).toHaveBeenCalledOnce();
    expect(result.current.listening).toBe(false);
    expect(result.current.speaking).toBe(true);

    act(() => lateResult?.(resultEvent('Veraltet')));
    expect(onDictation).not.toHaveBeenCalled();

    act(() => result.current.toggleDictation());

    expect(synthesis.cancel).toHaveBeenCalledOnce();
    expect(result.current.speaking).toBe(false);
    expect(result.current.listening).toBe(true);
  });

  it('stoppt beim Tabwechsel und startet bei Rückkehr nichts automatisch', () => {
    const { result, rerender, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;
    const lateResult = session.onresult;
    const previousToggle = result.current.toggleDictation;
    const previousSpeak = result.current.speak;

    rerender({ enabled: false, callback: onDictation });

    expect(session.abort).toHaveBeenCalledOnce();
    expect(result.current.listening).toBe(false);

    act(() => {
      lateResult?.(resultEvent('Veraltet'));
      previousToggle();
      previousSpeak('Veraltet');
      result.current.toggleDictation();
      result.current.speak('Inaktiv');
    });

    expect(onDictation).not.toHaveBeenCalled();
    expect(MockRecognition.instances).toHaveLength(1);
    expect(synthesis.speak).not.toHaveBeenCalled();

    rerender({ enabled: true, callback: onDictation });
    expect(result.current.listening).toBe(false);
    expect(result.current.speaking).toBe(false);

    act(() => result.current.speak('Aktiv'));
    rerender({ enabled: false, callback: onDictation });

    expect(synthesis.cancel).toHaveBeenCalledOnce();
    expect(result.current.speaking).toBe(false);
  });

  it('stoppt beim Ausblenden des Browser-Tabs und bleibt bei Rückkehr inaktiv', () => {
    const { result, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;
    const lateResult = session.onresult;

    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      lateResult?.(resultEvent('Veraltet'));
      result.current.speak('Im Hintergrund');
    });

    expect(session.abort).toHaveBeenCalledOnce();
    expect(result.current.listening).toBe(false);
    expect(onDictation).not.toHaveBeenCalled();
    expect(synthesis.speak).not.toHaveBeenCalled();

    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(MockRecognition.instances).toHaveLength(1);
    expect(result.current.listening).toBe(false);

    act(() => result.current.speak('Vordergrund'));
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(synthesis.cancel).toHaveBeenCalledOnce();
    expect(result.current.speaking).toBe(false);
  });

  it('bricht beim Unmount die Aufnahme ab und verwirft ausstehende Ergebnisse', () => {
    const { result, unmount, onDictation } = renderSpeech();

    act(() => result.current.toggleDictation());
    const session = MockRecognition.instances[0]!;
    const lateResult = session.onresult;
    const toggle = result.current.toggleDictation;

    unmount();

    expect(session.abort).toHaveBeenCalledOnce();

    act(() => {
      lateResult?.(resultEvent('Zu spät'));
      toggle();
    });

    expect(onDictation).not.toHaveBeenCalled();
    expect(MockRecognition.instances).toHaveLength(1);
  });

  it('beendet beim Unmount ausschließlich eine selbst gestartete Sprachausgabe', () => {
    const idle = renderSpeech();
    idle.unmount();
    expect(synthesis.cancel).not.toHaveBeenCalled();

    const { result, unmount } = renderSpeech();
    act(() => result.current.speak('Vorlesen'));

    const speech = synthesis.speak.mock.calls[0]![0];
    const lateEnd = speech.onend;
    const lateError = speech.onerror;

    unmount();

    expect(synthesis.cancel).toHaveBeenCalledOnce();
    expect(speech.onend).toBeNull();
    expect(speech.onerror).toBeNull();

    act(() => {
      lateEnd?.();
      lateError?.({ error: 'synthesis-failed' });
    });

    expect(synthesis.cancel).toHaveBeenCalledOnce();
  });
});
