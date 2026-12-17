import { useEffect, useRef } from 'react';

const bottomTolerance = 24;

export function useConversationScroll(
  active: boolean,
  conversationId: string,
  messages: unknown,
  pending: string | null | undefined,
  partial?: string | null,
) {
  const thread = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useEffect(() => {
    const element = thread.current;
    if (!active || !element) return;

    follow.current = true;

    function updatePosition() {
      if (!element) return;

      follow.current =
        element.scrollHeight - element.scrollTop - element.clientHeight <= bottomTolerance;
    }

    element.addEventListener('scroll', updatePosition, { passive: true });
    // Resizing the split view or growing the draft reflows existing messages.
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (follow.current) element.scrollTop = element.scrollHeight;
          });
    observer?.observe(element);

    return () => {
      observer?.disconnect();
      element.removeEventListener('scroll', updatePosition);
    };
  }, [active, conversationId]);

  useEffect(() => {
    const element = thread.current;

    if (active && element && follow.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [active, conversationId, messages, pending, partial]);

  return thread;
}
