/**
 * Build an RFC 8216 implicit 128-bit big-endian IV from an HLS media sequence
 * number.
 */
export function buildSequenceIv(sequenceNumber: number): Uint8Array {
  if (!Number.isSafeInteger(sequenceNumber) || sequenceNumber < 0) {
    throw new RangeError(`Invalid HLS sequence number: ${sequenceNumber}`);
  }

  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  view.setBigUint64(8, BigInt(sequenceNumber), false);
  return iv;
}

/**
 * Parse a 16-byte AES-128 IV hex string (with or without a `0x` / `0X` prefix).
 */
export function parseHexIv(hex: string): Uint8Array {
  const normalized =
    hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;

  if (!/^[0-9a-fA-F]{32}$/.test(normalized)) {
    throw new Error(
      'Invalid AES-128 IV hex string: expected 32 hexadecimal characters',
    );
  }

  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    iv[i] = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return iv;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  // Copy into a dedicated ArrayBuffer-backed Uint8Array so Web Crypto satisfies
  // strict BufferSource typing and handles subarrays safely.
  return new Uint8Array(bytes);
}

/**
 * Decrypt an AES-128-CBC encrypted HLS media segment using Web Crypto.
 */
export async function decryptAes128Segment(
  encrypted: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array,
): Promise<Uint8Array> {
  if (keyBytes.byteLength !== 16) {
    throw new Error(
      `Invalid AES-128 key length: expected 16 bytes, got ${keyBytes.byteLength}`,
    );
  }
  if (iv.byteLength !== 16) {
    throw new Error(
      `Invalid AES-128 IV length: expected 16 bytes, got ${iv.byteLength}`,
    );
  }

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBufferView(keyBytes),
    { name: 'AES-CBC' },
    false,
    ['decrypt'],
  );

  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: toArrayBufferView(iv) },
    cryptoKey,
    toArrayBufferView(encrypted),
  );

  return new Uint8Array(decrypted);
}
