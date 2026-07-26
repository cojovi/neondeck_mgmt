# Data Model

All entities use string IDs with a type prefix (`proj_`, `task_`, `idea_`, `note_`, `att_`, `act_`, `appr_`, `asum_`), ISO-8601 timestamps, and JSON-array tags. Soft delete = `status: "archived"` + `archivedAt` timestamp.

## Project

```ts
Project {
  id: string                  // "proj_xxxxxxxxxxxxxxxx"
  title: string               // required
  shortDescription?: string
  longDescription?: string
  category?: string
  status: "planning" | "active" | "paused" | "blocked" | "completed" | "archived"
  priority?: "low" | "medium" | "high" | "urgent"
  progressPercent: number     // 0-100, manually edited
  tags: string[]
  dueDate?: string            // ISO date
  createdAt: string
  updatedAt: string
  archivedAt?: string
}
```

## Task

```ts
Task {
  id: string                  // "task_…"
  title: string               // required
  description?: string
  area?: string               // work, personal, home, coding, business, errands…
  parentTaskId?: string       // null/absent = main task; task ID = subtask of that task
  source: "user" | "agent" | "fast_capture" | "embedded_ai"
        | "webhook" | "idea_conversion" | "seed"
  completionMode?: "user" | "agent_result" | "agent_approved"
  status: "todo" | "in_progress" | "waiting" | "blocked" | "done" | "archived"
  priority?: "low" | "medium" | "high" | "urgent"
  dueDate?: string
  tags: string[]
  agentCandidate: boolean     // true = AI agent may pick this up as a work target
  createdAt: string
  updatedAt: string
  completedAt?: string        // auto-set when status → "done"
  archivedAt?: string
}
```

Task hierarchy is intentionally one level deep: a main task may have subtasks, but a
subtask cannot have children of its own. API responses also derive
`parentTaskTitle`, `subtaskCount`, `completedSubtaskCount`, and
`subtaskPlanSource` for display; these are not stored columns.
`subtaskPlanSource` is the common child source or `mixed`. `GET /tasks/:id` adds
`parentTask`, `subtasks`, and `results`. Task list/detail responses also derive
the latest result's ID, agent, summary, creation/review timestamps, and
`resultPendingReview`.

`completionMode` distinguishes ordinary owner completion, a verified agent
result handoff, and an agent-applied owner approval. Reopening a task clears the
mode. Legacy rows may have no mode; the UI treats completed legacy agent
candidates without results as possible missing handoffs.

Main tasks with open subtasks cannot be completed. Finish or archive every child
first. A completed main task must be reopened before an active subtask can be added
or reopened beneath it.

## Task Result / Agent Handoff

```ts
TaskResult {
  id: string                  // "result_…"
  taskId: string
  agentName: string
  summary: string             // required user-facing answer/outcome
  details?: string
  links: { label?: string, url: string }[]
  nextSteps: string[]
  verification?: string
  createdAt: string
  reviewedAt?: string
}
```

An agent that performs a task must submit a structured result in the same
transaction that marks the task `done`. This keeps the answer, deliverables,
sources, suggested follow-up, and verification separate from the general note
timeline. Results are never deleted. `reviewedAt` records that the owner
acknowledged the handoff; it is independent of task completion and notification
read state.

## Idea

```ts
Idea {
  id: string                  // "idea_…"
  title: string               // required
  body?: string
  category?: string
  status: "captured" | "reviewing" | "possible" | "converted" | "archived"
  priority?: "low" | "medium" | "high"
  tags: string[]
  createdAt: string
  updatedAt: string
  convertedToType?: "task" | "project"
  convertedToId?: string
  archivedAt?: string
}
```

## Note / Progress Update

```ts
Note {
  id: string                  // "note_…"
  parentType: "project" | "task" | "idea"
  parentId: string
  body: string                // required
  type: "note" | "progress" | "decision" | "blocker" | "agent_update"
  createdBy: "user" | "agent" | "system"
  createdAt: string
}
```

Creating a note bumps the parent's `updatedAt`.

## Attachment

```ts
Attachment {
  id: string                  // "att_…"
  parentType: "project" | "task" | "idea" | "note"
  parentId: string
  label?: string
  url?: string
  filePath?: string
  type?: "link" | "file" | "image" | "document" | "other"
  createdAt: string
}
```

One of `url` or `filePath` is required.

## Agent Action Log

```ts
AgentAction {
  id: string                  // "act_…"
  agentName: string
  actionType: "create" | "update" | "status_change" | "add_note"
            | "convert_idea" | "dashboard_request" | "error"
  targetType?: "project" | "task" | "idea" | "note"
  targetId?: string
  summary: string
  details?: string
  createdAt: string
}
```

## Agent Approval *(Beta 2)*

Approval requests that agents must get resolved before taking destructive actions.

```ts
AgentApproval {
  id: string                  // "appr_…"
  agentName: string
  actionType: string          // e.g. "mark_complete", "archive", "convert_idea_to_project"
  targetType?: string
  targetId?: string
  payload: object             // the full action payload, stored as JSON
  reason: string              // required — why the agent wants to do this
  status: "pending" | "approved" | "rejected"
  requestedAt: string
  resolvedAt?: string
  resolvedBy?: string         // "user" or whoever resolved it
  resolutionNote?: string     // optional user feedback for Gordon
}
```

Approval API responses also include a derived target snapshot with entity type,
ID, title, status, and existence. The snapshot is not a competing source of
truth; the entity is fetched again before Gordon acts.

## Gordon Chat Message

```ts
GordonChatMessage {
  id: string
  conversationId: "gordon-main"
  role: "user" | "assistant"
  content: string
  status: "complete" | "streaming" | "failed"
  replyToId?: string
  error?: string               // redacted transport error
  createdAt: string
  updatedAt: string
  completedAt?: string
}
```

Chat history is stored in SQLite for UI continuity. It is not a task store and
does not replace OpenClaw's agent session.

## Notification

```ts
Notification {
  id: string
  type: string
  severity: "info" | "success" | "attention" | "error"
  title: string
  body?: string
  targetType?: string
  targetId?: string
  actor: string
  dedupeKey: string             // unique transition identity
  createdAt: string
  readAt?: string
}
```

Notifications are never hard-deleted. Reading them sets `readAt`.

## AI Summary *(Beta 2)*

Stored output from an AI provider summary generation call.

```ts
AISummary {
  id: string                  // "asum_…"
  type: "today_focus" | "whats_blocked" | "week_progress" | "ideas_revisit" | "agent_suggest"
  content: string             // the generated text
  generatedAt: string
  provider: string            // "anthropic" | "openai" | "openrouter" | "ollama"
}
```

Only the most recent summary per type is returned by default from `GET /ai/summaries`.

## Settings (key/value)

| Key | Default | Meaning |
|---|---|---|
| `dashboardRefreshSeconds` | `30` | Polling fallback interval |
| `animationSpeed` | `1` | Animation multiplier (0.5 = slower, 2 = faster) |
| `reducedMotion` | `false` | `true` disables all animation |
| `defaultDashboardMode` | `full` | Reserved |
| `browserNotificationsEnabled` | `false` | Allows browser alerts while an open tab is hidden and permission is granted |
| `aiProvider` | `none` | `anthropic` \| `openai` \| `openrouter` \| `ollama` \| `none` |
| `aiApiKey` | `""` | API key for the selected provider (stored locally, never transmitted) |
| `aiModel` | `""` | Model name (defaults per provider if blank) |
| `aiBaseUrl` | `""` | Base URL for Ollama (default: `http://localhost:11434`) |
| `captureAutoClassify` | `true` | `true` = use AI on `/capture` requests |
| `captureAutoBreakdown` | `true` | `true` = embedded AI may create the initial subtask plan during Fast Capture |
| `shareTodayScheduleWithGordon` | `false` | Opts into normalized current-day Calendar title/time context for Gordon |

## Google Calendar connection

`google_calendar_connection` stores one primary-calendar connection. OAuth
credentials are serialized and encrypted with AES-256-GCM using a key derived
from the server-only `GOOGLE_CALENDAR_TOKEN_ENCRYPTION_KEY`. The row also stores
safe display metadata, connection/update timestamps, last successful sync, and
a redacted operational error. It never stores event descriptions or a Calendar
event cache in SQLite.

`google_oauth_states` stores one-time CSRF state, an encrypted PKCE verifier,
return path, creation timestamp, and ten-minute expiry. State is consumed before
the code exchange and expired rows are pruned when a new connection starts.

## Webhook Outbox

`webhook_outbox` durably records metadata-only OpenClaw deliveries: event/entity
identity, redacted payload, priority, queued/delivering/delivered/failed status,
attempt count, next attempt, timestamps, last safe error, and a queued-event
deduplication key. Rows are audit/delivery state and are never a second task store.
