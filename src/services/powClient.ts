/**
 * Browser-side self-hosted Proof-of-Work (PoW) solver and fetch helper.
 * Uses a compact, zero-dependency SHA-256 implementation so it works reliably
 * across all browsers, HTTP/HTTPS contexts, and Russian networks without external CDNs.
 */

export type ClientPowScope = 'auth' | 'login' | 'feedback' | 'general';

export interface ClientPowChallenge {
  version: 1;
  algorithm: 'SHA-256';
  salt: string;
  difficulty: number;
  expiresAt: number;
  scope: ClientPowScope;
  signature: string;
}

export interface ClientPowSolution {
  version: 1;
  salt: string;
  nonce: number;
  difficulty: number;
  expiresAt: number;
  scope: ClientPowScope;
  signature: string;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const W_SCRATCH = new Uint32Array(64);
const MSG_SCRATCH = new Uint8Array(128);

/**
 * Fast, allocation-free SHA-256 for short ASCII strings (salt:nonce, <= 119 bytes),
 * returning the number of leading zero bits directly.
 */
export function sha256LeadingZeroBitsAscii(asciiInput: string): number {
  const len = asciiInput.length;
  const totalLen = len + 9 <= 64 ? 64 : 128;

  MSG_SCRATCH.fill(0, 0, totalLen);
  for (let i = 0; i < len; i += 1) {
    MSG_SCRATCH[i] = asciiInput.charCodeAt(i) & 0xff;
  }
  MSG_SCRATCH[len] = 0x80;

  const bitLen = len * 8;
  MSG_SCRATCH[totalLen - 4] = (bitLen >>> 24) & 0xff;
  MSG_SCRATCH[totalLen - 3] = (bitLen >>> 16) & 0xff;
  MSG_SCRATCH[totalLen - 2] = (bitLen >>> 8) & 0xff;
  MSG_SCRATCH[totalLen - 1] = bitLen & 0xff;

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      W_SCRATCH[i] =
        ((MSG_SCRATCH[j] << 24) |
          (MSG_SCRATCH[j + 1] << 16) |
          (MSG_SCRATCH[j + 2] << 8) |
          MSG_SCRATCH[j + 3]) >>>
        0;
    }

    for (let i = 16; i < 64; i += 1) {
      const w15 = W_SCRATCH[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = W_SCRATCH[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W_SCRATCH[i] = (W_SCRATCH[i - 16] + s0 + W_SCRATCH[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + W_SCRATCH[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return Math.clz32(h0);
}

function toBase64Url(jsonStr: string): string {
  if (typeof btoa === 'function') {
    return btoa(jsonStr).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  return Buffer.from(jsonStr, 'utf8').toString('base64url');
}

/**
 * Solves a PoW challenge asynchronously in small slices so the browser UI never stutters.
 */
export async function solveClientPowChallenge(
  challenge: ClientPowChallenge,
  options?: { chunkSize?: number; maxIterations?: number }
): Promise<ClientPowSolution> {
  const chunkSize = options?.chunkSize ?? 4096;
  const maxIterations = options?.maxIterations ?? 10_000_000;
  const prefix = `${challenge.salt}:`;
  const targetBits = challenge.difficulty;

  let nonce = 0;
  while (nonce < maxIterations) {
    const end = Math.min(nonce + chunkSize, maxIterations);
    for (; nonce < end; nonce += 1) {
      if (sha256LeadingZeroBitsAscii(`${prefix}${nonce}`) >= targetBits) {
        return {
          version: 1,
          salt: challenge.salt,
          nonce,
          difficulty: challenge.difficulty,
          expiresAt: challenge.expiresAt,
          scope: challenge.scope,
          signature: challenge.signature,
        };
      }
    }
    // Yield to browser paint/event loop between chunks
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  throw new Error('Не удалось завершить проверку безопасности. Попробуйте ещё раз.');
}

export function encodeClientPowSolution(solution: ClientPowSolution): string {
  return toBase64Url(JSON.stringify(solution));
}

/**
 * Requests a fresh challenge from BFF/Server and returns the encoded X-Botik-Pow token.
 */
export async function acquirePowToken(scope: ClientPowScope): Promise<string | null> {
  try {
    const res = await fetch(`/api/security/pow-challenge?scope=${encodeURIComponent(scope)}`, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    if (!json?.success || !json?.challenge) return null;
    const solution = await solveClientPowChallenge(json.challenge as ClientPowChallenge);
    return encodeClientPowSolution(solution);
  } catch (err) {
    console.warn('[PowClient] Challenge acquisition failed:', err);
    return null;
  }
}

/**
 * Performs a fetch with an automatically solved X-Botik-Pow header.
 * If the server responds with POW_REQUIRED (e.g. stale/expired challenge), automatically retries once.
 */
export async function fetchWithPow(
  url: string,
  init: RequestInit,
  scope: ClientPowScope
): Promise<Response> {
  const execute = async (): Promise<Response> => {
    const token = await acquirePowToken(scope);
    const headers = new Headers(init.headers || {});
    if (token) {
      headers.set('X-Botik-Pow', token);
    }
    return fetch(url, {
      ...init,
      headers,
    });
  };

  const firstRes = await execute();
  if (firstRes.status === 403) {
    try {
      const cloned = firstRes.clone();
      const body = await cloned.json().catch(() => null);
      if (body && body.code === 'POW_REQUIRED') {
        return execute();
      }
    } catch {
      // ignore clone/parse error and return first response
    }
  }
  return firstRes;
}
