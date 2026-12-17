import type { ChatApproval } from '../hooks/useMasterConversation';
import type { ApprovalDecision } from '../types';
import styles from './Master.module.css';

export function approvalToken(metadata?: string | null) {
  if (!metadata) return;
  try {
    const data = JSON.parse(metadata);
    const token = data?.approvalToken ?? data?.approval_token;
    if (data?.status === 'approval_required' && typeof token === 'string') return token.trim();
  } catch {
    // Unstructured message history carries no approval authority.
  }
}

export function ChatApprovalCard({
  item,
  busy,
  decide,
}: {
  item: ChatApproval;
  busy: boolean;
  decide: (request: ChatApproval, decision: ApprovalDecision) => void;
}) {
  const guard = item.toolFunctionName === 'project_workspace_guard';
  return (
    <article className={styles.chatApproval}>
      <strong>
        {item.title} · {item.toolFunctionName}
      </strong>
      {item.command ? (
        <pre dir="ltr">{item.command}</pre>
      ) : (
        <p>
          {guard
            ? 'Dieses Gespräch vorübergehend ohne aktives Projekt fortsetzen?'
            : 'Keine Befehlsvorschau verfügbar.'}
        </p>
      )}
      <small>Offen bis {new Date(item.expiresAt).toLocaleTimeString('de-DE')}</small>
      <fieldset disabled={busy} aria-label={`Freigabe für ${item.title}`}>
        {(item.command || guard) && (
          <button type="button" onClick={() => decide(item, 'approve_once')}>
            {guard ? 'Fortsetzen' : 'Einmal erlauben'}
          </button>
        )}
        {item.command && !guard && (
          <button type="button" onClick={() => decide(item, 'approve_always')}>
            Immer erlauben
          </button>
        )}
        <button type="button" onClick={() => decide(item, 'deny')}>
          Ablehnen
        </button>
      </fieldset>
    </article>
  );
}
