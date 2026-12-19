// ─── Persona Types ───────────────────────────────────────────

/** Memory strategy persona types — controls how knowledge extraction/recall is weighted */
export type MemoryPersonaType = 'roleplay' | 'builder' | 'assistant' | 'general';
type SystemPersonaKey = 'master';

export const MEMORY_PERSONA_TYPES: readonly MemoryPersonaType[] = [
  'general',
  'roleplay',
  'builder',
  'assistant',
] as const;

export const MEMORY_PERSONA_TYPE_LABELS: Record<MemoryPersonaType, string> = {
  general: 'Allgemein',
  roleplay: 'Roleplay',
  builder: 'Builder / Entwickler',
  assistant: 'Assistent',
};

/** Valid persona file names (analogous to BetaClaw workspace bootstrap files) */
export type PersonaFileName =
  'SOUL.md' | 'IDENTITY.md' | 'AGENTS.md' | 'USER.md' | 'TOOLS.md' | 'HEARTBEAT.md';

/** Tab names for persona editor (includes file tabs and special tabs) */
export type PersonaTabName = PersonaFileName | 'GATEWAY';

export const PERSONA_TAB_NAMES: PersonaTabName[] = [
  'SOUL.md',
  'IDENTITY.md',
  'AGENTS.md',
  'USER.md',
  'TOOLS.md',
  'HEARTBEAT.md',
  'GATEWAY',
];

interface PersonaProfile {
  id: string;
  name: string;
  slug: string;
  emoji: string;
  vibe: string;
  systemPersonaKey: SystemPersonaKey | null;
  preferredModelId: string | null;
  modelHubProfileId: string | null;
  memoryPersonaType: MemoryPersonaType;
  isAutonomous: boolean;
  maxToolCalls: number;
  allowedToolFunctionNames: string[];
  userId: string;
  createdAt: string;
  updatedAt: string;
}

export interface PersonaWithFiles extends PersonaProfile {
  files: Partial<Record<PersonaFileName, string>>;
}

export interface PersonaSummary {
  id: string;
  name: string;
  slug: string;
  emoji: string;
  vibe: string;
  systemPersonaKey: SystemPersonaKey | null;
  preferredModelId: string | null;
  modelHubProfileId: string | null;
  memoryPersonaType: MemoryPersonaType;
  isAutonomous: boolean;
  maxToolCalls: number;
  allowedToolFunctionNames: string[];
  updatedAt: string;
}
