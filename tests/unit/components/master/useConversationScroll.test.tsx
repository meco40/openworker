import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConversationScroll } from '@/modules/master/hooks/useConversationScroll';

interface Props {
  active?: boolean;
  conversationId?: string;
  messages?: string[];
  pending?: string;
  partial?: string;
}

const initialMessages = ['Hallo'];

function Conversation({
  active = true,
  conversationId = 'a',
  messages = initialMessages,
  pending = '',
  partial = '',
}: Props) {
  const ref = useConversationScroll(active, conversationId, messages, pending, partial);

  return (
    <div ref={ref} role="log">
      {messages.join('\n')}
      {partial}
    </div>
  );
}

describe('useConversationScroll', () => {
  let container: HTMLDivElement;
  let root: Root;
  let thread: HTMLDivElement;
  let height: number;
  let resize: () => void;
  const observe = vi.fn<(element: Element) => void>();
  const disconnect = vi.fn<() => void>();

  function render(props: Props = {}) {
    act(() => {
      root.render(<Conversation {...props} />);
    });
  }

  function scrollTo(position: number) {
    act(() => {
      thread.scrollTop = position;
      thread.dispatchEvent(new Event('scroll'));
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    observe.mockClear();
    disconnect.mockClear();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    height = 1000;

    render({ active: false });

    const element = container.querySelector<HTMLDivElement>('[role="log"]');
    if (!element) throw new Error('Nachrichtenverlauf fehlt.');

    thread = element;

    Object.defineProperties(thread, {
      scrollHeight: {
        configurable: true,
        get: () => height,
      },
      clientHeight: {
        configurable: true,
        value: 300,
      },
    });

    render();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('scrollt beim Öffnen zum aktuellen Verlauf', () => {
    expect(thread.scrollTop).toBe(1000);
  });

  it('folgt bei Größenwechsel nur am Ende und beendet die Beobachtung beim Ausblenden', () => {
    expect(observe).toHaveBeenCalledWith(thread);
    scrollTo(700);
    height = 1250;
    resize();
    expect(thread.scrollTop).toBe(1250);
    scrollTo(150);
    height = 1350;
    resize();
    expect(thread.scrollTop).toBe(150);
    render({ active: false });
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('folgt neuen Textfragmenten am Verlaufsende', () => {
    scrollTo(700);
    height = 1200;

    render({ pending: 'Frage', partial: 'Antwort' });

    expect(thread.scrollTop).toBe(1200);
  });

  it('erhält die manuelle Leseposition während des Streamings', () => {
    scrollTo(180);
    height = 1200;

    render({ pending: 'Frage', partial: 'Erster Teil' });

    expect(thread.scrollTop).toBe(180);

    height = 1400;

    render({ pending: 'Frage', partial: 'Erster Teil und zweiter Teil' });

    expect(thread.scrollTop).toBe(180);
  });

  it('erhält die Leseposition auch beim Abschluss der Antwort', () => {
    scrollTo(250);
    height = 1500;

    render({ messages: ['Hallo', 'Frage', 'Vollständige Antwort'] });

    expect(thread.scrollTop).toBe(250);
  });

  it('folgt nach manuellem Zurückscrollen zum Ende wieder', () => {
    scrollTo(100);
    scrollTo(690);
    height = 1250;

    render({ partial: 'Weitere Antwort' });

    expect(thread.scrollTop).toBe(1250);
  });

  it('beachtet die Toleranz am unteren Rand', () => {
    scrollTo(676);
    height = 1100;

    render({ partial: 'Antwort' });

    expect(thread.scrollTop).toBe(1100);
  });

  it('überschreibt außerhalb der Toleranz keine Leseposition', () => {
    scrollTo(675);
    height = 1100;

    render({ partial: 'Antwort' });

    expect(thread.scrollTop).toBe(675);
  });

  it('setzt die Leseposition beim Gesprächswechsel zurück', () => {
    scrollTo(120);
    height = 1600;

    render({ conversationId: 'b' });

    expect(thread.scrollTop).toBe(1600);
  });

  it('scrollt bei ausgeblendeter Ansicht nicht', () => {
    scrollTo(700);
    height = 1800;

    render({ active: false, partial: 'Antwort' });

    expect(thread.scrollTop).toBe(700);
  });

  it('folgt beim erneuten Öffnen dem aktuellen Verlauf', () => {
    scrollTo(100);

    render({ active: false });
    height = 1800;
    render({ active: true });

    expect(thread.scrollTop).toBe(1800);
  });
});
