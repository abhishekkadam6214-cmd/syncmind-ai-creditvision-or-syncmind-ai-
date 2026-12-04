# SyncMind AI — Meeting Management, Controlled Tool Calling & Persistent Context Platform (with CreditVision Financial Risk Analytics)

**Live Deployment:** [https://sync-mind-wine.vercel.app/](https://sync-mind-wine.vercel.app/)

---

## 1. Problem Statement

Engineering and FinTech delivery teams lose critical execution context across recurring meetings and shift handovers:
1. **Unstructured Meeting Exhaust**: Decisions, action items, owners, deadlines, and open questions are buried inside raw transcripts or chat logs.
2. **Silent AI Hallucinations & Malformed Outputs**: Unvalidated LLM responses frequently invent non-existent task owners, emit invalid deadline strings, or return malformed JSON that corrupts downstream databases.
3. **Context Drop Between Meetings**: Action items created in Meeting A that remain unresolved are rarely linked systematically into Meeting B, leading to either dropped commitments or duplicate task creation when the same item is discussed again.
4. **Unrestricted Agent Mutations**: Giving an LLM direct write access to application state without input schema validation, role-based access control (RBAC), and audit logging creates reliability and security risks.

**SyncMind AI** solves these problems by combining **strict schema-validated Gemini structured outputs**, **6 backend-controlled LLM tools with RBAC enforcement**, **canonical cross-meeting task deduplication (`canonicalKey`)**, **persistent context carry-forward workflows**, and an **automated 8-scenario AI evaluation benchmark suite** alongside the **CreditVision Financial Risk Analytics & Data Processing** engine.

---

## 2. System Architecture & Data-Flow Diagram

```mermaid
graph TD
  subgraph Frontend ["React 19 + TypeScript SPA"]
    UI_Mtg["Meetings & Voice Dictation View"]
    UI_Tasks["Tasks Kanban & Carry-Forward Lineage"]
    UI_Copilot["AI Copilot & Controlled Tool Executor"]
    UI_Eval["Processing History, Data Quality & AI Evaluation Suite"]
    UI_CV["CreditVision Financial Risk BI View"]
  end

  subgraph Backend ["Node.js / Express Full-Stack API Server (server.ts)"]
    RL["Sliding-Window Rate Limiter (/api/ai/*)"]
    RBAC["Operator & RBAC Middleware (X-Operator-Name / Role)"]
    Retry["Gemini Client Wrapper (withRetryAndTimeout + Exponential Backoff)"]
    Validator["Strict Output Validator (parseAndValidateStrictAIOutput)"]
    ToolExec["Controlled Tool Executor (executeControlledToolCall)"]
    ContextEng["Persistent Context & Canonical Deduplication Engine"]
    EvalRunner["Labelled AI Evaluation Suite (runAIEvaluationSuite)"]
  end

  subgraph Storage ["Persistent Structured Store (Firestore / data/syncmind-db.json)"]
    DB_Mtg[("meetings & decisions")]
    DB_Tasks[("tasks (with canonicalKey & carriedFromMeetingIds)")]
    DB_Carry[("carryForwardHistory & handovers")]
    DB_Logs[("processingHistory & toolExecutionLogs")]
  end

  UI_Mtg --> RL
  UI_Copilot --> RL
  RL --> RBAC
  RBAC --> Retry
  Retry --> Validator
  Validator --> ContextEng
  RBAC --> ToolExec
  ToolExec --> ContextEng
  ContextEng --> DB_Mtg
  ContextEng --> DB_Tasks
  ContextEng --> DB_Carry
  ToolExec --> DB_Logs
  UI_Eval --> EvalRunner
```

---

## 3. Database & State Structure

### SyncMind AI Collections / Entities (`AppDatabaseState`)
| Collection / Entity | Primary Key | Key Fields & Relationships |
| :--- | :--- | :--- |
| `participants` | `id` | `name`, `role`, `department`, `location`, `avatar` (Default operator: **Abhishek Kadam**) |
| `meetings` | `id` | `title`, `date`, `participants[]`, `transcript`, `aiSummary`, `decisions[]`, `openIssues[]`, `openQuestions[]`, `followUpRequirements[]`, `ingestionMetadata` |
| `tasks` | `id` | `title`, `canonicalKey` (cross-meeting identity hash), `owner`, `priority`, `deadline`, `status` (`pending` \| `in-progress` \| `completed` \| `overdue`), `sourceMeetingId`, `currentMeetingId`, `carriedFromMeetingIds[]`, `statusHistory[]` |
| `decisions` | `id` | `meetingId`, `summary`, `owner`, `timestamp` |
| `carryForwardHistory` | `id` | `taskId`, `fromMeetingId`, `toMeetingId`, `reason`, `timestamp` |
| `handovers` | `id` | `fromShift`, `toShift`, `author`, `summary`, `completedTaskIds[]`, `pendingTaskIds[]`, `blockerIds[]`, `acknowledged` |
| `processingHistory` | `id` | `timestamp`, `meetingId`, `inputType`, `mode` (`gemini` \| `deterministic`), `validationWarnings[]`, `status` |
| `toolExecutionLogs` | `id` | `timestamp`, `toolName`, `caller`, `authorized`, `validationPassed`, `inputArgs`, `outputSummary`, `durationMs`, `status` |

### CreditVision Financial Risk Tables (`CreditVisionDataset`)
- Normalized 5-table relational structure: `customers`, `credit_accounts`, `transactions`, `risk_assessments`, and `validation_audit_logs`.

---

## 4. Strict AI Processing Pipeline

1. **Structured Schema Request**: Backend endpoints (`/api/ai/analyze-meeting`) call Gemini (`gemini-4-hydrogen`) with `responseMimeType: 'application/json'` and a strict `responseSchema` covering:
   - `summary`, `keyDiscussionPoints`, `decisions` (`summary`, `owner`), `actionItems` (`title`, `description`, `owner`, `priority`, `deadline`), `dependencies`, `openIssues`, `openQuestions`, `followUpRequirements`, `blockers`, and `nextSteps`.
2. **Strict Post-Generation Validation (`parseAndValidateStrictAIOutput`)**:
   - Rejects `null`, `undefined`, or empty string model responses (`Empty model response rejected`).
   - Rejects malformed JSON strings (`Invalid JSON rejected`).
   - Rejects payloads missing a required `summary` string or passing non-array `decisions`/`actionItems` (`Strict AI schema validation failed`).
   - Validates `owner` against registered workspace participants; normalizes missing/placeholder owners to `'Unassigned'` and records a validation warning when an unrecognized owner is emitted.
   - Validates `deadline` against strict `YYYY-MM-DD` calendar rules; normalizes ambiguous strings (`TBD`, `ASAP`, `next-friday`) to `'Unspecified'` with a recorded warning.
3. **Timeout, Retry & Deterministic Fallback (`withRetryAndTimeout`)**:
   - Wraps Gemini API calls with a configurable timeout (`12,000ms`) and exponential backoff retry (`maxRetries = 2`) on transient network/5xx/rate-limit errors.
   - Falls back cleanly to the deterministic NLP parser (`extractMeetingDeterministic`) if `GEMINI_API_KEY` is absent or upstream retries are exhausted, logging the fallback mode in `processingHistory`.

---

## 5. Controlled Tool-Calling Workflow

The LLM cannot mutate database state directly. Instead, tool requests are routed through `executeControlledToolCall` in `src/core/toolCalling.ts`:

| Tool Name | Required Permission | Input Schema Validation | Action Performed |
| :--- | :--- | :--- | :--- |
| `create_task` | `write` (Registered Operator) | `title` (min 3 chars), `owner`, `priority` (`High`\|`Medium`\|`Low`), `deadline`, `sourceMeetingId` | Creates a validated task or deduplicates against existing `canonicalKey`. |
| `update_task` | `write` (Registered Operator) | `taskId` + at least one of `status`, `owner`, `priority`, `deadline`, `note` | Updates task status/fields and appends an immutable `statusHistory` audit entry. |
| `retrieve_tasks` | `read` | Optional filters: `status`, `owner`, `meetingId`, `priority` | Returns matching tasks with deterministic count. |
| `complete_task` | `write` (Registered Operator) | `taskId`, optional `completionNote` | Marks task `completed`, sets `completedAt`, and logs audit trail. |
| `retrieve_previous_meeting_context` | `read` | `targetMeetingId` | Computes `PersistentMeetingContext` (unresolved tasks from earlier meetings, already-carried tasks, prior decisions, active blockers). |
| `carry_forward_open_items` | `write` (Registered Operator) | `targetMeetingId`, optional `taskIds[]`, `reason` | Carries unresolved tasks from prior meetings into `targetMeetingId`, preserving `sourceMeetingId` and appending `carryForwardHistory`. |

Every invocation records a `ToolExecutionLogEntry` in `state.toolExecutionLogs` capturing `caller`, `authorized`, `validationPassed`, `status`, and `durationMs`.

---

## 6. Persistent Context Carry-Forward & Deduplication Workflow

1. **Cross-Meeting Canonical Task Identity (`computeTaskCanonicalKey`)**:
   - Normalizes task titles (lowercased, punctuation stripped, action-verb prefixes normalized) into a deterministic `canonicalKey`.
2. **Carry-Forward Lifecycle (5-to-2 Scenario)**:
   - Meeting A (`mtg-q4-ops-1`) creates 5 action items.
   - 3 items are completed; 2 items remain open (`task-2`, `task-3`).
   - When preparing or analyzing Meeting B (`mtg-q4-ops-2`), `retrievePersistentMeetingContext` identifies the 2 unresolved tasks from Meeting A.
   - Calling `carry_forward_open_items` (or approving an AI analysis in Meeting B that references the same canonical task) links the existing task to `currentMeetingId = 'mtg-q4-ops-2'`, preserves `sourceMeetingId = 'mtg-q4-ops-1'`, appends `'mtg-q4-ops-1'` to `carriedFromMeetingIds`, and prevents duplicate task creation.

---

## 7. AI Evaluation Methodology & Measured Benchmark Results

The automated evaluation suite (`src/core/aiEvaluationSuite.ts`, accessible via `GET /api/ai/evaluation` and the **Processing History & Data Quality** UI view) evaluates 8 labelled benchmark scenarios:

| Metric | Measured Result | Methodology |
| :--- | :--- | :--- |
| **Scenario Pass Rate** | **100% (8 / 8)** | All 8 labelled extraction, validation, tool-calling, RBAC, and carry-forward scenarios pass assertions. |
| **Summary Relevance** | **100%** | Keyword coverage against ground-truth meeting topics. |
| **Decision Extraction Accuracy** | **100%** | Ground-truth decision recall across multi-speaker transcripts. |
| **Action-Item Precision / Recall / F1** | **100% / 100% / 100%** | True positives vs. false positives and false negatives on labelled transcripts. |
| **Owner Assignment Accuracy** | **100%** | Exact match on registered owners + normalization of missing owners to `Unassigned`. |
| **Deadline Extraction Accuracy** | **100%** | Exact match on `YYYY-MM-DD` deadlines + normalization of `TBD`/ambiguous dates to `Unspecified`. |
| **Invalid Output Catch Rate** | **100% (4 / 4)** | Rejects empty strings, broken JSON syntax, missing `summary`, and non-array `actionItems`. |
| **Tool-Call Execution & RBAC Accuracy** | **100%** | Executes authorized tool calls and blocks unauthorized `Guest_Viewer` write attempts (`permission_denied`). |
| **Carry-Forward & Deduplication Accuracy** | **100%** | Verified on the 5-created -> 3-completed -> 2-carried-forward benchmark and cross-meeting duplicate suppression. |

---

## 8. Environment Variables & Local Setup

Create a `.env` file (see `.env.example`):
```bash
GEMINI_API_KEY=your_gemini_api_key_here
PORT=3000
```
*Note: If `GEMINI_API_KEY` is not set, the backend automatically operates in deterministic fallback mode so all workflows, tool calls, and evaluation suites remain 100% functional.*

```bash
# 1. Install dependencies
npm install

# 2. Start the full-stack Express + Vite server on port 3000
npm run dev

# 3. Run the 14 automated unit & integration test suites
npm test

# 4. Run TypeScript typecheck & production build
npm run lint
npm run build
```

---

## 9. Backend REST API Reference

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/state` | Returns full workspace state (`AppDatabaseState`). |
| `POST` | `/api/state/reset` | Resets workspace to the verified initial seed state. |
| `POST` | `/api/meetings` | Creates a meeting with duplicate title+date protection. |
| `GET` | `/api/meetings/:id/context` | Retrieves persistent context (`PersistentMeetingContext`) from earlier meetings. |
| `POST` | `/api/ai/analyze-meeting` | Extracts structured meeting intelligence via Gemini (with timeout/retry) + strict schema validation + persistent context injection. |
| `POST` | `/api/meetings/:id/approve-ai` | Persists validated AI analysis with cross-meeting canonical task deduplication. |
| `GET` | `/api/ai/tools` | Lists the 6 controlled LLM tools, schemas, and recent `toolExecutionLogs`. |
| `POST` | `/api/ai/tools/execute` | Validates operator RBAC permissions and input schema, then executes a controlled tool call. |
| `GET` | `/api/ai/evaluation` | Runs and returns the 8-scenario AI Evaluation Suite report (`AIEvaluationSuiteReport`). |
| `GET` | `/api/system/reliability` | Returns rate-limiter config, retry/timeout policy, and tool execution audit counts. |
| `GET` | `/api/creditvision/overview` | Returns the 5-table CreditVision relational dataset and 10 calculated financial risk KPIs. |

---

## 10. Known Limitations

1. **Canonical Key Granularity**: Cross-meeting task deduplication relies on normalized lexical token keys (`canonicalKey`). Paraphrased tasks with completely different wording require explicit operator confirmation during carry-forward.
2. **In-Memory Rate Limiter Window**: The sliding-window rate limiter (`30 req / 60s` per client IP) is stored in process memory; horizontal multi-instance deployments should back this with Redis.
3. **Header-Based Operator Context in Preview**: In local/preview mode without an external IdP token, operator identity is resolved from `X-Operator-Name` against registered workspace participants.

---

## 11. Technical Interview Guide: Explaining the Architecture Clearly

- **What the LLM does**: The LLM (`gemini-4-hydrogen`) is used strictly as an **untrusted reasoning and extraction engine**. It reads unstructured meeting transcripts and proposes structured JSON (`AIAnalysisResult`) or proposes a named tool call (`create_task`, `complete_task`, `carry_forward_open_items`) with candidate arguments.
- **What Backend Validation & Tool Execution do**: The Express/TypeScript backend (`parseAndValidateStrictAIOutput` and `executeControlledToolCall`) acts as the **deterministic policy gatekeeper**. It enforces JSON syntax and required field types, checks `owner` names against registered workspace participants, normalizes ambiguous dates to `Unspecified`, verifies caller RBAC permissions before any state mutation, and deduplicates tasks across meetings via `canonicalKey`.
- **What Persistent Storage does**: The database (`data/syncmind-db.json` / Firestore schema) stores **only validated, relationally consistent records** along with immutable lineage (`sourceMeetingId`, `currentMeetingId`, `carriedFromMeetingIds[]`, `statusHistory[]`, `carryForwardHistory[]`, and `toolExecutionLogs[]`). Context transfer between meetings is computed directly from persisted task lineage (`retrievePersistentMeetingContext`), never by stuffing unbounded chat history into the prompt.

