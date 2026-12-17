'use client';

import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { CompanionPreferences } from './CompanionPreferences';
import { useMasterView } from '@/modules/master/hooks/useMasterView';
import ViewErrorBoundary from '@/components/ViewErrorBoundary';
import { MasterConversation } from './MasterConversation';
import styles from './Master.module.css';
import { CreateRunForm } from './CreateRunForm';
import { RunList } from './RunList';
import { activityLabel } from './RunStatusBadge';
import { RunControls } from './RunControls';
import { MetricsPanel } from './MetricsPanel';
import { ExportBundlePanel } from './ExportBundlePanel';
import { RunDetailPanel } from './RunDetailPanel';
import { RunFeedbackPanel } from './RunFeedbackPanel';
import MasterLearningPanel from './MasterLearningPanel';
import MasterSettingsPanel from './MasterSettingsPanel';
import { ApprovalQueuePanel } from './ApprovalQueuePanel';
import { ToolPolicyPanel } from './ToolPolicyPanel';
import { SubagentSessionsPanel } from './SubagentSessionsPanel';
import { AutomationPanel } from './AutomationPanel';

const Studio = lazy(() => import('./MasterStudio'));
const PrivateConversation = lazy(() => import('./PrivateConversation'));
const ModelRoles = lazy(() => import('./ModelRoles'));
const Memory = lazy(() =>
  import('./MasterMemoryPanel').then(({ MasterMemoryPanel }) => ({ default: MasterMemoryPanel })),
);
const sections = [
  ['chat', 'Gespräch'],
  ['private', 'Privat'],
  ['memory', 'Gedächtnis'],
  ['studio', 'Studio'],
  ['runs', 'Aufgaben'],
  ['approvals', 'Freigaben'],
  ['automation', 'Automation'],
  ['analytics', 'Analyse'],
  ['settings', 'Einstellungen'],
] as const;
type Tab = (typeof sections)[number][0] | 'new';

type Props = { companion?: boolean; pinned?: boolean; onPin?: (value: boolean) => void };
export default function MasterView({ companion = false, pinned = false, onPin }: Props) {
  const view = useMasterView();
  const [selected, setActiveTab] = useState<Tab>(() =>
    typeof window !== 'undefined' &&
    !companion &&
    new URLSearchParams(location.search).get('studio') === 'avatar'
      ? 'studio'
      : 'chat',
  );
  const [wasCompanion, setWasCompanion] = useState(companion);
  if (wasCompanion !== companion) {
    setWasCompanion(companion);
    if (!companion && new URLSearchParams(location.search).get('studio') === 'avatar')
      setActiveTab('studio');
  }
  const [collapsed, setCollapsed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusTarget = useRef<Tab | null>(null);
  const system = view.masterMode === 'system';
  const personal = (tab: Tab) => ['settings', 'chat', 'private', 'memory', 'studio'].includes(tab);
  const activeTab = companion ? 'chat' : !system && personal(selected) ? 'runs' : selected;
  const [chatPending, setChatPending] = useState(0);
  const pending =
    chatPending + view.approvalRequests.filter((entry) => entry.status === 'pending').length;

  function openSection(tab: Tab) {
    focusTarget.current = tab;
    setActiveTab(tab);
  }

  useEffect(() => {
    if (companion) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('studio') === 'avatar') {
      url.searchParams.delete('studio');
      window.history.replaceState(window.history.state, '', url);
    }
  }, [companion]);

  useEffect(() => {
    if (focusTarget.current === activeTab) {
      heading.current?.focus();
    }
    focusTarget.current = null;
  }, [activeTab]);

  return (
    <section
      className={styles.master}
      aria-label="Master"
      data-companion={companion}
      data-collapsed={companion && collapsed}
    >
      <header className={styles.header}>
        <h2>
          <svg width="32" height="28" viewBox="0 0 32 28" aria-hidden="true">
            <path
              d="M2 12v4m7-10v16M16 2v24m7-20v16m7-10v4"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
            />
          </svg>
          Master
        </h2>
        {system && onPin && (
          <div className={styles.pin}>
            {companion && (
              <button
                type="button"
                aria-expanded={!collapsed}
                onClick={() => setCollapsed(!collapsed)}
              >
                {collapsed ? 'Öffnen' : 'Minimieren'}
              </button>
            )}
            <button
              type="button"
              aria-pressed={pinned}
              title="Gespräch beim Wechsel in andere Bereiche behalten"
              onClick={() => {
                setCollapsed(false);
                onPin(!pinned);
              }}
            >
              {companion ? 'Schließen' : pinned ? 'Begleiter lösen' : 'Als Begleiter anheften'}
            </button>
          </div>
        )}
        {!companion && (
          <nav aria-label="Master-Bereiche">
            {sections.map(([key, label]) =>
              !system && personal(key) ? null : (
                <button
                  type="button"
                  key={key}
                  aria-current={
                    (activeTab === 'new' ? 'runs' : activeTab) === key ? 'page' : undefined
                  }
                  onClick={() => setActiveTab(key)}
                >
                  {label}
                  {key === 'approvals' && pending > 0 && <span> {pending}</span>}
                </button>
              ),
            )}
          </nav>
        )}
      </header>
      {!system && (
        <output>
          Die Master-Systempersona ist deaktiviert. Aufgaben nutzen die ausgewählte Persona.
        </output>
      )}
      {view.statusMessage && !companion && (
        <output className={styles.notice} data-tone={view.statusMessage.tone}>
          {view.statusMessage.text}
          <button type="button" onClick={view.dismissStatus} aria-label="Meldung schließen">
            ×
          </button>
        </output>
      )}
      {system && view.masterPersona && (
        <MasterConversation
          key={view.masterPersona.id}
          personaId={view.masterPersona.id}
          companion={companion}
          active={activeTab === 'chat' && !(companion && collapsed)}
          taskStatus={
            view.selectedRun && view.selectedRun.workspaceId === view.workspaceId
              ? {
                  title: view.selectedRun.title,
                  state: activityLabel(view.selectedRun.status),
                  detail:
                    view.selectedRun.lastError ?? view.selectedRunDetail?.steps.at(-1)?.output,
                  open: () =>
                    openSection(
                      view.selectedRun?.status === 'AWAITING_APPROVAL' ? 'approvals' : 'runs',
                    ),
                }
              : undefined
          }
          onApprovals={() => openSection('approvals')}
          onResume={() => openSection('chat')}
          showApprovals={activeTab === 'approvals'}
          onApprovalCount={setChatPending}
          onTask={(text) => {
            if (text && !view.runContract.trim()) view.setRunContract(text);
            openSection('new');
          }}
        />
      )}
      {activeTab === 'chat' && !view.masterPersona && (
        <output className={styles.notice}>
          {view.loading ? 'Master wird geladen …' : 'Master ist noch nicht verfügbar.'}
          <button type="button" onClick={() => openSection('settings')}>
            Einstellungen
          </button>
        </output>
      )}
      {activeTab !== 'chat' && (
        <div className={styles.toolHeader}>
          <h3 ref={heading} tabIndex={-1}>
            {activeTab === 'new'
              ? 'Neue Aufgabe'
              : sections.find(([key]) => key === activeTab)?.[1]}
          </h3>
          {activeTab === 'runs' && (
            <button type="button" onClick={() => openSection('new')}>
              + Aufgabe anlegen
            </button>
          )}
          {activeTab === 'new' && (
            <button type="button" onClick={() => openSection('runs')}>
              Zur Aufgabenliste
            </button>
          )}
        </div>
      )}
      {activeTab === 'private' && view.masterPersona && (
        <ViewErrorBoundary label="Privates Gespräch">
          <Suspense fallback="Modellkatalog wird geladen …">
            <PrivateConversation key={view.masterPersona.id} />
          </Suspense>
        </ViewErrorBoundary>
      )}
      {activeTab === 'memory' && view.masterPersona && (
        <ViewErrorBoundary label="Gedächtnis">
          <Suspense fallback="Gedächtnis wird geladen …">
            <Memory key={view.masterPersona.id} />
          </Suspense>
        </ViewErrorBoundary>
      )}
      {activeTab === 'studio' && view.masterPersona && (
        <ViewErrorBoundary label="Studio">
          <Suspense fallback="Studio wird geladen …">
            <Studio key={view.masterPersona.id} personaId={view.masterPersona.id} />
          </Suspense>
        </ViewErrorBoundary>
      )}
      {activeTab === 'new' && (
        <ViewErrorBoundary label="Create Run Form">
          <CreateRunForm
            mode={view.masterMode}
            persona={view.masterPersona}
            personas={view.availablePersonas}
            selectedPersonaId={view.selectedPersonaId}
            workspaces={view.workspaces}
            workspaceId={view.workspaceId}
            runTitle={view.runTitle}
            runContract={view.runContract}
            loading={view.loading}
            onPersonaChange={view.setSelectedPersonaId}
            onWorkspaceChange={view.setWorkspaceId}
            onTitleChange={view.setRunTitle}
            onContractChange={view.setRunContract}
            onCreateRun={() => {
              void view.createRun().then((created) => {
                if (created) setActiveTab((tab) => (tab === 'new' ? 'runs' : tab));
              });
            }}
            onRefresh={() => void view.refreshAll()}
          />
        </ViewErrorBoundary>
      )}

      {/* ── Tab: Runs ── */}
      {activeTab === 'runs' && (
        <div className="space-y-5">
          <div className="grid gap-5 xl:grid-cols-[1.4fr_1fr]">
            <ViewErrorBoundary label="Run List">
              <RunList
                runs={view.runs}
                selectedRunId={view.selectedRunId}
                onSelectRun={view.setSelectedRunId}
              />
            </ViewErrorBoundary>
            <ViewErrorBoundary label="Run Controls">
              <RunControls
                selectedRun={view.selectedRun}
                loading={view.loading}
                onStartRun={(id) => void view.startRun(id)}
                onExportRun={(id) => void view.exportRun(id)}
                onCancelRun={(id) => void view.cancelRun(id)}
                onSubmitDecision={(actionType, decision) =>
                  void view.submitDecision(actionType, decision)
                }
              />
            </ViewErrorBoundary>
          </div>

          {/* Run detail steps */}
          {view.selectedRunDetail && view.selectedRunDetail.steps.length > 0 && (
            <ViewErrorBoundary label="Run Detail">
              <RunDetailPanel steps={view.selectedRunDetail.steps} />
            </ViewErrorBoundary>
          )}

          <ViewErrorBoundary label="Subagent Sessions">
            <SubagentSessionsPanel
              sessions={view.subagentSessions}
              runId={view.selectedRun?.id ?? null}
            />
          </ViewErrorBoundary>

          {/* Feedback – only for completed runs */}
          {view.selectedRun?.status === 'COMPLETED' && (
            <ViewErrorBoundary key={view.selectedRun.id} label="Run Feedback">
              <RunFeedbackPanel
                key={view.selectedRun.id}
                runId={view.selectedRun.id}
                loading={view.loadingAction === 'submitting-feedback'}
                onSubmit={view.submitFeedback}
              />
            </ViewErrorBoundary>
          )}

          {/* Export bundle */}
          {view.exportBundle && (
            <ExportBundlePanel
              exportBundle={view.exportBundle.data}
              runId={view.exportBundle.runId}
              onDismiss={view.dismissExportBundle}
            />
          )}
        </div>
      )}

      {/* ── Tab: Analytics ── */}
      {activeTab === 'analytics' && (
        <div className="space-y-5">
          <ViewErrorBoundary label="Metrics Panel">
            <MetricsPanel metrics={view.metrics} />
          </ViewErrorBoundary>
          <ViewErrorBoundary label="Learning Loop">
            <MasterLearningPanel metrics={view.metrics} />
          </ViewErrorBoundary>
        </div>
      )}

      {activeTab === 'approvals' && (
        <ViewErrorBoundary label="Approval Queue">
          <ApprovalQueuePanel
            taskOnly={system}
            approvals={view.approvalRequests}
            loading={view.loadingAction === 'deciding'}
            onDecide={(approvalRequestId, decision) =>
              void view.decideApproval(approvalRequestId, decision)
            }
          />
        </ViewErrorBoundary>
      )}

      {activeTab === 'automation' && (
        <ViewErrorBoundary label="Automation">
          <AutomationPanel reminders={view.reminders} />
        </ViewErrorBoundary>
      )}

      {activeTab === 'settings' && (
        <div className="space-y-5">
          {view.masterPersona && (
            <CompanionPreferences key={view.masterPersona.id} personaId={view.masterPersona.id} />
          )}
          {view.masterSettings && (
            <ViewErrorBoundary label="Modellrollen">
              <Suspense fallback="Modellrollen werden geladen …">
                <ModelRoles
                  key={JSON.stringify([
                    view.masterPersona?.id,
                    view.masterSettings.runtimeSettings.modelHubProfileId,
                  ])}
                />
              </Suspense>
            </ViewErrorBoundary>
          )}
          {view.masterSettings && (
            <ViewErrorBoundary label="Tool Policy">
              <ToolPolicyPanel
                key={JSON.stringify(view.masterSettings.toolPolicy)}
                policy={view.masterSettings.toolPolicy}
                loading={view.loadingAction === 'saving-settings'}
                onSave={(toolPolicy) => void view.saveSettings({ toolPolicy })}
              />
            </ViewErrorBoundary>
          )}
          <ViewErrorBoundary label="Master Settings">
            <MasterSettingsPanel
              settings={view.masterSettings}
              loading={view.loadingAction === 'saving-settings'}
              onSave={(input) => void view.saveSettings(input)}
            />
          </ViewErrorBoundary>
        </div>
      )}
    </section>
  );
}
