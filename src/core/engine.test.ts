import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acknowledgeHandover,
  approveAIAnalysisToMeeting,
  calculateDashboardMetrics,
  calculateWeeklyReport,
  carryForwardTask,
  computeTaskCanonicalKey,
  createMeeting,
  createTask,
  evaluateWorkspaceDataQuality,
  executeCopilotTurn,
  extractMeetingDeterministic,
  ingestMeetingData,
  parseAndValidateStrictAIOutput,
  resetToDemoState,
  retrievePersistentMeetingContext,
  updateMeeting,
  updateTaskStatus,
  validateAIAnalysisOutput,
} from './engine';
import { createInitialSeedState } from './seedData';
import {
  calculateCreditVisionKPIs,
  createInitialCreditVisionDataset,
  validateAndIngestTransactionBatch,
} from './creditVisionEngine';
import {
  CONTROLLED_TOOL_REGISTRY,
  executeControlledToolCall,
  validateToolInputSchema,
  verifyToolPermission,
} from './toolCalling';
import { runAIEvaluationSuite } from './aiEvaluationSuite';

test('1. Initial Workspace Seed State matches CreditVision & Enterprise AI Review specification with zero company-specific references', () => {
  const state = createInitialSeedState();
  assert.equal(
    state.scenarioName,
    'Scenario: CreditVision & Enterprise AI — Q4 Financial Risk & Delivery Review'
  );
  assert.equal(state.participants.length, 4);
  assert.equal(state.participants[0].name, 'Abhishek Kadam');
  assert.equal(state.participants[1].name, 'Ananya Sharma');
  assert.equal(state.participants[2].name, 'Rohan Deshmukh');
  assert.equal(state.participants[3].name, 'Priya Nair');
  assert.equal(state.meetings.length, 2);
  assert.equal(state.tasks.length, 5);
  assert.equal(state.processingHistory?.length, 2);

  const serializedSeed = JSON.stringify(state).toLowerCase();
  const forbiddenToken = ['p', 'w', 'c'].join('');
  assert.equal(serializedSeed.includes(forbiddenToken), false);

  const metrics = calculateDashboardMetrics(state);
  assert.equal(metrics.completedTasks, 1);
  assert.equal(metrics.pendingTasks, 2);
  assert.equal(metrics.overdueTasks, 2);
  assert.equal(metrics.totalDecisions, 2);
  assert.equal(metrics.activeBlockers, 1);
  assert.equal(metrics.totalHandovers, 1);
});

test('2. Meeting creation, editing, and duplicate meeting submission detection', () => {
  let state = createInitialSeedState();
  state = createMeeting(state, {
    title: 'Enterprise BFSI Security & DPDP Audit Sync',
    date: '2026-11-04',
    participants: ['Ananya Sharma', 'Rohan Deshmukh'],
    agenda: 'Review RBI cloud firewall rules and ISO 42001 sign-off status',
    notes: 'Initial security alignment across Gurugram and Bengaluru',
  });
  assert.equal(state.meetings.length, 3);
  const createdId = state.meetings[0].id;
  assert.equal(state.meetings[0].ingestionMetadata?.inputType, 'manual');

  // Duplicate meeting submission (same title + date) must be rejected
  assert.throws(() => {
    createMeeting(state, {
      title: 'Enterprise BFSI Security & DPDP Audit Sync',
      date: '2026-11-04',
      participants: ['Ananya Sharma'],
      agenda: 'Duplicate submission test',
    });
  }, /Duplicate meeting submission rejected/);

  state = updateMeeting(state, createdId, {
    title: 'Enterprise BFSI Security & DPDP Leadership Sync',
    notes: 'Updated notes with auditor timeline',
  });
  assert.equal(state.meetings[0].title, 'Enterprise BFSI Security & DPDP Leadership Sync');
  assert.equal(state.meetings[0].notes, 'Updated notes with auditor timeline');
});

test('3. Multi-Format Meeting Data Ingestion (TXT, CSV, JSON) & Processing History logs', () => {
  let state = createInitialSeedState();

  // 3a. TXT Ingestion with auto-extraction
  state = ingestMeetingData(state, {
    format: 'txt',
    rawContent: `Title: Enterprise BFSI Firewall Sync
Date: 2026-11-05
Participants: Ananya Sharma, Rohan Deshmukh
Agenda: 1. Review RBI firewall egress rules
[00:00:10] Ananya Sharma: Decision made: We will enforce static egress IP whitelisting by Nov 8.
[00:01:00] Rohan Deshmukh: I will configure the NAT gateway egress pool by 2026-11-06. Priority is High.`,
    autoExtract: true,
  });
  assert.equal(state.meetings.length, 3);
  assert.equal(state.meetings[0].ingestionMetadata?.inputType, 'txt');
  assert.ok(state.meetings[0].aiSummary);

  // 3b. CSV Ingestion
  state = ingestMeetingData(state, {
    format: 'csv',
    rawContent: `title,date,participants,agenda,decision,actionItem,owner,priority,deadline
"Enterprise Q4 FinOps Token Sync",2026-11-06,"Ananya Sharma|Rohan Deshmukh","1. Review token costs","Enable Redis semantic cache","Deploy semantic cache layer","Rohan Deshmukh",High,2026-11-08`,
    autoExtract: true,
  });
  assert.equal(state.meetings.length, 4);
  assert.equal(state.meetings[0].title, 'Enterprise Q4 FinOps Token Sync');

  // 3c. JSON Ingestion
  state = ingestMeetingData(state, {
    format: 'json',
    rawContent: JSON.stringify({
      title: 'Enterprise Red-Team Guardrails Review',
      date: '2026-11-07',
      participants: ['Priya Nair', 'Rohan Deshmukh'],
      agenda: '1. Evaluate prompt injection guardrails',
      decisions: [{ summary: 'Mandate automated PII NER redaction', owner: 'Priya Nair' }],
      actionItems: [
        {
          title: 'Integrate PII redaction middleware',
          owner: 'Rohan Deshmukh',
          priority: 'High',
          deadline: '2026-11-09',
        },
      ],
    }),
    autoExtract: true,
  });
  assert.equal(state.meetings.length, 5);
  assert.ok((state.processingHistory?.length || 0) >= 5);
});

test('4. AI output validation & extended extraction schema (keyDiscussionPoints, dependencies, openIssues, followUpRequirements)', () => {
  const rawAIOutput = {
    summary: 'Reviewed RAG vector latency and FinOps costs.',
    keyDiscussionPoints: ['Vector failover stayed below 18ms p99'],
    decisions: [{ summary: 'Launch top 15 Indian BFSI accounts on Nov 10', owner: '' }],
    actionItems: [
      {
        title: 'Compile consolidated Q4 executive steering deck token FinOps cost forecast',
        description: 'Prepare cost forecast',
        owner: 'unknown',
        priority: 'High',
        deadline: 'TBD',
      },
      {
        title: 'Deploy hallucination & token latency telemetry webhook',
        description: 'Deploy to #fintech-ai-ops',
        owner: 'Rohan Deshmukh',
        priority: 'High',
        deadline: '2026-11-04',
      },
    ],
    dependencies: ['Waiting on Mumbai Legal redlines'],
    openIssues: ['Pending RBI cloud firewall IP whitelisting'],
    followUpRequirements: ['Verify webhook deployment in next sync'],
    blockers: [{ description: 'RBI firewall IP whitelisting pending', owner: null, severity: 'High' }],
    nextSteps: ['Follow up with Mumbai bank infosec team'],
  };

  const validated = validateAIAnalysisOutput(rawAIOutput);
  assert.equal(validated.decisions[0].owner, 'Unspecified');
  assert.equal(validated.actionItems[0].owner, 'Unassigned');
  assert.equal(validated.actionItems[0].deadline, 'Unspecified');
  assert.equal(validated.actionItems[1].owner, 'Rohan Deshmukh');
  assert.equal(validated.actionItems[1].deadline, '2026-11-04');
  assert.equal(validated.blockers[0].owner, 'Unassigned');
  assert.ok((validated.validationWarnings?.length || 0) >= 2);
  assert.equal(validated.dependencies?.[0], 'Waiting on Mumbai Legal redlines');

  // Test deterministic transcript extraction on Meeting 2
  const state = createInitialSeedState();
  const extracted = extractMeetingDeterministic(state.meetings[1].transcript);
  assert.ok(extracted.decisions.length >= 2);
  assert.ok(extracted.actionItems.length >= 3);
  assert.ok((extracted.keyDiscussionPoints?.length || 0) >= 1);
  assert.ok((extracted.dependencies?.length || 0) >= 1);
  assert.ok((extracted.followUpRequirements?.length || 0) >= 1);
  const unassignedTask = extracted.actionItems.find((a) => a.owner === 'Unassigned');
  assert.ok(unassignedTask, 'Should mark task without owner in transcript as Unassigned');
  assert.equal(unassignedTask?.deadline, 'Unspecified');
});

test('5. Task creation, duplicate prevention, and Kanban status transitions (Pending -> In Progress -> Completed)', () => {
  let state = createInitialSeedState();
  state = createTask(state, {
    title: 'Verify Mumbai vector snapshot AES-256 encryption',
    owner: 'Rohan Deshmukh',
    priority: 'High',
    deadline: '2026-11-06',
    sourceMeetingId: 'mtg-q4-ops-2',
  });
  assert.equal(state.tasks.length, 6);
  const newTask = state.tasks[0];
  assert.equal(newTask.status, 'pending');

  // Duplicate task creation in the same meeting must throw
  assert.throws(() => {
    createTask(state, {
      title: 'Verify Mumbai vector snapshot AES-256 encryption',
      owner: 'Rohan Deshmukh',
      priority: 'High',
      deadline: '2026-11-06',
      sourceMeetingId: 'mtg-q4-ops-2',
    });
  }, /Duplicate action item rejected/);

  // Transition to In Progress (Kanban column move)
  state = updateTaskStatus(state, newTask.id, 'in-progress', 'Moved to In Progress on Kanban board.');
  const inProg = state.tasks.find((t) => t.id === newTask.id)!;
  assert.equal(inProg.status, 'in-progress');
  assert.equal(calculateDashboardMetrics(state).inProgressTasks, 1);

  // Transition to Completed
  state = updateTaskStatus(state, newTask.id, 'completed', 'Verified AES-256 snapshot keys.');
  const updated = state.tasks.find((t) => t.id === newTask.id)!;
  assert.equal(updated.status, 'completed');
  assert.ok(updated.completedAt);
  assert.equal(updated.statusHistory.length, 3);
});

test('6. Carry-forward logic preserves original source meeting and prevents duplicates', () => {
  let state = createInitialSeedState();
  state = carryForwardTask(
    state,
    'task-2',
    'mtg-q4-ops-2',
    'Upstream connector patch delayed completion; carrying into Part 2 sprint.'
  );

  const carriedTask = state.tasks.find((t) => t.id === 'task-2')!;
  assert.equal(carriedTask.sourceMeetingId, 'mtg-q4-ops-1');
  assert.equal(carriedTask.currentMeetingId, 'mtg-q4-ops-2');
  assert.ok(carriedTask.carriedFromMeetingIds.includes('mtg-q4-ops-1'));
  assert.equal(state.carryForwardHistory.length, 1);

  assert.throws(() => {
    carryForwardTask(state, 'task-2', 'mtg-q4-ops-2');
  }, /already been carried/);
});

test('7. Data Quality & Relationship Integrity Evaluator detects warnings and prevents duplicate tasks on repeated AI approval', () => {
  let state = createInitialSeedState();
  const initialDq = evaluateWorkspaceDataQuality(state);
  assert.equal(initialDq.errorCount, 0);
  assert.equal(initialDq.orphanedRelationshipsCount, 0);

  const analysis = extractMeetingDeterministic(state.meetings[1].transcript);
  state = approveAIAnalysisToMeeting(state, 'mtg-q4-ops-2', analysis);
  const taskCountAfterFirstApproval = state.tasks.length;

  // Approving the same analysis a second time must not create duplicate tasks or decisions
  state = approveAIAnalysisToMeeting(state, 'mtg-q4-ops-2', analysis);
  assert.equal(state.tasks.length, taskCountAfterFirstApproval);

  const postApprovalDq = evaluateWorkspaceDataQuality(state);
  assert.equal(postApprovalDq.duplicateActionItemsDetected, 0);
  assert.ok(postApprovalDq.unassignedTasksCount >= 1);
});

test('8. Report calculations, Handover acknowledgment, and AI Copilot actions work accurately', () => {
  let state = createInitialSeedState();
  const analysis = extractMeetingDeterministic(state.meetings[1].transcript);
  state = approveAIAnalysisToMeeting(state, 'mtg-q4-ops-2', analysis);

  const copilotComplete = executeCopilotTurn(
    state,
    "Mark Priya Nair's compliance runbook task complete"
  );
  assert.ok(copilotComplete.executedAction?.includes('Completed Task'));
  state = copilotComplete.state;

  const copilotCarry = executeCopilotTurn(
    state,
    "Carry forward Rohan's overdue LangChain task into Part 2"
  );
  assert.ok(copilotCarry.executedAction?.includes('Carried Forward'));
  state = copilotCarry.state;

  state = acknowledgeHandover(state, 'hnd-1', 'Acknowledged by Priya Nair in Mumbai.');

  const report = calculateWeeklyReport(state);
  assert.equal(report.metrics.completedTasks, 2);
  assert.equal(report.metrics.carriedForwardCount, 1);
  assert.equal(report.metrics.acknowledgedHandovers, 1);
  assert.ok(report.byOwner.length >= 3);
});

test('9. CreditVision — Financial Risk Analytics & Data Processing engine validates batches and computes 10 KPIs', () => {
  const cv = createInitialCreditVisionDataset();
  assert.equal(cv.projectTitle, 'CreditVision — Financial Risk Analytics & Data Processing');
  assert.equal(cv.customers.length, 8);
  assert.equal(cv.creditAccounts.length, 8);
  assert.equal(cv.transactions.length, 10);

  const kpis = calculateCreditVisionKPIs(cv);
  assert.ok(kpis.totalTransactionsProcessed >= 22000);
  assert.ok(kpis.dataValidationPassRatePct > 98);
  assert.equal(kpis.activeAccountsCount, 8);

  const batchResult = validateAndIngestTransactionBatch(cv, [
    {
      transactionId: 'TXN-TEST-9901',
      accountId: 'ACC-902',
      customerName: 'Nisha Verma Logistics',
      merchantCategory: '', // Imputed
      amountInr: 250000,
      timestamp: '02/11/2026', // Normalized
      utilizationAfterPct: 77,
      daysPastDue: 18,
    },
    {
      transactionId: 'TXN-TEST-9902',
      accountId: 'ACC-901',
      customerName: 'Aarav Mehta Enterprises',
      merchantCategory: 'Negative Drawdown',
      amountInr: -10000, // Rejected
      timestamp: '2026-11-02 10:00:00',
    },
  ]);

  assert.equal(batchResult.batchSummary.recordsSubmitted, 2);
  assert.equal(batchResult.batchSummary.recordsCleaned, 1);
  assert.equal(batchResult.batchSummary.recordsRejected, 1);
});

test('10. Persistence serialization and Baseline Reset restore exact initial baseline', () => {
  let state = createInitialSeedState();
  state = updateTaskStatus(state, 'task-4', 'completed');
  const serialized = JSON.stringify(state);
  const restored = JSON.parse(serialized);
  assert.equal(calculateDashboardMetrics(restored).completedTasks, 2);

  const resetState = resetToDemoState();
  const resetMetrics = calculateDashboardMetrics(resetState);
  assert.equal(resetMetrics.completedTasks, 1);
  assert.equal(resetMetrics.pendingTasks, 2);
  assert.equal(resetMetrics.overdueTasks, 2);
  assert.equal(resetMetrics.totalTasks, 5);
});

test('11. Strict Structured AI Output Validator rejects malformed JSON, empty responses, and invalid field types while flagging unknown owners', () => {
  // 11a. Empty string must throw
  assert.throws(() => {
    parseAndValidateStrictAIOutput('   ', ['Abhishek Kadam', 'Rohan Deshmukh']);
  }, /Empty model response/);

  // 11b. Malformed JSON must throw
  assert.throws(() => {
    parseAndValidateStrictAIOutput('{ "summary": "Broken JSON', ['Abhishek Kadam']);
  }, /Invalid JSON/);

  // 11c. Missing required summary or wrong field types must throw
  assert.throws(() => {
    parseAndValidateStrictAIOutput({ summary: '', decisions: 'not-an-array', actionItems: [] });
  }, /Strict AI schema validation failed/);

  // 11d. Valid structured payload with unknown owner & invalid date normalizes safely and warns
  const validPayload = JSON.stringify({
    summary: 'Reviewed vector database replication and compliance controls.',
    decisions: [{ summary: 'Enable active-passive failover across Mumbai and Bengaluru', owner: 'Ananya Sharma' }],
    actionItems: [
      {
        title: 'Rotate KMS encryption keys for vector snapshots',
        description: 'Ensure quarterly KMS rotation compliance',
        owner: 'External_Contractor_XYZ',
        priority: 'High',
        deadline: 'next-friday-afternoon',
      },
    ],
    openQuestions: ['Should we archive logs older than 180 days to cold storage?'],
    followUpRecommendations: ['Verify KMS rotation audit log in next Tuesday sync'],
  });

  const parsed = parseAndValidateStrictAIOutput(validPayload, [
    'Abhishek Kadam',
    'Ananya Sharma',
    'Rohan Deshmukh',
    'Priya Nair',
  ]);
  assert.equal(parsed.actionItems.length, 1);
  assert.equal(parsed.actionItems[0].deadline, 'Unspecified');
  assert.equal(parsed.openQuestions?.[0], 'Should we archive logs older than 180 days to cold storage?');
  assert.ok(
    parsed.validationWarnings?.some((w) => w.includes('not a registered workspace participant')),
    'Should warn when owner is not in knownParticipants'
  );
});

test('12. Controlled LLM Tool Calling enforces input schemas, RBAC permissions, and audit logging across all 6 tools', () => {
  let state = createInitialSeedState();
  assert.equal(CONTROLLED_TOOL_REGISTRY.length, 6);

  // 12a. Permission check blocks unknown / Guest_Viewer operator on write tools
  const permCheck = verifyToolPermission(state, 'create_task', 'Guest_Viewer');
  assert.equal(permCheck.allowed, false);

  const blockedExec = executeControlledToolCall(
    state,
    'create_task',
    {
      title: 'Unauthorized task creation attempt',
      owner: 'Rohan Deshmukh',
      priority: 'High',
      deadline: '2026-11-08',
      sourceMeetingId: 'mtg-q4-ops-2',
    },
    'Guest_Viewer'
  );
  assert.equal(blockedExec.response.success, false);
  assert.equal(blockedExec.response.status, 'permission_denied');
  assert.equal(blockedExec.state.toolExecutionLogs?.length, 1);

  // 12b. Schema validation rejects missing required fields
  const invalidSchema = validateToolInputSchema('create_task', { title: 'Short' });
  assert.equal(invalidSchema.valid, false);

  // 12c. Authorized operator executes create_task, update_task, complete_task, retrieve_tasks, retrieve_previous_meeting_context, carry_forward_open_items
  const createExec = executeControlledToolCall(
    blockedExec.state,
    'create_task',
    {
      title: 'Benchmark pgvector HNSW index build latency',
      owner: 'Rohan Deshmukh',
      priority: 'High',
      deadline: '2026-11-08',
      sourceMeetingId: 'mtg-q4-ops-2',
    },
    'Abhishek Kadam'
  );
  assert.equal(createExec.response.success, true);
  state = createExec.state;
  const createdTaskId = (createExec.response.data as { task: { id: string } }).task.id;

  const updateExec = executeControlledToolCall(
    state,
    'update_task',
    {
      taskId: createdTaskId,
      status: 'in-progress',
      priority: 'Medium',
      note: 'Started HNSW index benchmark on staging cluster.',
    },
    'Abhishek Kadam'
  );
  assert.equal(updateExec.response.success, true);
  state = updateExec.state;

  const completeExec = executeControlledToolCall(
    state,
    'complete_task',
    {
      taskId: createdTaskId,
      completionNote: 'HNSW index build completed in 14.2 seconds.',
    },
    'Rohan Deshmukh'
  );
  assert.equal(completeExec.response.success, true);
  state = completeExec.state;

  const retrieveExec = executeControlledToolCall(
    state,
    'retrieve_tasks',
    { status: 'completed', owner: 'Rohan Deshmukh' },
    'Abhishek Kadam'
  );
  assert.equal(retrieveExec.response.success, true);
  assert.ok(((retrieveExec.response.data as { count: number }).count || 0) >= 2);

  const contextExec = executeControlledToolCall(
    state,
    'retrieve_previous_meeting_context',
    { targetMeetingId: 'mtg-q4-ops-2' },
    'Abhishek Kadam'
  );
  assert.equal(contextExec.response.success, true);

  const carryExec = executeControlledToolCall(
    state,
    'carry_forward_open_items',
    {
      targetMeetingId: 'mtg-q4-ops-2',
      taskIds: ['task-2'],
      reason: 'Carrying forward LangChain connector task via controlled tool call.',
    },
    'Abhishek Kadam'
  );
  assert.equal(carryExec.response.success, true);
  assert.equal((carryExec.response.data as { carriedCount: number }).carriedCount, 1);
  assert.ok((carryExec.state.toolExecutionLogs?.length || 0) >= 6);
});

test('13. Persistent Meeting Context & 5-to-2 Carry-Forward Workflow with Cross-Meeting Canonical Deduplication', () => {
  let state = createInitialSeedState();

  // Meeting A ('mtg-q4-ops-1') starts with 5 tasks (task-1..task-5).
  // Complete 2 more tasks so 3 are completed ('task-1', 'task-4', 'task-5') and 2 remain open ('task-2', 'task-3').
  state = updateTaskStatus(state, 'task-4', 'completed', 'Done in Meeting A');
  state = updateTaskStatus(state, 'task-5', 'completed', 'Done in Meeting A');

  // Retrieve persistent context for Meeting B ('mtg-q4-ops-2')
  const contextBeforeCarry = retrievePersistentMeetingContext(state, 'mtg-q4-ops-2');
  assert.equal(contextBeforeCarry.unresolvedTasksFromPreviousMeetings.length, 2);
  const openIds = contextBeforeCarry.unresolvedTasksFromPreviousMeetings.map((t) => t.id).sort();
  assert.deepEqual(openIds, ['task-2', 'task-3']);

  // Execute carry_forward_open_items tool to carry the 2 open tasks into Meeting B
  const carryRes = executeControlledToolCall(
    state,
    'carry_forward_open_items',
    {
      targetMeetingId: 'mtg-q4-ops-2',
      reason: 'Carry forward 2 open items from Meeting A into Meeting B.',
    },
    'Abhishek Kadam'
  );
  assert.equal(carryRes.response.success, true);
  assert.equal((carryRes.response.data as { carriedCount: number }).carriedCount, 2);
  state = carryRes.state;

  const contextAfterCarry = retrievePersistentMeetingContext(state, 'mtg-q4-ops-2');
  assert.equal(contextAfterCarry.unresolvedTasksFromPreviousMeetings.length, 0);
  assert.equal(contextAfterCarry.alreadyCarriedIntoTarget.length, 2);

  // Verify Cross-Meeting Canonical Deduplication: approving an AI analysis in Meeting B that repeats an open task title from Meeting A must NOT create a duplicate task
  const taskCountBefore = state.tasks.length;
  const repeatedAnalysis = validateAIAnalysisOutput({
    summary: 'Follow-up review on LangChain connector and firewall rules.',
    decisions: [],
    actionItems: [
      {
        title: state.tasks.find((t) => t.id === 'task-2')!.title,
        description: 'Repeated mention in Meeting B',
        owner: 'Rohan Deshmukh',
        priority: 'High',
        deadline: '2026-11-05',
      },
    ],
    blockers: [],
    nextSteps: [],
  });
  state = approveAIAnalysisToMeeting(state, 'mtg-q4-ops-2', repeatedAnalysis);
  assert.equal(state.tasks.length, taskCountBefore, 'Must deduplicate across meetings using canonicalKey');
  assert.ok(computeTaskCanonicalKey('Deploy Hallucination Webhook!').length > 5);
});

test('14. Labelled AI Evaluation Suite runs 8 benchmark scenarios and reports verified accuracy metrics', () => {
  const report = runAIEvaluationSuite();
  assert.equal(report.totalScenarios, 8);
  assert.equal(report.passedScenarios, 8);
  assert.equal(report.passRatePct, 100);
  assert.ok(report.metrics.actionItemF1Pct >= 90);
  assert.equal(report.metrics.invalidOutputCatchRatePct, 100);
  assert.equal(report.metrics.toolCallSuccessRatePct, 100);
  assert.equal(report.metrics.carryForwardAccuracyPct, 100);
  assert.equal(report.metrics.crossMeetingDeduplicationAccuracyPct, 100);
});

