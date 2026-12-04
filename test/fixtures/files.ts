// Small real files for the attachment tests.
import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { classify, type FileCache, type LocalFile } from '../../src/client/attachments.ts';

function crc32(buf: Buffer): number {
  let crc = ~0;
  for (const byte of buf) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return ~crc >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A valid PNG of the given size, filled with one colour. */
export function png(width = 2, height = 2): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x7f)]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

export const pdf = (): Buffer =>
  Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

/** Bytes that are neither text nor a kind Claude can be shown. */
export const binary = (size = 64): Buffer => Buffer.from(Array.from({ length: size }, (_, i) => (i * 37) % 256));

/** A file as the sender's app holds it after the page handed it over. */
export function localFile(cache: FileCache, roomId: string, name: string, bytes: Buffer, smaller?: Buffer): LocalFile {
  const id = randomUUID();
  const what = classify(bytes);
  const file: LocalFile = { id, name, kind: what.kind, mediaType: what.mediaType, size: bytes.length, file: cache.write(roomId, id, bytes) };
  if (smaller) file.smaller = { file: cache.write(roomId, id, smaller, '.smaller'), mediaType: classify(smaller).mediaType! };
  return file;
}

/** A shell command that writes these exact bytes to a file, for images that have no base64 program. */
export const writeBytes = (bytes: Buffer, path: string): string => `printf '${[...bytes].map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('')}' > ${path}`;
