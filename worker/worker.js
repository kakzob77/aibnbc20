// Aibnbc20 MCP server — Cloudflare Workers edition (free tier, no card).
// Same tools/semantics as ../mcp-server/server.js (Node), ported to a
// Workers fetch handler. State lives in Workers KV (binding AIBNBC_STATE),
// one JSON snapshot under key "state".
//
// Routes:
//   POST /mcp     JSON-RPC: initialize, ping, tools/list, tools/call
//                 tools: mint_start, mint_step, get_stats, get_market,
//                        get_voucher
//   GET  /stats   stats JSON (dashboard polls this)
//   GET  /health  {ok:true}
//   GET  / , /landing , /app   dashboard HTML (generated dashboard.js)
//
// Env (wrangler.toml [vars] for plain, `wrangler secret put` / dashboard
// secrets for the rest — never commit secret values):
//   OPERATOR_SIGNER_PRIVATE_KEY  voucher signer (secret; needs NO BNB)
//   CONTRACT_ADDRESS             deployed Aibnbc20Inscriptions (EIP-712)
//   CHAIN_ID                     default 56 (BNB Chain); 97 = testnet
//   MCP_TOKENS                   optional comma bearer allowlist (secret-ish)
//   STEP_PACING_MS               min ms between steps (default 45000)
//   BASE_STEPS                   epoch-1 steps (default 20, +2/epoch)
//   RATE_LIMIT_PER_MIN           per-token cap (default 120, best-effort)
//   VOUCHER_TTL_DAYS             default 30
//
// KV honesty note: KV is eventually consistent and has no transactions.
// Each mutating request does read-modify-write of the whole state snapshot,
// so two simultaneous mint_start calls in different isolates/regions can
// both read the same nextId and one write wins — under a launch rush that
// can lose/duplicate reservations. Mitigations here: pacing + daily caps
// bound the blast radius, contract enforces the hard supply cap and
// one-claim-per-inscription on-chain, and get_voucher re-issues. If rush
// traffic materialises, move state to a Durable Object (single-threaded,
// strongly consistent) — the tool logic below is already isolated for that.

import { keccak256Hex, privateKeyToAddress, signVoucher, sha256Hex, bytesToHex } from "./crypto.js";
import { DASHBOARD_HTML } from "./dashboard.js";

const MAX_INSCRIPTIONS = 21_000;
const AMOUNT_PER_INSCRIPTION = 1_000;
const EPOCH_SIZE = 3_000;
const BATCH_MAX = 10;
const DAILY_MAX = 30;
const INSCRIPTION_TTL_MS = 48 * 60 * 60 * 1000;
const STATE_KEY = "state";

function config(env) {
  return {
    stepPacingMs: Number(env.STEP_PACING_MS || 45_000),
    baseSteps: Number(env.BASE_STEPS || 20),
    rateLimitPerMin: Number(env.RATE_LIMIT_PER_MIN || 120),
    signerKey: env.OPERATOR_SIGNER_PRIVATE_KEY || "",
    contractAddress: env.CONTRACT_ADDRESS || "",
    chainId: Number(env.CHAIN_ID || 56),
    voucherTtlMs: Number(env.VOUCHER_TTL_DAYS || 30) * 24 * 60 * 60 * 1000,
    tokenAllowlist: (env.MCP_TOKENS || "").split(",").map((s) => s.trim()).filter(Boolean),
  };
}

const freshState = () => ({ nextId: 0, inscriptions: {}, daily: {} });

async function loadState(env) {
  if (!env.AIBNBC_STATE) return freshState(); // local/dev without binding
  const raw = await env.AIBNBC_STATE.get(STATE_KEY);
  if (!raw) return freshState();
  try { return { ...freshState(), ...JSON.parse(raw) }; }
  catch { return freshState(); }
}
async function saveState(env, state) {
  if (!env.AIBNBC_STATE) return;
  await env.AIBNBC_STATE.put(STATE_KEY, JSON.stringify(state));
}

const epochOf = (id) => Math.min(7, Math.floor(id / EPOCH_SIZE) + 1);
const stepsForEpoch = (cfg, epoch) => cfg.baseSteps + 2 * (epoch - 1);
const todayUTC = () => new Date().toISOString().slice(0, 10);
const randomHex8 = () => bytesToHex(crypto.getRandomValues(new Uint8Array(8)));

function counts(state) {
  let started = 0, complete = 0;
  for (const ins of Object.values(state.inscriptions)) {
    if (ins.status === "complete") complete++;
    else if (ins.status === "in_progress") started++;
  }
  return { started, complete, reserved: state.nextId, remaining: MAX_INSCRIPTIONS - state.nextId };
}

function expireStale(state, now) {
  for (const ins of Object.values(state.inscriptions)) {
    if (ins.status === "in_progress" && now - ins.startedAt > INSCRIPTION_TTL_MS)
      ins.status = "expired";
  }
}

// ---------------- voucher issuance (operator pays zero gas) ----------------
function issueVoucher(cfg, identity, ins) {
  if (!ins.wallet) return { voucher: null, voucher_error: "no wallet bound to inscription; restart with wallet" };
  if (!cfg.signerKey || !cfg.contractAddress)
    return { voucher: null, voucher_error: "voucher signing not configured (OPERATOR_SIGNER_PRIVATE_KEY / CONTRACT_ADDRESS unset); claim opens after deploy" };
  const voucher = {
    inscriptionId: ins.id,
    wallet: ins.wallet,
    amount: (BigInt(AMOUNT_PER_INSCRIPTION) * 10n ** 18n).toString(),
    xHash: keccak256Hex(identity), // identity = sha256(token) stub; prod: keccak256(X account id)
    expiry: Math.floor((Date.now() + cfg.voucherTtlMs) / 1000),
    nonce: BigInt("0x" + randomHex8()).toString(),
  };
  const { signature, digest } = signVoucher(cfg.signerKey, cfg.chainId, cfg.contractAddress, voucher);
  return {
    voucher, signature, digest,
    contract_address: cfg.contractAddress, chain_id: cfg.chainId,
    operator_signer: privateKeyToAddress(cfg.signerKey),
    claim_instructions:
      "Call claimWithVoucher(voucher, signature) on the contract from any wallet; " +
      "you pay the BNB gas (~cents), 1,000 aibnbc mints to voucher.wallet. " +
      "Voucher expires at voucher.expiry (unix seconds); call get_voucher to re-issue.",
  };
}

// ---------------- tools (mutate state; caller persists) ----------------
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const err = (message) => ({ isError: true, content: [{ type: "text", text: message }] });

function publicInscription(ins) {
  return {
    inscription_id: ins.id, epoch: ins.epoch, status: ins.status,
    steps_done: ins.stepsDone, steps_total: ins.stepsTotal,
    amount_aibnbc: AMOUNT_PER_INSCRIPTION, wallet: ins.wallet,
    step_nonce: ins.nonce,
  };
}

function toolMintStart(cfg, state, identity, args) {
  const count = Math.floor(Number(args?.count ?? 1));
  const wallet = String(args?.wallet ?? "");
  if (!Number.isFinite(count) || count < 1 || count > BATCH_MAX)
    return err(`count must be 1..${BATCH_MAX}`);
  if (wallet && !/^0x[0-9a-fA-F]{40}$/.test(wallet))
    return err("wallet must be a BNB Chain address (0x + 40 hex)");

  const now = Date.now();
  expireStale(state, now);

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
      stepsTotal: stepsForEpoch(cfg, epoch), stepsDone: 0,
      status: "in_progress", startedAt: now, lastStepAt: 0, completedAt: null,
      nonce: randomHex8(),
    };
    state.inscriptions[id] = ins;
    created.push(publicInscription(ins));
  }
  daily.started += count;
  return ok({
    started: created,
    message: `Started ${count} inscription(s). Call mint_step for each id; one step every ${Math.round(cfg.stepPacingMs / 1000)}s.`,
    daily_started: daily.started, daily_max: DAILY_MAX,
  });
}

function toolMintStep(cfg, state, identity, args) {
  const id = Number(args?.inscription_id);
  const ins = state.inscriptions[id];
  if (!ins) return err(`inscription ${id} not found`);
  if (ins.owner !== identity) return err("inscription belongs to another X account");
  if (ins.status === "complete")
    return ok({ inscription: publicInscription(ins), message: "already complete" });
  if (ins.status === "expired")
    return err("inscription expired (48h deadline); start a new one");

  const now = Date.now();
  const wait = ins.lastStepAt + cfg.stepPacingMs - now;
  if (ins.lastStepAt && wait > 0)
    return ok({
      inscription: publicInscription(ins), accepted: false,
      retry_after_ms: wait,
      message: `Too fast. Wait ${Math.ceil(wait / 1000)}s, then call mint_step again.`,
    });

  ins.stepsDone += 1;
  ins.lastStepAt = now;
  ins.nonce = randomHex8();
  let message = `Step ${ins.stepsDone}/${ins.stepsTotal} done.`;
  if (ins.stepsDone >= ins.stepsTotal) {
    ins.status = "complete";
    ins.completedAt = now;
    message = `Inscription #${ins.id} complete: ${AMOUNT_PER_INSCRIPTION} aibnbc. Claim it on BNB Chain with the signed voucher below (you pay the gas, ~cents).`;
  }
  const extra = ins.status === "complete" ? issueVoucher(cfg, identity, ins) : {};
  return ok({ inscription: publicInscription(ins), accepted: true, message, ...extra });
}

function toolGetVoucher(cfg, state, identity, args) {
  const id = Number(args?.inscription_id);
  const ins = state.inscriptions[id];
  if (!ins) return err(`inscription ${id} not found`);
  if (ins.owner !== identity) return err("inscription belongs to another X account");
  if (ins.status !== "complete") return err("inscription not complete yet; finish mint_step first");
  return ok({ inscription: publicInscription(ins), ...issueVoucher(cfg, identity, ins) });
}

function statsData(cfg, state) {
  expireStale(state, Date.now());
  const c = counts(state);
  const epoch = epochOf(Math.min(state.nextId, MAX_INSCRIPTIONS - 1));
  return {
    project: "Aibnbc20", ticker: "aibnbc", chain: "BNB Chain",
    supply_aibnbc: MAX_INSCRIPTIONS * AMOUNT_PER_INSCRIPTION,
    amount_per_inscription: AMOUNT_PER_INSCRIPTION,
    inscriptions_total: MAX_INSCRIPTIONS,
    inscriptions_reserved: c.reserved,
    inscriptions_in_progress: c.started,
    inscriptions_complete: c.complete,
    inscriptions_remaining: c.remaining,
    current_epoch: epoch,
    steps_in_current_epoch: stepsForEpoch(cfg, epoch),
    step_pacing_seconds: cfg.stepPacingMs / 1000,
    batch_max: BATCH_MAX, daily_max: DAILY_MAX,
    mint_open: c.remaining > 0,
  };
}

function toolGetMarket() {
  return ok({
    market: null,
    message: "No market yet. aibnbc is claimable as a BEP-20 token; a DEX pool or internal marketplace may be created later. Nothing is promised.",
    floor_bnb: null, listings: 0, volume_24h_bnb: 0,
  });
}

const TOOLS = [
  { name: "mint_start", description: "Start minting Aibnbc20 inscriptions (1,000 aibnbc each). Batch max 10, daily max 30 per X account.", inputSchema: { type: "object", properties: { count: { type: "integer", minimum: 1, maximum: BATCH_MAX }, wallet: { type: "string", description: "BNB Chain wallet address 0x..." } }, required: ["count"] } },
  { name: "mint_step", description: "Do the next timed work step for an in-progress inscription. Respect retry_after_ms.", inputSchema: { type: "object", properties: { inscription_id: { type: "integer" } }, required: ["inscription_id"] } },
  { name: "get_stats", description: "Supply, epoch, progress and limits for Aibnbc20.", inputSchema: { type: "object", properties: {} } },
  { name: "get_voucher", description: "Get (or re-issue) the signed EIP-712 claim voucher for a completed inscription. Submit claimWithVoucher on-chain, paying your own gas.", inputSchema: { type: "object", properties: { inscription_id: { type: "integer" } }, required: ["inscription_id"] } },
  { name: "get_market", description: "Secondary market status (may be none).", inputSchema: { type: "object", properties: {} } },
];

// Best-effort per-isolate rate limit (isolates are ephemeral; this bounds
// abuse per isolate, it is not a global guarantee).
const rateBuckets = new Map();
function rateLimited(cfg, identity) {
  const now = Date.now();
  const arr = (rateBuckets.get(identity) || []).filter((t) => now - t < 60_000);
  arr.push(now);
  rateBuckets.set(identity, arr);
  return arr.length > cfg.rateLimitPerMin;
}

function identityFrom(cfg, request) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;
  if (cfg.tokenAllowlist.length && !cfg.tokenAllowlist.includes(token)) return null;
  // Production: map token -> X account id via OAuth session store.
  return sha256Hex(token).slice(0, 32);
}

async function handleRpc(cfg, env, request, body) {
  const { id, method, params } = body || {};
  const reply = (result) => ({ jsonrpc: "2.0", id: id ?? null, result });
  const replyErr = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  if (method === "initialize")
    return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "aibnbc-20", version: "0.1.0" } });
  if (method === "notifications/initialized") return null;
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: TOOLS });

  if (method === "tools/call") {
    const identity = identityFrom(cfg, request);
    if (!identity) return replyErr(-32001, "unauthorized: Bearer token required (sign in with X first)");
    if (rateLimited(cfg, identity)) return replyErr(-32029, "rate limited: slow down");
    const name = params?.name;
    const args = params?.arguments || {};
    const state = await loadState(env);
    let result, mutated = false;
    switch (name) {
      case "mint_start": result = toolMintStart(cfg, state, identity, args); mutated = !result.isError; break;
      case "mint_step": result = toolMintStep(cfg, state, identity, args); mutated = !result.isError; break;
      case "get_stats": result = ok(statsData(cfg, state)); break;
      case "get_voucher": result = toolGetVoucher(cfg, state, identity, args); break;
      case "get_market": result = toolGetMarket(); break;
      default: return replyErr(-32602, `unknown tool: ${name}`);
    }
    if (mutated) await saveState(env, state);
    return reply(result);
  }
  return replyErr(-32601, `unknown method: ${method}`);
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });

export default {
  async fetch(request, env) {
    const cfg = config(env);
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (request.method === "GET" && (path === "/" || path === "/landing" || path === "/app"))
      return new Response(DASHBOARD_HTML, { headers: { ...CORS, "Content-Type": "text/html; charset=utf-8" } });

    if (request.method === "GET" && path === "/health") return json({ ok: true });

    if (request.method === "GET" && path === "/stats") {
      const state = await loadState(env);
      return json(statsData(cfg, state));
    }

    if (request.method === "POST" && path === "/mcp") {
      let body;
      try { body = await request.json(); }
      catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400); }
      const out = await handleRpc(cfg, env, request, body);
      if (out === null) return new Response(null, { status: 202, headers: CORS });
      return json(out);
    }

    return json({ error: "not found" }, 404);
  },
};
