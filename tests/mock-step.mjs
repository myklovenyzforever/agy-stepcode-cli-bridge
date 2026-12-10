import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const home = process.env.STEP_TEST_HOME;
if (!home || home !== process.env.STEPCODE_HOME) throw new Error('An isolated test home is required');
const args = process.argv.slice(2);
const log = (op, extra) => appendFileSync(join(home, 'events.jsonl'), JSON.stringify({ pid: process.pid, op, ...extra }) + '\n');
log('launch', { flags: args, preset: process.env.STEP_PERMISSION_PRESET, approval: process.env.STEP_APPROVAL_MODE,
  nonInteractive: process.env.STEP_NON_INTERACTIVE_APPROVAL, hasGlobalKey: Boolean(process.env.STEP_API_KEY) });
let session, model, level, turn, statsDelay = 0;
const dialogs = new Map();
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\r\n');
const response = (req, data = {}) => send({ type: 'response', id: req.id, command: req.type, success: true, data });
const save = () => writeFileSync(session.file, JSON.stringify(session), 'utf8');
const emptyStats = () => ({
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  cost: 0,
  contextUsage: { tokens: 0, contextWindow: 1_000_000, percent: 0 },
});
const reset = (messages = []) => {
  const id = randomUUID();
  session = { id, file: join(home, id + '.jsonl'), messages: [...messages], stats: emptyStats() };
  save();
};
reset();
function ask(method, fields) {
  const id = randomUUID();
  return new Promise((done) => {
    dialogs.set(id, done);
    send({ type: 'extension_ui_request', id, method, ...fields });
  });
}
const assistant = (content, stopReason) => ({
  role: 'assistant', content: [{ type: 'text', text: content }, { type: 'thinking', thinking: '已检查' }], stopReason,
  usage: { input: 12, output: 4, totalTokens: 16 },
});
function finish(text, reason = 'stop', failure) {
  if (!turn) return;
  const msg = assistant(text, reason);
  if (reason === 'error') msg.errorMessage = process.env.STEP_TEST_PRIVATE;
  session.messages.push(msg);
  session.stats ||= emptyStats();
  session.stats.tokens.input += 12;
  session.stats.tokens.output += 4;
  session.stats.tokens.total += 16;
  session.stats.cost += 0.1;
  session.stats.contextUsage = {
    tokens: session.stats.tokens.total,
    contextWindow: 1_000_000,
    percent: session.stats.tokens.total / 1_000_000 * 100,
  };
  save();
  if (!turn.fallback) send({ type: 'message_end', message: msg });
  send({ type: 'agent_end', messageCount: 1, willRetry: false });
  send({ type: 'agent_settled', ...(failure ? { failure } : {}) });
  turn = null;
}

async function prompt(req) {
  const message = req.message;
  if (message.includes('[wait-for-start]')) {
    while (!existsSync(join(home, 'accept-prompt'))) await delay(15);
  }
  const phaseMode = message.includes('[phase]');
  const pause = (ms) => phaseMode ? delay(ms) : Promise.resolve();
  session.messages.push({ role: 'user', content: message });
  turn = { message, fallback: message.includes('[fallback]') };
  response(req);
  send({ type: 'agent_start' });
  send({ type: 'message_start', message: { role: 'assistant' } });
  if (phaseMode) {
    send({ type: 'extension_ui_request', id: randomUUID(), method: 'setStatus', statusText: '' });
    await pause(60);
  }
  const confirm = await ask('confirm', {});
  if (!turn) return;
  const choice = await ask('select', { options: ['Deny','Allow once'] });
  if (!turn) return;
  for (const method of ['input','editor']) {
    const answer = await ask(method, {});
    if (!answer.cancelled) throw new Error('Expected dialog cancellation');
    if (!turn) return;
  }
  send({ type: 'extension_ui_request', id: randomUUID(), method: 'notify', message: 'ready' });
  const delta = (type, value) => send({ type: 'message_update', assistantMessageEvent: { type, delta: value } });
  await pause(80);
  delta('thinking_delta', '检查中');
  await pause(80);
  if (!turn.fallback) {
    const line = Buffer.from(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '流\u2028式\u2029示例' } }) + '\n');
    const cut = line.indexOf(Buffer.from('流')) + 1;
    process.stdout.write(line.subarray(0, cut));
    process.stdout.write(line.subarray(cut));
  }
  await pause(80);
  delta('toolcall_delta', '{"path":"sample.txt"}');
  send({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', id: 'tool-1', toolName: 'read' } });
  send({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'tool-1', args: { path: 'sample.txt' } });
  await pause(80);
  send({ type: 'tool_execution_update', toolName: 'read', toolCallId: 'tool-1', partialResult: { content: [{ type: 'text', text: 'partial' }] } });
  send({ type: 'tool_execution_end', toolName: 'read', toolCallId: 'tool-1', result: { content: [{ type: 'text', text: 'done' }] } });
  log('stream-ready', { model, level, confirmed: confirm.confirmed, answer: choice.value, cancelled: choice.cancelled, file: session.file, message });
  if (message.includes('[hold]')) { send({ type: 'agent_end', messageCount: 0, willRetry: true }); return; }
  if (message.includes('[error]')) return finish('', 'error');
  if (message.includes('[failure]')) return finish('partial', 'length', { message: 'incomplete turn' });
  if (message.includes('[private]')) return finish(process.env.STEP_TEST_PRIVATE);
  if (message.includes('[edit]') && args.includes('--approve')) {
    appendFileSync(join(process.cwd(), 'sample.txt'), '\nupdated by StepCode\n');
    send({ type: 'tool_execution_end', toolName: 'edit', toolCallId: randomUUID(), result: { content: [{ type: 'text', text: 'updated' }] } });
  }
  if (message.includes('[untracked]')) writeFileSync(join(process.cwd(), 'untracked.txt'), 'x'.repeat(10_000));
  if (message.includes('[large]')) return finish('0123456789'.repeat(6000));
  if (phaseMode) statsDelay = 120;
  finish(`完成\u2028${model.modelId} ${level}\n${message}`);
}

async function handle(req) {
  if (req.type === 'extension_ui_response') {
    const done = dialogs.get(req.id);
    if (!done) throw new Error('Unexpected extension response');
    dialogs.delete(req.id); done(req); return;
  }
  log(req.type);
  if (req.type === process.env.STEP_TEST_TIMEOUT_COMMAND) return;
  switch (req.type) {
    case 'get_state':
      if (turn?.message.includes('[silent]')) return;
      while (!existsSync(join(home, 'ready'))) await delay(30);
      return response(req, { sessionFile: session.file, sessionId: session.id, messageCount: session.messages.length });
    case 'get_available_models':
      return response(req, { models: [
        { id: 'step-5', provider: 'stepfun', name: 'Step 5', reasoning: true, contextWindow: 131072, headers: { Authorization: process.env.STEP_TEST_PRIVATE } },
        { id: 'rpc-only', provider: 'stepfun', reasoning: false },
      ] });
    case 'set_model': model = { provider: req.provider, modelId: req.modelId }; return response(req, model);
    case 'set_thinking_level': level = req.level; return response(req);
    case 'new_session': reset(); return response(req, { cancelled: false });
    case 'switch_session': session = JSON.parse(readFileSync(req.sessionPath, 'utf8')); return response(req, { cancelled: false });
    case 'get_messages': return response(req, { messages: session.messages });
    case 'compact': return response(req, { summary: 'compacted' });
    case 'clone': reset(session.messages); return response(req, { cancelled: false });
    case 'prompt': return prompt(req);
    case 'steer':
      if (turn?.message.includes('[disconnect]')) return process.exit(0);
      response(req);
      if (turn && !turn.message.includes('[keep-running]')) finish(`收到 ${req.message}`);
      return;
    case 'clear_queue': return response(req);
    case 'abort': response(req); finish('已停止', 'aborted'); return;
    case 'get_last_assistant_text': return response(req, { text: session.messages.at(-1)?.content?.[0]?.text });
    case 'get_session_stats': {
      if (statsDelay) {
        const wait = statsDelay;
        statsDelay = 0;
        await delay(wait);
      }
      session.stats ||= emptyStats();
      return response(req, { sessionId: session.id, sessionFile: session.file,
        tokens: session.stats.tokens, cost: session.stats.cost, contextUsage: session.stats.contextUsage });
    }
    default: send({ type: 'response', id: req.id, success: false, error: 'unsupported command' });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const records = buffer.split('\n');
  buffer = records.pop();
  for (const line of records) if (line.trim()) void handle(JSON.parse(line));
});
process.stdin.on('end', () => process.exit(0));
