// Smoke test: boots the MCP server on a test port with fast pacing,
// lists tools, mints 1 inscription end-to-end, checks stats + market.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const PORT = 8799;
const BASE = `http://localhost:${PORT}`;
const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "server.js");

// Well-known TEST signer key (private key = 1). Never use in production.
const TEST_SIGNER_KEY = "0x" + "0".repeat(63) + "1";
const TEST_SIGNER_ADDR = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const TEST_CONTRACT = "0x1111111111111111111111111111111111111111";
const child = spawn("node", [serverPath], {
  env: { ...process.env, PORT: String(PORT), STEP_PACING_MS: "10",
         OPERATOR_SIGNER_PRIVATE_KEY: TEST_SIGNER_KEY,
         CONTRACT_ADDRESS: TEST_CONTRACT, CHAIN_ID: "56" },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", d => process.stdout.write(`[server] ${d}`));
child.stderr.on("data", d => process.stderr.write(`[server-err] ${d}`));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let rpcId = 0;
async function rpc(method, params, token = "dev-token") {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return res.json();
}
const callTool = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  if (r.error) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.result;
};

function assert(cond, msg) { if (!cond) throw new Error("ASSERT FAILED: " + msg); console.log("  ok -", msg); }

try {
  // wait for health
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) break; } catch {}
    await sleep(100);
  }

  console.log("1) tools/list");
  const list = await rpc("tools/list", {});
  const names = list.result.tools.map(t => t.name);
  console.log("  tools:", names.join(", "));
  assert(names.join() === "mint_start,mint_step,get_stats,get_voucher,get_market", "all 5 tools present");

  console.log("2) unauthorized call is rejected");
  const noAuth = await fetch(`${BASE}/mcp`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "get_stats", arguments: {} } }),
  }).then(r => r.json());
  assert(noAuth.error?.code === -32001, "no-token call returns unauthorized");

  console.log("3) mint_start count=1");
  const wallet = "0x000000000000000000000000000000000000dEaD";
  const start = await callTool("mint_start", { count: 1, wallet });
  console.log(" ", start.content[0].text);
  const ins = start.structuredContent.started[0];
  assert(ins.inscription_id === 0 && ins.epoch === 1 && ins.steps_total === 20, "inscription #0, epoch 1, 20 steps");

  console.log("4) mint_step until complete (respecting pacing)");
  let done = false, steps = 0, completion = null;
  while (!done && steps < 100) {
    const r = await callTool("mint_step", { inscription_id: ins.inscription_id });
    const d = r.structuredContent;
    if (!d.accepted) { await sleep(d.retry_after_ms + 2); continue; }
    steps++;
    if (d.inscription.status === "complete") {
      done = true;
      completion = d;
      console.log(" ", d.message);
    } else {
      await sleep(12);
    }
  }
  assert(done && steps === 20, `completed in exactly 20 accepted steps (got ${steps})`);

  console.log("4b) voucher issued on completion + signature verifies");
  const { keccak256Hex, privateKeyToAddress, recoverAddress, voucherDigest } =
    await import("./crypto.js");
  assert(keccak256Hex("") === "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470", "keccak256 empty vector");
  assert(privateKeyToAddress(TEST_SIGNER_KEY) === TEST_SIGNER_ADDR, "signer address from test key");
  const v = completion.voucher;
  console.log("  voucher:", JSON.stringify(v));
  console.log("  signature:", completion.signature);
  assert(v && v.inscriptionId === 0 && v.wallet === wallet, "voucher binds inscription + wallet");
  assert(v.amount === (1000n * 10n ** 18n).toString(), "voucher amount 1000 aibnbc in wei");
  assert(/^0x[0-9a-f]{64}$/.test(v.xHash) && v.expiry > Date.now() / 1000, "voucher xHash + future expiry");
  const digest = voucherDigest({ chainId: 56, contractAddress: TEST_CONTRACT, voucher: v });
  assert("0x" + digest.toString("hex") === completion.digest, "EIP-712 digest matches server");
  assert(recoverAddress(digest, completion.signature) === TEST_SIGNER_ADDR,
    "ecrecover(signature) == operator signer (mirrors contract check)");
  const tampered = { ...v, wallet: "0x000000000000000000000000000000000000bEEF" };
  const tamperedDigest = voucherDigest({ chainId: 56, contractAddress: TEST_CONTRACT, voucher: tampered });
  assert(recoverAddress(tamperedDigest, completion.signature) !== TEST_SIGNER_ADDR,
    "tampered wallet does not verify");
  const reissued = (await callTool("get_voucher", { inscription_id: 0 })).structuredContent;
  assert(reissued.voucher && reissued.signature, "get_voucher re-issues a voucher");

  console.log("5) get_stats");
  const stats = (await callTool("get_stats", {})).structuredContent;
  console.log(" ", JSON.stringify(stats));
  assert(stats.inscriptions_complete === 1 && stats.inscriptions_remaining === 20_999, "stats: 1 complete, 20999 remaining");
  assert(stats.supply_aibnbc === 21_000_000, "supply 21,000,000 aibnbc");

  console.log("6) get_market");
  const market = (await callTool("get_market", {})).structuredContent;
  console.log(" ", market.message);
  assert(market.market === null, "no market yet, stated honestly");

  console.log("7) GET /stats (landing page feed)");
  const webStats = await fetch(`${BASE}/stats`).then(r => r.json());
  assert(webStats.inscriptions_complete === 1, "/stats reflects the mint");

  console.log("\nSMOKE TEST PASSED");
} catch (e) {
  console.error("\nSMOKE TEST FAILED:", e.message);
  process.exitCode = 1;
} finally {
  child.kill();
}
