import { decodeEventLog, zeroHash } from "viem";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { db, bytes32, hex32, closeDb } from "../apps/web/server/db.mjs";
import { assertConfiguredChain, bountyLockAbi, chain } from "../apps/web/server/chain.mjs";
import { config } from "../apps/web/server/config.mjs";

const settings = config();
const contract = settings.contractAddress.toLowerCase();
const start = settings.deploymentStartBlock;
const rangeSize = BigInt(process.env.SYNC_BLOCK_RANGE ?? "2000");
if (rangeSize < 1n) throw new Error("SYNC_BLOCK_RANGE must be a positive integer.");
const eventAbi = bountyLockAbi.filter((item) => item.type === "event");
const uintString = (value) => String(value);
const serialize = (value) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item);
const equalAddress = (left, right) => left.toLowerCase() === right.toLowerCase();
const sameReviewers = (chainList, stored) => chainList.length === stored.length &&
  chainList.every((address, i) => equalAddress(address, stored[i]));
const settledStatus = { 2: "paid", 3: "rejected", 4: "expired" };

async function markReset(reason) {
  await db().query(
    `UPDATE chain_sync_cursors SET reset_detected = true, updated_at = now()
      WHERE chain_id = $1 AND contract_address = $2`,
    [settings.chainId, contract],
  );
  throw new Error(`Chain reset or block-hash mismatch detected: ${reason}. Cursor marked stale; reconcile deliberately before serving chain state.`);
}

async function applyEvents(client, events, fromBlock, toBlock) {
  const projects = new Map();
  const reports = new Map();
  const voteEvents = [];
  const setProjection = (log, status, reason = null) => client.query(
    `UPDATE chain_events SET projection_status = $5, projection_error = $6
      WHERE chain_id = $1 AND contract_address = $2 AND tx_hash = $3 AND log_index = $4`,
    [settings.chainId, contract, log.transactionHash.toLowerCase(), log.logIndex, status, reason],
  );

  for (const log of events) {
    let decoded;
    try { decoded = decodeEventLog({ abi: eventAbi, data: log.data, topics: log.topics }); } catch (error) {
      throw new Error(`Cannot decode configured contract event at ${log.transactionHash}:${log.logIndex}: ${error.message}`);
    }
    const args = decoded.args;
    const payload = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, typeof value === "bigint" ? value.toString() : value]));
    const projectId = payload.projectId?.toLowerCase();
    const reportId = payload.reportId?.toLowerCase();

    const inserted = await client.query(
      `INSERT INTO chain_events
         (chain_id, contract_address, tx_hash, log_index, block_number, block_hash, event_name, payload, projection_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'pending')
       ON CONFLICT (chain_id, contract_address, tx_hash, log_index) DO NOTHING
       RETURNING tx_hash`,
      [settings.chainId, contract, log.transactionHash.toLowerCase(), log.logIndex, log.blockNumber, log.blockHash.toLowerCase(), decoded.eventName, serialize(payload)],
    );
    if (!inserted.rowCount) {
      const existing = await client.query(
        `SELECT projection_status FROM chain_events
          WHERE chain_id = $1 AND contract_address = $2 AND tx_hash = $3 AND log_index = $4`,
        [settings.chainId, contract, log.transactionHash.toLowerCase(), log.logIndex],
      );
      if (existing.rows[0].projection_status !== "applied") continue;
      continue;
    }

    if (decoded.eventName === "ProjectCreated") {
      const project = await client.query("SELECT owner, reviewers, threshold FROM projects WHERE project_id = $1 FOR UPDATE", [bytes32(projectId)]);
      if (!project.rowCount) {
        await setProjection(log, "unassociated", "Project metadata is not registered.");
        continue;
      }
      if (!equalAddress(project.rows[0].owner, payload.owner) ||
          !sameReviewers(payload.reviewers, project.rows[0].reviewers) ||
          Number(payload.threshold) !== Number(project.rows[0].threshold)) {
        await setProjection(log, "quarantined", "ProjectCreated does not match registered owner, reviewers, or threshold.");
        continue;
      }
      projects.set(projectId, bytes32(projectId));
      await setProjection(log, "applied");
      continue;
    }

    const project = await client.query("SELECT owner, reviewers FROM projects WHERE project_id = $1 FOR UPDATE", [bytes32(projectId)]);
    if (!project.rowCount) {
      await setProjection(log, "unassociated", "Project metadata is not registered.");
      continue;
    }
    projects.set(projectId, bytes32(projectId));
    if (decoded.eventName === "ProjectFundsDeposited" && !equalAddress(payload.from, project.rows[0].owner)) {
      await setProjection(log, "quarantined", "Funding sender does not match the registered project owner.");
      continue;
    }
    if (decoded.eventName === "FundsWithdrawn" && !equalAddress(payload.owner, project.rows[0].owner)) {
      await setProjection(log, "quarantined", "Withdrawal owner does not match the registered project owner.");
      continue;
    }

    if (decoded.eventName === "ReportAccepted") {
      const report = await client.query("SELECT * FROM reports WHERE report_id = $1 AND project_id = $2 FOR UPDATE", [bytes32(reportId), bytes32(projectId)]);
      if (!report.rowCount) {
        await setProjection(log, "unassociated", "Confidential report metadata is not registered.");
        continue;
      }
      const row = report.rows[0];
      if (!equalAddress(payload.researcher, row.author) || payload.reportHash.toLowerCase() !== hex32(row.report_hash).toLowerCase()) {
        await setProjection(log, "quarantined", "ReportAccepted researcher or digest does not match the private report.");
        continue;
      }
      const intent = await client.query(
        `SELECT intent_id FROM acceptance_intents
          WHERE project_id = $1 AND report_id = $2 AND prepared_by = $3
            AND agreed_amount = $4 AND deadline = $5 AND consumed_at IS NULL
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [bytes32(projectId), bytes32(reportId), project.rows[0].owner, payload.amount, payload.deadline],
      );
      if (!intent.rowCount || row.status !== "submitted" || row.agreed_amount !== null) {
        await setProjection(log, "quarantined", "ReportAccepted amount/deadline lacks a matching owner-approved acceptance intent.");
        continue;
      }
      await client.query(
        `UPDATE reports SET status = 'pending', agreed_amount = $3, on_chain_amount = $3, deadline = $4, approvals = 0, rejections = 0
          WHERE project_id = $1 AND report_id = $2`,
        [bytes32(projectId), bytes32(reportId), payload.amount, payload.deadline],
      );
      await client.query("UPDATE acceptance_intents SET consumed_at = now() WHERE intent_id = $1", [intent.rows[0].intent_id]);
      reports.set(`${projectId}:${reportId}`, { projectId, reportId });
    } else if (decoded.eventName === "VoteCast") {
      const report = await client.query("SELECT approvals, rejections, status FROM reports WHERE project_id = $1 AND report_id = $2 FOR UPDATE", [bytes32(projectId), bytes32(reportId)]);
      if (!report.rowCount) {
        await setProjection(log, "unassociated", "Confidential report metadata is not registered.");
        continue;
      }
      if (report.rows[0].status !== "pending" || !project.rows[0].reviewers.some((address) => equalAddress(address, payload.reviewer))) {
        await setProjection(log, "quarantined", "VoteCast does not match a pending private report and assigned reviewer.");
        continue;
      }
      const approvals = Number(report.rows[0].approvals) + (payload.approved ? 1 : 0);
      const rejections = Number(report.rows[0].rejections) + (payload.approved ? 0 : 1);
      if (approvals !== Number(payload.approvalCount) || rejections !== Number(payload.rejectionCount)) {
        await setProjection(log, "quarantined", "VoteCast counts do not match the private vote history.");
        continue;
      }
      await client.query(
        "INSERT INTO report_votes (project_id, report_id, reviewer, approved, tx_hash, log_index) VALUES ($1, $2, $3, $4, $5, $6)",
        [bytes32(projectId), bytes32(reportId), payload.reviewer.toLowerCase(), payload.approved, log.transactionHash.toLowerCase(), log.logIndex],
      );
      await client.query("UPDATE reports SET approvals = $3, rejections = $4 WHERE project_id = $1 AND report_id = $2", [bytes32(projectId), bytes32(reportId), approvals, rejections]);
      reports.set(`${projectId}:${reportId}`, { projectId, reportId });
      voteEvents.push({ projectId, reportId, reviewer: payload.reviewer, approved: payload.approved });
    } else if (decoded.eventName === "ReportSettled") {
      const report = await client.query("SELECT author, on_chain_amount, status FROM reports WHERE project_id = $1 AND report_id = $2 FOR UPDATE", [bytes32(projectId), bytes32(reportId)]);
      const expectedStatus = settledStatus[Number(payload.status)] ?? null;
      if (!report.rowCount) {
        await setProjection(log, "unassociated", "Confidential report metadata is not registered.");
        continue;
      }
      if (!expectedStatus || report.rows[0].status !== "pending" ||
          !equalAddress(payload.researcher, report.rows[0].author) || payload.amount !== String(report.rows[0].on_chain_amount)) {
        await setProjection(log, "quarantined", "ReportSettled does not match the pending private report, researcher, amount, or status.");
        continue;
      }
      await client.query("UPDATE reports SET status = $3 WHERE project_id = $1 AND report_id = $2", [bytes32(projectId), bytes32(reportId), expectedStatus]);
      reports.set(`${projectId}:${reportId}`, { projectId, reportId });
    }
    await setProjection(log, "applied");
  }

  const publicClient = chain();
  for (const [projectId, binaryId] of projects) {
    const state = await publicClient.readContract({ address: settings.contractAddress, abi: bountyLockAbi, functionName: "getProject", args: [projectId], blockNumber: toBlock });
    const result = await client.query("SELECT owner, reviewers FROM projects WHERE project_id = $1", [binaryId]);
    if (!result.rowCount || !state.exists || !equalAddress(state.owner, result.rows[0].owner) ||
        !sameReviewers(state.reviewers, result.rows[0].reviewers)) {
      throw new Error(`On-chain project state does not match the event projection for ${projectId}.`);
    }
    await client.query(
      "UPDATE projects SET available_balance = $2, reserved_balance = $3, chain_exists = true WHERE project_id = $1",
      [binaryId, state.availableBalance.toString(), state.reservedBalance.toString()],
    );
  }
  for (const { projectId, reportId } of reports.values()) {
    const state = await publicClient.readContract({ address: settings.contractAddress, abi: bountyLockAbi, functionName: "getReport", args: [projectId, reportId], blockNumber: toBlock });
    const result = await client.query("SELECT * FROM reports WHERE project_id = $1 AND report_id = $2", [bytes32(projectId), bytes32(reportId)]);
    if (!result.rowCount || !state.exists || !equalAddress(state.researcher, result.rows[0].author) ||
        state.reportHash.toLowerCase() !== hex32(result.rows[0].report_hash).toLowerCase() ||
        state.amount.toString() !== String(result.rows[0].on_chain_amount) ||
        state.deadline.toString() !== String(result.rows[0].deadline) ||
        state.approvals !== Number(result.rows[0].approvals) || state.rejections !== Number(result.rows[0].rejections)) {
      throw new Error(`On-chain report state does not match the event projection for ${reportId}.`);
    }
    const projectedStatus = ["none", "pending", "paid", "rejected", "expired"][state.status];
    if (result.rows[0].status !== projectedStatus) throw new Error(`On-chain report status does not match the event projection for ${reportId}.`);
  }
  for (const vote of voteEvents) {
    const value = await publicClient.readContract({
      address: settings.contractAddress, abi: bountyLockAbi, functionName: "getVote",
      args: [vote.projectId, vote.reportId, vote.reviewer], blockNumber: toBlock,
    });
    if (Number(value) !== (vote.approved ? 1 : 2)) throw new Error("VoteCast event does not match on-chain reviewer vote state.");
  }
  return { projects: projects.size, reports: reports.size, events: events.length, fromBlock: uintString(fromBlock), toBlock: uintString(toBlock) };
}

async function syncRange(fromBlock, toBlock, blockHash) {
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    const cursor = await client.query(
      "SELECT * FROM chain_sync_cursors WHERE chain_id = $1 AND contract_address = $2 FOR UPDATE",
      [settings.chainId, contract],
    );
    if (!cursor.rowCount || cursor.rows[0].reset_detected) throw new Error("Event cursor is missing or marked stale.");
    const currentCursor = BigInt(cursor.rows[0].last_processed_block);
    if (currentCursor >= toBlock) {
      await client.query("COMMIT");
      return { projects: 0, reports: 0, events: 0, fromBlock: String(toBlock + 1n), toBlock: String(toBlock), skipped: true };
    }
    const nextFromBlock = currentCursor + 1n;
    const logs = await chain().getLogs({ address: settings.contractAddress, events: eventAbi, fromBlock: nextFromBlock, toBlock });
    const summary = await applyEvents(client, logs, nextFromBlock, toBlock);
    await client.query(
      `UPDATE chain_sync_cursors SET last_processed_block = $3, last_block_hash = $4, updated_at = now()
        WHERE chain_id = $1 AND contract_address = $2`,
      [settings.chainId, contract, toBlock.toString(), blockHash.toLowerCase()],
    );
    await client.query("COMMIT");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function syncEvents() {
  await assertConfiguredChain();
  const publicClient = chain();
  const code = await publicClient.getCode({ address: settings.contractAddress });
  if (!code || code === "0x") throw new Error("No contract code at BOUNTYLOCK_ADDRESS.");
  const tokenCode = await publicClient.getCode({ address: settings.tokenAddress });
  if (!tokenCode || tokenCode === "0x") throw new Error("No token code at REWARD_TOKEN_ADDRESS.");
  const deploymentBlock = await publicClient.getBlock({ blockNumber: start });
  const previous = start === 0n ? null : await publicClient.getBlock({ blockNumber: start - 1n });
  let cursor = await db().query(
    "SELECT * FROM chain_sync_cursors WHERE chain_id = $1 AND contract_address = $2",
    [settings.chainId, contract],
  );
  if (!cursor.rowCount) {
    await db().query(
      `INSERT INTO chain_sync_cursors
         (chain_id, contract_address, deployment_start_block, start_block_hash, last_processed_block, last_block_hash)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (chain_id, contract_address) DO NOTHING`,
      [settings.chainId, contract, start.toString(), deploymentBlock.hash.toLowerCase(), (start - 1n).toString(), (previous?.hash ?? zeroHash).toLowerCase()],
    );
    cursor = await db().query("SELECT * FROM chain_sync_cursors WHERE chain_id = $1 AND contract_address = $2", [settings.chainId, contract]);
  }
  const state = cursor.rows[0];
  if (BigInt(state.deployment_start_block) !== start) await markReset("configured deployment start block changed");
  const currentStart = await publicClient.getBlock({ blockNumber: start });
  if (currentStart.hash.toLowerCase() !== state.start_block_hash.toLowerCase()) await markReset("deployment start block hash changed");
  const lastProcessed = BigInt(state.last_processed_block);
  if (lastProcessed >= start) {
    const currentLast = await publicClient.getBlock({ blockNumber: lastProcessed });
    if (currentLast.hash.toLowerCase() !== state.last_block_hash.toLowerCase()) await markReset("last processed block hash changed");
  }
  if (state.reset_detected) throw new Error("Chain cursor is marked stale; automatic replay is disabled.");

  const latest = await publicClient.getBlockNumber({ cacheTime: 0 });
  const summaries = [];
  for (let from = BigInt(state.last_processed_block) + 1n; from <= latest;) {
    const to = from + rangeSize - 1n < latest ? from + rangeSize - 1n : latest;
    const lastBlock = await publicClient.getBlock({ blockNumber: to });
    summaries.push(await syncRange(from, to, lastBlock.hash));
    from = to + 1n;
  }
  const final = await db().query(
    `SELECT deployment_start_block, last_processed_block, last_block_hash, reset_detected
       FROM chain_sync_cursors WHERE chain_id = $1 AND contract_address = $2`,
    [settings.chainId, contract],
  );
  return {
    chainId: settings.chainId, contractAddress: contract, deploymentStartBlock: String(start),
    latestBlock: String(latest), cursor: String(final.rows[0].last_processed_block),
    resetDetected: final.rows[0].reset_detected,
    batches: summaries.length,
    events: summaries.reduce((sum, item) => sum + item.events, 0),
    projects: summaries.reduce((sum, item) => sum + item.projects, 0),
    reports: summaries.reduce((sum, item) => sum + item.reports, 0),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await syncEvents()));
  } finally {
    await closeDb();
  }
}
