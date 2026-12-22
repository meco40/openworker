import { lazy, Suspense, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useMasterConversation } from '../hooks/useMasterConversation';
import { ChatApprovalCard, approvalToken } from './ChatApprovalCard';
import { useMasterSpeech } from '../hooks/useMasterSpeech';
import { useReplyReaction } from '../hooks/useReplyReaction';
import { useConversationScroll } from '../hooks/useConversationScroll';
import type { FaceState, MasterAvatarAudioStream } from '../types';
import MasterHybrid from './MasterHybrid';
import LiveMotionStudio from './LiveMotionStudio';
import { CreatorPreview, NavigateView, useMasterPreview } from '@/modules/app-shell/navigation';
import { View } from '@/shared/domain/types';
import { useConfirmDialog } from '@/components/shared/ConfirmDialogProvider';
import { forgetPortrait, preferAvatar, useActivePortrait } from '../avatar/personalPortrait';
import { CreatorPortrait, CreatorScope } from '../../creator/creatorContext';
import type { Expression } from '../avatar/speechArticulation';

import ViewErrorBoundary from '@/components/ViewErrorBoundary';
import styles from './Master.module.css';

const MasterGnm = process.env.NODE_ENV === 'development' ? lazy(() => import('./MasterGnm')) : null;

const paths = {
  bubble: 'M21 11a9 8 0 0 1-9 8 11 11 0 0 1-4-.8L3 20l1.5-4A8 8 0 0 1 3 11a9 8 0 0 1 18 0Z',
  plus: 'M5 12h14M12 5v14',
  send: 'M12 20V4m-7 7 7-7 7 7',
  task: 'M20 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10M8 11l4 4 9-11',
  shield: 'M12 2 3.5 6v5c0 5 4 9 8.5 11 4.5-2 8.5-6 8.5-11V6Z',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6',
  sound: 'M11 4 6 9H3v6h3l5 5ZM15 9q3 3 0 6M18 5q7 7 0 14',
  stop: 'M5 5h14v14H5Z',
};

function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

const models = {
  portrait: 'Mein Porträt',
  hybrid: 'Hybrid',
  gnm: 'Nicole · GNM',
};
type AvatarMode = keyof typeof models;

function consumeHybridRequest() {
  const url = new URL(window.location.href);
  if (url.searchParams.get('avatar') !== 'hybrid') return false;
  url.searchParams.delete('avatar', 'hybrid');
  window.history.replaceState(window.history.state, '', url);
  return true;
}

export function Stage({
  personal,
  openStudio,
  state,
  active,
  personaId,
  outputAudioStream,
  preview: previewRequested = false,
  onReady,
  replyReady,
  awaitingApproval,
  readDraft,
}: {
  personal?: ReturnType<typeof useActivePortrait>;
  readDraft?: () => void;
  openStudio?: () => void;
  preview?: boolean;
  onReady?: (ready: boolean) => void;
  replyReady?: boolean;
  awaitingApproval?: boolean;
  state: FaceState;
  active: boolean;
  personaId?: string;
  outputAudioStream?: MasterAvatarAudioStream | null;
}) {
  const creatorPreview = useContext(CreatorPreview);
  const navigate = useContext(NavigateView);
  const preview = creatorPreview && previewRequested;
  const portrait = personal?.portrait;
  const confirm = useConfirmDialog();
  const [removeError, setRemoveError] = useState<typeof portrait>();
  const [assets, setAssets] = useState<{ gnm: boolean; hybrid: boolean; requested: boolean }>();
  const [choice, setChoice] = useState<{ source: typeof personal; mode: AvatarMode }>();
  const [expression, setExpression] = useState<Expression>('auto');
  const [unavailable, setUnavailable] = useState<AvatarMode>();
  useEffect(() => {
    if (process.env.NODE_ENV !== 'development' || !preview) return;
    const request = new AbortController();
    async function detect() {
      const [{ hybridEndpoint }, { endpoint }] = await Promise.all([
        import('../avatar/hybrid'),
        import('../avatar/gnm'),
      ]);
      if (request.signal.aborted || !endpoint || !hybridEndpoint) return;
      const detectAsset = (path: string) =>
        fetch(path, {
          method: 'HEAD',
          signal: request.signal,
          cache: 'no-store',
          redirect: 'error',
        }).catch(() => null);
      const [result, asset] = await Promise.all([
        detectAsset(endpoint),
        detectAsset(hybridEndpoint),
      ]);
      if (request.signal.aborted) return;
      setAssets({
        gnm: !!result?.ok && result.headers.get('x-master-avatar') === 'gnm',
        hybrid: !!asset?.ok && asset.headers.get('content-type') === 'application/octet-stream',
        requested: consumeHybridRequest(),
      });
    }
    void detect().catch(() => {
      if (!request.signal.aborted) setAssets({ gnm: false, hybrid: false, requested: false });
    });
    return () => request.abort();
  }, [preview, personaId]);
  function choose(next: AvatarMode) {
    consumeHybridRequest();
    setUnavailable(undefined);
    setChoice({ source: personal, mode: next });
    if (assets?.requested) setAssets({ ...assets, requested: false });
    if (personaId) preferAvatar(personaId, next);
  }
  const portraitFailed = useCallback(() => setUnavailable('portrait'), []);
  const gnmFailed = useCallback(() => setUnavailable('gnm'), []);
  const hybridFailed = useCallback(() => setUnavailable('hybrid'), []);
  const missingAudio = (id?: AvatarMode) =>
    (id === 'gnm' && !outputAudioStream?.drivePcm) ||
    (id === 'hybrid' && !outputAudioStream?.observePcm);
  const modes = (Object.keys(models) as AvatarMode[]).filter((id) =>
    id === 'portrait' ? !!portrait : preview && assets?.[id],
  );
  const preferred =
    choice && choice.source === personal
      ? choice.mode
      : assets?.requested && assets.hybrid
        ? 'hybrid'
        : personal?.mode;
  const mode =
    modes.find((id) => id === preferred) ??
    (portrait ? 'portrait' : modes.includes('gnm') ? 'gnm' : modes[0]);
  const selected = mode && !missingAudio(mode) && unavailable !== mode ? mode : undefined;
  const detecting = preview && !assets;
  useEffect(() => {
    if (!active || selected || detecting) return;
    onReady?.(true);
    return () => onReady?.(false);
  }, [active, selected, detecting, onReady]);
  const labels = {
    idle: awaitingApproval ? 'Freigabe nötig' : 'Bereit',
    thinking: 'Denkt nach',
    listening: replyReady ? 'Antwort bereit' : 'Hört zu',
    speaking: 'Spricht',
  };
  if (!mode) return <output className={styles.state}>{labels[state]}</output>;
  return (
    <div className={styles.stage}>
      <fieldset aria-label="Avatar auswählen" className={styles.models}>
        {modes.map((id) => (
          <button
            type="button"
            key={id}
            aria-pressed={selected === id}
            disabled={state === 'speaking' || missingAudio(id)}
            title={missingAudio(id) ? 'Bitte eine lokale Stimme wählen' : undefined}
            onClick={() => choose(id)}
          >
            {models[id]}
          </button>
        ))}
      </fieldset>
      <div className={styles.viewport}>
        <ViewErrorBoundary key={selected} label="Avatar">
          <Suspense fallback={<output>Avatar wird geladen …</output>}>
            {selected === 'portrait' && active && portrait && (
              <MasterHybrid
                expression={expression}
                state={state}
                stream={outputAudioStream ?? undefined}
                label={labels[state]}
                onReady={onReady}
                onFailure={portraitFailed}
              />
            )}
            {selected === 'hybrid' && active && outputAudioStream && (
              <MasterHybrid
                developmentPreview
                expression={expression}
                state={state}
                stream={outputAudioStream}
                label={labels[state]}
                onReady={onReady}
                onFailure={hybridFailed}
              />
            )}
            {MasterGnm && selected === 'gnm' && active && outputAudioStream && (
              <MasterGnm
                state={state}
                expression={expression}
                stream={outputAudioStream}
                label={labels[state]}
                onReady={onReady}
                onFailure={gnmFailed}
              />
            )}
          </Suspense>
        </ViewErrorBoundary>
        {(selected || mode === 'portrait') && (
          <section aria-label="Gesichtsausdruck" className={styles.expression}>
            {selected && (
              <label>
                Mimik
                <select
                  aria-label="Mimik"
                  value={expression}
                  disabled={state === 'speaking'}
                  onChange={(event) => setExpression(event.target.value as Expression)}
                >
                  <option value="auto">Auto</option>
                  <option value="neutral">Neutral</option>
                  <option value="smile">Lächeln</option>
                  <option value="amazed">Erstaunt</option>
                  <option value="empathetic">Mitfühlend</option>
                  <option value="playful">Spielerisch</option>
                  <option value="thoughtful">Nachdenklich</option>
                </select>
              </label>
            )}
            {creatorPreview && navigate && (
              <button type="button" onClick={() => navigate(View.CREATOR)}>
                Creator
              </button>
            )}
            {(selected === 'hybrid' || selected === 'portrait') && openStudio && (
              <button type="button" disabled={state !== 'idle'} onClick={openStudio}>
                Live-Studio
              </button>
            )}
            {mode === 'portrait' && personal && (
              <button
                type="button"
                disabled={state !== 'idle'}
                onClick={async () => {
                  if (
                    !(await confirm({
                      title: 'Aktiviertes Porträt entfernen?',
                      description:
                        'Das Porträt wird aus Master entfernt. Der Creator-Entwurf bleibt erhalten.',
                      tone: 'danger',
                      confirmLabel: 'Entfernen',
                      cancelLabel: 'Abbrechen',
                    }))
                  )
                    return;
                  try {
                    await forgetPortrait(personal.scope);
                  } catch {
                    setRemoveError(portrait);
                  }
                }}
              >
                Porträt entfernen
              </button>
            )}
            {portrait && mode === 'portrait' && removeError === portrait && (
              <span role="alert">Porträt konnte nicht entfernt werden.</span>
            )}
            {selected && readDraft && (
              <button
                type="button"
                onClick={readDraft}
                title="Mit der gewählten Stimme vorlesen. Je nach Stimme kann Text an einen Sprachdienst gehen."
              >
                Entwurf sprechen
              </button>
            )}
          </section>
        )}
        {!selected && (
          <span className={styles.avatarError} role="alert">
            {unavailable === mode
              ? models[mode] + ' nicht verfügbar'
              : 'Bitte eine lokale Stimme wählen'}
          </span>
        )}
      </div>
    </div>
  );
}

function replyModel(metadata?: string | null) {
  if (!metadata) return null;
  try {
    const data = JSON.parse(metadata);
    if (typeof data?.model !== 'string' || !data.model) return null;
    const model =
      typeof data.provider === 'string' && data.provider
        ? data.provider + ' · ' + data.model
        : data.model;
    switch (data.fallbackReason) {
      case 'model_unavailable':
        return model + ' · Wechsel wegen inaktivem oder fehlendem Modell';
      case 'account_unavailable':
        return model + ' · Wechsel wegen fehlendem Modellkonto';
      case 'rate_limit':
        return model + ' · Wechsel wegen Anfragelimit';
      case 'provider_failure':
        return model + ' · Wechsel nach fehlgeschlagenem Modellaufruf';
      default:
        return model;
    }
  } catch {
    // Older messages may contain unstructured metadata.
    return null;
  }
}

interface Props {
  onResume?: () => void;
  showApprovals?: boolean;
  onApprovalCount?: (count: number) => void;
  taskStatus?: { title: string; state: string; detail?: string | null; open: () => void };
  personaId?: string;
  companion?: boolean;
  active: boolean;
  onTask: (draft: string) => void;
  onApprovals: () => void;
}

export function MasterConversation({
  onResume,
  showApprovals,
  onApprovalCount,
  active,
  onTask,
  onApprovals,
  personaId,
  companion,
  taskStatus,
}: Props) {
  const chat = useMasterConversation(showApprovals, onApprovalCount);
  const personal = useActivePortrait(personaId);
  const preview = useMasterPreview() && !companion;
  const [voiceDialog, setVoiceDialog] = useState(false);
  const voiceDialogRef = useRef(false);
  const draftRef = useRef(chat.draft);
  const sendRef = useRef(chat.send);
  useEffect(() => {
    draftRef.current = chat.draft;
    sendRef.current = chat.send;
  }, [chat.draft, chat.send]);
  const speech = useMasterSpeech(
    active,
    (text) => {
      if (voiceDialogRef.current) {
        const combined = [draftRef.current.trim(), text].filter(Boolean).join(' ');
        if (combined) sendRef.current(combined);
        return;
      }
      chat.setDraft((previous) => [previous.trim(), text].filter(Boolean).join(' '));
    },
    personaId,
    preview,
  );
  const thread = useConversationScroll(
    active,
    chat.current,
    chat.lines,
    chat.pending,
    chat.partial,
  );
  const input = useRef<HTMLTextAreaElement>(null);
  const lastReply = [...chat.lines].reverse().find((line) => line.role === 'agent')?.content;
  const [studio, setStudio] = useState(false);
  const reaction = useReplyReaction(
    chat.reply,
    active && !studio,
    speech,
    chat.partial,
    Boolean(chat.pending),
  );
  // Stage 4: In hands-free Sprachgespräch mode, return to listening right after Nicole finishes speaking.
  const voiceDialogActive = voiceDialog && !speech.error;
  const { toggleDictation } = speech;
  useEffect(() => {
    voiceDialogRef.current = voiceDialogActive;
  }, [voiceDialogActive]);
  const wasSpeaking = useRef(false);
  useEffect(() => {
    if (speech.speaking) {
      wasSpeaking.current = true;
      return;
    }
    if (
      !voiceDialogActive ||
      !wasSpeaking.current ||
      !active ||
      studio ||
      chat.busy ||
      chat.pending ||
      speech.listening ||
      speech.transcribing ||
      !speech.canDictate
    ) {
      return;
    }
    wasSpeaking.current = false;
    const timer = window.setTimeout(() => {
      if (voiceDialogRef.current) toggleDictation();
    }, 450);
    return () => window.clearTimeout(timer);
  }, [
    voiceDialogActive,
    active,
    studio,
    chat.busy,
    chat.pending,
    speech.speaking,
    speech.listening,
    speech.transcribing,
    speech.canDictate,
    toggleDictation,
  ]);
  const toggleVoiceDialog = (enabled: boolean) => {
    setVoiceDialog(enabled);
    wasSpeaking.current = false;
    if (enabled) {
      if (!reaction.auto) reaction.toggle(true);
      if (!speech.listening && !speech.speaking && !chat.busy && speech.canDictate) {
        speech.toggleDictation();
      }
    } else if (speech.listening) {
      speech.stop();
    }
  };
  const ready = reaction.visible && !speech.listening;
  const state = speech.listening
    ? 'listening'
    : speech.speaking
      ? 'speaking'
      : chat.pending || chat.continuing
        ? 'thinking'
        : ready
          ? 'listening'
          : 'idle';
  function select(id: string) {
    speech.stop();
    chat.select(id);
    input.current?.focus();
  }
  const locked = chat.busy || !chat.session || speech.listening || speech.transcribing;
  function submit() {
    if (locked || !chat.draft.trim()) return;
    speech.stop();
    chat.send();
  }
  const blocked = locked || Boolean(chat.draft.trim());
  const queue = chat.approvals ?? [];
  function decide(...args: Parameters<typeof chat.decide>) {
    const [item, decision] = args;
    if (
      item.conversationId === chat.current &&
      item.command &&
      decision !== 'deny' &&
      item.expiresAt > Date.now()
    ) {
      speech.stop();
      if (showApprovals) onResume?.();
    }
    chat.decide(item, decision);
  }
  const feedback = (
    <>
      {chat.approvalError && (
        <div role="alert" className={styles.notice}>
          {chat.approvalError}
          <button type="button" onClick={chat.refreshApprovals}>
            Erneut laden
          </button>
        </div>
      )}
      {chat.decisionNote && <output className={styles.notice}>{chat.decisionNote}</output>}
    </>
  );
  const approvalPanel = showApprovals && (
    <section className={styles.chatQueue} aria-label="Gesprächsfreigaben">
      <h3>
        Gespräche ·{' '}
        {chat.session?.projects?.find((p) => p.id === chat.session?.workspaceId)?.name ??
          'Persönlich'}
      </h3>
      {feedback}
      {chat.error && <div role="alert">{chat.error}</div>}
      {queue.map((item) => (
        <ChatApprovalCard key={item.token} item={item} busy={chat.busy} decide={decide} />
      ))}
      {!queue.length && !chat.approvalError && !chat.error && (
        <p>
          {chat.busy || !chat.approvals ? 'Wird geladen …' : 'Keine offenen Gesprächsfreigaben.'}
        </p>
      )}
    </section>
  );
  const workspace = (
    <div hidden={!active} className={styles.workspace}>
      <Stage
        personal={personal}
        preview={preview}
        openStudio={
          (preview || !!personal?.portrait) && !speech.transcribing
            ? () => {
                speech.stop();
                setStudio(true);
              }
            : undefined
        }
        readDraft={
          (preview || !!personal?.portrait) &&
          speech.canSpeak &&
          !locked &&
          state === 'idle' &&
          chat.draft.trim()
            ? () => speech.speak(chat.draft)
            : undefined
        }
        onReady={reaction.setReady}
        replyReady={ready}
        awaitingApproval={queue.some((item) => item.conversationId === chat.current)}
        state={state}
        active={active && !studio}
        personaId={personaId}
        outputAudioStream={speech.outputAudioStream}
      />
      <div className={styles.chat}>
        {!!chat.session?.projects?.length && (
          <label className={styles.scope}>
            Gesprächsbereich
            <select
              disabled={blocked}
              value={chat.session.workspaceId ?? ''}
              onChange={(event) => {
                speech.stop();
                chat.changeProject(event.target.value);
              }}
            >
              <option value="">Persönlich</option>
              {chat.session.projects.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className={styles.toolbar}>
          <Icon name="bubble" />
          <select
            aria-label="Gespräch"
            value={chat.current}
            disabled={blocked}
            title={
              blocked && chat.draft.trim()
                ? 'Entwurf vor dem Wechsel senden oder leeren'
                : 'Gespräch wechseln'
            }
            onChange={(event) => select(event.target.value)}
          >
            <option value="">Gespräch</option>
            {chat.session?.conversations.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="Neues Gespräch"
            title="Neues Gespräch"
            disabled={blocked || !chat.current}
            onClick={() => select('')}
          >
            <Icon name="plus" />
          </button>
          <select
            aria-label="Bevorzugtes Modell"
            title="Bevorzugt erlaubt Ausweichmodelle. Fest bindet Modell und Konto."
            value={chat.model}
            disabled={locked}
            onChange={(event) => chat.choose(event.target.value)}
          >
            <option value="">Automatisch</option>
            {chat.model &&
              !chat.session?.models.includes(chat.model) &&
              !chat.session?.entries?.some((entry) => 'fixed:' + entry.id === chat.model) && (
                <option disabled value={chat.model}>
                  {chat.model} (inaktiv)
                </option>
              )}
            <optgroup label="Bevorzugt · Ausweichen erlaubt">
              {chat.session?.models.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </optgroup>
            {!!chat.session?.entries?.length && (
              <optgroup label="Fest · kein Ausweichen">
                {chat.session.entries.map((entry) => (
                  <option key={entry.id} value={'fixed:' + entry.id}>
                    Fest · {entry.modelName} · {entry.providerId} · {entry.accountId}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </div>
        <div
          ref={thread}
          className={styles.thread}
          role="log"
          aria-label="Nachrichten"
          aria-relevant="additions"
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users scroll the message history independently.
          tabIndex={0}
        >
          {taskStatus && !chat.session?.workspaceId && !companion && (
            <button type="button" className={styles.taskUpdate} onClick={taskStatus.open}>
              <strong>Auftrag · {taskStatus.state}</strong>
              <span>{taskStatus.title}</span>
              {taskStatus.detail && <small>{taskStatus.detail.slice(0, 180)}</small>}
            </button>
          )}
          {!chat.lines.length && !chat.pending && (
            <div className={styles.welcome}>
              <svg width="148" height="52" viewBox="0 0 148 52" fill="none" aria-hidden="true">
                <path
                  d="M1 26 C24 26 23 14 35 14 S51 49 61 49 S78 3 88 3 S102 37 113 37 S125 26 147 26"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
              </svg>
              <h3>Was möchtest du heute erledigen?</h3>
              {!companion && (
                <div>
                  <button type="button" onClick={() => onTask(chat.draft)}>
                    <Icon name="task" />
                    Aufgabe anlegen
                  </button>
                  <button type="button" onClick={onApprovals}>
                    <Icon name="shield" />
                    Freigaben prüfen
                  </button>
                </div>
              )}
            </div>
          )}
          {chat.lines.map((line) => {
            const token = line.role === 'agent' && approvalToken(line.metadata);
            const item =
              token && queue.find((a) => a.conversationId === chat.current && a.token === token);
            return (
              <div key={line.id} data-role={line.role} className={styles.line}>
                <strong>
                  {line.role === 'user' ? 'Du' : line.role === 'agent' ? 'Master' : 'System'}
                </strong>
                {item ? (
                  <ChatApprovalCard item={item} busy={chat.busy} decide={decide} />
                ) : token ? (
                  <details>
                    <summary>
                      {chat.approvalError
                        ? 'Freigabestatus unbekannt'
                        : !chat.approvals
                          ? 'Freigabe wird geprüft …'
                          : 'Freigabe nicht mehr offen'}
                    </summary>
                    <p>{line.content}</p>
                  </details>
                ) : (
                  <p>{line.content}</p>
                )}
                {line.role === 'agent' && <small>{replyModel(line.metadata)}</small>}
              </div>
            );
          })}
          {chat.pending && (
            <>
              <div className={styles.line} data-role="user">
                <strong>Du</strong>
                <p>{chat.pending}</p>
              </div>
              {chat.partial && (
                <div className={styles.line} aria-live="off">
                  <strong>Master</strong>
                  <p>{chat.partial}</p>
                </div>
              )}
              <p>{chat.tool ? 'Werkzeug · ' + chat.tool : 'Master antwortet …'}</p>
            </>
          )}
        </div>
        {!showApprovals && feedback}
        {(chat.error || speech.error) && (
          <div className={styles.notice} role="alert">
            {chat.error || speech.error}
            {chat.error && (
              <button type="button" onClick={chat.retry} disabled={chat.busy}>
                Verlauf neu laden
              </button>
            )}
          </div>
        )}
        {speech.transcribing && <output className={styles.hint}>Diktat wird verarbeitet …</output>}
        {speech.listening && (
          <output className={styles.hint}>
            {voiceDialogActive
              ? 'Sprachgespräch aktiv · Sprich einfach los'
              : 'Diktat läuft · Text vor dem Senden prüfen'}
          </output>
        )}
        <form
          className={styles.composer}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <textarea
            aria-label="Nachricht an Master"
            ref={input}
            value={chat.draft}
            rows={1}
            placeholder="Nachricht an Master …"
            readOnly={chat.busy}
            onChange={(event) => chat.setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
          />
          {(preview || speech.serverAvailable.input || speech.serverAvailable.output) && (
            <div className={styles.voiceOptions}>
              {(['input', 'output'] as const).map(
                (key) =>
                  (speech.serverAvailable[key] || (preview && key === 'output')) && (
                    <label key={key}>
                      <span>{key === 'input' ? 'Diktat' : 'Stimme'}</span>
                      <select
                        aria-label={key === 'input' ? 'Diktat' : 'Stimme'}
                        value={speech.mode[key]}
                        onChange={(event) => speech.setMode({ [key]: event.target.value })}
                      >
                        <option value="browser">Browser</option>
                        {preview && key === 'output' && (
                          <>
                            {speech.sarahAvailable && (
                              <option value="sarah">Sarah · Deutsch</option>
                            )}
                            <option value="de">Hedda · Deutsch</option>
                            <option value="en">Lokal · Englisch</option>
                          </>
                        )}
                        {speech.serverAvailable[key] && (
                          <option value="server">{key === 'input' ? 'Whisper' : 'Server'}</option>
                        )}
                      </select>
                    </label>
                  ),
              )}
              {reaction.local && (
                <label title="Neue Antworten automatisch mit der lokalen Stimme vorlesen">
                  <input
                    type="checkbox"
                    checked={reaction.auto}
                    onChange={(event) => reaction.toggle(event.target.checked)}
                  />
                  Auto-Vorlesen
                </label>
              )}
              {reaction.local && speech.canDictate && (
                <label title="Freisprechen: Gesprochenes wird sofort gesendet und Nicole hört nach der Antwort automatisch wieder zu">
                  <input
                    type="checkbox"
                    checked={voiceDialogActive}
                    onChange={(event) => toggleVoiceDialog(event.target.checked)}
                  />
                  Sprachgespräch
                </label>
              )}
            </div>
          )}
          {speech.canDictate && (
            <button
              type="button"
              aria-label={
                speech.listening
                  ? 'Diktat beenden'
                  : speech.speaking
                    ? 'Unterbrechen und sprechen'
                    : 'Diktieren'
              }
              title={
                speech.speaking
                  ? 'Nicole unterbrechen und sofort sprechen'
                  : 'Browser-Diktat kann Sprache extern verarbeiten'
              }
              aria-pressed={speech.listening}
              disabled={chat.busy}
              onClick={speech.toggleDictation}
            >
              <Icon name={speech.listening ? 'stop' : 'mic'} />
            </button>
          )}
          {speech.canSpeak && (
            <button
              type="button"
              aria-label={speech.speaking ? 'Vorlesen stoppen' : 'Letzte Antwort vorlesen'}
              title={speech.speaking ? 'Vorlesen stoppen' : 'Letzte Antwort vorlesen'}
              aria-pressed={speech.speaking}
              disabled={!speech.speaking && (!lastReply || speech.listening || chat.busy)}
              onClick={() => (speech.speaking ? speech.stop() : speech.speak(lastReply ?? ''))}
            >
              <Icon name={speech.speaking ? 'stop' : 'sound'} />
            </button>
          )}
          {chat.pending ? (
            <button
              type="button"
              aria-label="Antwort abbrechen"
              disabled={chat.stopping}
              onClick={() => {
                speech.stop();
                void chat.interrupt();
              }}
            >
              <Icon name="stop" />
            </button>
          ) : (
            <button
              type="submit"
              className={styles.send}
              disabled={locked || !chat.draft.trim()}
              aria-label="Senden"
            >
              <Icon name="send" />
            </button>
          )}
        </form>
      </div>
    </div>
  );
  return (
    <>
      {approvalPanel}
      <CreatorScope.Provider value={personaId ?? ''}>
        <CreatorPortrait.Provider value={personal?.portrait}>
          {workspace}
          {active && studio && <LiveMotionStudio onClose={() => setStudio(false)} />}
        </CreatorPortrait.Provider>
      </CreatorScope.Provider>
    </>
  );
}
