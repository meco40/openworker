'use client';

import React, { useEffect, useState } from 'react';
import { usePersona } from '@/modules/personas/PersonaContext';
import type { MemoryType } from '@/core/memory/types';
import { useMemory } from '@/components/memory/hooks/useMemory';
import { useHistory } from '@/components/memory/hooks/useHistory';
import { useBulkOperations } from '@/components/memory/hooks/useBulkOperations';
import { useMemoryEdit } from '@/components/memory/hooks/useMemoryEdit';
import { PersonaSidebar } from '@/components/memory/components/PersonaSidebar';
import { MemoryToolbar } from '@/components/memory/components/MemoryToolbar';
import { MemoryRecall } from '@/components/memory/components/MemoryRecall';
import { MemoryReview } from '@/components/memory/components/MemoryReview';
import { MemoryNodeItem } from '@/components/memory/components/MemoryNodeItem';
import { MemoryPagination } from '@/components/memory/components/MemoryPagination';
import { resolveSelectedPersonaId } from '@/modules/personas/resolveSelectedPersonaId';

const MemoryView: React.FC = () => {
  const { personas, activePersonaId, refreshPersonas } = usePersona();
  const [chosenPersonaId, setSelectedPersonaId] = useState<string | null>(null);
  const selectedPersonaId = resolveSelectedPersonaId(personas, chosenPersonaId, activePersonaId);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | MemoryType>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [recallVersion, setRecallVersion] = useState(0);

  // Debounce query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [query]);

  // Reset page during render when a filter or the persona changes
  const filterKey = `${typeFilter}|${pageSize}|${selectedPersonaId ?? ''}`;
  const [pageFilterKey, setPageFilterKey] = useState(filterKey);
  if (pageFilterKey !== filterKey) {
    setPageFilterKey(filterKey);
    setPage(1);
  }

  // Refresh personas on mount
  useEffect(() => {
    void refreshPersonas();
  }, [refreshPersonas]);

  // Memory data management
  const { nodes, loading, pagination, errorMessage, setErrorMessage, reloadCurrent } = useMemory({
    selectedPersonaId,
    page,
    pageSize,
    debouncedQuery,
    typeFilter,
  });

  // History management
  const {
    historyById,
    expandedHistoryId,
    historyLoadingId,
    restoringId,
    toggleHistory,
    restoreFromHistory,
    clearHistoryForNode,
    clearAllHistory,
  } = useHistory({
    selectedPersonaId,
    reloadCurrent,
    setErrorMessage,
  });

  // Bulk operations
  const {
    selectedIds,
    selectedIdSet,
    allPageSelected,
    bulkType,
    setBulkType,
    bulkImportance,
    setBulkImportance,
    bulkBusy,
    toggleNodeSelection,
    toggleSelectPage,
    clearSelection,
    applyBulkUpdate,
    applyBulkDelete,
  } = useBulkOperations({
    nodes,
    selectedPersonaId,
    reloadCurrent,
  });

  // Edit operations
  const {
    editingId,
    draft,
    saving,
    deletingId,
    clearingAll,
    beginEdit,
    cancelEdit,
    saveEdit,
    deleteNode,
    clearPersonaMemory,
    updateDraftContent,
    updateDraftType,
    updateDraftImportance,
  } = useMemoryEdit({
    selectedPersonaId,
    nodes,
    reloadCurrent,
    setErrorMessage,
  });

  // Clear history when persona changes
  useEffect(() => {
    clearAllHistory();
    setErrorMessage(null);
  }, [selectedPersonaId, clearAllHistory, setErrorMessage]);

  return (
    <div className="animate-in fade-in flex min-h-[70vh] flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950/40 duration-300 lg:h-full lg:flex-row">
      <PersonaSidebar
        personas={personas}
        selectedPersonaId={selectedPersonaId}
        onSelectPersona={setSelectedPersonaId}
        onCancelEdit={cancelEdit}
      />

      <section className="flex min-w-0 flex-1 flex-col lg:overflow-y-auto">
        <MemoryToolbar
          query={query}
          onQueryChange={setQuery}
          typeFilter={typeFilter}
          onTypeFilterChange={setTypeFilter}
          pageSize={pageSize}
          onPageSizeChange={setPageSize}
          selectedPersonaId={selectedPersonaId}
          loading={loading}
          onReload={reloadCurrent}
          onClearAll={() => clearPersonaMemory(clearAllHistory)}
          clearingAll={clearingAll}
          errorMessage={errorMessage}
          selectedIdsCount={selectedIds.length}
          allPageSelected={allPageSelected}
          onToggleSelectPage={toggleSelectPage}
          onClearSelection={clearSelection}
          bulkType={bulkType}
          onBulkTypeChange={setBulkType}
          bulkImportance={bulkImportance}
          onBulkImportanceChange={setBulkImportance}
          bulkBusy={bulkBusy}
          onApplyBulkUpdate={applyBulkUpdate}
          onApplyBulkDelete={applyBulkDelete}
        />

        <div className="min-h-52 flex-1 scrollbar-thin space-y-3 overflow-y-auto p-4">
          {selectedPersonaId && (
            <React.Fragment key={selectedPersonaId}>
              {!loading && <MemoryRecall key={recallVersion} personaId={selectedPersonaId} />}
              <MemoryReview
                personaId={selectedPersonaId}
                onChanged={() => setRecallVersion((value) => value + 1)}
                onStored={reloadCurrent}
              />
            </React.Fragment>
          )}
          {!selectedPersonaId && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 text-sm text-zinc-500">
              Erstelle zuerst eine Persona oder wähle eine bestehende aus.
            </div>
          )}
          {selectedPersonaId && loading && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 text-sm text-zinc-500">
              Memory wird geladen...
            </div>
          )}
          {selectedPersonaId && !loading && nodes.length === 0 && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 text-sm text-zinc-500">
              Keine passenden Memory-Einträge.
            </div>
          )}

          {nodes.map((node) => (
            <MemoryNodeItem
              key={node.id}
              node={node}
              isEditing={editingId === node.id}
              draft={draft}
              isSelected={selectedIdSet.has(node.id)}
              isDeleting={deletingId === node.id}
              isSaving={saving}
              expandedHistoryId={expandedHistoryId}
              history={historyById[node.id]}
              isHistoryLoading={historyLoadingId === node.id}
              restoringId={restoringId}
              onToggleSelection={() => toggleNodeSelection(node.id)}
              onToggleHistory={() => toggleHistory(node.id)}
              onBeginEdit={() => beginEdit(node)}
              onDelete={() => deleteNode(node.id, () => clearHistoryForNode(node.id))}
              onSave={saveEdit}
              onCancel={cancelEdit}
              onRestore={(entry) => restoreFromHistory(node, entry)}
              onDraftContentChange={updateDraftContent}
              onDraftTypeChange={updateDraftType}
              onDraftImportanceChange={updateDraftImportance}
            />
          ))}

          {selectedPersonaId && !loading && nodes.length > 0 && (
            <MemoryPagination pagination={pagination} onPageChange={setPage} />
          )}
        </div>
      </section>
    </div>
  );
};

export default MemoryView;
