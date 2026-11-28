import { describe, expect, it } from 'vitest';
import {
  buildSequenceIv,
  decryptAes128Segment,
  parseHexIv,
} from '../src/lib/aes128';

async function encryptAes128Cbc(
  plaintext: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(keyBytes),
    { name: 'AES-CBC' },
    false,
    ['encrypt'],
  );
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: Uint8Array.from(iv) },
    key,
    Uint8Array.from(plaintext),
  );
  return new Uint8Array(encrypted);
}

describe('buildSequenceIv', () => {
  it('produces a 16-byte big-endian Uint8Array for sequenceNumber 42', () => {
    const iv = buildSequenceIv(42);
    expect(iv).toBeInstanceOf(Uint8Array);
    expect(iv.length).toBe(16);
    expect(Array.from(iv)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 42,
    ]);
  });

  it('encodes larger sequence numbers > 32 bits accurately (e.g. 0x100000001)', () => {
    const iv = buildSequenceIv(0x100000001);
    expect(Array.from(iv)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1,
    ]);
  });

  it('rejects negative, non-integer, or unsafe sequence numbers', () => {
    expect(() => buildSequenceIv(-1)).toThrow();
    expect(() => buildSequenceIv(1.5)).toThrow();
    expect(() => buildSequenceIv(Number.NaN)).toThrow();
    expect(() => buildSequenceIv(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  });
});

describe('parseHexIv', () => {
  it('parses 32-char hex strings with and without 0x prefix', () => {
    const expected = new Uint8Array([
      0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
      0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
    ]);

    expect(parseHexIv('0x000102030405060708090a0b0c0d0e0f')).toEqual(expected);
    expect(parseHexIv('0X000102030405060708090A0B0C0D0E0F')).toEqual(expected);
    expect(parseHexIv('000102030405060708090a0b0c0d0e0f')).toEqual(expected);
  });

  it('rejects invalid hex lengths and non-hex characters', () => {
    expect(() => parseHexIv('0x0102')).toThrow();
    expect(() => parseHexIv('000102030405060708090a0b0c0d0e0fff')).toThrow();
    expect(() => parseHexIv('0x000102030405060708090a0b0c0d0e0g')).toThrow();
    expect(() => parseHexIv('')).toThrow();
  });
});

describe('decryptAes128Segment', () => {
  const keyBytes = new Uint8Array([
    0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
    0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
  ]);
  const plaintext = new TextEncoder().encode(
    'TS-segment-payload-with-arbitrary-length-0123456789!',
  );

  it('round-trips AES-CBC encrypted bytes using an explicit hex IV', async () => {
    const iv = parseHexIv('0x000102030405060708090a0b0c0d0e0f');
    const encrypted = await encryptAes128Cbc(plaintext, keyBytes, iv);

    const decrypted = await decryptAes128Segment(encrypted, keyBytes, iv);
    expect(decrypted).toEqual(plaintext);
  });

  it('round-trips AES-CBC encrypted bytes using a sequence IV', async () => {
    const iv = buildSequenceIv(42);
    const encrypted = await encryptAes128Cbc(plaintext, keyBytes, iv);

    const decrypted = await decryptAes128Segment(encrypted, keyBytes, iv);
    expect(decrypted).toEqual(plaintext);
  });

  it('rejects invalid key or IV lengths', async () => {
    const iv = buildSequenceIv(0);
    const encrypted = await encryptAes128Cbc(plaintext, keyBytes, iv);

    await expect(
      decryptAes128Segment(encrypted, new Uint8Array(8), iv),
    ).rejects.toThrow();
    await expect(
      decryptAes128Segment(encrypted, keyBytes, new Uint8Array(12)),
    ).rejects.toThrow();
  });
});
