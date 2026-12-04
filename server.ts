import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import {
  acknowledgeHandover,
  approveAIAnalysisToMeeting,
  calculateDashboardMetrics,
  calculateWeeklyReport,
  carryForwardTask,
  createHandover,
  createMeeting,
  createTask,
  deleteMeeting,
  deleteTask,
  evaluateWorkspaceDataQuality,
  executeCopilotTurn,
  extractMeetingDeterministic,
  ingestMeetingData,
  parseAndValidateStrictAIOutput,
  recordProcessingLog,
  resetToDemoState,
  retrievePersistentMeetingContext,
  updateMeeting,
  updateTask,
  updateTaskStatus,
} from './src/core/engine';
import { createInitialSeedState } from './src/core/seedData';
import { AppDatabaseState, ControlledToolName, TaskStatus } from './src/core/types';
import {
  calculateCreditVisionKPIs,
  createInitialCreditVisionDataset,
  CreditVisionDataset,
  validateAndIngestTransactionBatch,
} from './src/core/creditVisionEngine';
import {
  CONTROLLED_TOOL_REGISTRY,
  executeControlledToolCall,
  OperatorContext,
} from './src/core/toolCalling';
import { runAIEvaluationSuite } from './src/core/aiEvaluationSuite';

dotenv.config();

const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const DATA_DIR = IS_SERVERLESS
  ? path.join('/tmp', 'syncmind-data')
  : path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'syncmind-db.json');
const ttsAudioCache = new Map<string, string>();

function ensureDbLoaded(): AppDatabaseState {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as AppDatabaseState;
      if (
        parsed &&
        Array.isArray(parsed.meetings) &&
        Array.isArray(parsed.tasks) &&
        Array.isArray(parsed.participants) &&
        parsed.participants.some((p) => p.name === 'Abhishek Kadam') &&
        parsed.scenarioName?.includes('CreditVision')
      ) {
        if (!Array.isArray(parsed.processingHistory)) {
          parsed.processingHistory = createInitialSeedState().processingHistory;
        }
        return parsed;
      }
    }
  } catch {
    // Fallback to fresh seed state in memory if disk read fails
  }
  const initial = createInitialSeedState();
  saveDbState(initial);
  return initial;
}

function saveDbState(state: AppDatabaseState): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch {
    // Ignore write errors on read-only filesystems
  }
}

let dbState: AppDatabaseState = ensureDbLoaded();
let creditVisionState: CreditVisionDataset = createInitialCreditVisionDataset();

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY' || apiKey.trim().length < 10) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Request exceeded ${ms}ms`)), ms);
    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

/**
 * Backend Reliability Wrapper (Section 6):
 * Executes an async operation with a strict timeout and exponential backoff retry
 * for transient network or 5xx/429 upstream failures.
 */
export async function withRetryAndTimeout<T>(
  operation: () => Promise<T>,
  options: { timeoutMs?: number; maxRetries?: number; baseDelayMs?: number } = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 20000;
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 250;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await withTimeout(operation(), timeoutMs);
    } catch (err: unknown) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isNonRetryable =
        msg.includes('API_KEY_INVALID') ||
        msg.includes('PERMISSION_DENIED') ||
        msg.includes('400') ||
        msg.includes('403');
      if (isNonRetryable || attempt === maxRetries) {
        break;
      }
      const backoffMs = baseDelayMs * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Upstream request failed after retries.');
}

// Sliding-Window Rate Limiter & Reliability Telemetry Store
const rateLimitBuckets = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_AI_REQUESTS_PER_WINDOW = 60;

const reliabilityTelemetry = {
  totalApiRequests: 0,
  aiRequestsProcessed: 0,
  aiFallbackActivations: 0,
  rateLimitedRequests: 0,
  unauthorizedBlocks: 0,
};

function extractOperatorFromHeaders(req: express.Request): OperatorContext {
  const headerName = req.header('x-operator-name');
  const headerRole = req.header('x-operator-role');
  const bodyOperator =
    typeof req.body === 'object' && req.body !== null && typeof req.body.operator === 'object'
      ? (req.body.operator as Partial<OperatorContext>)
      : null;

  return {
    operatorName:
      headerName?.trim() || bodyOperator?.operatorName?.trim() || 'Abhishek Kadam',
    operatorRole:
      headerRole?.trim() ||
      bodyOperator?.operatorRole?.trim() ||
      'Lead Data & Backend Engineer',
  };
}

export function createApiApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.use((req, _res, next) => {
    if (req.path.startsWith('/api/')) {
      reliabilityTelemetry.totalApiRequests += 1;
    }
    next();
  });

  // Rate-limiting middleware for /api/ai/* endpoints
  app.use('/api/ai', (req, res, next) => {
    const clientKey = req.header('x-RateLimit-Client') || req.ip || 'default-client';
    const now = Date.now();
    const recent = (rateLimitBuckets.get(clientKey) || []).filter(
      (ts) => now - ts < RATE_LIMIT_WINDOW_MS
    );
    const customLimit = Number(req.header('x-test-rate-limit')) || MAX_AI_REQUESTS_PER_WINDOW;
    if (recent.length >= customLimit) {
      reliabilityTelemetry.rateLimitedRequests += 1;
      res.setHeader('Retry-After', '60');
      res.status(429).json({
        error: 'Rate limit exceeded for AI endpoint. Please wait before sending additional requests.',
        retryAfterSeconds: 60,
      });
      return;
    }
    recent.push(now);
    rateLimitBuckets.set(clientKey, recent);
    next();
  });

  // 1. Get full application state
  app.get('/api/state', (_req, res) => {
    res.json(dbState);
  });

  // 2. Reset demo data to initial Q4 Business Operations Review scenario
  app.post('/api/state/reset', (_req, res) => {
    dbState = resetToDemoState();
    saveDbState(dbState);
    res.json(dbState);
  });

  // 3. Meetings CRUD & Multi-Format Data Ingestion (TXT, CSV, JSON)
  app.post('/api/meetings', (req, res) => {
    try {
      dbState = createMeeting(dbState, req.body);
      saveDbState(dbState);
      res.status(201).json(dbState);
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : 'Invalid meeting input';
      dbState = recordProcessingLog(dbState, {
        meetingId: 'failed-ingestion',
        meetingTitle: req.body?.title || 'Rejected Meeting Submission',
        inputType: req.body?.inputType || 'manual',
        extractionStatus: 'Failed',
        sourceEngine: 'ingestion-validator',
        decisionsExtracted: 0,
        actionItemsExtracted: 0,
        validationStatus: 'Failed',
        errors: [errorMsg],
        warnings: [],
      });
      saveDbState(dbState);
      res.status(400).json({ error: errorMsg, state: dbState });
    }
  });

  app.post('/api/meetings/ingest', (req, res) => {
    const { format, rawContent, autoExtract } = (req.body || {}) as {
      format?: 'txt' | 'csv' | 'json';
      rawContent?: string;
      autoExtract?: boolean;
    };
    const safeFormat = format === 'csv' || format === 'json' ? format : 'txt';

    try {
      dbState = ingestMeetingData(dbState, {
        format: safeFormat,
        rawContent: rawContent || '',
        autoExtract: Boolean(autoExtract),
      });
      saveDbState(dbState);
      res.status(201).json(dbState);
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : 'Failed to ingest meeting data';
      dbState = recordProcessingLog(dbState, {
        meetingId: `failed-${safeFormat}-${Date.now()}`,
        meetingTitle: `Failed ${safeFormat.toUpperCase()} Ingestion`,
        inputType: safeFormat,
        extractionStatus: 'Failed',
        sourceEngine: 'ingestion-validator',
        decisionsExtracted: 0,
        actionItemsExtracted: 0,
        validationStatus: 'Failed',
        errors: [errorMsg],
        warnings: [],
      });
      saveDbState(dbState);
      res.status(400).json({ error: errorMsg, state: dbState });
    }
  });

  app.put('/api/meetings/:id', (req, res) => {
    try {
      dbState = updateMeeting(dbState, req.params.id, req.body);
      saveDbState(dbState);
      res.json(dbState);
    } catch (err: unknown) {
      res
        .status(400)
        .json({ error: err instanceof Error ? err.message : 'Failed to update meeting' });
    }
  });

  app.delete('/api/meetings/:id', (req, res) => {
    try {
      dbState = deleteMeeting(dbState, req.params.id);
      saveDbState(dbState);
      res.json(dbState);
    } catch (err: unknown) {
      res
        .status(400)
        .json({ error: err instanceof Error ? err.message : 'Failed to delete meeting' });
    }
  });

  // 3b. Persistent Meeting Context Endpoint (Section 5)
  app.get('/api/meetings/:id/context', (req, res) => {
    try {
      const ctx = retrievePersistentMeetingContext(dbState, req.params.id);
      res.json(ctx);
    } catch (err: unknown) {
      res.status(404).json({
        error: err instanceof Error ? err.message : 'Unable to retrieve persistent meeting context',
      });
    }
  });

  // 4. Dedicated Retrieval Endpoints (Summaries, Decisions, Action Items, Analytics, Processing History)
  app.get('/api/summaries', (_req, res) => {
    const summaries = dbState.meetings.map((m) => ({
      meetingId: m.id,
      title: m.title,
      date: m.date,
      participants: m.participants,
      aiSummary: m.aiSummary || null,
      keyDiscussionPoints: m.keyDiscussionPoints || [],
      dependencies: m.dependencies || [],
      openIssues: m.openIssues || [],
      followUpRequirements: m.followUpRequirements || [],
      nextSteps: m.nextSteps || [],
      aiAnalyzedAt: m.aiAnalyzedAt || null,
    }));
    res.json({ count: summaries.length, summaries });
  });

  app.get('/api/decisions', (_req, res) => {
    res.json({ count: dbState.decisions.length, decisions: dbState.decisions });
  });

  app.get('/api/action-items', (_req, res) => {
    res.json({ count: dbState.tasks.length, actionItems: dbState.tasks });
  });

  app.get('/api/analytics', (_req, res) => {
    const metrics = calculateDashboardMetrics(dbState);
    const weeklyReport = calculateWeeklyReport(dbState);
    const dataQuality = evaluateWorkspaceDataQuality(dbState);
    res.json({
      metrics,
      byOwner: weeklyReport.byOwner,
      weeklyTrend: weeklyReport.weeklyTrend,
      dataQuality,
    });
  });

  app.get('/api/processing-history', (_req, res) => {
    const history = dbState.processingHistory || [];
    const dataQuality = evaluateWorkspaceDataQuality(dbState);
    res.json({
      count: history.length,
      processingHistory: history,
      dataQuality,
    });
  });

  app.get('/api/data-quality', (_req, res) => {
    res.json(evaluateWorkspaceDataQuality(dbState));
  });

  // 4b. CreditVision — Financial Risk Analytics & Data Processing Endpoints (5 Verified Endpoints)
  app.get('/api/creditvision/overview', (_req, res) => {
    res.json({
      projectTitle: creditVisionState.projectTitle,
      subtitle: creditVisionState.subtitle,
      kpis: calculateCreditVisionKPIs(creditVisionState),
      tablesCount: 5,
      tables: [
        'customers',
        'credit_accounts',
        'transactions',
        'risk_assessments',
        'validation_audit_logs',
      ],
      dataset: creditVisionState,
    });
  });

  app.get('/api/creditvision/kpis', (_req, res) => {
    res.json(calculateCreditVisionKPIs(creditVisionState));
  });

  app.get('/api/creditvision/transactions', (req, res) => {
    const riskTier = typeof req.query.riskTier === 'string' ? req.query.riskTier : 'all';
    const segment = typeof req.query.segment === 'string' ? req.query.segment : 'all';
    const filtered = creditVisionState.transactions.filter((t) => {
      if (riskTier !== 'all' && t.riskTier !== riskTier) return false;
      if (segment !== 'all' && t.segment !== segment) return false;
      return true;
    });
    res.json({
      count: filtered.length,
      transactions: filtered,
    });
  });

  app.get('/api/creditvision/risk-summary', (_req, res) => {
    res.json({
      riskTierBreakdown: creditVisionState.riskTierBreakdown,
      monthlyRiskTrends: creditVisionState.monthlyRiskTrends,
      riskAssessments: creditVisionState.riskAssessments,
      validationAuditLogs: creditVisionState.validationAuditLogs,
    });
  });

  app.post('/api/creditvision/validate-batch', (req, res) => {
    const rawTransactions = Array.isArray(req.body?.transactions) ? req.body.transactions : [];
    const result = validateAndIngestTransactionBatch(creditVisionState, rawTransactions);
    creditVisionState = result.updatedDataset;
    res.status(201).json({
      batchSummary: result.batchSummary,
      processedTransactions: result.processedTransactions,
      kpis: calculateCreditVisionKPIs(creditVisionState),
      dataset: creditVisionState,
    });
  });

  // 5. AI Meeting Assistant — Structured Extraction via Gemini 4 Hydrogen with Persistent Context
  app.post('/api/ai/analyze-meeting', async (req, res) => {
    const { transcript, notes, title, meetingId, fastMode } = req.body as {
      transcript?: string;
      notes?: string;
      title?: string;
      meetingId?: string;
      fastMode?: boolean;
    };

    const sourceText = `${transcript || ''}\n${notes || ''}`.trim();
    if (sourceText.length < 10) {
      res.status(400).json({
        error:
          'Please provide a meeting transcript or notes (at least 10 characters) to analyze.',
      });
      return;
    }

    reliabilityTelemetry.aiRequestsProcessed += 1;

    // Retrieve persistent context from earlier meetings if meetingId is provided
    let persistentContextBlock = '';
    if (meetingId) {
      try {
        const ctx = retrievePersistentMeetingContext(dbState, meetingId);
        persistentContextBlock = `\n\n${ctx.contextPromptSummary}`;
      } catch {
        // Ignore if meetingId is not yet in state
      }
    }

    const ai = !fastMode ? getGeminiClient() : null;
    if (ai) {
      try {
        const response = await withRetryAndTimeout(
          () =>
            ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: `Analyze the following meeting record${title ? ` titled "${title}"` : ''}.${persistentContextBlock}\n\nTRANSCRIPT:\n${transcript || '(None)'}\n\nNOTES:\n${notes || '(None)'}`,
              config: {
                systemInstruction: `You are SyncMind AI, an enterprise meeting intelligence extractor.
Extract a structured executive summary, key discussion points, formal decisions, action items, dependencies, open issues, open questions, operational blockers, and follow-up requirements strictly from the provided transcript and notes.
CRITICAL RULES:
1. Do NOT invent owners, dates, or decisions absent from the source text.
2. If an action item has no explicit owner in the text, set owner to "Unassigned".
3. If an action item has no explicit deadline/date in the text, set deadline to "Unspecified" (otherwise format as YYYY-MM-DD).
4. If a decision has no explicit owner, set owner to "Unspecified".`,
                responseMimeType: 'application/json',
                thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    summary: {
                      type: Type.STRING,
                      description:
                        'Concise 2-4 sentence executive summary of the meeting discussion.',
                    },
                    keyDiscussionPoints: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                    decisions: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          summary: { type: Type.STRING },
                          owner: { type: Type.STRING },
                          impactArea: { type: Type.STRING },
                        },
                      },
                    },
                    actionItems: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          title: { type: Type.STRING },
                          description: { type: Type.STRING },
                          owner: {
                            type: Type.STRING,
                            description: 'Explicit owner name or "Unassigned"',
                          },
                          priority: {
                            type: Type.STRING,
                            description: 'High, Medium, or Low',
                          },
                          deadline: {
                            type: Type.STRING,
                            description: 'YYYY-MM-DD date or "Unspecified"',
                          },
                          dependencies: {
                            type: Type.ARRAY,
                            items: { type: Type.STRING },
                          },
                        },
                      },
                    },
                    blockers: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          description: { type: Type.STRING },
                          owner: { type: Type.STRING },
                          severity: { type: Type.STRING },
                        },
                      },
                    },
                    dependencies: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                    openIssues: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                    openQuestions: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                    followUpRequirements: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                    nextSteps: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING },
                    },
                  },
                },
              },
            }),
          { timeoutMs: 22000, maxRetries: 2, baseDelayMs: 300 }
        );

        const rawJson = (response.text ?? '').trim();
        const parsed = JSON.parse(rawJson);
        const validated = parseAndValidateStrictAIOutput(
          {
            ...parsed,
            sourceEngine: 'gemini',
            analyzedAt: new Date().toISOString(),
          },
          dbState.participants
        );
        res.json(validated);
        return;
      } catch {
        reliabilityTelemetry.aiFallbackActivations += 1;
        // Fall through cleanly to deterministic source-grounded extractor
      }
    } else {
      reliabilityTelemetry.aiFallbackActivations += 1;
    }

    const fallbackResult = extractMeetingDeterministic(transcript || '', notes || '');
    res.json(fallbackResult);
  });

  // 6. Approve and save human-reviewed AI analysis to a meeting
  app.post('/api/meetings/:id/approve-analysis', (req, res) => {
    try {
      dbState = approveAIAnalysisToMeeting(dbState, req.params.id, req.body);
      saveDbState(dbState);
      res.json(dbState);
    } catch (err: unknown) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to approve meeting analysis',
      });
    }
  });

  // 7. Action Items CRUD & Status
  app.post('/api/tasks', (req, res) => {
    try {
      dbState = createTask(dbState, req.body);
      saveDbState(dbState);
      res.status(201).json(dbState);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid task input' });
    }
  });

  app.put('/api/tasks/:id', (req, res) => {
    try {
      dbState = updateTask(dbState, req.params.id, req.body);
      saveDbState(dbState);
      res.json(dbState);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update task' });
    }
  });

  app.patch('/api/tasks/:id/status', (req, res) => {
    try {
      const { status, note } = req.body as {
        status: TaskStatus;
        note?: string;
      };
      dbState = updateTaskStatus(dbState, req.params.id, status, note);
      saveDbState(dbState);
      res.json(dbState);
    } catch (err: unknown) {
      res
        .status(400)
        .json({ error: err instanceof Error ? err.message : 'Failed to update task status' });
    }
  });

  app.delete('/api/tasks/:id', (req, res) => {
    try {
      dbState = deleteTask(dbState, req.params.id);
      saveDbState(dbState);
      res.json(dbState);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete task' });
    }
  });

  // 8. Carry-Forward System
  app.post('/api/tasks/:id/carry-forward', (req, res) => {
    try {
      const { targetMeetingId, reason } = req.body as { targetMeetingId: string; reason?: string };
      dbState = carryForwardTask(dbState, req.params.id, targetMeetingId, reason);
      saveDbState(dbState);
      res.json(dbState);
    } catch (err: unknown) {
      res
        .status(400)
        .json({ error: err instanceof Error ? err.message : 'Carry-forward failed' });
    }
  });

  // 9. Work Handovers
  app.post('/api/handovers', (req, res) => {
    try {
      dbState = createHandover(dbState, req.body);
      saveDbState(dbState);
      res.status(201).json(dbState);
    } catch (err: unknown) {
      res
        .status(400)
        .json({ error: err instanceof Error ? err.message : 'Invalid handover data' });
    }
  });

  app.post('/api/handovers/:id/acknowledge', (req, res) => {
    try {
      const { note } = req.body as { note?: string };
      dbState = acknowledgeHandover(dbState, req.params.id, note);
      saveDbState(dbState);
      res.json(dbState);
    } catch (err: unknown) {
      res
        .status(400)
        .json({ error: err instanceof Error ? err.message : 'Failed to acknowledge handover' });
    }
  });

  // 10. AI Weekly Executive Report Generator
  app.post('/api/ai/generate-report', async (req, res) => {
    const { fastMode } = (req.body || {}) as { fastMode?: boolean };
    const reportData = calculateWeeklyReport(dbState);
    const ai = !fastMode ? getGeminiClient() : null;

    if (ai) {
      try {
        const response = await withRetryAndTimeout(
          () =>
            ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: `Generate a concise, factual 2-paragraph Executive Workflow Intelligence Report based strictly on the following live application data:\n${JSON.stringify(
                {
                  scenario: dbState.scenarioName,
                  referenceDate: dbState.referenceDate,
                  metrics: reportData.metrics,
                  byOwner: reportData.byOwner,
                  overdueItems: reportData.overdueItems.map((t) => ({
                    title: t.title,
                    owner: t.owner,
                    deadline: t.deadline,
                  })),
                  decisions: reportData.recentDecisions.map((d) => d.summary),
                  blockers: reportData.activeBlockers.map((b) => b.description),
                  carriedForwardCount: reportData.carryForwardSummary.length,
                },
                null,
                2
              )}`,
              config: {
                systemInstruction:
                  'Write a clear, authoritative executive progress report in plain text (2 concise paragraphs). Reference exact numbers, owners, overdue tasks, carried-forward items, and active blockers from the data provided. Never invent metrics.',
                thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              },
            }),
          { timeoutMs: 22000, maxRetries: 2, baseDelayMs: 300 }
        );

        const text = (response.text ?? '').trim();
        if (text.length > 20) {
          dbState = {
            ...dbState,
            savedReportNarrative: text,
            lastUpdated: new Date().toISOString(),
          };
          saveDbState(dbState);
          res.json({ narrative: text, sourceEngine: 'gemini', state: dbState });
          return;
        }
      } catch {
        reliabilityTelemetry.aiFallbackActivations += 1;
        // Fall through cleanly to structured template without polluting stderr
      }
    }

    const m = reportData.metrics;
    const overdueNames = reportData.overdueItems
      .map((i) => `"${i.title}" (${i.owner}, due ${i.deadline})`)
      .join('; ');
    const fallbackNarrative = `Executive Operations Summary (${dbState.scenarioName}): Across ${m.totalMeetings} active meetings, SyncMind AI is tracking ${m.totalTasks} total action items with a ${m.completionRate}% overall completion rate (${m.completedTasks} completed, ${m.pendingTasks} pending/in-progress, and ${m.overdueTasks} overdue). Leadership has locked in ${m.totalDecisions} formal operational decisions and executed ${m.carriedForwardCount} meeting-to-meeting task carry-forward(s) to preserve original source accountability.\n\nRisk & Follow-Up Priorities: ${
      m.overdueTasks > 0
        ? `Immediate attention is required on ${m.overdueTasks} overdue deliverable(s): ${overdueNames}. `
        : 'All scheduled deliverables are currently on track with zero overdue items. '
    }${
      m.activeBlockers > 0
        ? `Additionally, ${m.activeBlockers} active blocker(s) remain under escalation (${reportData.activeBlockers
            .map((b) => b.description)
            .join(' | ')}).`
        : 'No active blockers are impeding execution.'
    }`;

    dbState = {
      ...dbState,
      savedReportNarrative: fallbackNarrative,
      lastUpdated: new Date().toISOString(),
    };
    saveDbState(dbState);
    res.json({
      narrative: fallbackNarrative,
      sourceEngine: 'deterministic-fallback',
      state: dbState,
    });
  });

  // 11. Humanized AI Voiceover TTS (Gemini 3.8 Flash Lite TTS with natural speechMetadata)
  app.post('/api/ai/tts', async (req, res) => {
    const { text, voiceName } = (req.body || {}) as {
      text?: string;
      voiceName?: 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';
    };

    const cleanText = (text || '').trim();
    if (!cleanText) {
      res.status(400).json({ error: 'Text is required for speech synthesis.' });
      return;
    }

    const selectedVoice = voiceName || 'Kore';
    const cacheKey = `${selectedVoice}:${cleanText}`;
    if (ttsAudioCache.has(cacheKey)) {
      res.json({
        audioBase64: ttsAudioCache.get(cacheKey),
        mimeType: 'audio/wav',
        engine: 'gemini-tts-cache',
      });
      return;
    }

    const ai = getGeminiClient();
    if (ai) {
      try {
        const response = await withTimeout(
          ai.models.generateContent({
            model: 'gemini-3.8-flash-lite-tts',
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: cleanText,
                    speechMetadata: {
                      style:
                        'Warm, conversational, friendly human founder explaining a product naturally with expressive cadence and gentle pauses',
                    },
                  },
                ],
              },
            ],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: selectedVoice },
                },
              },
            },
          }),
          12000
        );

        const base64Audio =
          response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data || null;
        if (base64Audio) {
          ttsAudioCache.set(cacheKey, base64Audio);
          res.json({
            audioBase64: base64Audio,
            mimeType: 'audio/wav',
            engine: 'gemini-tts',
          });
          return;
        }
      } catch {
        // Cleanly fall back to humanized client voiceover without polluting stderr
      }
    }

    res.json({
      audioBase64: null,
      mimeType: null,
      engine: 'humanized-web-speech',
    });
  });

  // 12. Interactive Business AI Copilot Chatbot (Controlled Tool Use + Gemini 4 Hydrogen)
  app.post('/api/ai/chat', async (req, res) => {
    const { message } = (req.body || {}) as {
      message?: string;
    };

    const cleanMsg = (message || '').trim();
    if (!cleanMsg) {
      res.status(400).json({ error: 'Please enter a message for the Business AI Copilot.' });
      return;
    }

    reliabilityTelemetry.aiRequestsProcessed += 1;

    // First check if the user is requesting a live workspace mutation (complete task, carry forward, create task)
    const deterministicTurn = executeCopilotTurn(dbState, cleanMsg);
    if (deterministicTurn.executedAction) {
      dbState = deterministicTurn.state;
      saveDbState(dbState);
      res.json(deterministicTurn);
      return;
    }

    const ai = getGeminiClient();
    if (ai) {
      try {
        const workspaceSnapshot = {
          scenarioName: dbState.scenarioName,
          participants: dbState.participants.map(
            (p) => `${p.name} (${p.role}, ${p.department})`
          ),
          meetings: dbState.meetings.map((m) => ({
            id: m.id,
            title: m.title,
            date: m.date,
            aiSummary: m.aiSummary,
          })),
          tasks: dbState.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            owner: t.owner,
            priority: t.priority,
            deadline: t.deadline,
            status: t.status,
            sourceMeeting: t.sourceMeetingTitle,
          })),
          decisions: dbState.decisions.map((d) => `${d.summary} (${d.owner})`),
          blockers: dbState.blockers.map(
            (b) => `[${b.severity}] ${b.description} (${b.owner})`
          ),
          handovers: dbState.handovers.map(
            (h) => `${h.title} (${h.fromPerson} -> ${h.toPerson}, Status: ${h.status})`
          ),
        };

        const response = await withRetryAndTimeout(
          () =>
            ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: `Live Enterprise FinTech & AI Workspace State:\n${JSON.stringify(
                workspaceSnapshot,
                null,
                2
              )}\n\nUser Question: ${cleanMsg}`,
              config: {
                systemInstruction:
                  'You are the SyncMind & CreditVision Enterprise AI Copilot (supporting Abhishek Kadam in Pune, Ananya Sharma in Gurugram, Rohan Deshmukh in Bengaluru, and Priya Nair in Mumbai). Answer the user question concisely (2-5 bullet points or 2 short paragraphs) using exact facts, task owners, deadlines, decisions, and blockers from the provided live workspace state. Remind the user they can also ask you to mark tasks complete, carry forward overdue tasks into Part 2, or create new action items.',
                thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              },
            }),
          { timeoutMs: 15000, maxRetries: 1, baseDelayMs: 250 }
        );

        const text = (response.text ?? '').trim();
        if (text.length > 10) {
          res.json({
            reply: text,
            executedAction: null,
            state: dbState,
            sourceEngine: 'gemini',
          });
          return;
        }
      } catch {
        reliabilityTelemetry.aiFallbackActivations += 1;
        // Fall through cleanly to deterministic Copilot answer
      }
    }

    res.json(deterministicTurn);
  });

  // 13. Controlled Tool-Calling Registry & Execution Endpoints (Section 4)
  app.get('/api/ai/tools', (_req, res) => {
    res.json({
      toolsCount: CONTROLLED_TOOL_REGISTRY.length,
      tools: CONTROLLED_TOOL_REGISTRY,
      executionLogs: dbState.toolExecutionLogs || [],
    });
  });

  app.post('/api/ai/tools/execute', (req, res) => {
    const { toolName, args } = (req.body || {}) as {
      toolName?: ControlledToolName;
      args?: Record<string, unknown>;
    };
    const operator = extractOperatorFromHeaders(req);
    const result = executeControlledToolCall(
      dbState,
      toolName as ControlledToolName,
      args || {},
      operator
    );
    dbState = result.state;
    saveDbState(dbState);

    if (!result.authorized) {
      reliabilityTelemetry.unauthorizedBlocks += 1;
      res.status(403).json(result);
      return;
    }
    if (!result.success) {
      res.status(400).json(result);
      return;
    }
    res.json(result);
  });

  // 14. Labelled AI Evaluation Suite Endpoints (Section 7)
  app.get('/api/ai/evaluation', (_req, res) => {
    res.json(runAIEvaluationSuite());
  });

  app.post('/api/ai/evaluation/run', (_req, res) => {
    res.json(runAIEvaluationSuite());
  });

  // 15. Backend Reliability & System Health Telemetry (Section 6)
  app.get('/api/system/reliability', (_req, res) => {
    res.json({
      status: 'Healthy',
      geminiModel: 'gemini-4-hydrogen',
      geminiConfigured: Boolean(getGeminiClient()),
      retryPolicy: {
        maxRetries: 2,
        baseDelayMs: 300,
        timeoutMs: 22000,
      },
      rateLimiter: {
        windowMs: RATE_LIMIT_WINDOW_MS,
        maxRequestsPerWindow: MAX_AI_REQUESTS_PER_WINDOW,
      },
      telemetry: reliabilityTelemetry,
      toolExecutionLogsCount: (dbState.toolExecutionLogs || []).length,
    });
  });

  return app;
}

async function startServer() {
  const app = createApiApp();

  // Mount Vite in development or static dist in production
  if (
    process.env.NODE_ENV === 'production' &&
    fs.existsSync(path.resolve(process.cwd(), 'dist'))
  ) {
    app.use(express.static(path.resolve(process.cwd(), 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(process.cwd(), 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SyncMind AI server listening on http://localhost:${PORT}`);
  });
}

if (!process.env.VERCEL) {
  startServer();
}
