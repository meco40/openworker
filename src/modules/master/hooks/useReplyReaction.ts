import { useEffect, useRef, useState } from 'react';
import type { useMasterSpeech } from './useMasterSpeech';

const preference = 'betaclaw.master.localAutoRead';
type Reply = { id: string; content: string };

export function useReplyReaction(
  reply: Reply | null,
  active: boolean,
  speech: Pick<
    ReturnType<typeof useMasterSpeech>,
    'mode' | 'canSpeak' | 'speak' | 'speaking' | 'listening' | 'transcribing' | 'stop'
  >,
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
  const { mode, canSpeak, speak, speaking, listening, transcribing } = speech;
  // Browser and server voices can transfer text off-device. Keep those manual.
  const local =
    canSpeak && (mode.output === 'de' || mode.output === 'en' || mode.output === 'sarah');

  useEffect(() => {
    if (!reply || handled.current === reply) return;
    if (!active || document.hidden || listening || transcribing || speaking) {
      handled.current = reply;
      return;
    }
    // Returning from approvals remounts LAM. Give the face time to load
    // before playing even a very short response.
    const respond = () => {
      handled.current = reply;
      if (document.hidden) return;
      if (auto && local) speak(reply.content);
      else setReaction(reply);
    };
    if (ready) return respond();
    const timeout = window.setTimeout(respond, 10000);
    return () => window.clearTimeout(timeout);
  }, [reply, active, ready, listening, transcribing, speaking, local, auto, speak]);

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
