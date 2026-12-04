import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DIRECT, FileCache, classify, composePrompt, whyNotShown } from '../src/client/attachments.ts';
import { safeFileName, uploadPath } from '../src/protocol.ts';
import { binary, localFile as makeFile, pdf, png } from './fixtures/files.ts';

const cache = new FileCache(mkdtempSync(join(tmpdir(), 'mp-files-')));

const localFile = (name: string, bytes: Buffer, smaller?: Buffer) => makeFile(cache, 'room', name, bytes, smaller);

test('a file is recognised by its bytes, whatever it is called', () => {
  assert.deepEqual(classify(png()), { kind: 'image', mediaType: 'image/png' });
  assert.deepEqual(classify(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), { kind: 'image', mediaType: 'image/jpeg' });
  assert.deepEqual(classify(Buffer.from('GIF89a......')), { kind: 'image', mediaType: 'image/gif' });
  assert.deepEqual(classify(Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1')), { kind: 'image', mediaType: 'image/webp' });
  assert.equal(classify(pdf()).kind, 'pdf');
  assert.equal(classify(Buffer.from('name,qty\nwidget,3\n')).kind, 'text');
  assert.equal(classify(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).kind, 'text', 'an SVG is text, never a picture to show in the page');
  assert.equal(classify(binary()).kind, 'other');
  assert.equal(classify(Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0])).kind, 'other', 'a zip, which is what Office files are');
});

test('file names are reduced to characters that are safe in a path', () => {
  assert.equal(safeFileName('Q3 report (final).xlsx'), 'Q3_report_final_.xlsx');
  assert.equal(safeFileName('../../etc/passwd'), 'etc_passwd');
  assert.equal(safeFileName('.env'), 'env');
  assert.equal(safeFileName('résumé.pdf'), 'résumé.pdf');
  assert.equal(safeFileName(''), 'file');
  assert.equal(safeFileName(`${'a'.repeat(300)}.png`).length, 100);
  assert.equal(uploadPath({ id: 'ab12cd34-0000-4000-8000-000000000000', name: 'my data.csv' }), '/uploads/ab12/my_data.csv');
});

test('pictures and PDFs go to Claude as content, text is pasted in, and each is named', () => {
  const files = [localFile('shot.png', png()), localFile('spec.pdf', pdf()), localFile('notes.csv', Buffer.from('a,b\n1,2\n'))];
  const { text, blocks } = composePrompt('Alice', 'what do you make of these?', files, false);

  assert.match(text, /^\[Alice\]: what do you make of these\?\n\nAlice attached 3 files:/);
  assert.match(text, /- shot\.png: an image, shown below\.\n- spec\.pdf: a PDF, shown below\.\n- notes\.csv: a text file, pasted below\./);
  assert.match(text, /<attached-file name="notes\.csv">\na,b\n1,2\n\n<\/attached-file>$/);
  assert.ok(!text.includes('/uploads/'), 'a room that only talks has no container to mention');

  const [label, image, document] = blocks as { type: string; text?: string; title?: string; source?: { media_type: string; data: string } }[];
  assert.deepEqual(label, { type: 'text', text: 'shot.png:' });
  assert.equal(image!.type, 'image');
  assert.equal(image!.source!.media_type, 'image/png');
  assert.deepEqual(Buffer.from(image!.source!.data, 'base64'), png());
  assert.equal(document!.type, 'document');
  assert.equal(document!.title, 'spec.pdf');
  assert.equal(document!.source!.media_type, 'application/pdf');
});

test('a message with no files stays plain text, and one with only files says so', () => {
  assert.deepEqual(composePrompt('Bob', 'hello', [], true), { text: '[Bob]: hello', blocks: [] });
  assert.match(composePrompt('Bob', '', [localFile('a.png', png())], false).text, /^\[Bob\]: \(no message, only the attached files\)/);
});

test('Claude is shown the smaller copy of a large picture', () => {
  const big = localFile('photo.png', png(1200, 1200), png(8, 8));
  (big as { size: number }).size = DIRECT.imageBytes + 1;
  assert.equal(whyNotShown(big), null);
  const { text, blocks } = composePrompt('Alice', 'look', [big], false);
  assert.match(text, /photo\.png: an image, shown below\. You are looking at a smaller copy\./);
  assert.deepEqual(Buffer.from((blocks[1] as { source: { data: string } }).source.data, 'base64'), png(8, 8));

  delete big.smaller;
  assert.match(whyNotShown(big)!, /image over 3\.5 MB/);
});

test('in a room with a repository, every file is in the container and Claude is told where', () => {
  const sheet = localFile('budget.xlsx', binary(2048));
  const shot = localFile('shot.png', png());
  const { text, blocks } = composePrompt('Alice', 'total this up', [sheet, shot], true);
  assert.match(text, new RegExp(`- budget\\.xlsx \\(2 KB\\) is saved at /uploads/${sheet.id.slice(0, 4)}/budget\\.xlsx\\. It is not shown to you here because Claude can only be shown images, PDFs and text files; open it with your tools\\.`));
  assert.match(text, new RegExp(`- shot\\.png: an image, shown below\\. It is also saved at /uploads/${shot.id.slice(0, 4)}/shot\\.png\\.`));
  assert.equal(blocks.length, 2, 'only the picture is sent as content');
});
