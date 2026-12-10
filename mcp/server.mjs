/**
 * @fileoverview Stdio MCP server exposing AGY-StepCode-Bridge tools over the shared Control Hub.
 */

import { REASONING_EFFORTS, SANDBOX_MODES } from '../lib/paths.mjs';
import { HubClient } from './hub-client.mjs';

const SERVER_INFO = {
  name: 'agy-stepcode-bridge',
  version: '2.2.1',
};

const origin = { windowId: { type: 'string' }, draftId: { type: 'string' }, cwd: { type: 'string' } };
const detail = { includeFullOutput: { type: 'boolean' }, includeDiff: { type: 'boolean' } };

const TOOLS = [
  {
    name: 'stepcode_models',
    description:
      'Check authorization and effective defaults. Request compact=false or forceRefresh=true for the full catalog and provider quotas.',
    inputSchema: {
      type: 'object',
      properties: {
        ...origin, compact: { type: 'boolean' }, pendingToken: { type: 'string' },
        forceRefresh: {
          type: 'boolean',
          description: 'Set true to refresh the local catalog and fetch current provider cost/quota.',
        },
        conversationId: {
          type: 'string',
          description: 'Optional current Antigravity Conversation ID to check its exact StepCode switch state.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'stepcode_run',
    description:
      'Run a task with local StepCode CLI via step --mode rpc. Enforces the per-conversation StepCode ON/OFF switch (blocked if OFF). Respects the user-selected model, reasoning effort, and sandbox from the Floating Capsule / Right Sidecar Panel unless explicitly overridden. Waits up to waitSec (max 120s) and returns a jobId if the task continues in the background.',
    inputSchema: {
      type: 'object',
      properties: {
        ...origin, ...detail, confirmFullAccess: { type: 'boolean', description: 'One-run confirmation for legacy workspace-write. Full access permits commands and writes beyond cwd.' },
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Clear task prompt for StepCode. Do NOT paste huge file contents inline; use the files array instead.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory path (strongly recommended).',
        },
        conversationId: {
          type: 'string',
          description: 'Optional current Antigravity Conversation ID used to check the per-conversation StepCode ON/OFF switch.',
        },
        mode: {
          type: 'string',
          enum: ['code', 'ask', 'review'],
          default: 'code',
          description: 'code (uses selected sandbox), ask (read-only analysis), or review (read-only code review).',
        },
        files: {
          type: 'array',
          description: 'Optional files or line ranges to inspect/attach safely without overflowing prompt buffers.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              startLine: { type: 'integer', minimum: 1 },
              endLine: { type: 'integer', minimum: 1 },
              focus: { type: 'string' },
            },
            required: ['path'],
          },
        },
        readableRoots: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional directories outside cwd described to the worker as extra readable roots.',
        },
        threadId: { type: 'string', description: 'Existing StepCode threadId to continue a conversation.' },
        sessionKey: { type: 'string', description: 'Logical session key mapped to a persistent StepCode thread.' },
        model: { type: 'string', description: 'Optional model ID. Omit to follow the Floating Capsule / Workbench selection. When effectiveDefaults.agentAutoModel is true, Gemini may pass a task-matched model without forceModel; otherwise UI-locked models remain fixed.' },
        reasoningEffort: {
          type: 'string',
          enum: [...REASONING_EFFORTS],
          description: 'Optional reasoning effort. Omit to follow the Floating Capsule / Workbench selection. When effectiveDefaults.agentAutoReasoningEffort is true, Gemini may pass a task-matched effort without forceModel, subject to effectiveDefaults.maxAutoReasoningEffort.',
        },
        sandbox: {
          type: 'string',
          enum: [...SANDBOX_MODES, 'danger-full-access'],
          description: 'Optional sandbox policy. Omit to follow the Floating Capsule / Workbench selection.',
        },
        forceModel: {
          type: 'boolean',
          description: 'Set true only when the user explicitly requests overriding the UI-locked model/effort for this single call.',
        },
        waitSec: {
          type: 'integer',
          minimum: 0,
          maximum: 120,
          description: 'Foreground wait in seconds (0 to poll, default 90, maximum 120). Longer tasks return status=running with jobId.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'stepcode_wait',
    description:
      'Wait for, check live steps of, steer mid-turn, or cancel a background StepCode job returned by stepcode_run.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        ...origin, ...detail, requestId: { type: 'string', maxLength: 128 },
        jobId: { type: 'string', minLength: 1 },
        waitSec: {
          type: 'integer',
          minimum: 0,
          maximum: 120,
          default: 90,
          description: 'Seconds to wait before returning running status again. Use 0 to poll.',
        },
        steer: {
          type: 'string',
          description: 'Optional mid-turn steering instruction injected into the currently running turn.',
        },
        cancel: {
          type: 'boolean',
          description: 'Set true to interrupt and cancel the running StepCode job.',
        },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'stepcode_sessions',
    description: 'List active jobs and persistent StepCode threads, or read, compact, fork, or close a thread.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        ...origin, previewLimit: { type: 'integer', minimum: 1, maximum: 100 },
        action: {
          type: 'string',
          enum: ['list', 'preview', 'read', 'compact', 'fork', 'close'],
          default: 'list',
        },
        threadId: { type: 'string' },
        sessionKey: { type: 'string' },
        cwd: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'stepcode_read_slice',
    description:
      'Safely read any local text file by line range (UTF-8 / UTF-16LE / BOM aware) with bounded output and continuation line numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        ...origin, threadId: { type: 'string' }, maxBytes: { type: 'integer', minimum: 0, maximum: 49152 },
        path: { type: 'string', minLength: 1 },
        startLine: { type: 'integer', minimum: 1, default: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'stepcode_ui',
    description:
      'Get the panel link, current conversation access and active job summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        ...origin,
        conversationId: {
          type: 'string',
          description: 'Optional current Antigravity Conversation ID to inspect its switch state.',
        },
      },
      additionalProperties: false,
    },
  },
];

const hubClient = new HubClient({ role: 'mcp' });

// Start Control Hub promptly so the Floating Capsule appears even before the first tool call.
void hubClient.ensureHub().catch(() => {});

function writeResponse(payload) {
  process.stdout.write(JSON.stringify(payload).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n');
}

function toolOk(data) {
  let text;
  if (data.jobId && data.status !== 'running') text = [data.header, data.replyPreview, data.diffStat, data.error].filter(Boolean).join('\n');
  else if (data.models || data.messages || data.content) text = data.models ? 'Models: ' + data.models.length :
    data.messages ? 'Thread messages: ' + data.messages.length : data.content;
  else text = JSON.stringify(data);
  return {
    content: [{ type: 'text', text }],
    structuredContent: typeof data === 'object' && data !== null ? data : { result: data },
  };
}

function toolErr(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: [err.errorCode, err.message].filter(Boolean).join(' · ') }],
    structuredContent: { ok: false, error: err.message, errorCode: err.errorCode || 'REQUEST_FAILED', details: err.details },
  };
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'stepcode_models': {
      const qs = new URLSearchParams();
      for (const k of ['conversationId', 'windowId', 'draftId', 'pendingToken', 'cwd']) if (args[k] !== undefined) qs.set(k, String(args[k] ?? ''));
      const compact = args.forceRefresh ? false : (args.compact ?? true);
      if (args.forceRefresh) qs.set('force', '1');
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return hubClient.callApi((compact ? '/api/capability' : '/api/models') + suffix, { method: 'GET', timeoutMs: 25_000 });
    }
    case 'stepcode_run': {
      return hubClient.callApi('/api/run', { method: 'POST', body: args, timeoutMs: 145_000 });
    }
    case 'stepcode_wait': {
      return hubClient.callApi('/api/wait', { method: 'POST', body: args, timeoutMs: 145_000 });
    }
    case 'stepcode_sessions': {
      return hubClient.callApi('/api/thread', { method: 'POST', body: args, timeoutMs: 150_000 });
    }
    case 'stepcode_read_slice': {
      return hubClient.callApi('/api/read-slice', { method: 'POST', body: args });
    }
    case 'stepcode_ui': {
      const lease = await hubClient.ensureHub();
      const cid = args?.conversationId ? String(args.conversationId).trim() : '';
      const qs = new URLSearchParams({ limit: '10', view: 'monitor' });
      for (const k of ['conversationId', 'windowId', 'draftId', 'cwd']) if (args[k] !== undefined) qs.set(k, String(args[k] ?? ''));
      const state = await hubClient.callApi(`/api/state?${qs.toString()}`, { method: 'GET', timeoutMs: 15_000 });
      const allActiveJobs = Array.isArray(state.activeJobs) ? state.activeJobs : [];
      const activeJobs = cid ? allActiveJobs.filter((job) => job.conversationId === cid) : allActiveJobs;
      return {
        sidecarLink: 'sidecar://agy-stepcode-bridge/panel/',
        hubPid: lease.pid,
        stepcodeAccess: state.stepcodeAccess,
        settings: state.settings,
        effectiveDefaults: state.effectiveDefaults,
        activeJobs,
        otherActiveJobsCount: state.otherWindowActiveCount,
        quota: state.quota,
      };
    }
    default:
      throw new Error('Unknown StepCode Bridge tool');
  }
}

async function handleJsonRpc(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
    writeResponse({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request' } });
    return;
  }
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05';
      if (hasId) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          },
        });
      }
      return;
    }

    if (method === 'notifications/initialized' || method === 'initialized') {
      return;
    }

    if (method === 'ping') {
      if (hasId) writeResponse({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      if (hasId) writeResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const res = await handleToolCall(toolName, toolArgs);
        if (hasId) writeResponse({ jsonrpc: '2.0', id, result: toolOk(res) });
      } catch (err) {
        if (hasId) writeResponse({ jsonrpc: '2.0', id, result: toolErr(err) });
      }
      return;
    }

    if (hasId) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' },
      });
    }
  } catch (err) {
    if (hasId) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || 'Internal error' },
      });
    }
  }
}

let stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuf += chunk;
  const lines = stdinBuf.split(/\r?\n/);
  stdinBuf = lines.pop() ?? '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      void handleJsonRpc(msg);
    } catch {
      writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
    }
  }
});

function cleanupAndExit() {
  hubClient.unregisterClient();
  process.exit(0);
}

process.stdin.on('end', cleanupAndExit);
process.stdin.on('close', cleanupAndExit);
process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);
