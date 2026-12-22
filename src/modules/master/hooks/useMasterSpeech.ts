'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { startPcmCapture, type PcmCapture } from '../voice/pcm/capture';
import { createPcmOutput, readPcmResponse } from '../voice/pcm/output';
import { createBrowserVisemes } from '../voice/browserVisemes';
import { cleanForSpeech, splitForSpeech } from '../voice/sentenceQueue';
import { windowsSpeech } from '../voice/windowsSpeech';

type QueuedSpeech = {
  text: string;
  controller?: AbortController;
  audio?: Promise<Awaited<ReturnType<typeof windowsSpeech>>>;
};

type MasterSpeechProvider = 'browser' | 'server';

export interface MasterSpeechMode {
  input: MasterSpeechProvider;
  output: MasterSpeechProvider | 'de' | 'en' | 'sarah';
}

interface Availability {
  input: boolean;
  output: boolean;
}

const BROWSER_MODE: MasterSpeechMode = { input: 'browser', output: 'browser' };
const UNAVAILABLE: Availability = { input: false, output: false };
const MAX_TEXT_CHARS = 4000;
const SPEECH_PATH = '/api/master/speech';

function getRecognitionConstructor() {
  if (typeof window === 'undefined') return;

  return window.SpeechRecognition ?? window.webkitSpeechRecognition;
}

function recognitionError(code: string): string {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Der Mikrofonzugriff wurde verweigert.';
    case 'audio-capture':
    case 'NotFoundError':
    case 'NotReadableError':
      return 'Das Mikrofon ist nicht verfügbar.';
    case 'no-speech':
    case 'NoSpeechError':
      return 'Es wurde keine Sprache erkannt.';
    case 'network':
      return 'Die Spracherkennung hat ein Netzwerkproblem.';
    case 'language-not-supported':
      return 'Deutsche Spracherkennung wird nicht unterstützt.';
    case 'NotSupportedError':
      return 'Dieser Browser unterstützt die benötigte Audioaufnahme nicht.';
    default:
      return 'Die Spracherkennung ist fehlgeschlagen.';
  }
}

function errorName(cause: unknown): string {
  return cause instanceof DOMException || cause instanceof Error ? cause.name : '';
}

function newTurnId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }

  const values = globalThis.crypto.getRandomValues(new Uint32Array(4));
  return Array.from(values, (value) => value.toString(16).padStart(8, '0')).join('');
}

function speechError(status: number, input: boolean): string {
  switch (status) {
    case 401:
      return 'Bitte melde dich erneut an.';
    case 404:
      return 'Die Master-Persona ist nicht verfügbar.';
    case 413:
      return 'Die Aufnahme ist zu lang.';
    case 422:
      return 'Es wurde keine Sprache erkannt.';
    case 429:
      return 'Der Sprachdienst ist momentan ausgelastet.';
    case 503:
      return 'Der Sprachdienst ist nicht konfiguriert.';
    case 504:
      return 'Der Sprachdienst hat zu lange gebraucht.';
    default:
      return input
        ? 'Die Spracherkennung ist fehlgeschlagen.'
        : 'Die Sprachausgabe ist fehlgeschlagen.';
  }
}

export function useMasterSpeech(
  active: boolean,
  onDictation: (text: string) => void,
  personaId?: string | null,
  localVoice = false,
) {
  const [mode, updateMode] = useState<MasterSpeechMode>(
    localVoice ? { input: 'browser', output: 'de' } : BROWSER_MODE,
  );
  const [availability, setAvailability] = useState<(Availability & { personaId: string }) | null>(
    null,
  );
  const [listening, setListening] = useState(false);
  const [sarahAvailable, setSarahAvailable] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [output] = useState(createPcmOutput);
  const [mouth] = useState(createBrowserVisemes);

  const recognition = useRef<SpeechRecognitionInstance | null>(null);
  const utterance = useRef<SpeechSynthesisUtterance | null>(null);
  const capture = useRef<PcmCapture | null>(null);
  const pending = useRef<AbortController | null>(null);
  const queue = useRef<QueuedSpeech[]>([]);
  const draining = useRef(false);
  const ttsBusy = useRef(false);
  const generation = useRef(0);
  const enabled = useRef(false);
  const dictationCallback = useRef(onDictation);
  const modeRef = useRef(mode);
  const voiceSelected = useRef(false);

  const serverAvailable: Availability =
    personaId && availability?.personaId === personaId
      ? { input: availability.input, output: availability.output }
      : UNAVAILABLE;

  const audioSupported = typeof window !== 'undefined' && typeof window.AudioContext === 'function';

  const canDictate =
    mode.input === 'browser'
      ? typeof getRecognitionConstructor() === 'function'
      : serverAvailable.input &&
        audioSupported &&
        typeof navigator !== 'undefined' &&
        typeof navigator.mediaDevices?.getUserMedia === 'function';

  const canSpeak =
    mode.output === 'browser'
      ? typeof window !== 'undefined' &&
        typeof window.SpeechSynthesisUtterance === 'function' &&
        typeof window.speechSynthesis?.speak === 'function' &&
        typeof window.speechSynthesis?.cancel === 'function'
      : (mode.output === 'server' ? serverAvailable.output : localVoice) && audioSupported;

  useEffect(() => {
    dictationCallback.current = onDictation;
  }, [onDictation]);

  const cancel = useCallback(() => {
    generation.current++;

    const request = pending.current;
    pending.current = null;
    request?.abort();

    for (const item of queue.current) item.controller?.abort();
    queue.current = [];
    draining.current = false;
    ttsBusy.current = false;

    const recording = capture.current;
    capture.current = null;
    recording?.cancel();

    const current = recognition.current;
    recognition.current = null;

    if (current) {
      current.onresult = null;
      current.onerror = null;
      current.onend = null;

      try {
        current.abort();
      } catch {
        // Die Aufnahme kann bereits beendet sein.
      }
    }

    const speech = utterance.current;
    utterance.current = null;

    if (speech) {
      speech.onstart = null;
      speech.onboundary = null;
      mouth.clear();
      speech.onend = null;
      speech.onerror = null;

      try {
        window.speechSynthesis.cancel();
      } catch {
        // Die Browserausgabe kann bereits beendet sein.
      }
    }

    output.cancel();
  }, [output, mouth]);

  const stop = useCallback(() => {
    cancel();
    setListening(false);
    setTranscribing(false);
    setSpeaking(false);
    setError(null);
  }, [cancel]);

  const setMode = useCallback(
    (choice: Partial<MasterSpeechMode>) => {
      if (choice.output) voiceSelected.current = true;
      const previous = modeRef.current;
      const next = {
        input: choice.input ?? previous.input,
        output: choice.output ?? previous.output,
      };

      if (next.input === previous.input && next.output === previous.output) return;

      if (
        (next.input !== previous.input && next.input === 'server' && !serverAvailable.input) ||
        (next.output !== previous.output && next.output === 'server' && !serverAvailable.output)
      ) {
        setError('Der ausgewählte Sprachdienst ist nicht verfügbar.');
        return;
      }

      stop();
      modeRef.current = next;
      updateMode(next);
    },
    [serverAvailable.input, serverAvailable.output, stop],
  );

  useEffect(() => {
    if (process.env.NODE_ENV === 'production' || !localVoice) return;
    const controller = new AbortController();
    void fetch('/__rust/master-preview/voice-sarah', {
      method: 'HEAD',
      signal: controller.signal,
      redirect: 'error',
      cache: 'no-store',
    })
      .then((response) => {
        if (controller.signal.aborted || response.headers.get('x-master-voice') !== 'sarah') return;
        setSarahAvailable(true);
        // A late probe must not interrupt a voice or override a manual choice.
        if (!voiceSelected.current && modeRef.current.output === 'de' && !pending.current) {
          modeRef.current = { ...modeRef.current, output: 'sarah' };
          updateMode(modeRef.current);
        }
      })
      .catch(() => {
        // Without the optional worker the local Windows voices remain available.
      });
    return () => controller.abort();
  }, [localVoice]);

  useEffect(() => {
    enabled.current = active;

    if (!active) return;

    const handleVisibility = () => {
      if (document.hidden) stop();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', stop);

    return () => {
      enabled.current = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [active, personaId, stop]);

  useEffect(() => {
    if (!active || !personaId) return;

    const controller = new AbortController();

    const load = async () => {
      try {
        const response = await fetch(SPEECH_PATH, {
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
        });

        if (!response.ok) throw new Error('Sprachkonfiguration nicht verfügbar.');

        const data = (await response.json()) as Record<string, unknown>;

        if (controller.signal.aborted) return;

        if (
          data.ok !== true ||
          data.personaId !== personaId ||
          data.inputSampleRate !== 16000 ||
          data.outputSampleRate !== 24000
        ) {
          throw new Error('Ungültige Sprachkonfiguration.');
        }

        setAvailability({
          personaId,
          input: data.input === true,
          output: data.output === true,
        });
      } catch {
        if (!controller.signal.aborted) {
          setAvailability({ personaId, ...UNAVAILABLE });
        }
      }
    };

    void load();

    return () => controller.abort();
  }, [active, personaId]);

  const isCurrent = useCallback(
    (token: number) => generation.current === token && enabled.current && !document.hidden,
    [],
  );

  const startServerDictation = useCallback(() => {
    if (!personaId || !canDictate) {
      setError('Die lokale Spracherkennung ist nicht verfügbar.');
      return;
    }

    const token = generation.current;
    const turnId = newTurnId();

    const transcribe = async (pcm: Uint8Array<ArrayBuffer>) => {
      if (!isCurrent(token)) return;

      capture.current = null;
      setListening(false);
      setTranscribing(true);

      const controller = new AbortController();
      pending.current = controller;

      try {
        const response = await fetch(`${SPEECH_PATH}/transcribe`, {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'error',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Master-Persona-Id': personaId,
            'X-Master-Turn-Id': turnId,
          },
          body: pcm,
          signal: controller.signal,
        });

        if (!isCurrent(token)) return;

        if (!response.ok) {
          setError(speechError(response.status, true));
          return;
        }

        const data = (await response.json()) as Record<string, unknown>;

        if (!isCurrent(token)) return;

        if (
          data.ok !== true ||
          data.turnId !== turnId ||
          typeof data.text !== 'string' ||
          !data.text.trim() ||
          Array.from(data.text).length > MAX_TEXT_CHARS
        ) {
          setError('Die Spracherkennung hat kein gültiges Ergebnis geliefert.');
          return;
        }

        dictationCallback.current(data.text.trim());
      } catch {
        if (isCurrent(token) && !controller.signal.aborted) {
          setError('Die Spracherkennung ist fehlgeschlagen.');
        }
      } finally {
        pcm.fill(0);

        if (pending.current === controller) pending.current = null;
        if (isCurrent(token)) setTranscribing(false);
      }
    };

    setListening(true);

    capture.current = startPcmCapture(
      (pcm) => {
        void transcribe(pcm);
      },
      (cause) => {
        if (!isCurrent(token)) return;

        capture.current = null;
        setListening(false);
        setError(recognitionError(errorName(cause)));
      },
    );
  }, [canDictate, isCurrent, personaId]);

  const toggleDictation = useCallback(() => {
    if (!active || !enabled.current || document.hidden) return;

    if (capture.current) {
      capture.current.finish();
      return;
    }

    const current = recognition.current;

    if (current) {
      try {
        current.stop();
      } catch {
        stop();
      }
      return;
    }

    if (transcribing) {
      stop();
      return;
    }

    stop();

    if (modeRef.current.input === 'server') {
      try {
        startServerDictation();
      } catch (cause) {
        cancel();
        setListening(false);
        setError(recognitionError(errorName(cause)));
      }
      return;
    }

    const RecognitionApi = getRecognitionConstructor();

    if (typeof RecognitionApi !== 'function') {
      setError('Dieser Browser unterstützt keine Spracherkennung.');
      return;
    }

    try {
      const session = new RecognitionApi();
      recognition.current = session;
      session.lang = 'de-DE';
      session.continuous = false;
      session.interimResults = false;

      let nextResult = 0;

      session.onresult = (event) => {
        if (recognition.current !== session || !enabled.current || document.hidden) return;

        const parts: string[] = [];

        for (
          let index = Math.max(nextResult, event.resultIndex);
          index < event.results.length;
          index++
        ) {
          const result = event.results[index];
          if (!result?.isFinal) continue;

          nextResult = index + 1;
          const text = result[0]?.transcript.trim();
          if (text) parts.push(text);
        }

        if (parts.length > 0) dictationCallback.current(parts.join(' '));
      };

      session.onerror = (event) => {
        if (recognition.current !== session) return;

        recognition.current = null;
        setListening(false);
        if (event.error !== 'aborted') setError(recognitionError(event.error));
      };

      session.onend = () => {
        if (recognition.current !== session) return;

        recognition.current = null;
        setListening(false);
      };

      setListening(true);
      session.start();
    } catch (cause) {
      cancel();
      setListening(false);
      setError(recognitionError(errorName(cause)));
    }
  }, [active, cancel, startServerDictation, stop, transcribing]);

  const prefetchLocalQueue = useCallback(() => {
    const voice = modeRef.current.output;
    if (ttsBusy.current || (voice !== 'de' && voice !== 'en' && voice !== 'sarah')) return;
    // The local TTS worker processes one utterance at a time. Start only the
    // next unfetched sentence once the previous TTS request has completed so
    // sentence N+1 synthesizes while sentence N plays on Nicole without 429s.
    const nextIndex = queue.current.findIndex((item) => !item.audio);
    if (nextIndex === -1) return;
    const target = queue.current[nextIndex];
    const controller = new AbortController();
    ttsBusy.current = true;
    const audio = windowsSpeech(voice, target.text, controller.signal).finally(() => {
      ttsBusy.current = false;
    });
    // Avoid unhandled rejection warnings if cancelled before the consumer awaits it.
    void audio.catch(() => {});
    queue.current = queue.current.map((item, idx) =>
      idx === nextIndex ? { ...item, controller, audio } : item,
    );
  }, []);

  const drainLocalQueue = useCallback(
    async (token: number) => {
      if (draining.current) return;
      draining.current = true;
      setSpeaking(true);
      try {
        while (queue.current.length > 0 && isCurrent(token)) {
          prefetchLocalQueue();
          const item = queue.current.shift()!;
          const turnId = newTurnId();
          const controller = item.controller ?? new AbortController();
          pending.current = controller;
          const voice = modeRef.current.output;
          if (voice !== 'de' && voice !== 'en' && voice !== 'sarah') break;
          let audioPromise = item.audio;
          if (!audioPromise) {
            ttsBusy.current = true;
            audioPromise = windowsSpeech(voice, item.text, controller.signal).finally(() => {
              ttsBusy.current = false;
            });
          }
          await output.prepare(turnId);
          if (!isCurrent(token)) return;
          const { pcm, marks } = await audioPromise;
          if (!isCurrent(token)) return;
          if (pending.current === controller) pending.current = null;
          // Current TTS finished so the local voice worker is free — prefetch
          // the next sentence while Nicole speaks this one.
          prefetchLocalQueue();
          await new Promise<void>((resolve, reject) => {
            output.play(
              turnId,
              pcm,
              resolve,
              () => reject(new Error('Lokale Wiedergabe fehlgeschlagen.')),
              marks,
              item.text,
            );
          });
        }
      } catch (cause) {
        if (isCurrent(token)) {
          console.error('[master-speech]', cause);
          for (const item of queue.current) item.controller?.abort();
          queue.current = [];
          ttsBusy.current = false;
          output.cancel();
          setError('Lokale Wiedergabe fehlgeschlagen.');
        }
      } finally {
        if (isCurrent(token)) {
          draining.current = false;
          setSpeaking(false);
        }
      }
    },
    [isCurrent, output, prefetchLocalQueue],
  );

  const enqueue = useCallback(
    (text: string) => {
      const content = cleanForSpeech(text);
      const voice = modeRef.current.output;
      if (
        !content ||
        !active ||
        !enabled.current ||
        document.hidden ||
        !canSpeak ||
        (voice !== 'de' && voice !== 'en' && voice !== 'sarah')
      ) {
        return;
      }
      if (Array.from(content).length > MAX_TEXT_CHARS) return;
      if (!draining.current && queue.current.length === 0) {
        // Ensure any leftover dictation/recognition is stopped cleanly before speaking.
        if (recognition.current || capture.current) stop();
      }
      queue.current.push({ text: content });
      prefetchLocalQueue();
      void drainLocalQueue(generation.current);
    },
    [active, canSpeak, drainLocalQueue, prefetchLocalQueue, stop],
  );

  const speakServer = useCallback(
    async (content: string, suppliedTurnId?: string) => {
      const voice = modeRef.current.output;
      if ((!personaId && voice === 'server') || !canSpeak) {
        setError('Die konfigurierte Sprachausgabe ist nicht verfügbar.');
        return;
      }

      if (Array.from(content).length > MAX_TEXT_CHARS) {
        setError('Zum Vorlesen sind maximal 4000 Zeichen möglich.');
        return;
      }

      if (suppliedTurnId !== undefined && !/^[a-zA-Z0-9._:-]{1,128}$/.test(suppliedTurnId)) {
        setError('Ungültige Turn-ID.');
        return;
      }

      if (voice === 'de' || voice === 'en' || voice === 'sarah') {
        const chunks = splitForSpeech(content);
        if (!chunks.length) return;
        for (const chunk of chunks) queue.current.push({ text: chunk });
        prefetchLocalQueue();
        await drainLocalQueue(generation.current);
        return;
      }

      const turnId = suppliedTurnId ?? newTurnId();
      const token = generation.current;
      const controller = new AbortController();

      pending.current = controller;
      setSpeaking(true);

      const fail = (message: string) => {
        if (!isCurrent(token)) return;
        output.cancel();
        setSpeaking(false);
        setError(message);
      };

      try {
        // AudioContext während der Benutzergeste freischalten.
        await output.prepare(turnId);
        if (!isCurrent(token)) return;

        const response = await fetch(`${SPEECH_PATH}/synthesize`, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ personaId, turnId, text: content }),
          signal: controller.signal,
        });

        if (!isCurrent(token)) return;

        if (!response.ok) {
          fail(speechError(response.status, false));
          return;
        }

        const pcm = await readPcmResponse(response, turnId);

        if (!isCurrent(token)) return;

        output.play(
          turnId,
          pcm,
          () => {
            if (isCurrent(token)) setSpeaking(false);
          },
          () => fail('Die Sprachausgabe ist fehlgeschlagen.'),
        );
      } catch {
        if (!controller.signal.aborted) {
          fail('Die Sprachausgabe ist fehlgeschlagen.');
        }
      } finally {
        if (pending.current === controller) pending.current = null;
      }
    },
    [canSpeak, drainLocalQueue, isCurrent, output, personaId, prefetchLocalQueue],
  );

  const speak = useCallback(
    (text: string, turnId?: string) => {
      const content = text.trim();
      if (!content || !active || !enabled.current || document.hidden) return;

      stop();

      if (modeRef.current.output !== 'browser') {
        void speakServer(content, turnId);
        return;
      }

      if (!canSpeak) {
        setError('Dieser Browser unterstützt keine Sprachausgabe.');
        return;
      }

      try {
        const speech = new window.SpeechSynthesisUtterance(content);
        utterance.current = speech;
        speech.lang = 'de-DE';
        mouth.prepare(content);
        speech.onstart = () => {
          if (utterance.current === speech) mouth.boundary(0);
        };
        speech.onboundary = (event) => {
          if (utterance.current === speech && event.name !== 'sentence')
            mouth.boundary(event.charIndex);
        };

        speech.onend = () => {
          if (utterance.current !== speech) return;

          mouth.clear();
          utterance.current = null;
          setSpeaking(false);
        };

        speech.onerror = (event) => {
          if (utterance.current !== speech) return;

          mouth.clear();
          utterance.current = null;
          setSpeaking(false);

          if (event.error !== 'canceled' && event.error !== 'interrupted') {
            setError('Die Sprachausgabe ist fehlgeschlagen.');
          }
        };

        setSpeaking(true);
        window.speechSynthesis.speak(speech);
      } catch {
        cancel();
        setSpeaking(false);
        setError('Die Sprachausgabe konnte nicht gestartet werden.');
      }
    },
    [active, canSpeak, cancel, speakServer, stop, mouth],
  );

  return {
    mode,
    sarahAvailable,
    setMode,
    serverAvailable,
    outputAudioStream: mode.output !== 'browser' ? output.stream : mouth,
    listening,
    transcribing,
    speaking,
    canDictate,
    canSpeak,
    toggleDictation,
    speak,
    enqueue,
    stop,
    error,
  };
}
