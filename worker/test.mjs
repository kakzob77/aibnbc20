// Local test for the Workers port: direct fetch-handler calls with mocked
// KV + env (no wrangler/miniflare needed). Run: node worker/test.mjs
import worker from "./worker.js";
import { keccak256Hex, sha256Hex, privateKeyToAddress, recoverAddress, hexToBytes } from "./crypto.js";

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "ok" : "FAIL"} - ${name}${extra ? " " + extra : ""}`);
  if (!cond) failures++;
};

// --- crypto vectors (must match Node mcp-server/crypto.js) ---
check("keccak256('')", keccak256Hex("") ===
  "0x c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470".replace(" ", ""));
check("sha256('abc')", sha256Hex("abc") ===
  "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
const TEST_KEY = "0x" + "11".repeat(32); // test-only signer
const signer = privateKeyToAddress(TEST_KEY);
check("signer address derived", /^0x[0-9a-f]{40}$/.test(signer), signer);

// --- mocked KV + env ---
const kvStore = new Map();
const env = {
  AIBNBC_STATE: {
    get: async (k) => kvStore.get(k) ?? null,
    put: async (k, v) => { kvStore.set(k, v); },
  },
  OPERATOR_SIGNER_PRIVATE_KEY: TEST_KEY,
  CONTRACT_ADDRESS: "0x000000000000000000000000000000000000dEaD",
  CHAIN_ID: "56",
  STEP_PACING_MS: "0", // no pacing in test
  MCP_TOKENS: "test-token",
};
const call = async (path, { method = "GET", body, token } = {}) => {
  const res = await worker.fetch(new Request("https://aibnbc20.workers.dev" + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
};
const rpc = (method, params, token = "test-token") =>
  call("/mcp", { method: "POST", token, body: { jsonrpc: "2.0", id: 1, method, params } });
const tool = async (name, args, token) => {
  const r = await rpc("tools/call", { name, arguments: args }, token);
  return r.body.result;
};

// --- routes ---
const health = await call("/health");
check("GET /health", health.status === 200 && health.body.ok === true);
const landing = await call("/");
check("GET / serves dashboard", landing.status === 200 && landing.text.includes("Aibnbc20"),
  `(${landing.text.length} chars)`);
const landing2 = await call("/landing");
check("GET /landing serves dashboard", landing2.status === 200 && landing2.text === landing.text);

const list = await rpc("tools/list", {});
const names = list.body.result.tools.map((t) => t.name);
check("tools/list has 5 tools", JSON.stringify(names) ===
  JSON.stringify(["mint_start", "mint_step", "get_stats", "get_voucher", "get_market"]), names.join(","));

const noAuth = await rpc("tools/call", { name: "get_stats", arguments: {} }, "wrong-token");
check("bad token rejected", noAuth.body.error?.code === -32001);

// --- mint flow: 20 steps to completion ---
const wallet = "0x1234567890AbcdEF1234567890aBcdef12345678";
const start = await tool("mint_start", { count: 1, wallet });
const ins0 = start.structuredContent.started[0];
check("mint_start -> inscription #0 epoch 1, 20 steps",
  ins0.inscription_id === 0 && ins0.epoch === 1 && ins0.steps_total === 20);

let last;
for (let i = 1; i <= 20; i++) {
  last = await tool("mint_step", { inscription_id: 0 });
  if (!last.structuredContent.accepted) { check(`step ${i} accepted`, false); break; }
}
const done = last.structuredContent;
check("completed in exactly 20 steps", done.inscription.status === "complete" &&
  done.inscription.steps_done === 20);
check("voucher issued on completion", !!done.voucher && !!done.signature &&
  done.voucher.inscriptionId === 0 && done.voucher.wallet === wallet &&
  done.voucher.amount === (1000n * 10n ** 18n).toString());
const recovered = recoverAddress(hexToBytes(done.digest), done.signature);
check("voucher signature recovers operator signer", recovered === signer, recovered);
check("operator_signer field matches", done.operator_signer === signer);

// --- get_voucher re-issue + stats + market ---
const reissue = await tool("get_voucher", { inscription_id: 0 });
check("get_voucher re-issues", !!reissue.structuredContent.signature);
const stats = await call("/stats");
check("GET /stats correct", stats.body.inscriptions_complete === 1 &&
  stats.body.inscriptions_reserved === 1 && stats.body.inscriptions_remaining === 20999 &&
  stats.body.supply_aibnbc === 21000000 && stats.body.current_epoch === 1,
  JSON.stringify({ complete: stats.body.inscriptions_complete, remaining: stats.body.inscriptions_remaining }));
const statsTool = await tool("get_stats", {});
check("get_stats tool matches /stats", statsTool.structuredContent.inscriptions_complete === 1);
const market = await tool("get_market", {});
check("get_market honest null", market.structuredContent.market === null);
check("state persisted to KV", kvStore.has("state") &&
  JSON.parse(kvStore.get("state")).nextId === 1);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nWORKER TEST PASSED");
process.exit(failures ? 1 : 0);
