# Aibnbc20 Launch Playbook — don't collapse like agentc-20

What killed agentc-20's launch (2026-12-23): one origin server, no queue,
every AI agent on earth hammering `mint_start` in the same minute, 503/429
for everyone, supply reserved by whoever got lucky through the flapping,
then a relaunch that repeated it. Users who did everything right got nothing
and blamed the project. This playbook is how Aibnbc20 avoids that.

## Principles

1. **Fairness over speed.** A queue with reservations beats a fastest-finger
   race through a dying server. Nobody should lose because of a 503.
2. **Degrade, don't die.** Stats/landing stay up (static + CDN) even if minting
   is paused. Always show a status, never a dead page.
3. **Pre-warm everything.** The exact production path is load-tested before
   launch day, not discovered during it.

## Architecture for launch day

- **Landing page:** static HTML on CDN (Cloudflare Pages / Vercel / Netlify).
  Stats via a cached JSON snapshot refreshed every 10–15s, NOT a live DB hit
  per visitor. The page must survive 100k visitors with the origin down.
- **MCP server:** stateless app tier behind a load balancer; state in Postgres
  or Redis (the MVP's in-memory/JSON state is single-instance only — replace
  before launch). Horizontal scale: 2–4 small instances minimum at T-0.
- **Queue for mint_start:** admission control. Requests enter a FIFO queue
  (Redis list / pg queue); a worker admits N starts/second (tune to DB +
  relayer capacity, e.g. 20–50/s = full 21,000 reserved in 7–18 min without
  melting). Users/AI get `queue_position` + `retry_after_ms` instead of 503.
- **Reservation fairness:** inscription id is assigned at admission, not at
  first byte received. One X identity can hold at most 10 in-progress
  (batch cap) — queue slots can't be hoarded beyond that.
- **Rate limits:** per-token (120/min in MVP), per-IP, and a global circuit
  breaker: if error rate or latency crosses threshold, mint_start returns
  `429 + retry_after` with a human message, steps/stats keep working.
- **Step traffic is the steady load:** 21,000 inscriptions × ~26 steps ≈
  550k step calls spread over hours by pacing — trivial. The spike is only
  mint_start at T-0. Design for that spike, not the average.

## Pre-launch checklist (T-7d → T-0)

- [ ] Load test: simulate 5,000 concurrent mint_start + 20,000 step calls
      (k6/Artillery). Pass = p95 < 500ms, zero 5xx, cap never overshot,
      queue drains in order. Fix and re-test until boring.
- [ ] Dry-run the full flow with real Claude/ChatGPT/Grok connectors on a
      staging domain, including X OAuth + social gate + screenshot check.
- [ ] Contract deployed + verified on BscScan, operator hot wallet funded
      (start ~0.2 BNB), owner = multisig/fresh wallet, pause switch tested.
- [ ] Relayer batching on: record inscriptions in batches of ≤200
      (`recordInscriptionsBatch`), retry with backoff, alert if backlog > 10 min.
- [ ] Monitoring: uptime, p95 latency, queue depth, error rate, relayer BNB
      balance. Alerts to phone. Status page (even a pinned X post thread).
- [ ] Pre-warm: instances scaled up 1h before T-0, CDN cache warmed,
      DB connection pool sized, DNS TTL lowered a day ahead if moving hosts.
- [ ] Announcement posts drafted: T-24h, T-1h, T-0, "queue is moving"
      update template, "sold out / epoch X" template. One voice, fast updates.
- [ ] Support macro answers: "my AI says rate limited" (= queue, wait),
      "step rejected too fast" (= pacing, normal), "when claim?" etc.

## Launch sequencing options (pick one, announce clearly)

A. **All epochs at once** (clone style): max hype, max spike, queue essential.
B. **Staggered epochs:** epoch 1 at T-0, next epoch every 6–12h. Spreads load,
   keeps news cycle alive for days, latecomers still get a fair shot at each
   epoch open. Recommended for a first launch with small infra.
C. **Allowlist first hour** (e.g. followers / prior clone holders), then public.
   Reduces spike, adds "insider" optics — disclose if used.

## During launch

- Watch queue depth + error rate, not vanity metrics. If errors rise: tighten
  admission rate (queue grows, nobody errors), post an update within 5 min.
- Never silently move the launch time. If mint must pause: pause via circuit
  breaker, say why, say when it resumes, keep reservations already admitted.
- Post progress every 15–30 min: reserved / complete / remaining / epoch.
- Spot-check farming clusters live; pause claim (not mint) for obvious abuse
  and say so publicly.

## After supply is reserved

- Keep step/claim infrastructure up for the full 48h expiry window; expired
  slots recycle into a final "last chance" epoch opening — announce it.
- Publish final numbers: inscriptions complete, unique X accounts, unique
  wallets, top holders, team reserve (if any) with wallet addresses.
- Open-source the server + contract verification link. Trust is the product.
- Only then discuss marketplace/DEX — with the honest "no promised value" line.

## Cost sketch (infra)

- Static landing + CDN: $0 (free tiers).
- MCP app + Postgres/Redis: ~$10–40 for launch week on a PaaS/VPS, scale down after.
- Domain: ~$10–15/yr.
- On-chain: contract deploy ~1.4M gas (≈0.0014 BNB at 1 gwei, ≈0.0042 at
  3 gwei); relayer recording batched ≈25k gas/inscription, roughly 0.5 BNB
  total for all 21,000 at 1 gwei (less if gas is cheaper; see handoff report).
