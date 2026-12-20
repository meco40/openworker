import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MasterConversation, Stage } from '@/modules/master/components/MasterConversation';
import { CreatorPreview, NavigateView } from '@/modules/app-shell/navigation';
import * as portraits from '@/modules/master/avatar/personalPortrait';
import { neutral } from '@/modules/master/avatar/corrections';
import { View } from '@/shared/domain/types';
import { quietAt } from '@/modules/master/components/CompanionPreferences';

const gateway = vi.hoisted(() => ({
  state: 'disconnected',
  request: vi.fn<(method: string, params: object) => Promise<unknown>>(),
  requestStream:
    vi.fn<(method: string, params: object, emit: (delta: string) => void) => Promise<void>>(),
}));
vi.mock('@/modules/gateway/ws-client', () => ({ getGatewayClient: () => gateway }));

const props = { onTask: vi.fn<() => void>(), onApprovals: vi.fn<() => void>(), active: true };
const chat = { id: 'a', title: 'Erstes Gespräch', modelOverride: null };
const session = { personaId: 'p1', conversations: [], models: ['deepseek'] };
const line = { id: '1', conversationId: 'a', role: 'user', content: 'Hallo' };
const response = (data: object) => Promise.resolve(Response.json({ ok: true, ...data }));
const api = vi.fn<typeof fetch>();
const draft = () => screen.getByRole('textbox');
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Senden' }));
beforeEach(() => {
  gateway.state = 'disconnected';
  gateway.request.mockReset();
  gateway.requestStream.mockReset();
  api.mockReset();
  vi.stubGlobal('fetch', api);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: (input: object[]) => void) {}
      observe() {
        this.callback([{ contentRect: { width: 324, height: 182 } }]);
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Master conversation', () => {
  it.each([true, false])(
    'consumes the one-time Hybrid link with asset available = %s',
    async (trained) => {
      vi.stubEnv('NODE_ENV', 'development');
      api
        .mockResolvedValueOnce(new Response(null, { headers: { 'x-master-avatar': 'gnm' } }))
        .mockResolvedValueOnce(
          new Response(null, {
            status: trained ? 200 : 404,
            headers: { 'content-type': 'application/octet-stream' },
          }),
        );
      const url = location.href;
      const state = history.state;
      history.replaceState({ entry: 1 }, '', '/?view=master&avatar=hybrid&entry=direct#chat');
      try {
        render(
          <CreatorPreview.Provider value={true}>
            <Stage
              state="idle"
              active={false}
              preview
              outputAudioStream={{ drivePcm: () => () => {}, observePcm: () => () => {} }}
            />
          </CreatorPreview.Provider>,
        );
        await screen.findByRole('button', {
          name: trained ? 'Hybrid' : 'Nicole · GNM',
          pressed: true,
        });
        expect(location.search + location.hash).toBe('?view=master&entry=direct#chat');
        expect(history.state).toEqual({ entry: 1 });
        history.replaceState(null, '', '/?view=master&avatar=hybrid');
        expect(screen.getAllByRole('button')).toHaveLength(trained ? 2 : 1);
        fireEvent.click(screen.getByRole('button', { name: 'Nicole · GNM' }));
        expect(screen.getByRole('button', { name: 'Nicole · GNM', pressed: true })).toBeVisible();
        expect(location.search).toBe('?view=master');
      } finally {
        history.replaceState(state, '', url);
      }
    },
  );

  it('keeps personal portraits and gates Creator independently of the local previews', async () => {
    const navigate = vi.fn<(view: View) => void>();
    const portrait = {
      file: new File(['mock'], 'portrait.jpg'),
      width: 512,
      height: 512,
      face: [],
      sha256: 'a'.repeat(64),
      profile: neutral,
    };
    const studio = (allowed: boolean) => (
      <CreatorPreview.Provider value={allowed}>
        <NavigateView.Provider value={navigate}>
          <Stage state="idle" active={false} personal={{ scope: 'p1', portrait }} />
        </NavigateView.Provider>
      </CreatorPreview.Provider>
    );
    const ui = render(studio(false));
    expect(screen.getByText('Mein Porträt')).toBeVisible();
    expect(screen.queryByText(/Creator/)).toBeNull();
    await act(async () => ui.rerender(studio(true)));
    fireEvent.click(screen.getByRole('button', { name: 'Creator' }));
    expect(navigate.mock.calls).toEqual([[View.CREATOR]]);
    const forget = vi.spyOn(portraits, 'forgetPortrait').mockRejectedValue(new Error('storage'));
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    try {
      const remove = screen.getByRole('button', { name: 'Porträt entfernen' });
      await act(async () => {
        fireEvent.click(remove);
      });
      expect(forget).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(remove);
      });
      expect(forget.mock.calls).toEqual([['p1']]);
      expect(screen.getByRole('alert')).toHaveTextContent('Porträt konnte nicht entfernt werden.');
    } finally {
      confirm.mockRestore();
      forget.mockRestore();
    }
  });

  it.each([
    ['Einmal erlauben', true, false],
    ['Immer erlauben', true, true],
    ['Ablehnen', false, false],
  ] as const)(
    'shares live tool approvals with the queue and reconciles %s',
    async (label, approved, always) => {
      const approval = {
        conversationId: chat.id,
        title: chat.title,
        token: 'one-shot',
        command: 'python -c "print(1)"',
        toolId: 'python',
        toolFunctionName: 'python_execute',
        expiresAt: Date.now() + 60000,
      };
      const history = {
        ...line,
        role: 'agent',
        metadata: JSON.stringify({ status: 'approval_required', approval_token: approval.token }),
      };
      const count = vi.fn<(n: number) => void>();
      let pending = true;
      api.mockImplementation((url) => {
        if (url === '/api/master/conversations') {
          return response({ ...session, projects: [{ id: 'w1', name: 'Testprojekt' }] });
        }
        if (url === '/api/master/conversations?approvalsOnly=true') {
          return response({ approvals: [] });
        }
        if (String(url).includes('approvalsOnly')) {
          expect(url).toBe('/api/master/conversations?approvalsOnly=true&workspaceId=w1');
          return response({ approvals: pending ? [approval] : [] });
        }
        if (String(url).includes('/messages?'))
          return response({
            messages: pending
              ? [history]
              : [history, { ...line, id: '2', role: 'agent', content: 'Ergebnis' }],
          });
        return response({ ...session, workspaceId: 'w1', conversations: [chat] });
      });
      gateway.request.mockImplementation(async () => {
        pending = false;
        return { ok: true, status: approved ? 'approved' : 'denied', policyUpdated: always };
      });
      const { rerender } = render(<MasterConversation {...props} onApprovalCount={count} />);
      fireEvent.change(await screen.findByLabelText('Gesprächsbereich'), {
        target: { value: 'w1' },
      });
      await screen.findByText(approval.command);
      await waitFor(() => expect(count).toHaveBeenLastCalledWith(1));
      fireEvent.change(draft(), { target: { value: 'Fortsetzung' } });
      if (always || !approved)
        rerender(
          <MasterConversation {...props} active={false} showApprovals onApprovalCount={count} />,
        );
      fireEvent.click(await screen.findByRole('button', { name: label }));
      await waitFor(() => expect(count).toHaveBeenLastCalledWith(0));
      expect(gateway.request).toHaveBeenCalledTimes(1);
      expect(gateway.request).toHaveBeenCalledWith('chat.approval.respond', {
        conversationId: 'a',
        approvalToken: 'one-shot',
        toolId: 'python',
        toolFunctionName: 'python_execute',
        approved,
        approveAlways: always,
      });
      rerender(<MasterConversation {...props} onApprovalCount={count} />);
      expect(await screen.findByText('Ergebnis')).toBeInTheDocument();
      expect(screen.getByText('Freigabe nicht mehr offen')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
      expect(draft()).toHaveValue('Fortsetzung');
    },
  );

  it('never offers an expired token or turns a stored prompt into an action', async () => {
    api
      .mockImplementationOnce(() => response({ ...session, conversations: [chat] }))
      .mockImplementationOnce(() =>
        response({
          messages: [
            {
              ...line,
              role: 'agent',
              metadata: JSON.stringify({ status: 'approval_required', approvalToken: 'old' }),
            },
          ],
        }),
      )
      .mockImplementation(() =>
        response({
          approvals: [
            { token: 'old', conversationId: 'a', command: 'echo test', expiresAt: Date.now() - 1 },
          ],
        }),
      );
    render(<MasterConversation {...props} />);
    expect(await screen.findByText('Freigabe nicht mehr offen')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Einmal erlauben' })).not.toBeInTheDocument();
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it('handles companion quiet hours including midnight and the end boundary', () => {
    expect(quietAt('00:01', '22:00', '08:00')).toBe(true);
    expect(quietAt('08:00', '22:00', '08:00')).toBe(false);
    expect(quietAt('10:00', '10:00', '11:00')).toBe(true);
    expect(quietAt('12:00', '10:00', '10:00')).toBe(false);
  });

  it('reconciles an interrupted stream without replaying it or accepting late deltas', async () => {
    api
      .mockImplementationOnce(() => response({ ...session, conversations: [chat] }))
      .mockImplementationOnce(() => response({ messages: [] }))
      .mockImplementationOnce(() => response({ messages: [line] }));
    gateway.state = 'connected';
    let emit!: (delta: string) => void;
    let finish!: () => void;
    gateway.requestStream.mockImplementationOnce((_method, _payload, callback) => {
      emit = callback;
      emit('Zwischenstand');
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    gateway.request
      .mockResolvedValueOnce({ aborted: false })
      .mockResolvedValueOnce({ aborted: true });
    const { rerender } = render(<MasterConversation {...props} />);
    await screen.findByText(chat.title);
    fireEvent.change(draft(), { target: { value: 'Hallo' } });
    send();
    await screen.findByText('Zwischenstand');
    expect(gateway.requestStream).toHaveBeenCalledWith(
      'chat.stream',
      expect.objectContaining({ conversationId: 'a', streamSequence: true }),
      expect.any(Function),
    );
    rerender(<MasterConversation {...props} companion />);
    const stop = screen.getByRole('button', { name: 'Antwort abbrechen' });
    fireEvent.click(stop);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Abbruch vom Server nicht bestätigt',
    );
    fireEvent.click(stop);
    await act(async () => {
      await Promise.resolve();
      emit('verspätet');
    });
    expect(screen.queryByText(/verspätet/)).toBeNull();
    await act(async () => finish());
    await screen.findByText('Hallo');
    expect(screen.queryByText('Zwischenstand')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
    expect(gateway.request).toHaveBeenCalledWith('chat.abort', { conversationId: 'a' });
  });

  it('keeps the draft and chat mounted without loading a local avatar outside the preview', async () => {
    // Local assets alone must not trigger preview model or voice requests.
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('NEXT_PUBLIC_MASTER_PREVIEW', '1');
    api.mockImplementationOnce(() => response(session));
    const { rerender } = render(<MasterConversation {...props} />);
    await waitFor(() => expect(draft()).not.toHaveAttribute('readonly'));
    expect(screen.queryByRole('group', { name: 'Avatar auswählen' })).toBeNull();
    fireEvent.change(draft(), { target: { value: 'Privater Text' } });
    rerender(<MasterConversation {...props} active={false} />);
    rerender(<MasterConversation {...props} />);
    expect(draft()).toHaveValue('Privater Text');
    expect(api).toHaveBeenCalledTimes(1);
    expect(api.mock.calls[0][0]).toBe('/api/master/conversations');
  });

  it('creates a personal conversation on first send and saves the preference before sending text', async () => {
    api
      .mockImplementationOnce(() => response(session))
      .mockImplementationOnce(() => response({ conversation: chat }))
      .mockImplementationOnce(() => response({}))
      .mockImplementationOnce(() =>
        response({
          userMessage: line,
          agentMessage: {
            ...line,
            id: '2',
            role: 'agent',
            content: 'Guten Tag',
            metadata: JSON.stringify({ provider: 'openrouter', model: 'fallback-model' }),
          },
        }),
      );
    render(<MasterConversation {...props} />);
    await screen.findByText('deepseek');
    fireEvent.change(screen.getByLabelText('Bevorzugtes Modell'), {
      target: { value: 'deepseek' },
    });
    await waitFor(() => expect(draft()).not.toHaveAttribute('readonly'));
    fireEvent.change(draft(), { target: { value: 'Hallo' } });
    send();
    expect(await screen.findByText('Guten Tag')).toBeInTheDocument();
    expect(await screen.findByText('Antwort bereit')).toBeInTheDocument();
    expect(screen.getByText('openrouter · fallback-model')).toBeInTheDocument();
    expect(api.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/master/conversations', 'GET'],
      ['/api/master/conversations', 'POST'],
      ['/api/master/conversations', 'PATCH'],
      ['/api/channels/messages', 'POST'],
    ]);
    expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toEqual({
      conversationId: 'a',
      modelOverride: 'deepseek',
    });
    expect(JSON.parse(String(api.mock.calls[3][1]?.body))).toMatchObject({
      conversationId: 'a',
      personaId: 'p1',
      content: 'Hallo',
    });
  });

  it('only reacts to the new final answer, never to history or a partial stream', async () => {
    const previous = { ...line, role: 'agent', content: 'Früher' };
    const answer = {
      ...previous,
      id: 'next',
      content: 'Es ist drei Uhr.',
      metadata: JSON.stringify({ runtime: 'model-hub', ok: true }),
    };
    api
      .mockImplementationOnce(() => response({ ...session, conversations: [chat] }))
      .mockImplementationOnce(() => response({ messages: [previous] }))
      .mockImplementationOnce(() => response({ messages: [previous, answer] }));
    gateway.state = 'connected';
    let finish!: () => void;
    gateway.requestStream.mockImplementationOnce((_method, _params, emit) => {
      emit('Es ist …');
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    render(<MasterConversation {...props} />);
    await screen.findByText('Früher');
    expect(screen.queryByText('Antwort bereit')).not.toBeInTheDocument();
    fireEvent.change(draft(), { target: { value: 'Wie viel Uhr haben wir?' } });
    send();
    await screen.findByText('Es ist …');
    expect(screen.getByText('Denkt nach')).toBeInTheDocument();
    await act(async () => finish());
    expect(await screen.findByText('Antwort bereit')).toBeInTheDocument();
    expect(screen.getByText(answer.content)).toBeInTheDocument();
  });

  it('recovers the same conversation after a failed POST without replaying it', async () => {
    const second = { ...chat, id: 'b', title: 'Andere' };
    api
      .mockImplementationOnce(() => response({ ...session, conversations: [chat] }))
      .mockImplementationOnce(() => response({ messages: [] }))
      .mockRejectedValueOnce(new Error('Netzwerkfehler'))
      .mockImplementationOnce(() => response({ messages: [line] }))
      .mockImplementationOnce(() => response({ ...session, conversations: [second, chat] }))
      .mockImplementationOnce(() => response({ messages: [line] }));
    render(<MasterConversation {...props} />);
    await screen.findByText(chat.title);
    fireEvent.change(draft(), { target: { value: 'Hallo' } });
    send();
    expect(await screen.findByRole('alert')).toHaveTextContent('Netzwerkfehler');
    expect(draft()).toHaveValue('Hallo');
    fireEvent.click(screen.getByText('Verlauf neu laden'));
    await screen.findByText('Andere');
    expect(screen.getByLabelText('Gespräch')).toHaveValue('a');
    expect(api.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });
});
