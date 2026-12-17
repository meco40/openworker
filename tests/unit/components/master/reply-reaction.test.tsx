import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useReplyReaction } from '@/modules/master/hooks/useReplyReaction';
import type { MasterSpeechMode } from '@/modules/master/hooks/useMasterSpeech';

const reply = { id: 'answer', content: 'Es ist drei Uhr.' };
function setup(output: MasterSpeechMode['output'], active = true) {
  const speech = {
    mode: { output, input: 'browser' as const },
    canSpeak: true,
    listening: false,
    transcribing: false,
    speaking: false,
    speak: vi.fn<(text: string) => void>(),
    stop: vi.fn<() => void>(),
  };
  const hook = renderHook((visible: boolean) => useReplyReaction(reply, visible, speech), {
    initialProps: active,
  });
  return { ...hook, speech };
}

afterEach(() => localStorage.removeItem('betaclaw.master.localAutoRead'));

it('waits for the avatar after approval and speaks exactly once', () => {
  const { result, rerender, speech } = setup('de');
  expect(speech.speak).not.toHaveBeenCalled();
  act(() => result.current.setReady(true));
  expect(speech.speak).toHaveBeenCalledWith(reply.content);
  rerender(false);
  rerender(true);
  expect(speech.speak).toHaveBeenCalledTimes(1);
});

it.each(['browser', 'server'] as const)(
  'uses silent expression for %s without sending text',
  (output) => {
    const { result, speech } = setup(output);
    act(() => result.current.setReady(true));
    expect(result.current.visible).toBe(true);
    expect(speech.speak).not.toHaveBeenCalled();
  },
);

it('respects muting across remounts and does not replay when re-enabled', () => {
  const first = setup('en');
  act(() => first.result.current.toggle(false));
  first.unmount();
  const { result, speech } = setup('de');
  act(() => result.current.setReady(true));
  expect(result.current.visible).toBe(true);
  act(() => result.current.toggle(true));
  expect(speech.speak).not.toHaveBeenCalled();
});

it('discards a reply received outside the conversation', () => {
  const { result, rerender, speech } = setup('de', false);
  rerender(true);
  act(() => result.current.setReady(true));
  expect(speech.speak).not.toHaveBeenCalled();
  expect(result.current.visible).toBe(false);
});
