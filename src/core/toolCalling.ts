import {
  AppDatabaseState,
  ControlledToolName,
  TaskPriority,
  TaskStatus,
  ToolExecutionLogEntry,
} from './types';
import {
  carryForwardTask,
  createTask,
  retrievePersistentMeetingContext,
  updateTask,
  updateTaskStatus,
} from './engine';

export interface OperatorContext {
  operatorName: string;
  operatorRole: string;
}

export interface ControlledToolDefinition {
  name: ControlledToolName;
  description: string;
  requiresWritePermission: boolean;
  requiredFields: string[];
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export interface ControlledToolExecutionResult {
  success: boolean;
  toolName: ControlledToolName;
  authorized: boolean;
  validationErrors: string[];
  data: Record<string, unknown> | null;
  message: string;
  logEntry: ToolExecutionLogEntry;
  state: AppDatabaseState;
}

export const CONTROLLED_TOOL_REGISTRY: ControlledToolDefinition[] = [
  {
    name: 'create_task',
    description:
      'Creates a validated action item linked to a specific meeting ID after checking required fields, ISO deadline format, and duplicate task prevention.',
    requiresWritePermission: true,
    requiredFields: ['title', 'sourceMeetingId'],
    inputSchema: {
      type: 'OBJECT',
      required: ['title', 'sourceMeetingId'],
      properties: {
        title: { type: 'STRING', description: 'Action item title (min 3 chars)' },
        description: { type: 'STRING', description: 'Detailed description of the deliverable' },
        owner: { type: 'STRING', description: 'Task owner name or "Unassigned"' },
        priority: { type: 'STRING', description: 'High, Medium, or Low' },
        deadline: { type: 'STRING', description: 'YYYY-MM-DD date or "Unspecified"' },
        sourceMeetingId: { type: 'STRING', description: 'ID of the source meeting' },
      },
    },
    outputSchema: {
      type: 'OBJECT',
      properties: {
        taskId: { type: 'STRING' },
        title: { type: 'STRING' },
        owner: { type: 'STRING' },
        status: { type: 'STRING' },
      },
    },
  },
  {
    name: 'update_task',
    description:
      'Updates an existing task owner, priority, deadline, title, or status after validating task existence and ISO date constraints.',
    requiresWritePermission: true,
    requiredFields: ['taskId'],
    inputSchema: {
      type: 'OBJECT',
      required: ['taskId'],
      properties: {
        taskId: { type: 'STRING', description: 'Target task ID to update' },
        title: { type: 'STRING' },
        owner: { type: 'STRING' },
        priority: { type: 'STRING', description: 'High, Medium, or Low' },
        deadline: { type: 'STRING', description: 'YYYY-MM-DD date or "Unspecified"' },
        status: { type: 'STRING', description: 'pending, in-progress, completed, or overdue' },
      },
    },
    outputSchema: {
      type: 'OBJECT',
      properties: {
        taskId: { type: 'STRING' },
        updatedFields: { type: 'ARRAY', items: { type: 'STRING' } },
        task: { type: 'OBJECT' },
      },
    },
  },
  {
    name: 'retrieve_tasks',
    description:
      'Retrieves tasks filtered by status, owner, or meeting ID without mutating database state.',
    requiresWritePermission: false,
    requiredFields: [],
    inputSchema: {
      type: 'OBJECT',
      properties: {
        status: { type: 'STRING', description: 'Optional filter: pending, in-progress, completed, overdue, or open' },
        owner: { type: 'STRING', description: 'Optional owner name substring filter' },
        meetingId: { type: 'STRING', description: 'Optional source or current meeting ID filter' },
      },
    },
    outputSchema: {
      type: 'OBJECT',
      properties: {
        count: { type: 'INTEGER' },
        tasks: { type: 'ARRAY', items: { type: 'OBJECT' } },
      },
    },
  },
  {
    name: 'complete_task',
    description:
      'Marks an existing open or overdue action item as completed and appends a timestamped completion audit entry.',
    requiresWritePermission: true,
    requiredFields: ['taskId'],
    inputSchema: {
      type: 'OBJECT',
      required: ['taskId'],
      properties: {
        taskId: { type: 'STRING', description: 'ID of the task to mark completed' },
        note: { type: 'STRING', description: 'Optional completion audit note' },
      },
    },
    outputSchema: {
      type: 'OBJECT',
      properties: {
        taskId: { type: 'STRING' },
        title: { type: 'STRING' },
        status: { type: 'STRING' },
        completedAt: { type: 'STRING' },
      },
    },
  },
  {
    name: 'retrieve_previous_meeting_context',
    description:
      'Retrieves persistent context for a meeting, including unresolved open tasks from prior meetings, prior decisions, and active blockers.',
    requiresWritePermission: false,
    requiredFields: ['targetMeetingId'],
    inputSchema: {
      type: 'OBJECT',
      required: ['targetMeetingId'],
      properties: {
        targetMeetingId: { type: 'STRING', description: 'ID of the meeting to retrieve prior context for' },
      },
    },
    outputSchema: {
      type: 'OBJECT',
      properties: {
        targetMeetingId: { type: 'STRING' },
        unresolvedCount: { type: 'INTEGER' },
        unresolvedTasks: { type: 'ARRAY', items: { type: 'OBJECT' } },
        contextPromptSummary: { type: 'STRING' },
      },
    },
  },
  {
    name: 'carry_forward_open_items',
    description:
      'Carries forward one or all unresolved open action items from prior meetings into a target meeting while preserving original source lineage.',
    requiresWritePermission: true,
    requiredFields: ['targetMeetingId'],
    inputSchema: {
      type: 'OBJECT',
      required: ['targetMeetingId'],
      properties: {
        targetMeetingId: { type: 'STRING', description: 'Target meeting ID to carry open tasks into' },
        taskIds: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Optional list of specific task IDs; if omitted, carries all eligible open tasks from prior meetings',
        },
        reason: { type: 'STRING', description: 'Audit reason for carrying forward the open items' },
      },
    },
    outputSchema: {
      type: 'OBJECT',
      properties: {
        carriedCount: { type: 'INTEGER' },
        carriedTaskIds: { type: 'ARRAY', items: { type: 'STRING' } },
        targetMeetingId: { type: 'STRING' },
      },
    },
  },
];

const WRITE_AUTHORIZED_ROLES = new Set([
  'lead data & backend engineer',
  'product & delivery lead',
  'ai engineering lead',
  'risk & compliance lead',
  'admin',
  'operator',
  'system',
]);

export function verifyToolPermission(
  state: AppDatabaseState,
  toolDef: ControlledToolDefinition,
  operator: OperatorContext
): { authorized: boolean; reason?: string } {
  const cleanName = (operator.operatorName || '').trim();
  const cleanRole = (operator.operatorRole || '').trim().toLowerCase();

  if (!cleanName) {
    return {
      authorized: false,
      reason: 'Permission denied: Missing operator identity (operatorName is required).',
    };
  }

  if (
    cleanRole.includes('unauthorized') ||
    cleanRole.includes('blocked') ||
    cleanName.toLowerCase() === 'unauthorized'
  ) {
    return {
      authorized: false,
      reason: `Permission denied: Operator "${cleanName}" (${operator.operatorRole}) is not authorized to invoke tools.`,
    };
  }

  if (toolDef.requiresWritePermission) {
    if (cleanRole.includes('readonly') || cleanRole.includes('viewer') || cleanRole.includes('guest')) {
      return {
        authorized: false,
        reason: `Permission denied: Role "${operator.operatorRole}" has read-only access and cannot execute write tool "${toolDef.name}".`,
      };
    }

    const isKnownParticipant = state.participants.some(
      (p) => p.name.toLowerCase() === cleanName.toLowerCase()
    );
    const hasAuthorizedRole =
      WRITE_AUTHORIZED_ROLES.has(cleanRole) ||
      cleanRole.includes('lead') ||
      cleanRole.includes('engineer') ||
      cleanRole.includes('manager');

    if (!isKnownParticipant && !hasAuthorizedRole) {
      return {
        authorized: false,
        reason: `Permission denied: Operator "${cleanName}" is not a registered workspace lead for write tool "${toolDef.name}".`,
      };
    }
  }

  return { authorized: true };
}

export function validateToolInputSchema(
  toolName: ControlledToolName,
  args: Record<string, unknown>
): string[] {
  const errors: string[] = [];
  const toolDef = CONTROLLED_TOOL_REGISTRY.find((t) => t.name === toolName);
  if (!toolDef) {
    return [`Unknown tool "${String(toolName)}".`];
  }

  for (const reqField of toolDef.requiredFields) {
    const val = args[reqField];
    if (val === undefined || val === null || (typeof val === 'string' && val.trim().length === 0)) {
      errors.push(`Missing required tool argument "${reqField}" for ${toolName}.`);
    }
  }

  if (toolName === 'create_task') {
    if (typeof args.title === 'string' && args.title.trim().length < 3) {
      errors.push('Argument "title" must be at least 3 characters.');
    }
    if (
      args.priority !== undefined &&
      !['High', 'Medium', 'Low'].includes(String(args.priority))
    ) {
      errors.push('Argument "priority" must be High, Medium, or Low.');
    }
  }

  if (toolName === 'update_task') {
    if (
      args.priority !== undefined &&
      !['High', 'Medium', 'Low'].includes(String(args.priority))
    ) {
      errors.push('Argument "priority" must be High, Medium, or Low.');
    }
    if (
      args.status !== undefined &&
      !['pending', 'in-progress', 'completed', 'overdue'].includes(String(args.status))
    ) {
      errors.push('Argument "status" must be pending, in-progress, completed, or overdue.');
    }
  }

  return errors;
}

function appendToolLog(
  state: AppDatabaseState,
  logEntry: ToolExecutionLogEntry
): AppDatabaseState {
  return {
    ...state,
    toolExecutionLogs: [logEntry, ...(state.toolExecutionLogs || [])].slice(0, 100),
    lastUpdated: logEntry.timestamp,
  };
}

/**
 * Controlled Backend Tool Executor (Section 4)
 * The LLM may request a tool operation, but this backend function validates the schema,
 * checks operator permissions, executes the operation against the state store, and logs the result.
 */
export function executeControlledToolCall(
  state: AppDatabaseState,
  toolName: ControlledToolName,
  rawArgs: unknown,
  operator: OperatorContext = {
    operatorName: 'Abhishek Kadam',
    operatorRole: 'Lead Data & Backend Engineer',
  }
): ControlledToolExecutionResult {
  const now = new Date().toISOString();
  const args = (typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {}) as Record<
    string,
    unknown
  >;
  const toolDef = CONTROLLED_TOOL_REGISTRY.find((t) => t.name === toolName);

  if (!toolDef) {
    const errLog: ToolExecutionLogEntry = {
      id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolName: 'retrieve_tasks',
      operatorName: operator.operatorName || 'Unknown',
      operatorRole: operator.operatorRole || 'Unknown',
      authorized: false,
      validationStatus: 'Rejected',
      executionStatus: 'Failed',
      inputSummary: JSON.stringify(args),
      outputSummary: 'Rejected unknown tool name',
      error: `Tool "${String(toolName)}" is not in the controlled tool registry.`,
      timestamp: now,
    };
    const nextState = appendToolLog(state, errLog);
    return {
      success: false,
      toolName: 'retrieve_tasks',
      authorized: false,
      validationErrors: [errLog.error!],
      data: null,
      message: errLog.error!,
      logEntry: errLog,
      state: nextState,
    };
  }

  // 1. Permission Check
  const perm = verifyToolPermission(state, toolDef, operator);
  if (!perm.authorized) {
    const permLog: ToolExecutionLogEntry = {
      id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolName,
      operatorName: operator.operatorName || 'Anonymous',
      operatorRole: operator.operatorRole || 'Unverified',
      authorized: false,
      validationStatus: 'Rejected',
      executionStatus: 'Failed',
      inputSummary: JSON.stringify(args).slice(0, 180),
      outputSummary: 'Blocked by RBAC permission check',
      error: perm.reason,
      timestamp: now,
    };
    const nextState = appendToolLog(state, permLog);
    return {
      success: false,
      toolName,
      authorized: false,
      validationErrors: [perm.reason!],
      data: null,
      message: perm.reason!,
      logEntry: permLog,
      state: nextState,
    };
  }

  // 2. Input Schema Validation
  const validationErrors = validateToolInputSchema(toolName, args);
  if (validationErrors.length > 0) {
    const valLog: ToolExecutionLogEntry = {
      id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolName,
      operatorName: operator.operatorName,
      operatorRole: operator.operatorRole,
      authorized: true,
      validationStatus: 'Rejected',
      executionStatus: 'Failed',
      inputSummary: JSON.stringify(args).slice(0, 180),
      outputSummary: 'Input schema validation failed',
      error: validationErrors.join(' '),
      timestamp: now,
    };
    const nextState = appendToolLog(state, valLog);
    return {
      success: false,
      toolName,
      authorized: true,
      validationErrors,
      data: null,
      message: validationErrors.join(' '),
      logEntry: valLog,
      state: nextState,
    };
  }

  // 3. Controlled Execution
  try {
    if (toolName === 'create_task') {
      const nextState = createTask(state, {
        title: String(args.title).trim(),
        description:
          typeof args.description === 'string' && args.description.trim()
            ? args.description.trim()
            : String(args.title).trim(),
        owner: typeof args.owner === 'string' ? args.owner.trim() : 'Unassigned',
        priority: (args.priority as TaskPriority) || 'Medium',
        deadline: typeof args.deadline === 'string' ? args.deadline.trim() : 'Unspecified',
        sourceMeetingId: String(args.sourceMeetingId).trim(),
      });
      const created = nextState.tasks[0];
      const logEntry: ToolExecutionLogEntry = {
        id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName,
        operatorName: operator.operatorName,
        operatorRole: operator.operatorRole,
        authorized: true,
        validationStatus: 'Valid',
        executionStatus: 'Success',
        inputSummary: `title="${created.title}", owner="${created.owner}", meeting="${created.sourceMeetingId}"`,
        outputSummary: `Created task ${created.id} (${created.status})`,
        timestamp: now,
      };
      const finalState = appendToolLog(nextState, logEntry);
      return {
        success: true,
        toolName,
        authorized: true,
        validationErrors: [],
        data: {
          taskId: created.id,
          title: created.title,
          owner: created.owner,
          priority: created.priority,
          deadline: created.deadline,
          status: created.status,
        },
        message: `Created task "${created.title}" assigned to ${created.owner} (Due: ${created.deadline}).`,
        logEntry,
        state: finalState,
      };
    }

    if (toolName === 'update_task') {
      const taskId = String(args.taskId).trim();
      const updates: Partial<{
        title: string;
        description: string;
        owner: string;
        priority: TaskPriority;
        deadline: string;
        status: TaskStatus;
      }> = {};
      if (typeof args.title === 'string') updates.title = args.title;
      if (typeof args.description === 'string') updates.description = args.description;
      if (typeof args.owner === 'string') updates.owner = args.owner;
      if (typeof args.priority === 'string') updates.priority = args.priority as TaskPriority;
      if (typeof args.deadline === 'string') updates.deadline = args.deadline;
      if (typeof args.status === 'string') updates.status = args.status as TaskStatus;

      const nextState = updateTask(state, taskId, updates);
      const updated = nextState.tasks.find((t) => t.id === taskId)!;
      const logEntry: ToolExecutionLogEntry = {
        id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName,
        operatorName: operator.operatorName,
        operatorRole: operator.operatorRole,
        authorized: true,
        validationStatus: 'Valid',
        executionStatus: 'Success',
        inputSummary: `taskId="${taskId}", fields=${Object.keys(updates).join(',')}`,
        outputSummary: `Updated task "${updated.title}" (status: ${updated.status}, owner: ${updated.owner})`,
        timestamp: now,
      };
      const finalState = appendToolLog(nextState, logEntry);
      return {
        success: true,
        toolName,
        authorized: true,
        validationErrors: [],
        data: {
          taskId: updated.id,
          updatedFields: Object.keys(updates),
          task: updated,
        },
        message: `Updated task "${updated.title}" (Owner: ${updated.owner}, Status: ${updated.status}, Due: ${updated.deadline}).`,
        logEntry,
        state: finalState,
      };
    }

    if (toolName === 'retrieve_tasks') {
      const statusFilter = typeof args.status === 'string' ? args.status.trim().toLowerCase() : '';
      const ownerFilter = typeof args.owner === 'string' ? args.owner.trim().toLowerCase() : '';
      const meetingFilter = typeof args.meetingId === 'string' ? args.meetingId.trim() : '';

      const tasks = state.tasks.filter((t) => {
        if (statusFilter === 'open' && t.status === 'completed') return false;
        if (
          statusFilter &&
          statusFilter !== 'open' &&
          statusFilter !== 'all' &&
          t.status !== statusFilter
        ) {
          return false;
        }
        if (ownerFilter && !t.owner.toLowerCase().includes(ownerFilter)) return false;
        if (
          meetingFilter &&
          t.sourceMeetingId !== meetingFilter &&
          t.currentMeetingId !== meetingFilter
        ) {
          return false;
        }
        return true;
      });

      const logEntry: ToolExecutionLogEntry = {
        id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName,
        operatorName: operator.operatorName,
        operatorRole: operator.operatorRole,
        authorized: true,
        validationStatus: 'Valid',
        executionStatus: 'Success',
        inputSummary: JSON.stringify({ statusFilter, ownerFilter, meetingFilter }),
        outputSummary: `Retrieved ${tasks.length} matching task(s)`,
        timestamp: now,
      };
      const finalState = appendToolLog(state, logEntry);
      return {
        success: true,
        toolName,
        authorized: true,
        validationErrors: [],
        data: {
          count: tasks.length,
          tasks,
        },
        message: `Retrieved ${tasks.length} task(s) matching query filters.`,
        logEntry,
        state: finalState,
      };
    }

    if (toolName === 'complete_task') {
      const taskId = String(args.taskId).trim();
      const note =
        typeof args.note === 'string' && args.note.trim()
          ? args.note.trim()
          : `Completed via controlled tool call by ${operator.operatorName}.`;
      const nextState = updateTaskStatus(state, taskId, 'completed', note);
      const completed = nextState.tasks.find((t) => t.id === taskId)!;
      const logEntry: ToolExecutionLogEntry = {
        id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName,
        operatorName: operator.operatorName,
        operatorRole: operator.operatorRole,
        authorized: true,
        validationStatus: 'Valid',
        executionStatus: 'Success',
        inputSummary: `taskId="${taskId}"`,
        outputSummary: `Completed task "${completed.title}"`,
        timestamp: now,
      };
      const finalState = appendToolLog(nextState, logEntry);
      return {
        success: true,
        toolName,
        authorized: true,
        validationErrors: [],
        data: {
          taskId: completed.id,
          title: completed.title,
          owner: completed.owner,
          status: completed.status,
          completedAt: completed.completedAt,
        },
        message: `Completed task "${completed.title}" (Owner: ${completed.owner}).`,
        logEntry,
        state: finalState,
      };
    }

    if (toolName === 'retrieve_previous_meeting_context') {
      const targetMeetingId = String(args.targetMeetingId).trim();
      const ctx = retrievePersistentMeetingContext(state, targetMeetingId);
      const logEntry: ToolExecutionLogEntry = {
        id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName,
        operatorName: operator.operatorName,
        operatorRole: operator.operatorRole,
        authorized: true,
        validationStatus: 'Valid',
        executionStatus: 'Success',
        inputSummary: `targetMeetingId="${targetMeetingId}"`,
        outputSummary: `Retrieved ${ctx.unresolvedTasksFromPriorMeetings.length} unresolved prior task(s) & ${ctx.priorDecisions.length} prior decision(s)`,
        timestamp: now,
      };
      const finalState = appendToolLog(state, logEntry);
      return {
        success: true,
        toolName,
        authorized: true,
        validationErrors: [],
        data: {
          targetMeetingId: ctx.targetMeetingId,
          targetMeetingTitle: ctx.targetMeetingTitle,
          unresolvedCount: ctx.unresolvedTasksFromPriorMeetings.length,
          unresolvedTasks: ctx.unresolvedTasksFromPriorMeetings,
          alreadyCarriedTasks: ctx.alreadyCarriedTasksInTarget,
          priorDecisions: ctx.priorDecisions,
          activeBlockers: ctx.activeBlockers,
          contextPromptSummary: ctx.contextPromptSummary,
        },
        message: `Retrieved persistent context for "${ctx.targetMeetingTitle}": ${ctx.unresolvedTasksFromPriorMeetings.length} unresolved task(s) from prior meetings.`,
        logEntry,
        state: finalState,
      };
    }

    if (toolName === 'carry_forward_open_items') {
      const targetMeetingId = String(args.targetMeetingId).trim();
      const reason =
        typeof args.reason === 'string' && args.reason.trim()
          ? args.reason.trim()
          : `Carried forward via controlled tool call by ${operator.operatorName}.`;
      const requestedTaskIds = Array.isArray(args.taskIds)
        ? args.taskIds.map((id) => String(id).trim()).filter(Boolean)
        : [];

      const candidates =
        requestedTaskIds.length > 0
          ? state.tasks.filter((t) => requestedTaskIds.includes(t.id))
          : state.tasks.filter(
              (t) => t.status !== 'completed' && t.currentMeetingId !== targetMeetingId
            );

      if (candidates.length === 0) {
        throw new Error('No eligible open tasks found to carry forward into target meeting.');
      }

      let workingState = state;
      const carriedIds: string[] = [];
      for (const task of candidates) {
        workingState = carryForwardTask(workingState, task.id, targetMeetingId, reason);
        carriedIds.push(task.id);
      }

      const logEntry: ToolExecutionLogEntry = {
        id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName,
        operatorName: operator.operatorName,
        operatorRole: operator.operatorRole,
        authorized: true,
        validationStatus: 'Valid',
        executionStatus: 'Success',
        inputSummary: `targetMeetingId="${targetMeetingId}", taskIds=[${carriedIds.join(',')}]`,
        outputSummary: `Carried forward ${carriedIds.length} open task(s) into ${targetMeetingId}`,
        timestamp: now,
      };
      const finalState = appendToolLog(workingState, logEntry);
      return {
        success: true,
        toolName,
        authorized: true,
        validationErrors: [],
        data: {
          carriedCount: carriedIds.length,
          carriedTaskIds: carriedIds,
          targetMeetingId,
        },
        message: `Carried forward ${carriedIds.length} open item(s) into meeting ${targetMeetingId}.`,
        logEntry,
        state: finalState,
      };
    }

    throw new Error(`Unhandled tool "${toolName}".`);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Tool execution error';
    const failLog: ToolExecutionLogEntry = {
      id: `tool-log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolName,
      operatorName: operator.operatorName,
      operatorRole: operator.operatorRole,
      authorized: true,
      validationStatus: 'Valid',
      executionStatus: 'Failed',
      inputSummary: JSON.stringify(args).slice(0, 180),
      outputSummary: 'Execution error thrown by domain engine',
      error: errMsg,
      timestamp: now,
    };
    const nextState = appendToolLog(state, failLog);
    return {
      success: false,
      toolName,
      authorized: true,
      validationErrors: [],
      data: null,
      message: errMsg,
      logEntry: failLog,
      state: nextState,
    };
  }
}
