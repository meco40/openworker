import { useEffect, useRef, useState } from 'react';
import type { useMasterSpeech } from './useMasterSpeech';
import { cleanForSpeech, extractCompleteSentences } from '../voice/sentenceQueue';

const preference = 'betaclaw.master.localAutoRead';
type Reply = { id: string; content: string };

export function useReplyReaction(
  reply: Reply | null,
  active: boolean,
  speech: Pick<
    ReturnType<typeof useMasterSpeech>,
    'mode' | 'canSpeak' | 'speak' | 'speaking' | 'listening' | 'transcribing' | 'stop'
  > & { enqueue?: ReturnType<typeof useMasterSpeech>['enqueue'] },
  partial = '',
  streaming = false,
) {
  const [auto, setAuto] = useState(() => {
    try {
      return localStorage.getItem(preference) !== 'off';
    } catch {
      return true;
    }
  });
  const [ready, setReady] = useState(false);
  const [reaction, setReaction] = useState<Reply | null>(null);
  const handled = useRef<Reply | null>(null);
  const streamed = useRef({ active: false, offset: 0, spokenAny: false });
  const { mode, canSpeak, speak, enqueue, speaking, listening, transcribing } = speech;
  // Browser and server voices can transfer text off-device. Keep those manual.
  const local =
    canSpeak && (mode.output === 'de' || mode.output === 'en' || mode.output === 'sarah');

  // Stage 1: Stream complete sentences to local TTS while the LLM is still generating.
  useEffect(() => {
    if (!streaming) return;
    if (!streamed.current.active) {
      streamed.current = { active: true, offset: 0, spokenAny: false };
    }
    if (
      !active ||
      !ready ||
      !auto ||
      !local ||
      !enqueue ||
      document.hidden ||
      listening ||
      transcribing
    )
      return;
    if (!partial || partial.length <= streamed.current.offset) return;
    const { sentences, nextOffset } = extractCompleteSentences(partial, streamed.current.offset);
    if (!sentences.length) return;
    streamed.current.offset = nextOffset;
    streamed.current.spokenAny = true;
    for (const sentence of sentences) enqueue(sentence);
  }, [streaming, partial, active, ready, auto, local, listening, transcribing, enqueue]);

  useEffect(() => {
    if (!reply || handled.current === reply) return;
    const hadStreamed = streamed.current.spokenAny;
    const flushedOffset = streamed.current.offset;
    streamed.current = { active: false, offset: 0, spokenAny: false };

    if (!active || document.hidden || listening || transcribing || (!hadStreamed && speaking)) {
      handled.current = reply;
      return;
    }

    if (hadStreamed) {
      handled.current = reply;
      if (auto && local && enqueue) {
        const tail = cleanForSpeech(
          reply.content.slice(Math.min(flushedOffset, reply.content.length)),
        );
        if (tail) enqueue(tail);
      }
      return;
    }

    // Give the renderer time to remount after returning from approvals.
    const respond = () => {
      handled.current = reply;
      if (document.hidden) return;
      if (auto && local) speak(reply.content);
      else setReaction(reply);
    };
    if (ready) return respond();
    const timeout = window.setTimeout(respond, 10000);
    return () => window.clearTimeout(timeout);
  }, [reply, active, ready, listening, transcribing, speaking, local, auto, speak, enqueue]);

  useEffect(() => {
    if (!reaction) return;
    const timer = window.setTimeout(() => setReaction(null), 1350);
    return () => window.clearTimeout(timer);
  }, [reaction]);

  function toggle(value: boolean) {
    if (!value && speaking) speech.stop();
    setAuto(value);
    try {
      localStorage.setItem(preference, value ? 'on' : 'off');
    } catch {
      // The session setting remains usable when storage is disabled.
    }
  }

  const visible = active && !!reply && reply === reaction && !speaking && !listening;
  return { auto, local, visible, toggle, setReady };
}
