import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { childInput } from '../src/core/messages.ts';
import { RunHistory } from '../src/runs.ts';
import { MAIN_GUIDANCE } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { cleanTitle, createWindowTitler, titleEvidence } from '../src/window-title.ts';
import { fixtureProvider } from './fixtures/rpc-provider.ts';
import { removeDir } from './support.ts';

const user = (content: UserMessage['content']): UserMessage => ({ role: 'user', content, timestamp: 1 });
const image = { type: 'image', data: 'YWJj', mimeType: 'image/png' } as const;

test('initial titles use the actual opener and only send images to a vision compactor', () => {
  const messages = [user(MAIN_GUIDANCE + 'Not a user request'), user([{ type: 'text', text: '\n\n[Image resized]' }, image]), user('Later topic')];
  assert.equal(titleEvidence(messages, 'initial', false), undefined);
  assert.deepEqual(titleEvidence(messages, 'initial', true), [{ type: 'text', text: 'USER:\n' }, image]);
  const mixed = user([{ type: 'text', text: 'UI bug\n\n[Image resized]' }, image]);
  assert.deepEqual(titleEvidence([mixed], 'initial', false), [{ type: 'text', text: 'USER:\nUI bug' }]);
});

test('regeneration budgets for the opener and recent exchanges without views, tools or thinking', () => {
  const first = user(childInput({ view: '<chat>\n0+1|secret memory\n</chat>', task: 'Keep the opener' }));
  const assistant: AssistantMessage = { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret idea' },
    { type: 'toolCall', name: 'read', id: 'abc', arguments: { path: 'secret path' } }, { type: 'text', text: 'A useful finding' }],
    model: 'model', provider: 'provider', api: 'openai-completions', stopReason: 'toolUse', timestamp: 2, usage: emptyUsage() };
  const evidence = titleEvidence([first, user('old topic'), ...Array.from({ length: 8 }, () => user('xyz'.repeat(1000))), assistant,
    { role: 'toolResult', timestamp: 3, isError: false, toolName: 'read', toolCallId: 'abc', content: [{ type: 'text', text: 'secret result' }] },
    user('New scope')], 'regenerate', true);
  assert.ok(typeof evidence === 'string' && evidence.length <= 8000);
  assert.match(evidence, /^USER:\nKeep the opener/);
  assert.match(evidence, /ASSISTANT:\nA useful finding\n\nUSER:\nNew scope$/);
  assert.doesNotMatch(evidence, /secret|old topic/);
});

test('titles fit on one line and cannot close a report prefix', () => {
  assert.equal(cleanTitle(' “  Fix   [sidebar] layout!”\nExtra detail'), 'Fix sidebar layout');
  assert.equal(cleanTitle('[] ...'), '');
  assert.equal(cleanTitle('a'.repeat(200)).length, 128);
});

test('a late model response does not resurrect a deleted run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-title-'));
  try {
    const history = new RunHistory(dir), file = join(dir, 'chat.jsonl');
    writeFileSync(file, JSON.stringify({ type: 'message', message: user('A topic') }) + '\n');
    history.save({ id: 'abc', task: 'A topic', connected: true, sessionFile: file, cwd: dir, model: 'fixture', thinking: 'off',
      state: 'completed', guidance: [], depth: 1, started: 0, parentSession: 'main' });
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', fixtureProvider([], () => { history.remove('abc'); return 'A title'; }));
    const generate = createWindowTitler(history, new ModelRegistry(runtime), () => ({ provider: 'fixture', model: 'fixture', thinking: 'off' }), () => {}, dir);
    assert.equal(await generate('abc', { mode: 'initial' }, new AbortController().signal), undefined);
    assert.equal(history.records.has('abc'), false);
    assert.equal(new RunHistory(dir).records.has('abc'), false);
  } finally { removeDir(dir); }
});
