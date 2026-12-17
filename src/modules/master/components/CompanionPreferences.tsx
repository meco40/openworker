import { useState } from 'react';
import styles from './Master.module.css';

type Rules = { enabled: boolean; from: string; until: string };
const key = (id: string) => 'master.alerts.' + id;
const initial: Rules = { enabled: false, from: '22:00', until: '08:00' };

function readRules(id: string): Rules {
  try {
    const data = JSON.parse(localStorage.getItem(key(id)) || 'null');
    if (
      typeof data?.enabled === 'boolean' &&
      [data.from, data.until].every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))
    )
      return data;
  } catch {
    /* Alerts stay off when browser storage is unavailable. */
  }
  return initial;
}

export function quietAt(time: string, from: string, until: string) {
  return from > until ? time >= from || time < until : time >= from && time < until;
}

export function reportReply(personaId: string) {
  if (
    !document.hidden ||
    typeof Notification === 'undefined' ||
    Notification.permission !== 'granted'
  )
    return;
  const { enabled, from, until } = readRules(personaId);
  if (!enabled || quietAt(new Date().toTimeString().slice(0, 5), from, until)) return;
  try {
    new Notification('Master hat geantwortet', { tag: 'master-reply', silent: true });
  } catch {
    /* Mobile browsers may require a service worker. */
  }
}

export function CompanionPreferences({ personaId }: { personaId: string }) {
  const [rules, setRules] = useState(() => readRules(personaId));
  const [error, setError] = useState('');
  function save(next: Rules) {
    try {
      localStorage.setItem(key(personaId), JSON.stringify(next));
      setRules(next);
      setError('');
    } catch {
      setError('Dieser Browser konnte die Einstellung nicht speichern.');
    }
  }
  async function enable(checked: boolean) {
    if (checked) {
      try {
        if (
          typeof Notification === 'undefined' ||
          (await Notification.requestPermission()) !== 'granted'
        ) {
          setError('Benachrichtigungen sind in diesem Browser nicht verfügbar oder gesperrt.');
          return;
        }
      } catch {
        setError('Benachrichtigungen sind gesperrt.');
        return;
      }
    }
    save({ ...rules, enabled: checked });
  }
  return (
    <fieldset className={styles.rules}>
      <legend>Begleiter auf diesem Gerät</legend>
      <label>
        <input
          type="checkbox"
          checked={rules.enabled}
          onChange={(event) => void enable(event.target.checked)}
        />{' '}
        Bei Antworten im Hintergrund benachrichtigen
      </label>
      <label>
        Ruhezeit von{' '}
        <input
          type="time"
          value={rules.from}
          onChange={(event) => {
            if (event.target.value) save({ ...rules, from: event.target.value });
          }}
        />
      </label>
      <label>
        bis{' '}
        <input
          type="time"
          value={rules.until}
          onChange={(event) => {
            if (event.target.value) save({ ...rules, until: event.target.value });
          }}
        />
      </label>
      {error && <span role="alert">{error}</span>}
    </fieldset>
  );
}
