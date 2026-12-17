import type { Command, TrainingState } from './model';

const endpoint = '/api/master/training';

export class TrainingError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'TrainingError';
  }
}

export async function trainingRequest(
  personaId: string,
  signal: AbortSignal,
  mutation?: { revision: number; command: Command },
): Promise<TrainingState> {
  const response = await fetch(
    mutation ? endpoint : `${endpoint}?${new URLSearchParams({ personaId })}`,
    {
      method: mutation ? 'POST' : 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      signal,
      ...(mutation
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              personaId,
              revision: mutation.revision,
              ...mutation.command,
            }),
          }
        : {}),
    },
  );

  const data = (await response.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    personaId?: string;
    state?: TrainingState;
  } | null;

  if (!response.ok || !data?.ok || data.personaId !== personaId || !data.state) {
    throw new TrainingError(
      data?.error ?? `Trainingsanfrage fehlgeschlagen (${response.status}).`,
      response.status,
    );
  }
  return data.state;
}
