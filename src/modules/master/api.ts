/**
 * Master module – API client.
 *
 * Centralises all fetch calls to /api/master/* so components
 * never build URLs or parse responses directly.
 */

import type {
  MasterRun,
  MasterStep,
  MasterMetrics,
  ApprovalDecision,
  MasterApprovalRequest,
  MasterPersonaSummary,
  MasterSettingsSnapshot,
  MasterSubagentSession,
  MasterReminder,
  MasterEventMessage,
  SaveMasterSettingsInput,
  WorkspaceSummary,
} from './types';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildScopeParams(workspaceId: string, personaId?: string | null): URLSearchParams {
  const params = new URLSearchParams();
  if (workspaceId) params.set('workspaceId', workspaceId);
  if (personaId) params.set('personaId', personaId);
  return params;
}

async function parseOkJson<T>(response: Response): Promise<T> {
  const payload = (await response.json()) as { ok?: boolean; error?: string } & T;
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.error ?? `HTTP ${response.status}`);
  }
  return payload;
}

// ─── Workspaces ───────────────────────────────────────────────────────────────

const FALLBACK_WORKSPACE: WorkspaceSummary = { id: 'main', name: 'Main', slug: 'main' };

export class MasterSystemPersonaDisabledError extends Error {
  constructor(message = 'Master system persona is disabled.') {
    super(message);
    this.name = 'MasterSystemPersonaDisabledError';
  }
}

export function isMasterSystemPersonaDisabledError(error: unknown): boolean {
  if (error instanceof MasterSystemPersonaDisabledError) {
    return true;
  }
  return error instanceof Error && /master system persona .*disabled/i.test(error.message);
}

export async function fetchWorkspaces(): Promise<WorkspaceSummary[]> {
  try {
    const response = await fetch('/api/workspaces', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = (await response.json()) as Array<{ id: string; name: string; slug: string }>;
    if (!Array.isArray(data) || data.length === 0) return [FALLBACK_WORKSPACE];
    return data.map((w) => ({ id: w.id, name: w.name, slug: w.slug }));
  } catch {
    return [FALLBACK_WORKSPACE];
  }
}

// ─── Master settings ──────────────────────────────────────────────────────────

export interface MasterModelEntry {
  entryId: string;
  modelName: string;
  providerId?: string;
  accountId?: string;
}

export type MasterModelRole = 'planning' | 'code' | 'subagent';
export type MasterRoleChoice = 'inherit' | 'auto' | `fixed:${string}`;
export type MasterRoleChoices = Record<MasterModelRole, MasterRoleChoice>;

export interface MasterModelRolesSnapshot {
  profileId: string;
  preferredModelId: string | null;
  roles: MasterRoleChoices;
  entries: MasterModelEntry[];
}

const validChoice = (value: unknown) =>
  value === 'inherit' ||
  value === 'auto' ||
  (typeof value === 'string' && /^fixed:\S+$/.test(value));

async function readModelRoles(response: Response): Promise<MasterModelRolesSnapshot> {
  if (response.status === 404) {
    throw new MasterSystemPersonaDisabledError();
  }
  if (response.status === 409) {
    throw new Error('Das Modellprofil wurde geändert. Bitte neu laden.');
  }
  if (response.status === 400) {
    throw new Error('Die Modellwahl ist nicht mehr verfügbar. Bitte den Katalog neu laden.');
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error('Du hast keinen Zugriff auf diese Modellvorgaben.');
  }
  if (!response.ok) {
    throw new Error('Die Modellvorgaben konnten nicht verarbeitet werden.');
  }

  const data = await parseOkJson<MasterModelRolesSnapshot>(response);

  if (
    typeof data.profileId !== 'string' ||
    !data.profileId.trim() ||
    !(data.preferredModelId === null || typeof data.preferredModelId === 'string') ||
    !validChoice(data.roles?.planning) ||
    !validChoice(data.roles?.code) ||
    !validChoice(data.roles?.subagent) ||
    !Array.isArray(data.entries) ||
    !data.entries.every(
      (entry) =>
        entry &&
        typeof entry.entryId === 'string' &&
        /^\S+$/.test(entry.entryId) &&
        typeof entry.modelName === 'string' &&
        typeof entry.providerId === 'string' &&
        typeof entry.accountId === 'string',
    ) ||
    new Set(data.entries.map((entry) => entry.entryId)).size !== data.entries.length
  ) {
    throw new Error('Die Modellvorgaben sind unvollständig.');
  }
  return data;
}

export async function fetchMasterModelRoles(
  signal?: AbortSignal,
): Promise<MasterModelRolesSnapshot> {
  return readModelRoles(await fetch('/api/master/model-roles', { cache: 'no-store', signal }));
}

export async function saveMasterModelRoles(
  profileId: string,
  roles: MasterRoleChoices,
  signal?: AbortSignal,
): Promise<MasterModelRolesSnapshot> {
  return readModelRoles(
    await fetch('/api/master/model-roles', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId, roles }),
      signal,
    }),
  );
}

export async function fetchMasterModelEntries(signal?: AbortSignal): Promise<MasterModelEntry[]> {
  const payload = await parseOkJson<{ entries?: unknown }>(
    await fetch('/api/master/conversations', { cache: 'no-store', signal }),
  );
  if (!Array.isArray(payload.entries)) {
    throw new Error('Modellkatalog fehlt.');
  }
  const entries = new Map<string, MasterModelEntry>();
  for (const raw of payload.entries) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const entryId = entry.entryId ?? entry.id;
    const modelName = entry.modelName ?? entry.model;
    if (typeof entryId !== 'string' || !entryId.trim() || /\s/.test(entryId)) continue;
    if (typeof modelName !== 'string' || !modelName.trim()) continue;
    if (entry.status !== undefined && entry.status !== 'active') continue;
    entries.set(entryId, {
      entryId,
      modelName,
      ...(typeof entry.providerId === 'string' ? { providerId: entry.providerId } : {}),
      ...(typeof entry.accountId === 'string' ? { accountId: entry.accountId } : {}),
    });
  }
  if (payload.entries.length && !entries.size) {
    throw new Error('Modellkatalog konnte nicht gelesen werden.');
  }
  return [...entries.values()];
}

export interface PrivateMasterMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface PrivateMasterReply {
  text: string;
  provider: string;
  model: string;
}

export async function sendPrivateMasterMessage(
  entryId: string,
  messages: PrivateMasterMessage[],
  signal: AbortSignal,
): Promise<PrivateMasterReply> {
  if (!entryId || /\s/.test(entryId)) {
    throw new Error('Bitte ein festes Modell auswählen.');
  }

  const response = await fetch('/api/master/private', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify({
      modelOverride: 'fixed:' + entryId,
      messages,
    }),
  });

  if (!response.ok) {
    throw new Error(
      response.status === 401
        ? 'Bitte erneut anmelden.'
        : response.status === 400
          ? 'Nachricht oder Modellauswahl ist ungültig.'
          : 'Das gewählte Modell konnte nicht antworten.',
    );
  }

  const data = (await response.json()) as Partial<PrivateMasterReply> & { ok?: boolean };
  if (
    data.ok !== true ||
    typeof data.text !== 'string' ||
    !data.text.trim() ||
    typeof data.provider !== 'string' ||
    typeof data.model !== 'string'
  ) {
    throw new Error('Die Modellantwort ist ungültig.');
  }

  return { text: data.text, provider: data.provider, model: data.model };
}

export async function fetchMasterSettings(): Promise<MasterSettingsSnapshot> {
  const response = await fetch('/api/master/settings', { cache: 'no-store' });
  if (response.status === 404) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new MasterSystemPersonaDisabledError(payload?.error ?? undefined);
  }
  return parseOkJson<MasterSettingsSnapshot>(response);
}

export async function saveMasterSettings(
  input: SaveMasterSettingsInput,
): Promise<MasterSettingsSnapshot> {
  return parseOkJson<MasterSettingsSnapshot>(
    await fetch('/api/master/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );
}

export async function fetchMasterPersonas(): Promise<MasterPersonaSummary[]> {
  const payload = await parseOkJson<{
    personas?: Array<MasterPersonaSummary & { systemPersonaKey?: string | null }>;
  }>(await fetch('/api/personas', { cache: 'no-store' }));
  return (payload.personas ?? []).filter((persona) => persona.systemPersonaKey !== 'master');
}

// ─── Runs ─────────────────────────────────────────────────────────────────────

export async function fetchRuns(
  workspaceId: string,
  personaId?: string | null,
  signal?: AbortSignal,
): Promise<MasterRun[]> {
  const params = buildScopeParams(workspaceId, personaId);
  const payload = await parseOkJson<{ runs?: MasterRun[] }>(
    await fetch(`/api/master/runs?${params.toString()}`, { cache: 'no-store', signal }),
  );
  return payload.runs ?? [];
}

export interface CreateRunInput {
  title: string;
  contract: string;
  workspaceId: string;
  personaId?: string | null;
}

export async function createRun(input: CreateRunInput): Promise<MasterRun> {
  const payload = await parseOkJson<{ run?: MasterRun }>(
    await fetch('/api/master/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );
  if (!payload.run) throw new Error('No run returned from server.');
  return payload.run;
}

// ─── Run actions ──────────────────────────────────────────────────────────────

export interface RunActionInput {
  actionType: string;
  stepId?: string;
  decision?: ApprovalDecision;
  approvalRequestId?: string;
  workspaceId: string;
  personaId?: string | null;
}

export interface RunActionResult {
  exportBundle?: unknown;
  run?: MasterRun | null;
  approval?: MasterApprovalRequest;
  started?: boolean;
  resumed?: boolean;
  decision?: ApprovalDecision;
}

export async function postRunAction(
  runId: string,
  input: RunActionInput,
): Promise<RunActionResult> {
  const payload = await parseOkJson<RunActionResult>(
    await fetch(`/api/master/runs/${runId}/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        personaId: input.personaId,
        workspaceId: input.workspaceId,
        stepId: input.stepId ?? `step-${Date.now()}`,
        actionType: input.actionType,
        decision: input.decision,
        approvalRequestId: input.approvalRequestId,
      }),
    }),
  );
  return payload;
}

// ─── Approvals ────────────────────────────────────────────────────────────────

export async function fetchApprovalRequests(
  workspaceId: string,
  personaId?: string | null,
  runId?: string | null,
): Promise<MasterApprovalRequest[]> {
  const params = buildScopeParams(workspaceId, personaId);
  if (runId) params.set('runId', runId);
  const response = await fetch(`/api/master/approvals?${params.toString()}`, { cache: 'no-store' });
  if (response.status === 404) {
    return [];
  }
  const payload = await parseOkJson<{ approvals?: MasterApprovalRequest[] }>(response);
  return payload.approvals ?? [];
}

export async function decideApprovalRequest(input: {
  approvalRequestId: string;
  decision: ApprovalDecision;
  workspaceId: string;
  personaId?: string | null;
}): Promise<{ approval: MasterApprovalRequest; run?: MasterRun | null }> {
  const payload = await parseOkJson<{ approval?: MasterApprovalRequest; run?: MasterRun | null }>(
    await fetch(`/api/master/approvals/${input.approvalRequestId}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        personaId: input.personaId,
        workspaceId: input.workspaceId,
        decision: input.decision,
      }),
    }),
  );
  if (!payload.approval) {
    throw new Error('No approval returned from server.');
  }
  return { approval: payload.approval, run: payload.run ?? null };
}

// ─── Metrics ──────────────────────────────────────────────────────────────────

export async function fetchMetrics(
  workspaceId: string,
  personaId?: string | null,
  signal?: AbortSignal,
): Promise<MasterMetrics | null> {
  const params = buildScopeParams(workspaceId, personaId);
  const payload = await parseOkJson<{ metrics?: MasterMetrics }>(
    await fetch(`/api/master/metrics?${params.toString()}`, { cache: 'no-store', signal }),
  );
  return payload.metrics ?? null;
}

// ─── Run detail ───────────────────────────────────────────────────────────────

export interface RunDetail {
  run: MasterRun;
  steps: MasterStep[];
}

export async function fetchRunDetail(
  runId: string,
  workspaceId: string,
  personaId?: string | null,
  signal?: AbortSignal,
): Promise<RunDetail | null> {
  const params = buildScopeParams(workspaceId, personaId);
  const payload = await parseOkJson<{ run?: MasterRun; steps?: MasterStep[] }>(
    await fetch(`/api/master/runs/${runId}?${params.toString()}`, { cache: 'no-store', signal }),
  );
  if (!payload.run) return null;
  return { run: payload.run, steps: payload.steps ?? [] };
}

// ─── Subagent sessions ───────────────────────────────────────────────────────

export async function fetchSubagentSessions(
  workspaceId: string,
  personaId?: string | null,
  runId?: string | null,
): Promise<MasterSubagentSession[]> {
  const params = buildScopeParams(workspaceId, personaId);
  if (runId) params.set('runId', runId);
  const response = await fetch(`/api/master/subagents?${params.toString()}`, { cache: 'no-store' });
  if (response.status === 404) {
    return [];
  }
  const payload = await parseOkJson<{ sessions?: MasterSubagentSession[] }>(response);
  return payload.sessions ?? [];
}

export async function fetchSubagentSession(
  sessionId: string,
  workspaceId: string,
  personaId?: string | null,
): Promise<MasterSubagentSession | null> {
  const params = buildScopeParams(workspaceId, personaId);
  const payload = await parseOkJson<{ session?: MasterSubagentSession }>(
    await fetch(`/api/master/subagents/${sessionId}?${params.toString()}`, { cache: 'no-store' }),
  );
  return payload.session ?? null;
}

// ─── Reminders ────────────────────────────────────────────────────────────────

export async function fetchReminders(
  workspaceId: string,
  personaId?: string | null,
): Promise<MasterReminder[]> {
  const params = buildScopeParams(workspaceId, personaId);
  const payload = await parseOkJson<{ reminders?: MasterReminder[] }>(
    await fetch(`/api/master/reminders?${params.toString()}`, { cache: 'no-store' }),
  );
  return payload.reminders ?? [];
}

export async function fetchReminder(
  reminderId: string,
  workspaceId: string,
  personaId?: string | null,
): Promise<MasterReminder | null> {
  const params = buildScopeParams(workspaceId, personaId);
  const payload = await parseOkJson<{ reminder?: MasterReminder }>(
    await fetch(`/api/master/reminders/${reminderId}?${params.toString()}`, { cache: 'no-store' }),
  );
  return payload.reminder ?? null;
}

// ─── Events ───────────────────────────────────────────────────────────────────

export function createMasterEventsUrl(workspaceId: string, personaId?: string | null): string {
  const params = buildScopeParams(workspaceId, personaId);
  return `/api/master/events?${params.toString()}`;
}

export function parseMasterEventMessage(data: string): MasterEventMessage | null {
  try {
    return JSON.parse(data) as MasterEventMessage;
  } catch {
    return null;
  }
}

// ─── Cancel run ───────────────────────────────────────────────────────────────

export async function cancelRun(
  runId: string,
  workspaceId: string,
  personaId?: string | null,
): Promise<RunActionResult> {
  return await postRunAction(runId, {
    actionType: 'run.cancel',
    stepId: `run-cancel-${Date.now()}`,
    workspaceId,
    personaId,
  });
}

// ─── Feedback ─────────────────────────────────────────────────────────────────

export interface SubmitFeedbackInput {
  runId: string;
  rating: number;
  policy: 'safe' | 'balanced' | 'fast';
  comment?: string;
}

export async function submitFeedback(
  input: SubmitFeedbackInput,
  workspaceId: string,
  personaId?: string | null,
): Promise<void> {
  const params = buildScopeParams(workspaceId, personaId);
  await parseOkJson<Record<string, unknown>>(
    await fetch(`/api/master/runs/${input.runId}/feedback?${params.toString()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        rating: input.rating,
        policy: input.policy,
        comment: input.comment,
      }),
    }),
  );
}
