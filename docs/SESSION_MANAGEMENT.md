# Session Management System

## Metadata

- Purpose: Verbindliche Referenz fuer Session-Lifecycle, Chat-Flows und Laufzeitkontrolle.
- Scope: Conversation-Erzeugung, Nachrichtenfluss, Abort/Reset, Idempotenz, Model-Overrides.
- Source of Truth: This is the active system documentation for this domain and overrides archived documents on conflicts.
- Last Reviewed: 2026-12-20
- Related Runbooks: docs/runbooks/chat-cli-smoke-approval.md

---

## 1. Funktionserläuterung

Das Session-Management-System verwaltet Konversationen (Sessions) zwischen Benutzern und der KI. Es bietet vollständige Kontrolle über Chat-Verläufe inklusive Abbruch laufender Anfragen, Löschen, Zurücksetzen und Model-Overrides.

### Kernkonzepte

- **Conversation**: Eine Chat-Session mit Nachrichtenverlauf
- **Message**: Einzelne Nachricht (User oder AI)
- **AbortSignal**: Mechanismus zum Abbrechen laufender KI-Anfragen
- **Idempotency**: Verhinderung doppelter Nachrichten
- **Model Override**: Pro-Session Model-Auswahl

---

## 2. Workflow-Diagramme

### 2.1 Session Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Active: create
    Active --> Active: new message
    Active --> Generating: send to AI
    Generating --> Active: response
    Generating --> Aborted: abort()
    Active --> Deleted: delete()
    Active --> Reset: reset()
    Reset --> Active: new session
    Deleted --> [*]
```

### 2.2 Chat Flow mit Abort

```mermaid
sequenceDiagram
    participant U as User
    participant UI as ChatInput
    participant GW as Gateway (ws_wire)
    participant MS as MessageService
    participant AC as AbortSignal
    participant MH as ModelHub

    U->>UI: Type message
    U->>UI: Press Send
    UI->>GW: chat.send
    GW->>MS: handle_inbound()

    MS->>MS: Check clientMessageId (dedupe)
    MS->>AC: Create AbortSignal
    MS->>MS: Store in active_requests

    MS->>MH: dispatch_with_fallback(signal)

    par AI Processing
        MH-->>MS: Stream response
        MS-->>GW: Broadcast chunks
        GW-->>UI: Display stream
    and User Abort
        U->>UI: Click Stop
        UI->>GW: chat.abort
        GW->>MS: abort_generation()
        MS->>AC: abort()
        AC-->>MH: AbortSignal triggered
        MH-->>MS: Request cancelled
        MS-->>GW: chat.aborted event
        GW-->>UI: Show stopped
    end
```

### 2.3 Idempotency Flow

```mermaid
flowchart TD
    A[Send Message] --> B[Generate clientMessageId]
    B --> C{In processing?}
    C -->|Yes| D[Return existing]
    C -->|No| E{In database?}
    E -->|Yes| F[Return saved]
    E -->|No| G[Add to processing]
    G --> H[Process message]
    H --> I[Save to DB]
    I --> J[Remove from processing]
    J --> K[Return result]
    D --> L[Response]
    F --> L
    K --> L
```

### 2.4 Model Override Flow

```mermaid
flowchart LR
    A[User selects model] --> B["PATCH /api/channels/conversations"]
    B --> C[Update model_override]
    C --> D[Store in DB]
    D --> E[Next message]
    E --> F{modelOverride?}
    F -->|Yes| G[Bypass fallback]
    F -->|No| H[Normal pipeline]
    G --> I[Use selected model]
    H --> J[Try fallback chain]
    I --> K[Response]
    J --> K
```

### 2.5 Session Reset Flow

```mermaid
sequenceDiagram
    participant U as User
    participant MR as route_command_stage
    participant MS as MessageService
    participant DB as SQLite
    participant GW as Gateway

    U->>MR: Type /new
    MR->>MR: Recognize SessionCommand
    MR->>MS: create_conversation()
    MS->>DB: Create new conversation
    DB-->>MS: newConversationId
    MS->>GW: Broadcast conversation.reset
    GW->>U: Switch to new session
    MS-->>U: Confirmation message
```

---

## 3. Technische Architektur

### 3.1 Komponenten-Übersicht

Der Chat läuft im Rust-Gateway. Die Domänenlogik liegt in `betaclaw-channels`, die
Speicherung in `betaclaw-store`, die produktiven Ports im Gateway.

```
rust/crates/betaclaw-channels/src/channels/messages/service/
├── message_service.rs      # MessageService: handle_inbound, abort, delete
├── inbound/                # handle_inbound_message und die Stages
│   └── stages/             # create_inbound_context, route_command, prepare_dispatch, dispatch_model
├── dispatchers/ai/         # run_model_tool_loop, dispatch_with_fallback
├── tool_manager.rs         # Tool-Aufrufe, Command-Policy, Exec-Approvals
├── summary_service.rs      # Zusammenfassung und Wissensaufnahme
├── commands/               # Slash-Commands (/new, /reset, /persona, /subagents, …)
├── approval/               # Tool-Freigaben (chat.approval.respond)
├── handlers/               # Memory-Save, Shell-Frage aus natürlicher Sprache
├── execution/              # Build-Direktive, Tool-Budget, Workspace-Preflight
├── subagent/               # Subagenten-Lauf und -Registry
└── ports.rs                # Port-Traits, die das Gateway implementiert

rust/crates/betaclaw-store/src/messages_store/
├── repository.rs           # SqliteMessageRepository
├── migrations.rs           # Schema und _migrations
├── conversations.rs, messages.rs, inbox.rs, delete.rs, search.rs, fts.rs

rust/crates/betaclaw-gateway/src/families/
├── chat_runtime/           # Produktive Ports (repo, model, tools, recall, summary, …)
├── ws_wire/                # WS-Methoden (chat.*, sessions.*, inbox.list)
└── channels_wire/          # Channel-Routen, Webhooks, Telegram-Befehle
```

### 3.2 Ablauf eines Turns

`MessageService::handle_inbound` speichert die Nutzernachricht (mit `client_message_id`
für die Idempotenz) und durchläuft die Stages:

1. `create_inbound_context_stage`: Unterhaltung, Persona und Workspace auflösen.
2. `route_command_stage`: Slash-Commands beenden den Turn hier.
3. `prepare_dispatch_stage`: Memory-Save, Projekt-Guard, Shell-Frage, strikter Recall.
4. `dispatch_model_stage`: Build-Preflight, Recall-Kontext, Modell- und Tool-Schleife.

`ServiceState` hält `active_requests` (ein `AbortSignal` je Unterhaltung) und
`processing_messages` (laufende `client_message_id`s). `chat.abort` und das Löschen einer
Unterhaltung lösen das Signal aus. Das Löschen bricht nur die Generierung des Besitzers ab.

### 3.3 Datenbank-Schema

Maßgeblich ist `rust/crates/betaclaw-store/src/messages_store/migrations.rs`. Die für
Sessions wichtigen Spalten:

```sql
CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    channel_type TEXT NOT NULL,
    external_chat_id TEXT,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT 'Untitled',
    model_override TEXT,          -- später per ALTER TABLE ergänzt
    persona_id TEXT,              -- später per ALTER TABLE ergänzt
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    seq INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL CHECK(role IN ('user', 'agent', 'system')),
    content TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL,
    external_msg_id TEXT,
    sender_name TEXT,
    metadata TEXT,
    client_message_id TEXT,       -- später per ALTER TABLE ergänzt
    created_at TEXT NOT NULL
);

-- Idempotenz
CREATE UNIQUE INDEX idx_msg_dedupe
  ON messages (conversation_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
```

### 3.4 Systemarchitektur

```mermaid
flowchart TB
    subgraph Client
        Chat[Chat UI]
        Input[ChatInputArea]
        List[ConversationList]
    end

    subgraph Gateway["Rust-Gateway"]
        WS[ws_wire]
        Routes[channels_wire / routes]
        Ports[chat_runtime]
    end

    subgraph Domain["betaclaw-channels"]
        MS[MessageService]
        Stages[Inbound-Stages]
        TM[ToolManager]
        SS[SummaryService]
    end

    subgraph Database
        DB[(SQLite messages.db)]
    end

    subgraph External
        MH[Model Hub]
    end

    Chat --> WS
    Input --> WS
    List --> WS
    Chat --> Routes

    WS --> MS
    Routes --> MS
    MS --> Stages
    Stages --> TM
    Stages --> SS
    Stages --> Ports
    Ports --> DB
    Ports --> MH
```

---

## 4. Session Commands

| Command     | Beschreibung                                                                          |
| ----------- | ------------------------------------------------------------------------------------- |
| /new        | Neue Konversation erstellen                                                           |
| /chatdelete | Letzte persistierte Telegram-Nachricht der aktuellen Chat-/Topic-Session hart löschen |
| /reset      | Session zurücksetzen                                                                  |

---

## 5. WebSocket Events

### 5.1 Client -> Server

```typescript
// Nachricht senden
interface ChatSendRequest {
  conversationId: string;
  content: string;
  clientMessageId?: string;
}

// Generierung abbrechen
interface ChatAbortRequest {
  conversationId: string;
}

// Session löschen
interface SessionDeleteRequest {
  conversationId: string;
}

// Session zurücksetzen
interface SessionResetRequest {
  title?: string;
}

// Model Override
interface SessionPatchRequest {
  conversationId: string;
  modelOverride?: string;
}
```

### 5.2 Server -> Client

```typescript
// Neue Konversation
interface ConversationNewEvent {
  conversation: Conversation;
}

// Konversation gelöscht
interface ConversationDeletedEvent {
  conversationId: string;
}

// Session zurückgesetzt
interface ConversationResetEvent {
  oldConversationId: string;
  newConversationId: string;
}

// Generierung abgebrochen
interface ChatAbortedEvent {
  conversationId: string;
  messageId: string;
}
```

---

## 6. AbortSignal Chain

```mermaid
flowchart TD
    A[User Abort] --> B[Gateway]
    B --> C[MessageService]
    C --> D[AbortController]
    D --> E[AbortSignal]
    E --> F[dispatch_with_fallback]
    F --> G[Provider Adapter]
    G --> H[HTTP Request]
    E -.->|triggers| H
```

---

## 7. API-Referenz

### 7.1 REST Endpunkte

```
GET    /api/channels/conversations       # Alle Konversationen
POST   /api/channels/conversations       # Konversation erstellen
DELETE /api/channels/conversations       # Konversation löschen (bricht die Generierung ab)
PATCH  /api/channels/conversations       # Model Override
GET    /api/channels/messages            # Nachrichten
POST   /api/channels/messages            # Nachricht senden
GET    /api/channels/inbox               # Inbox-Seite (resync=1 zählt einen Resync)
```

### 7.2 WebSocket RPC

```
chat.send               # Nachricht senden
chat.stream             # Streaming-Nachricht
chat.abort              # Generierung abbrechen
chat.history            # Verlauf
chat.conversations.list # Konversationen
chat.approval.respond   # Tool-Freigabe beantworten
sessions.delete         # Session löschen
sessions.reset          # Session zurücksetzen
sessions.patch          # Session aktualisieren
inbox.list              # Inbox-Seite (resync zählt einen Resync)
```

---

## 8. Verifikation

```powershell
# Rust: Chat-Service, Store und Gateway-Ports (im Container)
pnpm run rust:test

# Schnell auf dem Host, in rust/
cargo test -p betaclaw-channels messages
cargo test -p betaclaw-gateway --lib chat_runtime

# Contract- und E2E-Tests der Chat-Sessions
pnpm run test -- tests/integration/persistent-chat-session-v2.contract.test.ts
pnpm run test:e2e:smoke
```

---

## 9. Siehe auch

- docs/MEMORY_SYSTEM.md - Memory-Integration
- docs/CORE_HANDBOOK.md
