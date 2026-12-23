// Zero-dependency Ethereum crypto for Aibnbc20 voucher signing, Workers-safe:
// keccak256 (Keccak-f1600), SHA-256 + HMAC-SHA256 (pure JS), secp256k1 ECDSA
// sign/recover (RFC 6979), EIP-712. No Buffer, no node:crypto — only
// Uint8Array / TextEncoder / BigInt, so it runs unchanged on Cloudflare
// Workers and Node >= 18. Port of ../mcp-server/crypto.js; same vectors.

const enc = new TextEncoder();
export const utf8 = (s) => enc.encode(String(s));
export function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
export const bytesToHex = (b) =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function hexToBytes(hex) {
  const h = String(hex).replace(/^0x/, "");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const toBytes = (data) => (typeof data === "string" ? utf8(data) : data);

// ---------------- SHA-256 (pure JS; Workers WebCrypto is async-only) ----------------
const SHA_K = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
export function sha256(data) {
  const input = toBytes(data);
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const msg = new Uint8Array(paddedLen);
  msg.set(input);
  msg[input.length] = 0x80;
  const dv = new DataView(msg.buffer);
  dv.setUint32(paddedLen - 4, bitLen >>> 0);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 2 ** 32));
  let h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15] >>> 3);
      const s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2] >>> 10);
      w[i] = (w[i-16] + s0 + w[i-7] + s1) >>> 0;
    }
    let [a,b,c,d,e,f,g,hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA_K[i] + w[i]) >>> 0;
      const S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh=g; g=f; f=e; e=(d+t1)>>>0; d=c; c=b; b=a; a=(t1+t2)>>>0;
    }
    h = h.map((v,i) => (v + [a,b,c,d,e,f,g,hh][i]) >>> 0);
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  h.forEach((v,i) => odv.setUint32(i * 4, v));
  return out;
}
export const sha256Hex = (data) => bytesToHex(sha256(data));
function hmacSha256(key, data) {
  let k = key.length > 64 ? sha256(key) : key;
  const ipad = new Uint8Array(64).fill(0x36), opad = new Uint8Array(64).fill(0x5c);
  for (let i = 0; i < k.length; i++) { ipad[i] ^= k[i]; opad[i] ^= k[i]; }
  return sha256(concatBytes(opad, sha256(concatBytes(ipad, data))));
}

// ---------------- keccak256 ----------------
const RC = [
  0x0000000000000001n,0x0000000000008082n,0x800000000000808an,0x8000000080008000n,
  0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,0x8000000000008009n,
  0x000000000000008an,0x0000000000000088n,0x0000000080008009n,0x000000008000000an,
  0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,
  0x8000000000008002n,0x8000000000000080n,0x000000000000800an,0x800000008000000an,
  0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,0x8000000080008008n];
const ROT = [0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const PI = [0,10,20,5,15,16,1,11,21,6,7,17,2,12,22,23,8,18,3,13,14,24,9,19,4];
const MASK64 = (1n << 64n) - 1n;
const rotl = (x, n) => n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64;

function keccakF(state) {
  for (let round = 0; round < 24; round++) {
    const C = [], D = [];
    for (let x = 0; x < 5; x++) C[x] = state[x] ^ state[x+5] ^ state[x+10] ^ state[x+15] ^ state[x+20];
    for (let x = 0; x < 5; x++) D[x] = C[(x+4)%5] ^ rotl(C[(x+1)%5], 1);
    for (let i = 0; i < 25; i++) state[i] ^= D[i % 5];
    const B = new Array(25);
    for (let i = 0; i < 25; i++) B[PI[i]] = rotl(state[i], ROT[i]);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) {
      const i = x + 5*y;
      state[i] = B[i] ^ ((~B[(x+1)%5 + 5*y] & MASK64) & B[(x+2)%5 + 5*y]);
    }
    state[0] ^= RC[round];
  }
}

export function keccak256(data) {
  const input = toBytes(data);
  const rate = 136; // 1088 bits for 256-bit output
  const state = new Array(25).fill(0n);
  const padded = new Uint8Array(Math.ceil((input.length + 1) / rate) * rate);
  padded.set(input);
  padded[input.length] ^= 0x01;               // keccak pad10*1 (not sha3 0x06)
  padded[padded.length - 1] ^= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[off + i*8 + j]);
      state[i] ^= lane;
    }
    keccakF(state);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i];
    for (let j = 0; j < 8; j++) { out[i*8+j] = Number(lane & 0xffn); lane >>= 8n; }
  }
  return out;
}
export const keccak256Hex = (data) => "0x" + bytesToHex(keccak256(data));

// ---------------- secp256k1 ----------------
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};
const mod = (a, m = P) => ((a % m) + m) % m;
function modInv(a, m = P) {
  let [old_r, r] = [mod(a, m), m], [old_s, s] = [1n, 0n];
  while (r !== 0n) { const q = old_r / r; [old_r, r] = [r, old_r - q*r]; [old_s, s] = [s, old_s - q*s]; }
  return mod(old_s, m);
}
function pointAdd(a, b) {
  if (!a) return b; if (!b) return a;
  if (a.x === b.x && mod(a.y + b.y) === 0n) return null;
  const lambda = a.x === b.x && a.y === b.y
    ? mod(3n * a.x * a.x * modInv(2n * a.y))
    : mod((b.y - a.y) * modInv(b.x - a.x));
  const x = mod(lambda * lambda - a.x - b.x);
  return { x, y: mod(lambda * (a.x - x) - a.y) };
}
function pointMul(k, point = G) {
  let result = null, addend = point;
  k = mod(k, N);
  while (k > 0n) { if (k & 1n) result = pointAdd(result, addend); addend = pointAdd(addend, addend); k >>= 1n; }
  return result;
}
const bigToBytes32 = (v) => hexToBytes(v.toString(16).padStart(64, "0"));
export function privateKeyToAddress(privHex) {
  const pub = pointMul(BigInt(privHex));
  const hash = keccak256(concatBytes(bigToBytes32(pub.x), bigToBytes32(pub.y)));
  return "0x" + bytesToHex(hash.subarray(12));
}

// RFC 6979 deterministic k (HMAC-SHA256), as Ethereum signers use.
function deterministicK(priv, digest) {
  const bx = bigToBytes32(priv);
  let bh = digest.slice();
  const z = BigInt("0x" + bytesToHex(bh));
  if (z >= N) bh = bigToBytes32(z - N);
  let v = new Uint8Array(32).fill(0x01), k = new Uint8Array(32).fill(0x00);
  k = hmacSha256(k, concatBytes(v, new Uint8Array([0x00]), bx, bh));
  v = hmacSha256(k, v);
  k = hmacSha256(k, concatBytes(v, new Uint8Array([0x01]), bx, bh));
  v = hmacSha256(k, v);
  for (;;) {
    v = hmacSha256(k, v);
    const candidate = BigInt("0x" + bytesToHex(v));
    if (candidate >= 1n && candidate < N) return candidate;
    k = hmacSha256(k, concatBytes(v, new Uint8Array([0x00])));
    v = hmacSha256(k, v);
  }
}

/// Sign a 32-byte digest. Returns {r, s, v, signature} with low-s, v in {27,28}.
export function signDigest(privHex, digest) {
  const priv = BigInt(privHex);
  const z = BigInt("0x" + bytesToHex(digest));
  const k = deterministicK(priv, digest);
  const R = pointMul(k);
  const r = mod(R.x, N);
  let s = mod(modInv(k, N) * mod(z + r * priv, N), N);
  let v = 27 + Number(R.y & 1n);
  if (s > N / 2n) { s = N - s; v = v === 27 ? 28 : 27; }
  return {
    r: "0x" + r.toString(16).padStart(64, "0"),
    s: "0x" + s.toString(16).padStart(64, "0"),
    v,
    signature: "0x" + bytesToHex(concatBytes(bigToBytes32(r), bigToBytes32(s), new Uint8Array([v]))),
  };
}

/// Recover signer address from digest + 65-byte signature (mirrors ecrecover).
export function recoverAddress(digest, signatureHex) {
  const sig = hexToBytes(signatureHex);
  const r = BigInt("0x" + bytesToHex(sig.subarray(0, 32)));
  const s = BigInt("0x" + bytesToHex(sig.subarray(32, 64)));
  const v = sig[64];
  const x = r; // recovery id 0/1 only (v 27/28), x = r
  const ySq = mod(x * x * x + 7n);
  let y = 1n, base = ySq, exp = (P + 1n) / 4n; // p % 4 == 3
  while (exp > 0n) { if (exp & 1n) y = mod(y * base); base = mod(base * base); exp >>= 1n; }
  if (Number(y & 1n) !== v - 27) y = P - y;
  const R = { x, y };
  const z = BigInt("0x" + bytesToHex(digest));
  const rInv = modInv(r, N);
  const Q = pointAdd(pointMul(mod(-z * rInv, N)), pointMul(mod(s * rInv, N), R));
  const hash = keccak256(concatBytes(bigToBytes32(Q.x), bigToBytes32(Q.y)));
  return "0x" + bytesToHex(hash.subarray(12));
}

// ---------------- EIP-712 voucher ----------------
export const VOUCHER_TYPE_STRING =
  "Voucher(uint256 inscriptionId,address wallet,uint256 amount,bytes32 xHash,uint256 expiry,uint256 nonce)";
const DOMAIN_TYPE_STRING =
  "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";

const word = (v) => bigToBytes32(BigInt(v)); // uint256 / address / bytes32-as-int safe for our fields
function bytes32Word(hex) {
  const b = hexToBytes(String(hex).replace(/^0x/, "").padStart(64, "0"));
  if (b.length !== 32) throw new Error("bytes32 field must be 32 bytes");
  return b;
}

export function voucherDigest({ chainId, contractAddress, voucher }) {
  const domainSeparator = keccak256(concatBytes(
    keccak256(DOMAIN_TYPE_STRING),
    keccak256("Aibnbc20"),
    keccak256("1"),
    word(chainId),
    word(contractAddress),
  ));
  const structHash = keccak256(concatBytes(
    keccak256(VOUCHER_TYPE_STRING),
    word(voucher.inscriptionId),
    word(voucher.wallet),
    word(voucher.amount), // wei (1000 * 1e18)
    bytes32Word(voucher.xHash),
    word(voucher.expiry),
    word(voucher.nonce),
  ));
  return keccak256(concatBytes(new Uint8Array([0x19, 0x01]), domainSeparator, structHash));
}

export function signVoucher(privHex, chainId, contractAddress, voucher) {
  const digest = voucherDigest({ chainId, contractAddress, voucher });
  return { digest: "0x" + bytesToHex(digest), ...signDigest(privHex, digest) };
}
