// Zero-dependency Ethereum crypto for Aibnbc20 voucher signing:
// keccak256 (Keccak-f1600), secp256k1 ECDSA sign/recover (RFC 6979), EIP-712.
// Node's crypto has sha3-256 (NIST) but NOT keccak, and no raw secp256k1
// sign-by-digest, hence this file. Verified by smoke-test vectors + forge test.

import crypto from "node:crypto";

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
  const input = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const rate = 136; // 1088 bits for 256-bit output
  const state = new Array(25).fill(0n);
  const padded = Buffer.alloc(Math.ceil((input.length + 1) / rate) * rate);
  input.copy(padded);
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
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i];
    for (let j = 0; j < 8; j++) { out[i*8+j] = Number(lane & 0xffn); lane >>= 8n; }
  }
  return out;
}
export const keccak256Hex = (data) => "0x" + keccak256(data).toString("hex");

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
const bigToBuf32 = (v) => Buffer.from(v.toString(16).padStart(64, "0"), "hex");
export function privateKeyToAddress(privHex) {
  const pub = pointMul(BigInt(privHex));
  const hash = keccak256(Buffer.concat([bigToBuf32(pub.x), bigToBuf32(pub.y)]));
  return "0x" + hash.subarray(12).toString("hex");
}

// RFC 6979 deterministic k (HMAC-SHA256), as Ethereum signers use.
function deterministicK(priv, digest) {
  const bx = bigToBuf32(priv);
  let bh = Buffer.from(digest);
  const z = BigInt("0x" + bh.toString("hex"));
  if (z >= N) bh = bigToBuf32(z - N);
  let v = Buffer.alloc(32, 0x01), k = Buffer.alloc(32, 0x00);
  const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
  k = hmac(k, Buffer.concat([v, Buffer.from([0x00]), bx, bh]));
  v = hmac(k, v);
  k = hmac(k, Buffer.concat([v, Buffer.from([0x01]), bx, bh]));
  v = hmac(k, v);
  for (;;) {
    v = hmac(k, v);
    const candidate = BigInt("0x" + v.toString("hex"));
    if (candidate >= 1n && candidate < N) return candidate;
    k = hmac(k, Buffer.concat([v, Buffer.from([0x00])]));
    v = hmac(k, v);
  }
}

/// Sign a 32-byte digest. Returns {r, s, v, signature} with low-s, v in {27,28}.
export function signDigest(privHex, digest) {
  const priv = BigInt(privHex);
  const z = BigInt("0x" + Buffer.from(digest).toString("hex"));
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
    signature: "0x" + Buffer.concat([bigToBuf32(r), bigToBuf32(s), Buffer.from([v])]).toString("hex"),
  };
}

/// Recover signer address from digest + 65-byte signature (mirrors ecrecover).
export function recoverAddress(digest, signatureHex) {
  const sig = Buffer.from(signatureHex.replace(/^0x/, ""), "hex");
  const r = BigInt("0x" + sig.subarray(0, 32).toString("hex"));
  const s = BigInt("0x" + sig.subarray(32, 64).toString("hex"));
  const v = sig[64];
  const x = r; // recovery id 0/1 only (v 27/28), x = r
  const ySq = mod(x * x * x + 7n);
  let y = 1n, base = ySq, exp = (P + 1n) / 4n; // p % 4 == 3
  while (exp > 0n) { if (exp & 1n) y = mod(y * base); base = mod(base * base); exp >>= 1n; }
  if (Number(y & 1n) !== v - 27) y = P - y;
  const R = { x, y };
  const z = BigInt("0x" + Buffer.from(digest).toString("hex"));
  const rInv = modInv(r, N);
  const Q = pointAdd(pointMul(mod(-z * rInv, N)), pointMul(mod(s * rInv, N), R));
  const hash = keccak256(Buffer.concat([bigToBuf32(Q.x), bigToBuf32(Q.y)]));
  return "0x" + hash.subarray(12).toString("hex");
}

// ---------------- EIP-712 voucher ----------------
export const VOUCHER_TYPE_STRING =
  "Voucher(uint256 inscriptionId,address wallet,uint256 amount,bytes32 xHash,uint256 expiry,uint256 nonce)";
const DOMAIN_TYPE_STRING =
  "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";

const word = (v) => bigToBuf32(BigInt(v)); // uint256 / address / bytes32-as-int safe for our fields
function bytes32Word(hex) {
  const b = Buffer.from(String(hex).replace(/^0x/, "").padStart(64, "0"), "hex");
  if (b.length !== 32) throw new Error("bytes32 field must be 32 bytes");
  return b;
}

export function voucherDigest({ chainId, contractAddress, voucher }) {
  const domainSeparator = keccak256(Buffer.concat([
    keccak256(DOMAIN_TYPE_STRING),
    keccak256("Aibnbc20"),
    keccak256("1"),
    word(chainId),
    word(contractAddress),
  ]));
  const structHash = keccak256(Buffer.concat([
    keccak256(VOUCHER_TYPE_STRING),
    word(voucher.inscriptionId),
    word(voucher.wallet),
    word(voucher.amount), // wei (1000 * 1e18)
    bytes32Word(voucher.xHash),
    word(voucher.expiry),
    word(voucher.nonce),
  ]));
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSeparator, structHash]));
}

export function signVoucher(privHex, chainId, contractAddress, voucher) {
  const digest = voucherDigest({ chainId, contractAddress, voucher });
  return { digest: "0x" + digest.toString("hex"), ...signDigest(privHex, digest) };
}
