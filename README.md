# Aibnbc20 — AI Inscriptions on BNB Chain (MVP)

Name: **Aibnbc20** · ticker **aibnbc** · payload `{"p":"aibnbc-20","op":"mint","tick":"aibnbc","amt":"1000"}` · tagline: *"The first inscriptions mined inside AI — on BNB Chain."*

> Status: local MVP only. Nothing deployed, nothing spent, no on-chain transactions.
> This is modeled on airc-20 (Solana) / agentc-20 (Base) / ZADI (Zcash): you don't
> click "mint" on a website, you tell your AI assistant to mint, and the AI does
> timed work steps through an MCP connector. The "cost" is AI usage/session limits,
> not money. No profit, buyers, or listing are promised or implied.

## Name

**Aibnbc20** (chosen by the user 2026-12-24), ticker `aibnbc`, token name
"Aibnbc20", symbol "aibnbc", EIP-712 domain name "Aibnbc20". Folder name
(`bnb-ai-inscriptions`) is unchanged.

## Core parameters

| Parameter | Value |
|---|---|
| Total supply | 21,000,000 aibnbc (hard cap, enforced on-chain) |
| Per inscription | 1,000 aibnbc |
| Total inscriptions | 21,000 |
| Epochs | 7 epochs × 3,000 inscriptions |
| Steps per inscription | Epoch 1: 20 steps, +2 per epoch → Epoch 7: 32 steps |
| Step pacing | Server-enforced minimum interval between steps (default 45s; ~15–24 min per inscription, i.e. a real chunk of an AI session) |
| Batch limit | Max 10 inscriptions started at once |
| Daily limit | Max 30 inscriptions started per X account per UTC day |
| Inscription deadline | Started inscription must finish within 48h or its slot is recycled |
| Mint price | Free. User pays nothing, or only BNB gas if they claim on-chain themselves |
| Chain | BNB Smart Chain (BEP-20 settlement) |

Epochs reward early miners twice: fewer steps (cheaper in AI usage) and earlier
inscription numbers (low numbers are what collectors of the clones chase).

## How minting works (user flow)

1. User opens Claude / ChatGPT / Grok → Plugins → **Add custom connector** →
   `https://<domain>/mcp`
2. User signs in with X once (OAuth). Gate checks (below) run here.
3. User says: `mint aibnbc to 0x<their BNB wallet>`
4. The AI calls `mint_start`, then `mint_step` repeatedly. Each step is a small
   unit of work the server times and verifies; pacing stops instant completion.
5. When all steps are done, the server returns a **signed EIP-712 voucher**
   for 1,000 aibnbc bound to that wallet (valid 30 days, re-issuable).
6. User submits `claimWithVoucher(voucher, signature)` (pays own gas,
   ~cents) and 1,000 aibnbc BEP-20 mints to their wallet.

## X-account gate design

Purpose: one human ≈ one minting identity, without KYC.

- X OAuth sign-in required before any mint tool works. The MCP bearer token is
  bound to the X account id; the server stores only `keccak256(x_id)` ("xHash"),
  never the handle in the contract.
- Eligibility: account age ≥ 90 days (agentc-20 used 90; ZADI used 30 + ≥10
  followers — pick one), ≥ 10 followers, account not suspended/protected-empty.
- Social gate on first mint (clone standard): follow @<project>, like + repost +
  reply on the launch post, send screenshot to the AI, which passes proof to the
  server. Self-attestation + manual spot-checks (agentc-20 model) is the cheap
  MVP version; screenshot verification is manual/operator-reviewed.
- Daily cap 30 and batch cap 10 are keyed to xHash, not IP or wallet, so wallet
  rotation does not reset limits.
- Public linking warning: minting publicly associates the X handle with the
  wallet (leaderboard/holders page). Say this plainly on the landing page.

## Settlement on BNB Chain: voucher-claim (chosen, operator pays zero gas)

**Default: EIP-712 voucher claim.** When an inscription completes, the MCP
server signs a voucher off-chain — `Voucher(inscriptionId, wallet, amount,
xHash, expiry, nonce)`, domain `Aibnbc20 / 1 / chainId / contract` — and
returns it in the `mint_step` response (re-issuable via `get_voucher`).
The user submits `claimWithVoucher(voucher, signature)` paying their own
BNB gas (~172k gas first claim ≈ 0.000009 BNB at 0.05 gwei); the contract
verifies the operator signature (low-s enforced), one-time inscription id,
supply caps (21,000 / 21M) and per-xHash cap, then mints 1,000 aibnbc
BEP-20. The operator signer wallet needs **no BNB at all** — signing is
free. This is what makes the project runnable on ~Rp4,000 of capital.

**Optional relayer path (in contract, not default):** operator may
`recordInscription(sBatch)` completions into a claimable balance users
mint with `claim()`. Costs operator gas per record (~0.025 BNB for all
21,000 batched at 0.05 gwei), so it stays off unless funded later. Both
paths share one settlement registry: an id settles exactly once.

Rejected: pure off-chain ledger with a promised bridge (agentc-20 model —
unverifiable balances, supply cap is just a promise).

Server crypto (`mcp-server/crypto.js`) is zero-dependency pure JS:
keccak256, secp256k1 RFC-6979 signing, ecrecover, EIP-712. Verified
against the contract on a local EVM (digest equality + successful claim).

## Market / liquidity plan (honest version)

- Day 0: no market. Inscriptions are claimable tokens; a secondary market only
  exists if someone creates one. Do not promise otherwise.
- Optional internal marketplace (like airc-20's): list/buy whole inscriptions
  for BNB via a simple escrow contract — phase 2, not in MVP.
- DEX: once claims exist, anyone can create a PancakeSwap aibnbc/WBNB pool.
  Seeding it costs real BNB from the team — a user decision, not assumed.
  A thin pool means price is meaningless; say so.
- What actually gave the clones attention was the mechanic + X virality
  (social gate = free distribution), not liquidity promises.

## Anti-bot / anti-Sybil measures

1. X gate (age + followers + social actions) — raises Sybil cost.
2. Timed steps with server pacing — completion takes real wall-clock time and
   real AI-session usage; cannot be done in one burst.
3. Batch 10 / daily 30 per xHash; on-chain per-xHash lifetime cap.
4. Bearer token bound to X identity, revocable, rate-limited per token and IP.
5. Step challenges vary per inscription (server-issued nonce per step must be
   echoed with a small proof-of-work-style hash in later versions) so a dumb
   script replaying identical calls fails.
6. Manual spot-checks + public holder list; obvious farm clusters (same wallet
   funding pattern, fresh X accounts) can be paused before claim via operator
   pause — with the caveat that this is centralized power and must be disclosed.
7. Honest limit: a determined farmer with many aged X accounts and many AI
   subscriptions can still farm. The clones accept this; the defense is cost,
   not impossibility.

## Risks

- **Launch collapse (the agentc-20 failure):** server 503/429 under rush,
  supply "gone" while the site was down, users furious. Mitigations are the
  whole point of `docs/LAUNCH_PLAYBOOK.md`: queue, reservation fairness,
  horizontal scaling, load test before launch, status page.
- **Sybil/farming:** see above.
- **Operator trust:** operator key can record inscriptions; if leaked, attacker
  could record up to caps. Mitigate: dedicated hot wallet with minimal BNB,
  per-xHash + global caps on-chain, pause switch, multisig for owner.
- **Regulatory/platform:** free-mint token + social gate may trip X spam rules
  if the gate is too aggressive; token may be treated as a security in some
  jurisdictions — get advice before any sale/liquidity seeding. No presale,
  no team allocation beyond a disclosed reserve (clones reserved ~0.5%; decide
  and disclose, or reserve zero).
- **AI-platform dependence:** minting burns users' Claude/ChatGPT session
  limits; if a platform blocks MCP minting tools, flow breaks.
- **No buyers:** most clone inscriptions never trade. Build for fun/community,
  not income.

## Decisions / things needed from the user

Capital reality: ~Rp4,000 (0.00017 ETH on Base being swapped to BNB).
Voucher-claim design means the only mandatory spend is contract deploy
(~0.00009 BNB at 0.05 gwei; fund deployer with 0.0002 BNB buffer).
Hosting is free-tier (Render + Upstash state, see docs/DEPLOY_RUNBOOK.md),
domain optional later, no liquidity seeding assumed.

Still needed: (1) swap ETH→BNB and fund deploy wallet; (2) X project
account + gate strictness; (3) one OAuth login tap for Render/Upstash;
(4) launch date/epoch schedule. Team reserve: 0% assumed, disclose if changed.

## Repo layout

```
contracts/Aibnbc20Inscriptions.sol   voucher-claim BEP-20 (+ optional relayer)
mcp-server/server.js             MCP streamable-HTTP JSON-RPC server (no deps)
mcp-server/crypto.js             keccak/secp256k1/EIP-712 voucher signing (no deps)
test/Aibnbc20Inscriptions.t.sol  forge tests (10 passing)
scripts/Deploy.s.sol             foundry deploy script
render.yaml / Dockerfile         free-hosting configs (Render free primary)
docs/DEPLOY_RUNBOOK.md           exact deploy + hosting + launch checklist
mcp-server/smoke-test.js         local end-to-end test
web/index.html                   static landing page (stats from /stats)
docs/LAUNCH_PLAYBOOK.md          anti-collapse launch plan
package.json                     npm start / npm test
```

## Run locally

```bash
npm test     # smoke test: mints 1 inscription, verifies voucher signature
forge test   # contract tests incl. voucher claim / double-claim / rotation
npm start    # MCP server on :8787  (POST /mcp, GET /stats)
# then open web/index.html in a browser
```

<!-- live: https://aibnbc20.andrinovaldi77.workers.dev -->
