import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codexView } from '../src/core/cache.ts';

const view = `<chat>\n${'0+1|note: a line with a bird 🦉\n'.repeat(700)}</chat>`;
const request = (text: string) => ({ input: [
  { role: 'developer', content: 'instructions' },
  { role: 'user', content: [{ type: 'input_text', text }, { type: 'input_text', text: '\n\nquestion' }, { type: 'input_image', image_url: 'example' }] },
  { role: 'assistant', content: 'previous reply' }, { role: 'user', content: 'next question' },
] });

test('Codex gets a stable user-message boundary without moving the question, images or later history', () => {
  const heads = [view, view.replace('</chat>', '700+1|talk: new line\n</chat>')].map(text => {
    const body = request(text);
    const result = codexView(body, text) as { input: { content: { text: string }[] }[] };
    const head = result.input[1].content[0].text;
    assert.ok(head.endsWith('\n') && head.length >= 8192);
    const expected = request(text.slice(head.length));
    expected.input.splice(1, 0, { role: 'user', content: [{ type: 'input_text', text: head }] });
    assert.deepEqual(result, expected);
    assert.deepEqual(body, request(text));
    assert.equal(codexView(result, text), result);
    return head;
  });
  assert.equal(heads[0], heads[1]);
});

test('short views and unexpected payloads are left alone', () => {
  const short = '<chat>\n\n</chat>';
  const small = request(short);
  assert.equal(codexView(small, short), small);
  for (const body of [undefined, {}, { input: [] }, request(view + 'extra'), request('ordinary user input')])
    assert.equal(codexView(body, view), body);
});
