// Aibnbc20 MCP server — MVP, zero dependencies, Node >= 18.
// Streamable-HTTP-style JSON-RPC over POST /mcp, like the airc-20/agentc-20 clones.
// Tools: mint_start, mint_step, get_stats, get_market.
//
// Auth stub: Authorization: Bearer <token>. In production the token is issued
// after X OAuth and bound to the X account id (identity = sha256(token) here;
// swap in the real xHash from the OAuth session). If MCP_TOKENS env is set
// (comma-separated allowlist), only those tokens are accepted; otherwise any
// non-empty bearer token works (local dev only).
//
// Env knobs:
//   PORT              default 8787
//   STEP_PACING_MS    min ms between steps of one inscription (default 45000)
//   BASE_STEPS        steps in epoch 1 (default 20, +2 per epoch)
//   STATE_FILE        optional JSON persistence path
//   MCP_TOKENS        optional comma-separated bearer allowlist
//   RATE_LIMIT_PER_MIN per-token request cap (default 120)
//   OPERATOR_SIGNER_PRIVATE_KEY  voucher signer key (server secret, never in
//                                chat/git). Its address must equal the
//                                contract's operator(). Needs NO BNB balance.
//   CONTRACT_ADDRESS    deployed Aibnbc20Inscriptions address (EIP-712 domain)
//   CHAIN_ID            default 56 (BNB Chain); 97 = BSC testnet
//   VOUCHER_TTL_DAYS    voucher validity (default 30); get_voucher re-issues
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
//                       optional free external state store (Upstash Redis
//                       REST). REQUIRED on hosts with ephemeral disks
//                       (Render free): mint state survives sleep/restart.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { keccak256Hex, privateKeyToAddress, signVoucher } from "./crypto.js";

const PORT = Number(process.env.PORT || 8787);
const STEP_PACING_MS = Number(process.env.STEP_PACING_MS || 45_000);
const BASE_STEPS = Number(process.env.BASE_STEPS || 20);
const STATE_FILE = process.env.STATE_FILE || "";
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN || 120);
const SIGNER_KEY = process.env.OPERATOR_SIGNER_PRIVATE_KEY || "";
const CONTRACT_ADDRESS = process.env.CONTRACT_ADDRESS || "";
const CHAIN_ID = Number(process.env.CHAIN_ID || 56);
const VOUCHER_TTL_MS = Number(process.env.VOUCHER_TTL_DAYS || 30) * 24 * 60 * 60 * 1000;
const TOKEN_ALLOWLIST = (process.env.MCP_TOKENS || "").split(",").map(s => s.trim()).filter(Boolean);

const MAX_INSCRIPTIONS = 21_000;
const AMOUNT_PER_INSCRIPTION = 1_000;
const EPOCH_SIZE = 3_000;
const BATCH_MAX = 10;
const DAILY_MAX = 30;
const INSCRIPTION_TTL_MS = 48 * 60 * 60 * 1000;

// ---------------- state ----------------
let state = {
  nextId: 0,               // next inscription id to reserve
  inscriptions: {},        // id -> {id, owner, wallet, epoch, stepsTotal, stepsDone, status, startedAt, lastStepAt, completedAt}
  daily: {},               // identity -> {day: "2026-12-24", started: n}
};
if (STATE_FILE && fs.existsSync(STATE_FILE)) {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) }; } catch {}
}
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || "";
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
let persistTimer = null;
function persist() {
  if (STATE_FILE) {
    fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(state));
    fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
  }
  if (UPSTASH_URL && UPSTASH_TOKEN) {
    // Debounced snapshot to Upstash (free tier REST). State is small
    // (<=21k inscriptions); one key, overwritten.
    clearTimeout(persistTimer);
    persistTimer = setTimeout(async () => {
      try {
        await fetch(`${UPSTASH_URL}/set/aibnbc20-state`, {
          method: "POST",
          headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify(JSON.stringify(state)),
        });
      } catch (e) { console.error("[state] upstash save failed:", e.message); }
    }, 500);
  }
}
async function loadExternalState() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  try {
    const r = await fetch(`${UPSTASH_URL}/get/aibnbc20-state`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
    });
    const { result } = await r.json();
    if (result) {
      state = { ...state, ...JSON.parse(result) };
      console.log(`[state] restored from Upstash: nextId=${state.nextId}`);
    }
  } catch (e) { console.error("[state] upstash load failed:", e.message); }
}

const epochOf = (id) => Math.min(7, Math.floor(id / EPOCH_SIZE) + 1);
const stepsForEpoch = (epoch) => BASE_STEPS + 2 * (epoch - 1);
const todayUTC = () => new Date().toISOString().slice(0, 10);

function counts() {
  let started = 0, complete = 0;
  for (const ins of Object.values(state.inscriptions)) {
    if (ins.status === "complete") complete++;
    else if (ins.status === "in_progress") started++;
  }
  return { started, complete, reserved: state.nextId, remaining: MAX_INSCRIPTIONS - state.nextId };
}

function expireStale(now) {
  // Recycle slots of inscriptions not finished within 48h.
  // MVP simplification: mark expired; id is NOT reused (numbers stay unique),
  // but the daily slot is not refunded. Production: requeue expired ids.
  for (const ins of Object.values(state.inscriptions)) {
    if (ins.status === "in_progress" && now - ins.startedAt > INSCRIPTION_TTL_MS) {
      ins.status = "expired";
    }
  }
}

// Serialize mint_start so concurrent rushes cannot overshoot the cap.
let mintQueue = Promise.resolve();
function withMintLock(fn) {
  const run = mintQueue.then(fn, fn);
  mintQueue = run.then(() => {}, () => {});
  return run;
}

// ---------------- voucher issuance (operator pays zero gas) ----------------
// On completion the server signs an EIP-712 voucher off-chain; the user
// submits claimWithVoucher(voucher, signature) paying their own BNB gas.
function issueVoucher(identity, ins) {
  if (!ins.wallet) return { voucher: null, voucher_error: "no wallet bound to inscription; restart with wallet" };
  if (!SIGNER_KEY || !CONTRACT_ADDRESS)
    return { voucher: null, voucher_error: "voucher signing not configured (OPERATOR_SIGNER_PRIVATE_KEY / CONTRACT_ADDRESS unset); claim opens after deploy" };
  const voucher = {
    inscriptionId: ins.id,
    wallet: ins.wallet,
    amount: (BigInt(AMOUNT_PER_INSCRIPTION) * 10n ** 18n).toString(),
    xHash: keccak256Hex(identity), // identity = sha256(token) stub; prod: keccak256(X account id)
    expiry: Math.floor((Date.now() + VOUCHER_TTL_MS) / 1000),
    nonce: BigInt("0x" + crypto.randomBytes(8).toString("hex")).toString(),
  };
  const { signature, digest } = signVoucher(SIGNER_KEY, CHAIN_ID, CONTRACT_ADDRESS, voucher);
  return {
    voucher, signature, digest,
    contract_address: CONTRACT_ADDRESS, chain_id: CHAIN_ID,
    operator_signer: privateKeyToAddress(SIGNER_KEY),
    claim_instructions:
      "Call claimWithVoucher(voucher, signature) on the contract from any wallet; " +
      "you pay the BNB gas (~cents), 1,000 aibnbc mints to voucher.wallet. " +
      "Voucher expires at voucher.expiry (unix seconds); call get_voucher to re-issue.",
  };
}

function toolGetVoucher(identity, args) {
  const id = Number(args?.inscription_id);
  const ins = state.inscriptions[id];
  if (!ins) return err(`inscription ${id} not found`);
  if (ins.owner !== identity) return err("inscription belongs to another X account");
  if (ins.status !== "complete") return err("inscription not complete yet; finish mint_step first");
  return ok({ inscription: publicInscription(ins), ...issueVoucher(identity, ins) });
}

// ---------------- tools ----------------
function toolMintStart(identity, args) {
  const count = Math.floor(Number(args?.count ?? 1));
  const wallet = String(args?.wallet ?? "");
  if (!Number.isFinite(count) || count < 1 || count > BATCH_MAX)
    return err(`count must be 1..${BATCH_MAX}`);
  if (wallet && !/^0x[0-9a-fA-F]{40}$/.test(wallet))
    return err("wallet must be a BNB Chain address (0x + 40 hex)");

  const now = Date.now();
  expireStale(now);

  const day = todayUTC();
  const daily = state.daily[identity]?.day === day
    ? state.daily[identity]
    : (state.daily[identity] = { day, started: 0 });
  if (daily.started + count > DAILY_MAX)
    return err(`daily limit: ${daily.started}/${DAILY_MAX} started today for this X account`);

  if (state.nextId + count > MAX_INSCRIPTIONS)
    return err(`supply cap reached: ${MAX_INSCRIPTIONS - state.nextId} inscription(s) left`);

  const created = [];
  for (let i = 0; i < count; i++) {
    const id = state.nextId++;
    const epoch = epochOf(id);
    const ins = {
      id, owner: identity, wallet: wallet || null, epoch,
      stepsTotal: stepsForEpoch(epoch), stepsDone: 0,
      status: "in_progress", startedAt: now, lastStepAt: 0, completedAt: null,
      nonce: crypto.randomBytes(8).toString("hex"),
    };
    state.inscriptions[id] = ins;
    created.push(publicInscription(ins));
  }
  daily.started += count;
  persist();
  return ok({
    started: created,
    message: `Started ${count} inscription(s). Call mint_step for each id; one step every ${Math.round(STEP_PACING_MS / 1000)}s.`,
    daily_started: daily.started, daily_max: DAILY_MAX,
  });
}

function toolMintStep(identity, args) {
  const id = Number(args?.inscription_id);
  const ins = state.inscriptions[id];
  if (!ins) return err(`inscription ${id} not found`);
  if (ins.owner !== identity) return err("inscription belongs to another X account");
  if (ins.status === "complete")
    return ok({ inscription: publicInscription(ins), message: "already complete" });
  if (ins.status === "expired")
    return err("inscription expired (48h deadline); start a new one");

  const now = Date.now();
  const wait = ins.lastStepAt + STEP_PACING_MS - now;
  if (ins.lastStepAt && wait > 0)
    return ok({
      inscription: publicInscription(ins), accepted: false,
      retry_after_ms: wait,
      message: `Too fast. Wait ${Math.ceil(wait / 1000)}s, then call mint_step again.`,
    });

  ins.stepsDone += 1;
  ins.lastStepAt = now;
  ins.nonce = crypto.randomBytes(8).toString("hex"); // per-step challenge nonce
  let message = `Step ${ins.stepsDone}/${ins.stepsTotal} done.`;
  if (ins.stepsDone >= ins.stepsTotal) {
    ins.status = "complete";
    ins.completedAt = now;
    message = `Inscription #${ins.id} complete: ${AMOUNT_PER_INSCRIPTION} aibnbc. Claim it on BNB Chain with the signed voucher below (you pay the gas, ~cents).`;
    console.log(`[settlement] voucher issued id=${ins.id} wallet=${ins.wallet} epoch=${ins.epoch}`);
  }
  persist();
  const extra = ins.status === "complete" ? issueVoucher(identity, ins) : {};
  return ok({ inscription: publicInscription(ins), accepted: true, message, ...extra });
}

function toolGetStats() {
  expireStale(Date.now());
  const c = counts();
  const epoch = epochOf(Math.min(state.nextId, MAX_INSCRIPTIONS - 1));
  return ok({
    project: "Aibnbc20", ticker: "aibnbc", chain: "BNB Chain",
    supply_aibnbc: MAX_INSCRIPTIONS * AMOUNT_PER_INSCRIPTION,
    amount_per_inscription: AMOUNT_PER_INSCRIPTION,
    inscriptions_total: MAX_INSCRIPTIONS,
    inscriptions_reserved: c.reserved,
    inscriptions_in_progress: c.started,
    inscriptions_complete: c.complete,
    inscriptions_remaining: c.remaining,
    current_epoch: epoch,
    steps_in_current_epoch: stepsForEpoch(epoch),
    step_pacing_seconds: STEP_PACING_MS / 1000,
    batch_max: BATCH_MAX, daily_max: DAILY_MAX,
    mint_open: c.remaining > 0,
  });
}

function toolGetMarket() {
  return ok({
    market: null,
    message: "No market yet. aibnbc is claimable as a BEP-20 token; a DEX pool or internal marketplace may be created later. Nothing is promised.",
    floor_bnb: null, listings: 0, volume_24h_bnb: 0,
  });
}

function publicInscription(ins) {
  return {
    inscription_id: ins.id, epoch: ins.epoch, status: ins.status,
    steps_done: ins.stepsDone, steps_total: ins.stepsTotal,
    amount_aibnbc: AMOUNT_PER_INSCRIPTION, wallet: ins.wallet,
    step_nonce: ins.nonce,
  };
}
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const err = (message) => ({ isError: true, content: [{ type: "text", text: message }] });

const TOOLS = [
  { name: "mint_start", description: "Start minting Aibnbc20 inscriptions (1,000 aibnbc each). Batch max 10, daily max 30 per X account.", inputSchema: { type: "object", properties: { count: { type: "integer", minimum: 1, maximum: BATCH_MAX }, wallet: { type: "string", description: "BNB Chain wallet address 0x..." } }, required: ["count"] } },
  { name: "mint_step", description: "Do the next timed work step for an in-progress inscription. Respect retry_after_ms.", inputSchema: { type: "object", properties: { inscription_id: { type: "integer" } }, required: ["inscription_id"] } },
  { name: "get_stats", description: "Supply, epoch, progress and limits for Aibnbc20.", inputSchema: { type: "object", properties: {} } },
  { name: "get_voucher", description: "Get (or re-issue) the signed EIP-712 claim voucher for a completed inscription. Submit claimWithVoucher on-chain, paying your own gas.", inputSchema: { type: "object", properties: { inscription_id: { type: "integer" } }, required: ["inscription_id"] } },
  { name: "get_market", description: "Secondary market status (may be none).", inputSchema: { type: "object", properties: {} } },
];

// ---------------- http / json-rpc ----------------
const rateBuckets = new Map(); // identity -> [timestamps]
function rateLimited(identity) {
  const now = Date.now();
  const arr = (rateBuckets.get(identity) || []).filter(t => now - t < 60_000);
  arr.push(now);
  rateBuckets.set(identity, arr);
  return arr.length > RATE_LIMIT_PER_MIN;
}

function identityFrom(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;
  if (TOKEN_ALLOWLIST.length && !TOKEN_ALLOWLIST.includes(token)) return null;
  // Production: map token -> X account id via OAuth session store.
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 32);
}

async function handleRpc(req, body) {
  const { id, method, params } = body || {};
  const reply = (result) => ({ jsonrpc: "2.0", id: id ?? null, result });
  const replyErr = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  if (method === "initialize")
    return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "aibnbc-20", version: "0.1.0" } });
  if (method === "notifications/initialized") return null;
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: TOOLS });

  if (method === "tools/call") {
    const identity = identityFrom(req);
    if (!identity) return replyErr(-32001, "unauthorized: Bearer token required (sign in with X first)");
    if (rateLimited(identity)) return replyErr(-32029, "rate limited: slow down");
    const name = params?.name;
    const args = params?.arguments || {};
    switch (name) {
      case "mint_start": return reply(await withMintLock(() => toolMintStart(identity, args)));
      case "mint_step": return reply(toolMintStep(identity, args));
      case "get_stats": return reply(toolGetStats());
      case "get_voucher": return reply(toolGetVoucher(identity, args));
      case "get_market": return reply(toolGetMarket());
      default: return replyErr(-32602, `unknown tool: ${name}`);
    }
  }
  return replyErr(-32601, `unknown method: ${method}`);
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  if (req.method === "GET" && (req.url === "/stats" || req.url === "/")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(toolGetStats().structuredContent, null, 2));
  }
  if (req.method === "GET" && (req.url === "/landing" || req.url === "/app")) {
    try {
      const html = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    } catch { res.writeHead(404); return res.end("landing not bundled"); }
  }
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.method === "POST" && req.url === "/mcp") {
    let raw = "";
    req.on("data", c => { raw += c; if (raw.length > 1_000_000) req.destroy(); });
    req.on("end", async () => {
      let body;
      try { body = JSON.parse(raw); }
      catch { res.writeHead(400, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })); }
      const out = await handleRpc(req, body);
      if (out === null) { res.writeHead(202); return res.end(); }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    });
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

await loadExternalState();
server.listen(PORT, () => console.log(`Aibnbc20 MCP server on http://localhost:${PORT}  (POST /mcp, GET /stats, pacing ${STEP_PACING_MS}ms)`));
