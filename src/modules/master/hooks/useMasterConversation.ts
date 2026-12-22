import { useEffect, useRef, useState } from 'react';
import { getGatewayClient } from '@/modules/gateway/ws-client';
import { reportReply } from '../components/CompanionPreferences';
import type { ApprovalDecision } from '../types';

const endpoint = '/api/master/conversations';
const messages = '/api/channels/messages';

type Thread = { id: string; title: string; modelOverride: string | null };
export type ChatApproval = {
  token: string;
  conversationId: string;
  title: string;
  toolFunctionName: string;
  toolId: string | null;
  command: string | null;
  expiresAt: number;
};
type Line = {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  metadata?: string | null;
};
// Only a completed turn can trigger the avatar. Never infer a new answer
// from loading history, a partial stream or the text of an approval prompt.
function spokenReply(line: Line) {
  try {
    const meta = line.metadata ? JSON.parse(line.metadata) : null;
    if (
      meta?.ok === false ||
      meta?.status === 'approval_required' ||
      meta?.approvalToken ||
      meta?.approval_token
    )
      return;
    if (meta?.runtime && meta.runtime !== 'model-hub') return;
    return line.content.trim();
  } catch {
    return;
  }
}
type PipelineEntry = { id: string; providerId: string; accountId: string; modelName: string };
type Session = {
  projects?: { id: string; name: string }[];
  workspaceId?: string | null;
  personaId: string;
  conversations: Thread[];
  models: string[];
  profileId: string;
  entries?: PipelineEntry[];
};

async function request<T>(
  url: string,
  signal: AbortSignal,
  method = 'GET',
  body?: object,
): Promise<T> {
  const response = await fetch(url, {
    method,
    signal,
    cache: 'no-store',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.error || 'Anfrage fehlgeschlagen.');
  return result;
}

export function useMasterConversation(
  showApprovals = false,
  onApprovalCount?: (count: number) => void,
) {
  const [session, setSession] = useState<Session>();
  const [current, setCurrent] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [reply, setReply] = useState<Line | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [model, setModel] = useState('');
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState('');
  const [partial, setPartial] = useState('');
  const [tool, setTool] = useState('');
  const [stopping, setStopping] = useState(false);
  const liveTurn = useRef<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const running = useRef<AbortController | null>(null);
  const [approvals, setApprovals] = useState<ChatApproval[] | null>(null);
  const [approvalError, setApprovalError] = useState('');
  const [decisionNote, setDecisionNote] = useState('');
  const [revision, setRevision] = useState(0);
  const workspace = session?.workspaceId ?? '';

  // A stored chat message is historical. Only the live, scoped Rust queue can
  // authorize showing actions, including after reloads or another tab's decision.
  useEffect(() => {
    if (
      !session ||
      (!onApprovalCount &&
        !showApprovals &&
        !lines.some((line) => line.metadata?.includes('approval_required')))
    )
      return;
    const url = new URLSearchParams({ approvalsOnly: 'true' });
    if (workspace) url.set('workspaceId', workspace);
    let active: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      active?.abort();
      clearTimeout(timer);
      active = new AbortController();
      const { signal } = active;
      try {
        const result = await request<{ approvals: ChatApproval[] }>(endpoint + '?' + url, signal);
        if (signal.aborted) return;
        const now = Date.now();
        const open = result.approvals.filter((item) => item.expiresAt > now);
        setApprovals(open);
        setApprovalError('');
        const wait = Math.min(
          showApprovals ? 10000 : Infinity,
          ...open.map((item) => item.expiresAt - now),
        );
        if (Number.isFinite(wait)) timer = setTimeout(refresh, wait);
      } catch {
        if (signal.aborted) return;
        setApprovals([]);
        setApprovalError('Gesprächsfreigaben konnten nicht geladen werden.');
      }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active?.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [session, workspace, lines, showApprovals, onApprovalCount, revision]);

  useEffect(() => {
    onApprovalCount?.(approvals?.length ?? 0);
    return () => onApprovalCount?.(0);
  }, [approvals?.length, onApprovalCount]);

  function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (running.current) return;
    setReply(null);
    setDecisionNote('');
    setBusy(true);
    setError('');
    void execute(action);
  }

  async function execute(action: (signal: AbortSignal) => Promise<void>) {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    try {
      await action(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(reason instanceof Error ? reason.message : 'Verbindung fehlgeschlagen.');
    } finally {
      if (!controller.signal.aborted) {
        running.current = null;
        setBusy(false);
        setPending('');
        setPartial('');
        setTool('');
        setStopping(false);
        setContinuing(false);
        liveTurn.current = null;
      }
    }
  }

  async function open(thread: Thread | undefined, signal: AbortSignal) {
    const data = thread
      ? await request<{ messages: Line[] }>(
          messages + '?conversationId=' + encodeURIComponent(thread.id),
          signal,
        )
      : null;
    if (signal.aborted) return;
    setCurrent(thread?.id ?? '');
    setModel(thread?.modelOverride ?? '');
    setLines(data?.messages ?? []);
    return data?.messages.at(-1);
  }

  function complete(id: string, line?: Line) {
    if (
      line?.role !== 'agent' ||
      line.conversationId !== id ||
      !line.id ||
      lines.some((old) => old.id === line.id)
    )
      return;
    if (spokenReply(line)) setReply(line);
    if (session) reportReply(session.personaId);
  }

  async function loadSession(
    signal: AbortSignal,
    id?: string,
    workspaceId = '',
    expectedPersona?: string,
  ) {
    const url = workspaceId
      ? endpoint + '?workspaceId=' + encodeURIComponent(workspaceId)
      : endpoint;
    const result = await request<Session>(url, signal);
    if (signal.aborted) return;
    if (
      (result.workspaceId ?? '') !== workspaceId ||
      (expectedPersona && expectedPersona !== result.personaId)
    ) {
      throw new Error('Das Projekt oder die Persona hat sich geändert. Bitte neu laden.');
    }
    const target =
      id === undefined
        ? result.conversations[0]
        : result.conversations.find((item) => item.id === id);
    if (id && !target) throw new Error('Das Gespräch ist nicht mehr verfügbar.');
    await open(target, signal);
    if (!signal.aborted) {
      setApprovals(null);
      setSession(result);
    }
  }

  useEffect(() => {
    void execute(loadSession);
    return () => {
      running.current?.abort();
      running.current = null;
    };
  }, []);

  function select(id: string) {
    void perform(async (signal) => {
      await open(
        session?.conversations.find((item) => item.id === id),
        signal,
      );
      if (!signal.aborted) setDraft('');
    });
  }

  async function saveModel(id: string, value: string, signal: AbortSignal) {
    if (id) {
      await request(endpoint, signal, 'PATCH', {
        conversationId: id,
        modelOverride: value,
        ...(session?.workspaceId && { workspaceId: session.workspaceId }),
      });
      setSession(
        (old) =>
          old && {
            ...old,
            conversations: old.conversations.map((item) =>
              item.id === id ? { ...item, modelOverride: value || null } : item,
            ),
          },
      );
    }
    setModel(value);
  }

  function send(overrideText?: string) {
    const content = (overrideText ?? draft).trim();
    if (!session || !content || busy) return;
    void perform(async (signal) => {
      let id = current;
      if (!id) {
        const { conversation } = await request<{ conversation: Thread }>(endpoint, signal, 'POST', {
          title: content.slice(0, 100),
          ...(session.workspaceId && { workspaceId: session.workspaceId }),
        });
        id = conversation.id;
        setCurrent(id);
        setSession({ ...session, conversations: [conversation, ...session.conversations] });
        if (model) {
          setModel('');
          await saveModel(id, model, signal);
        }
      }
      setDraft('');
      setPending(content);
      try {
        const payload = {
          conversationId: id,
          personaId: session.personaId,
          content,
          clientMessageId: crypto.randomUUID(),
        };
        const gateway = getGatewayClient();
        if (gateway.state === 'connected') {
          liveTurn.current = payload.clientMessageId;
          await gateway.requestStream(
            'chat.stream',
            { ...payload, streamSequence: true },
            (delta) => {
              if (signal.aborted || liveTurn.current !== payload.clientMessageId || !delta) return;
              if (delta.startsWith('\x00tc:')) {
                setTool(delta.slice(4));
                return;
              }
              setTool('');
              setPartial((previous) => previous + delta);
            },
          );
          const completed = liveTurn.current === payload.clientMessageId;
          liveTurn.current = null;
          // The server owns message IDs, approvals and provider metadata.
          const answer = await open({ id, title: '', modelOverride: model }, signal);
          if (completed && !signal.aborted) complete(id, answer);
          return;
        }
        const result = await request<{ userMessage: Line; agentMessage: Line }>(
          messages,
          signal,
          'POST',
          payload,
        );
        if (result.agentMessage.conversationId !== id || result.userMessage.conversationId !== id) {
          throw new Error('Das Gespräch hat sich geändert. Bitte Verlauf neu laden.');
        }
        setLines((previous) => [...previous, result.userMessage, result.agentMessage]);
        if (!signal.aborted) complete(id, result.agentMessage);
      } catch (reason) {
        if (signal.aborted) return;
        // A failed response may still have committed the message. Never replay it automatically.
        setDraft(content);
        await open({ id, title: '', modelOverride: model }, signal);
        throw reason;
      }
    });
  }

  function decide(approval: ChatApproval, decision: ApprovalDecision) {
    if (busy || !approvals?.includes(approval)) return;
    if (approval.expiresAt <= Date.now()) {
      setRevision((value) => value + 1);
      setDecisionNote('Die Freigabe ist abgelaufen.');
      return;
    }
    perform(async (signal) => {
      const resume =
        current === approval.conversationId && decision !== 'deny' && !!approval.command;
      setContinuing(resume);
      let answered = false;
      try {
        const result = await getGatewayClient().request<{
          ok: boolean;
          status: string;
          policyUpdated: boolean;
        }>('chat.approval.respond', {
          conversationId: approval.conversationId,
          approvalToken: approval.token,
          toolId: approval.toolId,
          toolFunctionName: approval.toolFunctionName,
          approved: decision !== 'deny',
          approveAlways: decision === 'approve_always',
        });
        if (signal.aborted) return;
        answered = resume && result.ok && result.status === 'approved';
        setDecisionNote(
          !result.ok || result.status === 'not_found'
            ? 'Diese Anfrage ist nicht mehr offen. Bei Bedarf erneut anfragen.'
            : result.status === 'denied'
              ? 'Anfrage abgelehnt.'
              : result.status === 'approval_required'
                ? 'Eine weitere Freigabe ist erforderlich.'
                : result.policyUpdated
                  ? 'Befehl dauerhaft erlaubt.'
                  : 'Einmalige Freigabe bestätigt.',
        );
      } catch {
        if (!signal.aborted)
          setDecisionNote('Entscheidung nicht bestätigt. Bitte den Verlauf prüfen.');
      } finally {
        // Never repeat a decision after a lost response. Reconcile both views.
        if (!signal.aborted) {
          setApprovals((old) => old?.filter((item) => item.token !== approval.token) ?? null);
          setRevision((value) => value + 1);
          if (current === approval.conversationId) {
            const answer = await open({ id: current, title: '', modelOverride: model }, signal);
            if (answered && !signal.aborted) complete(current, answer);
          }
        }
      }
    });
  }

  async function interrupt() {
    const active = running.current;
    if (!active || !current || !pending || stopping) return;
    setStopping(true);
    setError('');
    try {
      const response = await getGatewayClient().request<{ aborted: boolean }>('chat.abort', {
        conversationId: current,
      });
      if (!response.aborted) throw new Error('Abbruch nicht bestätigt.');
      if (active === running.current) liveTurn.current = null;
    } catch {
      if (active === running.current) {
        setError('Abbruch vom Server nicht bestätigt. Bitte Antwort abwarten.');
        setStopping(false);
      }
    }
  }

  return {
    reply,
    continuing,
    approvals,
    approvalError,
    decisionNote,
    decide,
    refreshApprovals: () => setRevision((value) => value + 1),
    session,
    current,
    lines,
    model,
    draft,
    setDraft,
    pending,
    partial,
    tool,
    stopping,
    interrupt,
    busy,
    error,
    send,
    select,
    retry: () =>
      perform((signal) =>
        loadSession(
          signal,
          session ? current : undefined,
          session?.workspaceId ?? '',
          session?.personaId,
        ),
      ),
    changeProject: (workspaceId: string) => {
      if (busy || draft.trim()) return;
      perform((signal) => loadSession(signal, undefined, workspaceId, session?.personaId));
    },
    choose: (value: string) => void perform((signal) => saveModel(current, value, signal)),
  };
}
