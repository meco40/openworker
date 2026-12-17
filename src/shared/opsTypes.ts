export interface OpsNodeChannelSummary {
  channel: string;
  status: string;
  externalPeerId: string | null;
  peerName: string | null;
  transport: string | null;
  personaId: string | null;
  lastSeenAt: string | null;
  supportsInbound: boolean;
  supportsOutbound: boolean;
  supportsPairing: boolean;
  supportsStreaming: boolean;
  accounts?: Array<{
    accountId: string;
    pairingStatus: string | null;
    peerName: string | null;
    lastSeenAt: string | null;
    allowFrom: string[];
  }>;
}

export interface OpsNodesResponse {
  ok: true;
  mutation?: {
    action: string;
    [key: string]: unknown;
  };
  nodes: {
    health: {
      status: string;
      summary: {
        ok: number;
        warning: number;
        critical: number;
        skipped: number;
      };
      generatedAt: string;
    };
    doctor: {
      status: string;
      findings: number;
      recommendations: number;
      generatedAt: string;
    };
    channels: OpsNodeChannelSummary[];
    automation: {
      activeRules: number;
      queuedRuns: number;
      runningRuns: number;
      deadLetterRuns: number;
      leaseAgeSeconds: number | null;
    };
    personas: Array<{
      id: string;
      name: string;
      emoji: string;
      vibe: string;
      updatedAt: string;
    }>;
    execApprovals: {
      total: number;
      items: Array<{
        fingerprint: string;
        command: string;
        updatedAt: string;
      }>;
    };
    telegramPairing: {
      status: string;
      pendingChatId: string | null;
      pendingExpiresAt: string | null;
      hasPending: boolean;
    };
    generatedAt: string;
  };
}
