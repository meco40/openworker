'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { usePersona } from '@/modules/personas/PersonaContext';
import type { PersonaTabName, MemoryPersonaType } from '@/shared/personaTypes';
import { PersonasSidebar } from '@/components/personas/PersonasSidebar';
import { PersonaEditorPane } from '@/components/personas/editor/PersonaEditorPane';
import { useConfirmDialog } from '@/components/shared/ConfirmDialogProvider';
import {
  usePersonaSelection,
  usePersonaEditor,
  usePersonaMeta,
  usePersonaTemplates,
  usePersonaCRUD,
  usePipelineModels,
  useKeyboardShortcuts,
} from '@/components/personas/hooks';

const PersonasView: React.FC = () => {
  const confirm = useConfirmDialog();
  const {
    personas,
    activePersonaId,
    setActivePersonaId,
    refreshPersonas,
    loadPersonaById,
    patchPersonaFile,
    loading,
  } = usePersona();
  const [activeTab, setActiveTab] = useState<PersonaTabName>('SOUL.md');

  // Persona selection and loading
  const {
    selectedId,
    selectedPersona,
    setSelectedId,
    loadPersona,
    patchSelectedPersonaFile,
    preferredModelId,
    setPreferredModelId,
  } = usePersonaSelection({ loadPersonaById, onPersonaFilePatched: patchPersonaFile });
  const isSystemPersona = selectedPersona?.systemPersonaKey === 'master';
  const systemManagementHint = 'Konfiguration über Master > Settings';

  // Memory persona type state
  const [memoryPersonaType, setMemoryPersonaType] = useState<MemoryPersonaType>('general');
  const [savingMemoryPersonaType, setSavingMemoryPersonaType] = useState(false);

  // Autonomous agent state
  const [isAutonomous, setIsAutonomous] = useState(false);
  const [maxToolCalls, setMaxToolCalls] = useState(120);
  const [savingAutonomous, setSavingAutonomous] = useState(false);

  // Sync the persona settings drafts during render when another persona loads.
  const [syncedPersona, setSyncedPersona] = useState<typeof selectedPersona | null>(null);
  if (selectedPersona !== syncedPersona) {
    setSyncedPersona(selectedPersona);
    if (selectedPersona) {
      setMemoryPersonaType(selectedPersona.memoryPersonaType || 'general');
      setIsAutonomous(Boolean(selectedPersona.isAutonomous));
      setMaxToolCalls(selectedPersona.maxToolCalls ?? 120);
    }
  }

  // Editor state
  const { editorContent, setEditorContent, dirty, setDirty, saveFile } = usePersonaEditor({
    selectedId,
    selectedPersona,
    activeTab,
    onSavedFile: patchSelectedPersonaFile,
  });

  // Metadata editing
  const {
    editingMeta,
    setEditingMeta,
    metaName,
    setMetaName,
    metaEmoji,
    setMetaEmoji,
    metaVibe,
    setMetaVibe,
    saving: savingMeta,
    startEditMeta,
    saveMeta,
  } = usePersonaMeta({
    selectedId,
    selectedPersona,
    refreshPersonas,
    loadPersona,
  });

  // Templates
  const { templates, showTemplates, setShowTemplates } = usePersonaTemplates();

  // CRUD operations
  const { creating, createPersona, duplicatePersona, deletePersona } = usePersonaCRUD({
    selectedId,
    selectedPersona,
    refreshPersonas,
    setSelectedId,
    setActivePersonaId,
    activePersonaId,
  });

  // Pipeline models
  const { pipelineModels, loadPipelineModels } = usePipelineModels();
  const [savingPreferredModel, setSavingPreferredModel] = useState(false);

  useEffect(() => {
    if (isSystemPersona) {
      setEditingMeta(false);
    }
  }, [isSystemPersona, setEditingMeta]);

  // Selection handlers
  const selectPersona = useCallback(
    async (id: string) => {
      if (dirty) {
        const shouldDiscard = await confirm({
          title: 'Änderungen verwerfen?',
          description: 'Ungespeicherte Änderungen verwerfen?',
          confirmLabel: 'Verwerfen',
          tone: 'danger',
        });
        if (!shouldDiscard) return;
      }
      setSelectedId(id);
      setDirty(false);
      setEditingMeta(false);
    },
    [confirm, dirty, setSelectedId, setDirty, setEditingMeta],
  );

  useEffect(() => {
    if (!selectedPersona || isSystemPersona || activeTab !== 'GATEWAY') return;
    void loadPipelineModels();
  }, [activeTab, isSystemPersona, loadPipelineModels, selectedPersona]);

  // Keyboard shortcuts
  useKeyboardShortcuts({ dirty, selectedId, activeTab, onSave: saveFile });

  const updatePersonaSetting = useCallback(
    async (patch: Record<string, unknown>): Promise<boolean> => {
      if (!selectedId) return false;
      try {
        const res = await fetch(`/api/personas/${selectedId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        if (!res.ok) {
          return false;
        }
        await refreshPersonas();
        await loadPersona(selectedId);
        return true;
      } catch {
        return false;
      }
    },
    [selectedId, refreshPersonas, loadPersona],
  );

  // Save preferred model wrapper
  const handleSavePreferredModel = useCallback(
    async (modelId: string | null) => {
      if (!selectedId || isSystemPersona) return;
      setSavingPreferredModel(true);
      try {
        const updated = await updatePersonaSetting({ preferredModelId: modelId });
        if (updated) {
          setPreferredModelId(modelId);
        }
      } finally {
        setSavingPreferredModel(false);
      }
    },
    [selectedId, isSystemPersona, updatePersonaSetting, setPreferredModelId],
  );

  // Save memory persona type
  const handleSaveMemoryPersonaType = useCallback(
    async (type: MemoryPersonaType) => {
      if (!selectedId || isSystemPersona) return;
      setMemoryPersonaType(type);
      setSavingMemoryPersonaType(true);
      try {
        await updatePersonaSetting({ memoryPersonaType: type });
      } finally {
        setSavingMemoryPersonaType(false);
      }
    },
    [selectedId, isSystemPersona, updatePersonaSetting],
  );

  // Save autonomous settings (called on toggle flip OR save button press)
  const handleSaveAutonomous = useCallback(
    async (newIsAutonomous: boolean) => {
      if (!selectedId || isSystemPersona) return;
      setIsAutonomous(newIsAutonomous);
      setSavingAutonomous(true);
      try {
        await updatePersonaSetting({ isAutonomous: newIsAutonomous, maxToolCalls });
      } finally {
        setSavingAutonomous(false);
      }
    },
    [selectedId, isSystemPersona, maxToolCalls, updatePersonaSetting],
  );

  return (
    <div className="animate-in fade-in flex h-full flex-col duration-500 lg:flex-row">
      <PersonasSidebar
        personas={personas}
        activePersonaId={activePersonaId}
        loading={loading}
        selectedId={selectedId}
        onSelectPersona={selectPersona}
        showTemplates={showTemplates}
        setShowTemplates={setShowTemplates}
        creating={creating}
        templates={templates}
        onCreatePersona={createPersona}
      />

      {/* ── Right Panel: Editor ───────────────────────────── */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
        {!selectedPersona ? (
          <div className="flex flex-1 items-center justify-center text-zinc-600">
            <div className="space-y-2 text-center">
              <div className="text-4xl">🎭</div>
              <div className="text-sm">Wähle oder erstelle eine Persona</div>
            </div>
          </div>
        ) : (
          <PersonaEditorPane
            selectedPersona={selectedPersona}
            selectedId={selectedId}
            systemManaged={isSystemPersona}
            systemManagementHint={systemManagementHint}
            editingMeta={editingMeta}
            setEditingMeta={setEditingMeta}
            metaName={metaName}
            setMetaName={setMetaName}
            metaEmoji={metaEmoji}
            setMetaEmoji={setMetaEmoji}
            metaVibe={metaVibe}
            setMetaVibe={setMetaVibe}
            saveMeta={saveMeta}
            saving={savingMeta}
            startEditMeta={startEditMeta}
            activePersonaId={activePersonaId}
            setActivePersonaId={setActivePersonaId}
            duplicatePersona={duplicatePersona}
            creating={creating}
            deletePersona={deletePersona}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            dirty={dirty}
            setDirty={setDirty}
            editorContent={editorContent}
            setEditorContent={setEditorContent}
            saveFile={saveFile}
            pipelineModels={pipelineModels}
            preferredModelId={preferredModelId}
            onPreferredModelChange={handleSavePreferredModel}
            savingPreferredModel={savingPreferredModel}
            memoryPersonaType={memoryPersonaType}
            onMemoryPersonaTypeChange={handleSaveMemoryPersonaType}
            savingMemoryPersonaType={savingMemoryPersonaType}
            isAutonomous={isAutonomous}
            maxToolCalls={maxToolCalls}
            onIsAutonomousChange={handleSaveAutonomous}
            onMaxToolCallsChange={setMaxToolCalls}
            savingAutonomous={savingAutonomous}
          />
        )}
      </div>
    </div>
  );
};

export default PersonasView;
