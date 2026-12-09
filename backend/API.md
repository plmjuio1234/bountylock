# BountyLock backend API

The Next.js Node runtime serves these routes under `/api`. JSON and private attachment responses use `Cache-Control: no-store`. Authentication stores server-side sessions only. The server does not hold wallet keys or sign escrow transactions.

## Authentication and request protection

1. `POST /api/auth/challenge` accepts `{ "address": "0x…", "chainId": 31337 }` and returns a one-use nonce and exact message to sign. The message binds the configured origin domain, checksum address, chain ID, and nonce. Challenges expire after `CHALLENGE_TTL_SECONDS`.
2. `POST /api/auth/verify` accepts `{ "nonce": "…", "signature": "0x…" }`, verifies the EIP-191 message, and consumes the challenge. Success sets an HttpOnly `bl_session` cookie and a `bl_csrf` cookie, and returns the CSRF token.
3. State-changing requests require the exact configured `Origin` and an `x-csrf-token` header matching the `bl_csrf` cookie. Session and CSRF values are random, stored hashed in PostgreSQL, and expire after `SESSION_TTL_HOURS`.
4. `GET /api/auth/session` reports the active wallet. `POST /api/auth/logout` revokes the session and expires both cookies.

## Endpoints

| Method and path | Body or result | Access |
| --- | --- | --- |
| `POST /api/auth/challenge` | `{address, chainId}` → `{nonce, message, expiresInSeconds}` | Origin-bound; no session |
| `POST /api/auth/verify` | `{nonce, signature}` → wallet and CSRF token | Origin-bound; consumes challenge once |
| `GET /api/auth/session` | Current wallet and chain | Session |
| `POST /api/auth/logout` | `{ok:true}` | Session and CSRF |
| `GET /api/runtime-config` | Configured chain ID, safe RPC URL, escrow/token addresses and live token metadata | Unauthenticated; no-store |
| `POST /api/sync` | Canonical event cursor and collector summary | Session and CSRF |
| `GET /api/projects` | Owned, assigned, or authored projects; treasury values only for owners/reviewers | Session; current sync cursor required |
| `GET /api/board?category=...` | Public projects: category, title, description, reviewer count, threshold, submission count; no reviewer addresses, balances, or report content | Unauthenticated; current sync cursor required |
| `POST /api/projects/prepare` | `{projectId, reviewers:[1..7 addresses], threshold?}` → unsigned `createProject` call; threshold defaults to a simple majority | Session |
| `POST /api/projects` | `{projectId, reviewers, threshold?, category?, isPublic?, title, description?, conditions, txHash}` → verified project metadata; category is `bug_bounty` (default), `contest`, `delivery`, or `bounty_request` | Authenticated transaction sender must be on-chain owner |
| `GET /api/projects/{projectId}` | Metadata, projected balances, report status counts | Owner or assigned reviewer; current sync cursor required |
| `PATCH /api/projects/{projectId}` | Any subset of `{title, description, conditions, category, isPublic}` | Owner |
| `GET /api/projects/{projectId}/reports?query=...` | Authorized summaries; search matches title and confidential text server-side | Owner/reviewer or report author; author sees own reports only |
| `POST /api/projects/{projectId}/reports` | `{title, text, reportId?}` → private report ID and content digest; same ID/data recovers the existing row | Authenticated wallet; project must exist |
| `POST /api/reports/{reportId}/attachments` | Multipart `file` → private attachment ID | Report author, owner, or assigned reviewer |
| `GET /api/reports/{reportId}` | Confidential text, status, reward fields, attachment metadata | Report author, owner, or assigned reviewer |
| `GET /api/reports/{reportId}/history` | Confirmed contract events ordered by block and log index | Report author, owner, or assigned reviewer |
| `GET /api/reports/{reportId}/attachments/{attachmentId}` | Private attachment bytes | Report author, owner, or assigned reviewer |
| `POST /api/projects/{projectId}/transactions/deposit` | `{amount}` → unsigned token approval and escrow deposit calls | Project owner |
| `POST /api/projects/{projectId}/transactions/withdraw` | `{amount}` → unsigned `withdrawAvailable` call | Project owner |
| `POST /api/reports/{reportId}/transactions/accept` | `{amount, deadline}` → unsigned `acceptReportAndReserve` call and owner agreement intent | Project owner; submitted report only |
| `POST /api/reports/{reportId}/transactions/vote` | `{approved:boolean}` → unsigned `castVote` call | Assigned reviewer |
| `POST /api/reports/{reportId}/transactions/expire` | `{}` → unsigned `expireReport` call | Report author, owner, or assigned reviewer; pending report past its deadline |
| `GET /api/health` | PostgreSQL and configured chain health | Unauthenticated |

Project and report IDs are nonzero `bytes32` hex values. Amounts are positive token base-unit integers. Report hashes use `keccak256(UTF-8(title + "\n" + text))`. Report text and attachment bytes are private; list responses omit them. Unauthorized and unknown report details return the same `404`.

The workspace displays report/API and chain-event timestamps in the fixed `Asia/Seoul` timezone and appends `KST` (UTC+09:00). Acceptance deadlines use the browser's native local `datetime-local` input; the client converts that local time to Unix seconds for the request, and the saved deadline is displayed in KST. The input is not interpreted as Seoul time.

There is no project catalog or discovery endpoint. Researchers submit against a project ID they already know; the project report list remains scoped to staff or that researcher's own submissions.

## Transaction and event projection

Project creation is signed by the owner. The owner submits the transaction and registers its mined hash; the server verifies receipt status, sender, event fields, configured contract, and project state. A transaction hash alone is not accepted as proof.

Report submission and attachments are off-chain operations. Submitting a report does not create an on-chain report or reserve funds. The owner prepares an acceptance with an agreed amount and future deadline, then signs and submits the returned call. The collector accepts `ReportAccepted` only when the project, researcher, digest, amount, deadline, and recorded owner agreement match.

Reviewers sign their own votes. Two approvals pay the researcher; two rejections release the reserve to available project funds. A split or expired deadline remains pending and reserved. There is no automatic payout, refund, or timeout settlement.

The workspace calls authenticated `POST /api/sync` before loading projects and after mined contract transactions. Operators can also run `npm run events:sync` against the configured contract from `DEPLOYMENT_START_BLOCK` through the current block. Both entry points use the same import-safe collector. Each bounded range re-reads and locks its database cursor before fetching logs, stores logs, updates projections, and advances the cursor atomically. The unique `(chain_id, contract_address, tx_hash, log_index)` key prevents duplicate log rows. Every event remains audit data with projection status `applied`, `unassociated`, or `quarantined`. Missing private metadata is not fabricated; verified late project registration can associate its exact `ProjectCreated` event. Report mismatches remain quarantined without changing private report status. Canonical block-hash checks mark a cursor stale after a detected chain reset or mismatch, and APIs stop serving chain-derived state until reconciled. Empty ranges advance the cursor too.

PostgreSQL is authoritative for private report contents and metadata. Confirmed funding, reserve, votes, and settlements are projected from contract logs and checked against contract state. Sync is on-demand; no periodic background worker is required.

## Local operations

Run from the workspace root. Preserve an existing `apps/web/.env.local`; copy the example only for a new local setup. The example targets the currently persisted local instance on port `8547`, schema `bountylock_app_v2`, and block `1`. For a fresh deployment, use Forge's actual output to configure the RPC, addresses, deployment start block, and a separate schema. Do not assume these values for a new chain.

```sh
npm ci
if [ ! -f apps/web/.env.local ]; then cp .env.example apps/web/.env.local; fi
docker compose --env-file apps/web/.env.local up -d db
npm run db:migrate
```

Start or resume the local persisted Anvil instance in a separate terminal:

```sh
mkdir -p .data/anvil
anvil --host 127.0.0.1 --port 8547 --chain-id 31337 \
  --state .data/anvil/bountylock-v2.json \
  --state-interval 10 --preserve-historical-states
```

For a manual browser-wallet connection, add or select the BountyLock local network with RPC URL `http://127.0.0.1:8547`, chain ID `31337`, and native currency `ETH`. A wallet configured for `http://127.0.0.1:8545` remains connected to that separate process even if its chain ID is also `31337`; the application RPC configuration does not retarget the wallet. Use a disposable local Anvil account for manual smoke tests. Automated UI tests inject a test-only EIP-1193 provider in their isolated fixture: the owner uses the local Anvil account and researcher/reviewer keys are generated for the run, so no private key needs to be imported into a personal wallet.

Start the server with `npm run dev`. After mined wallet transactions, the workspace calls authenticated `POST /api/sync` to update event projections. Run `npm run events:sync` when an operator needs an explicit synchronization outside the workspace.

To deploy on a deliberately fresh local chain, start it with a separate state path and port:

```sh
mkdir -p .data/anvil
anvil --host 127.0.0.1 --port 18547 --chain-id 31337 \
  --state .data/anvil/bountylock-fresh.json \
  --state-interval 10 --preserve-historical-states
```

Then deploy to that explicit RPC from `contracts/`:

```sh
cd contracts
set -a
. ../apps/web/.env.local
set +a
forge script script/DeployBountyLock.s.sol:DeployBountyLock \
  --rpc-url http://127.0.0.1:18547 --broadcast -vv
```

The deployment script uses `ANVIL_PRIVATE_KEY`. It deploys `LocalRewardToken` and `BountyLock`; configure their actual output addresses, RPC URL, deployment block, and a separate database schema before syncing. The example key is publicly known and local-only.

The root `package.json` provides these checks and operations:

```sh
npm run db:migrate
npm run events:sync
npm run lint
npm run typecheck
npm run build
npm run test:backend
npm run test:integration
npm test
```

`npm test` runs backend tests and `forge test --root contracts`. The integration test starts a disposable loopback Anvil, creates a unique PostgreSQL schema, and removes both after the run; it does not use the configured shared Anvil chain.

Product UI scenarios run against an isolated production build with real Chrome, a separate Anvil, a random database schema, and temporary attachment storage:

```sh
npm run test:product:ui -- --scenario=core
npm run test:product:ui -- --scenario=access
npm run test:product:ui -- --scenario=finance
npm run test:product:ui -- --scenario=visual
npm run test:product:ui -- --scenario=audit
```

`core` verifies signed wallet authentication, known-ID project creation/submission, and private upload. `access` covers authentication/session/CSRF and report privacy. `finance` exercises ERC-20 deposits and withdrawals, approval/rejection reserves, settlement, and known-hash recovery. `visual` checks mobile/tablet/desktop overflow, keyboard focus, and reduced motion. `audit` runs three Lighthouse samples per mobile and desktop form factor in the same authenticated Playwright Chrome, then injects React Scan Lite before React mounts and records production commits. The audit requires Chrome Stable and Lighthouse `13.4.1` installed globally (`npm install --global lighthouse@13.4.1`). Each run writes screenshots, machine-readable results, and cleanup receipts beneath `.omo/evidence/frontend/product/ui/`.

After `npm run build`, `npm run workspace:fixture` starts a separate production Next server with a disposable Anvil deployment, random schema, and private attachment directory. It leaves port `3001`, the persisted `8547` chain, and `bountylock_app_v2` untouched. Stop it with `Ctrl+C` to drop its schema and remove its storage directory.

## Environment

| Variable | Purpose |
| --- | --- |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_PORT` | Local Compose PostgreSQL settings |
| `DATABASE_URL` | PostgreSQL connection string |
| `DATABASE_SCHEMA` | Application PostgreSQL schema; use a dedicated non-public schema |
| `RPC_URL` | Configured local/test chain JSON-RPC URL |
| `CHAIN_ID` | Expected chain ID; the server rejects RPC mismatch |
| `APP_ORIGIN` | Exact allowed HTTP(S) origin and login domain |
| `BOUNTYLOCK_ADDRESS` | Deployed BountyLock contract |
| `REWARD_TOKEN_ADDRESS` | Reward token configured in the contract |
| `DEPLOYMENT_START_BLOCK` | First block to index for this deployment |
| `REPORT_STORAGE_DIR` | Private attachment directory outside public/static paths |
| `CHALLENGE_TTL_SECONDS` | Challenge lifetime, default `300` |
| `SESSION_TTL_HOURS` | Session lifetime, default `24` |
| `MAX_ATTACHMENT_BYTES` | Per-file attachment limit, default `10000000` |
| `SYNC_BLOCK_RANGE` | Maximum blocks per atomic sync range, default `2000` |
| `ANVIL_PRIVATE_KEY` | Local deployment key only; not read by the server API |

Never configure the Anvil demo key or another real wallet key for a public chain. This runbook is for local development, not public deployment or production operation.
