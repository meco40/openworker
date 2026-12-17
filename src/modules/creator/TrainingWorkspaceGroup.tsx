import { useState } from 'react';
import {
  groupCandidates,
  planTrainingGroup,
  type TrainingClip,
  type TrainingGroup,
} from './TrainingWorkspaceRoles';
import s from './AvatarTrainingWorkbench.module.css';

const titles = {
  person: 'Zielperson bestätigen',
  appearance: 'Zielaussehen',
  motion: 'Bewegung',
};

type Proposal = {
  original: readonly TrainingClip[];
  kind: TrainingGroup;
  selected: ReadonlySet<number>;
};

export function TrainingWorkspaceGroup({
  clips,
  disabled,
  apply,
}: {
  clips: readonly TrainingClip[];
  disabled: boolean;
  apply: (next: TrainingClip[], kind: TrainingGroup) => void;
}) {
  const [proposal, setProposal] = useState<Proposal>();
  const current = proposal?.original === clips ? proposal : undefined;
  const candidates = current ? groupCandidates(clips, current.kind) : [];
  const next = current ? planTrainingGroup(clips, current.kind, current.selected) : [];
  const changes = new Map(
    next.filter((clip, index) => clip !== clips[index]).map((clip) => [clip.id, clip]),
  );

  function propose(kind: TrainingGroup) {
    const eligible = groupCandidates(clips, kind);
    setProposal({
      original: clips,
      kind,
      selected: new Set(eligible.filter((clip) => clip.role === 'off').map((clip) => clip.id)),
    });
  }

  return (
    <details
      className={s.bulk}
      onToggle={(event) => {
        if (!event.currentTarget.open) setProposal(undefined);
      }}
    >
      <summary>Rollen für mehrere Clips</summary>
      {current ? (
        <fieldset className={s.proposal} disabled={disabled}>
          <legend>{titles[current.kind]}</legend>
          <small>
            {current.kind === 'person'
              ? 'Wähle nur Videos derselben Zielperson. Bestehende Rollen bleiben erhalten.'
              : 'Prüfe die Auswahl. Die Validierung braucht eine eigenständige Aufnahme ohne Lernausschlüsse.'}
          </small>
          <div className={s.proposalList}>
            {candidates.map((clip) => {
              const change = changes.get(clip.id);
              const checked = current.selected.has(clip.id);
              const validation = change?.role === 'motion-eval' || change?.role === 'target-eval';
              return (
                <label key={clip.id} aria-label={clip.file.name}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(event) => {
                      const selected = new Set(current.selected);
                      if (event.currentTarget.checked) selected.add(clip.id);
                      else selected.delete(clip.id);
                      setProposal({ ...current, selected });
                    }}
                  />
                  <span>
                    <strong>{clip.file.name}</strong>
                    <small
                      className={
                        !change
                          ? undefined
                          : validation && current.kind !== 'person'
                            ? s.lavender
                            : s.good
                      }
                    >
                      {!checked
                        ? 'Unverändert'
                        : !change
                          ? 'Kein freier Platz'
                          : current.kind === 'person'
                            ? 'Zielperson'
                            : validation
                              ? 'Validierung'
                              : 'Lernen'}
                    </small>
                  </span>
                </label>
              );
            })}
          </div>
          <small aria-live="polite">
            {changes.size} von {candidates.length} Aufnahmen werden geändert.
          </small>
          <button
            type="button"
            className={s.primaryAction}
            disabled={!changes.size}
            onClick={() => {
              if (!changes.size || disabled) return;
              apply(next, current.kind);
              setProposal(undefined);
            }}
          >
            Auswahl bestätigen
          </button>
          <button type="button" onClick={() => setProposal(undefined)}>
            Abbrechen
          </button>
        </fieldset>
      ) : (
        <div className={s.railActions}>
          <small>Jeder Vorschlag lässt sich vor der Übernahme einzeln anpassen.</small>
          {groupCandidates(clips, 'person').length > 0 && (
            <button type="button" disabled={disabled} onClick={() => propose('person')}>
              Nicht zugeordnete Clips als Zielperson markieren
            </button>
          )}
          {groupCandidates(clips, 'appearance').length > 0 && (
            <button type="button" disabled={disabled} onClick={() => propose('appearance')}>
              Rollen für Zielaufnahmen vorschlagen
            </button>
          )}
          {groupCandidates(clips, 'motion').length > 0 && (
            <button type="button" disabled={disabled} onClick={() => propose('motion')}>
              Bewegungsrollen vorschlagen
            </button>
          )}
        </div>
      )}
    </details>
  );
}
