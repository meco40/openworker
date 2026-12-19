// Core types for Mission Control

type AgentStatus = 'standby' | 'working' | 'offline';

export type TaskStatus =
  | 'pending_dispatch'
  | 'planning'
  | 'inbox'
  | 'assigned'
  | 'in_progress'
  | 'testing'
  | 'review'
  | 'done';

export type TaskPriority = 'low' | 'normal' | 'high' | 'urgent';

type AgentSource = 'local' | 'gateway';

interface Agent {
  id: string;
  name: string;
  role: string;
  description?: string;
  avatar_emoji: string;
  status: AgentStatus;
  is_master: boolean;
  workspace_id: string;
  soul_md?: string;
  user_md?: string;
  agents_md?: string;
  model?: string;
  source: AgentSource;
  gateway_agent_id?: string;
  created_at: string;
  updated_at: string;
}

interface TaskAgentSummary {
  id: string;
  name: string | null;
  avatar_emoji: string | null;
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigned_agent_id: string | null;
  created_by_agent_id: string | null;
  workspace_id: string;
  business_id: string;
  due_date?: string;
  created_at: string;
  updated_at: string;
  // Joined fields
  assigned_agent?: TaskAgentSummary;
  created_by_agent?: TaskAgentSummary;
}

type ActivityType = 'spawned' | 'updated' | 'completed' | 'file_created' | 'status_changed';

interface TaskActivity {
  id: string;
  task_id: string;
  agent_id?: string;
  activity_type: ActivityType;
  message: string;
  metadata?: string;
  created_at: string;
  // Joined fields
  agent?: Agent;
}

type DeliverableType = 'file' | 'url' | 'artifact';

interface TaskDeliverable {
  id: string;
  task_id: string;
  deliverable_type: DeliverableType;
  title: string;
  path?: string;
  description?: string;
  created_at: string;
}

// Real-time SSE event types
type SSEEventType =
  | 'task_updated'
  | 'task_created'
  | 'task_deleted'
  | 'activity_logged'
  | 'deliverable_added'
  | 'agent_spawned'
  | 'agent_completed';

export interface SSEEvent {
  type: SSEEventType;
  payload:
    | Task
    | TaskActivity
    | TaskDeliverable
    | {
        taskId: string;
        sessionId: string;
        agentName?: string;
        summary?: string;
        deleted?: boolean;
      }
    | {
        id: string; // For task_deleted events
        workspace_id?: string;
      };
}
