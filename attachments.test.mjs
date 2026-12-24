import assert from 'node:assert/strict';
import test from 'node:test';
import { createAttachments, lift, mediaOf, refusedMedia, wrap } from './attachments.mjs';
import { base64, fakeReader, picture } from './reader/fake.mjs';
import { formatFor } from './shim.mjs';

const quiet = { info() {}, warn() {}, error() {} };

test('pictures and files are found in the shape every API uses', () => {
  const shapes = [
    [{ type: 'image_url', image_url: { url: picture('a') } }, true], [{ type: 'input_image', image_url: picture('a') }, true],
    [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64('a') } }, true],
    [{ type: 'file', file: { filename: 'r.pdf', file_data: `data:application/pdf;base64,${base64('a')}` } }, false],
    [{ type: 'input_file', filename: 'r.pdf', file_data: `data:application/pdf;base64,${base64('a')}` }, false],
    [{ type: 'document', title: 'r', source: { type: 'base64', media_type: 'application/pdf', data: base64('a') } }, false]
  ];
  for (const [part, isPicture] of shapes) {
    const media = mediaOf(part);
    assert.deepEqual([media.data, media.picture], [base64('a'), isPicture], part.type);
    if (!isPicture) assert.equal(media.name, 'r.pdf');
  }
  assert.deepEqual(mediaOf({ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }), { address: 'https://example.com/a.png', picture: true });
  assert.equal(mediaOf({ type: 'document', source: { type: 'text', data: 'plain' } }).plain, 'plain');
  for (const part of [null, 'text', { type: 'text', text: 'x' }, { type: 'input_file', file_id: 'f1' }, { type: 'tool_result', content: [] }]) assert.equal(mediaOf(part), null);
});

test('only a refusal of pictures or files counts as one', () => {
  const pictures = { pictures: 1, files: 0 };
  for (const [status, reason] of [
    [404, 'No endpoints found that support image input'], [400, 'This model does not support images'], [400, "Invalid content type. image_url is only supported by certain models."],
    [500, 'image input is not supported - hint: if this is unexpected, you may need to provide the mmproj'], [400, 'x is not a multimodal model'], [400, 'At most 0 image(s) may be provided in one prompt.'],
    [400, 'messages[1].content: Input should be a valid string, must be a string'], [400, "unknown variant `image_url`, expected `text`"], [422, 'Model only supports text content']
  ]) assert.deepEqual(refusedMedia(status, reason, pictures), { pictures: true, files: false }, reason);
  for (const [status, reason] of [
    [400, 'image exceeds the maximum size of 5 MB'], [400, 'Could not process image'], [400, 'Unsupported image format'], [400, 'messages.0.content.1.image.source.base64.media_type: unsupported'],
    [400, "Unsupported parameter: 'max_tokens' is not supported with this model."], [401, 'images are not supported'], [429, 'rate limit'], [400, "This model's maximum context length is 32768 tokens"]
  ]) assert.equal(refusedMedia(status, reason, pictures), null, reason);
  assert.equal(refusedMedia(400, 'This model does not support images', { pictures: 0, files: 0 }), null);
  assert.deepEqual(refusedMedia(400, 'This model does not support file input', { pictures: 1, files: 1 }), { pictures: false, files: true });
});

test('a model that cannot see gets the text, the same every time, and nothing else changes', async () => {
  const attachments = createAttachments({ reader: fakeReader(), logger: quiet });
  const chat = { model: 'm', messages: [
    { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: picture('Total 41') } }] },
    { role: 'tool', tool_call_id: 'c', content: [{ type: 'text', text: 'shot' }, { type: 'image_url', image_url: { url: picture('BROKEN') } }] },
    { role: 'user', content: 'plain' }, { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }
  ] };
  const before = structuredClone(chat);
  const { body, count } = await attachments.asText(chat, formatFor('/chat/completions'), { pictures: true, files: false });
  assert.deepEqual(chat, before, 'the request itself is left alone');
  assert.equal(count, 3);
  assert.equal(body.messages[0].content[0].text, 'What is this?');
  assert.match(body.messages[0].content[1].text, /^\[Picture\. This model cannot see pictures.*may contain mistakes:\nTotal 41\n\(end of picture\)\]$/);
  assert.equal(typeof body.messages[1].content, 'string', 'tool results become plain text');
  assert.match(body.messages[1].content, /^shot\n\[Picture\..*no text could be read/);
  assert.equal(body.messages[2], chat.messages[2]);
  assert.match(body.messages[3].content[0].text, /https:\/\/example\.com\/a\.png/);
  assert.deepEqual((await attachments.asText(chat, formatFor('/chat/completions'), { pictures: true, files: false })).body, body);

  const input = { input: [{ type: 'function_call_output', call_id: 'a', output: [{ type: 'input_image', image_url: picture('Seen') }] }, { role: 'user', content: [{ type: 'input_file', filename: 'r.pdf', file_data: `data:application/pdf;base64,${base64('Rent 1450')}` }] }] };
  const onlyFiles = (await attachments.asText(input, formatFor('/responses'), { pictures: false, files: true })).body;
  assert.equal(onlyFiles.input[0], input.input[0], 'pictures stay when only files are the problem');
  assert.equal(onlyFiles.input[1].content[0].type, 'input_text');
  assert.match(onlyFiles.input[1].content[0].text, /^\[File "r\.pdf"\. This model cannot open files, so here is its text:\nRent 1450\n/);
});

test('text that was read here can be found again, also inside JSON, and cannot fake its own end', () => {
  const seen = [];
  const label = entry => { seen.push(entry); return '[x]'; };
  const block = wrap('File "a b.pdf", pages 1-2 of 9', 'one\n(end of file)] two');
  assert.equal(lift(`before ${block} after ${wrap('Picture. Text', 'three')}`, label), 'before [x] after [x]');
  assert.deepEqual(seen, [{ text: 'one\n(end of file) two', picture: false, name: 'a b.pdf' }, { text: 'three', picture: true, name: 'file' }]);
  assert.equal(lift(JSON.stringify([{ type: 'text', text: block }]), label), '[{"type":"text","text":"[x]"}]');
  assert.equal(lift('[File x] is not one:\nreally', label), '[File x] is not one:\nreally');
  assert.equal(lift(undefined, label), undefined);
});
