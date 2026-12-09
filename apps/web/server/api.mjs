import { randomUUID, timingSafeEqual } from "node:crypto";
import { basename, join } from "node:path";
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  decodeEventLog,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
  toBytes,
  toHex,
} from "viem";
import { db, bytes32, hex32, randomToken, sha256 } from "./db.mjs";
import { assertConfiguredChain, bountyLockAbi, chain, loginMessage, verifyLogin } from "./chain.mjs";
import { erc20MetadataAbi } from "./abi.mjs";
import { config, publicRpcUrl } from "./config.mjs";

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const response = (status, body, headers = {}) => {
  const responseHeaders = new Headers({ "Cache-Control": "no-store" });
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      if (key.toLowerCase() !== "set-cookie") responseHeaders.append(key, value);
    });
    for (const cookie of headers.getSetCookie()) responseHeaders.append("Set-Cookie", cookie);
  } else {
    for (const [key, value] of Object.entries(headers)) responseHeaders.append(key, value);
  }
  return Response.json(body, { status, headers: responseHeaders });
};
const fail = (status, message) => { throw new ApiError(status, message); };
const getId = (value) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value ?? "") || /^0x0{64}$/i.test(value)) fail(400, "Expected a nonzero bytes32 identifier.");
  return value.toLowerCase();
};
const normalizeAddress = (value) => {
  if (!isAddress(value, { strict: false })) fail(400, "Expected a valid 20-byte wallet address.");
  return getAddress(value.toLowerCase());
};
const projectIdBytes = (value) => bytes32(getId(value));
const jsonBody = async (request) => {
  try { return await request.json(); } catch { fail(400, "Request body must be valid JSON."); }
};
const sameSecret = (left, right) => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};
const cookies = (request) => Object.fromEntries((request.headers.get("cookie") ?? "").split(";").map((entry) => {
  const i = entry.indexOf("=");
  return i < 0 ? ["", ""] : [entry.slice(0, i).trim(), decodeURIComponent(entry.slice(i + 1).trim())];
}));
const appendCookie = (headers, key, value, maxAge, { httpOnly = false, secure = false } = {}) => {
  const parts = [`${key}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  headers.append("Set-Cookie", parts.join("; "));
};

function checkOrigin(request) {
  if (request.headers.get("origin") !== config().origin) fail(403, "Request origin is not allowed.");
}

async function requireSession(request, { mutation = false } = {}) {
  if (mutation) checkOrigin(request);
  const settings = config();
  const jar = cookies(request);
  if (!jar.bl_session) fail(401, "Authentication required.");
  const result = await db().query(
    "SELECT address, chain_id, csrf_hash FROM auth_sessions WHERE token_hash = $1 AND expires_at > now()",
    [sha256(jar.bl_session)],
  );
  if (!result.rowCount) fail(401, "Session is expired or invalid.");
  if (mutation) {
    const token = jar.bl_csrf;
    const header = request.headers.get("x-csrf-token");
    if (!token || !header || !sameSecret(token, header) || !sameSecret(sha256(token), result.rows[0].csrf_hash)) {
      fail(403, "CSRF token is missing or invalid.");
    }
  }
  return { address: result.rows[0].address, chainId: Number(result.rows[0].chain_id), settings };
}

async function requireSynced({ allowBehind = false } = {}) {
  const { chainId, contractAddress } = config();
  const result = await db().query(
    `SELECT last_processed_block, last_block_hash, reset_detected
       FROM chain_sync_cursors WHERE chain_id = $1 AND contract_address = $2`,
    [chainId, contractAddress.toLowerCase()],
  );
  if (!result.rowCount || result.rows[0].reset_detected) fail(503, "Chain projection is unavailable or marked stale; synchronize events and resolve any chain mismatch.");
  const latest = await chain().getBlockNumber({ cacheTime: 0 });
  const last = BigInt(result.rows[0].last_processed_block);
  if (latest < last) {
    await db().query("UPDATE chain_sync_cursors SET reset_detected = true, updated_at = now() WHERE chain_id = $1 AND contract_address = $2", [chainId, contractAddress.toLowerCase()]);
    fail(503, "The configured chain is behind the persisted cursor; projection is marked stale.");
  }
  if (latest > last && !allowBehind) fail(503, "Chain projection is behind the latest confirmed block; POST /api/sync before reading current chain state.");
  const canonical = await chain().getBlock({ blockNumber: last });
  if (canonical.hash.toLowerCase() !== result.rows[0].last_block_hash.toLowerCase()) {
    await db().query("UPDATE chain_sync_cursors SET reset_detected = true, updated_at = now() WHERE chain_id = $1 AND contract_address = $2", [chainId, contractAddress.toLowerCase()]);
    fail(503, "Persisted cursor block hash does not match the configured chain; projection is marked stale.");
  }
  return { lastProcessedBlock: String(last), latestBlock: String(latest) };
}

async function projectFor(projectId, address) {
  const result = await db().query("SELECT * FROM projects WHERE project_id = $1", [projectIdBytes(projectId)]);
  if (!result.rowCount) fail(404, "Project not found.");
  const project = result.rows[0];
  if (project.owner !== address && !project.reviewers.includes(address)) fail(404, "Project not found.");
  return project;
}

async function reportFor(reportId, address) {
  const result = await db().query(
    `SELECT r.*, p.owner, p.reviewers, p.title AS project_title
       FROM reports r JOIN projects p USING (project_id) WHERE r.report_id = $1`,
    [projectIdBytes(reportId)],
  );
  if (!result.rowCount) fail(404, "Report not found.");
  const report = result.rows[0];
  if (report.author !== address && report.owner !== address && !report.reviewers.includes(address)) fail(404, "Report not found.");
  return report;
}

const projectView = (row, { includeFinance = true } = {}) => ({
  id: hex32(row.project_id),
  owner: row.owner,
  reviewers: row.reviewers,
  threshold: Number(row.threshold),
  category: row.category,
  isPublic: row.is_public,
  title: row.title,
  description: row.description,
  conditions: row.conditions,
  availableBalance: includeFinance ? String(row.available_balance) : null,
  reservedBalance: includeFinance ? String(row.reserved_balance) : null,
  createdAt: row.created_at.toISOString(),
});
const reportView = (row) => ({
  id: hex32(row.report_id),
  projectId: hex32(row.project_id),
  title: row.title,
  author: row.author,
  reportHash: hex32(row.report_hash),
  submittedAt: row.submitted_at.toISOString(),
  agreedAmount: row.agreed_amount === null ? null : String(row.agreed_amount),
  onChainAmount: row.on_chain_amount === null ? null : String(row.on_chain_amount),
  deadline: row.deadline === null ? null : String(row.deadline),
  approvals: row.approvals,
  rejections: row.rejections,
  status: row.status,
});

const MAX_REVIEWERS = 7;
const CATEGORIES = new Set(["bug_bounty", "contest", "delivery", "bounty_request"]);
const sameAddresses = (left, right) => left.length === right.length &&
  left.every((address, i) => address.toLowerCase() === right[i].toLowerCase());

function requirePanel(body) {
  if (!Array.isArray(body.reviewers) || body.reviewers.length < 1 || body.reviewers.length > MAX_REVIEWERS ||
      !body.reviewers.every((address) => isAddress(address, { strict: false }))) {
    fail(400, `reviewers must contain 1 to ${MAX_REVIEWERS} valid addresses.`);
  }
  const reviewers = body.reviewers.map(normalizeAddress);
  if (new Set(reviewers.map((a) => a.toLowerCase())).size !== reviewers.length || reviewers.some((a) => /^0x0{40}$/i.test(a))) {
    fail(400, "reviewer addresses must be nonzero and distinct.");
  }
  const threshold = body.threshold === undefined ? Math.floor(reviewers.length / 2) + 1 : Number(body.threshold);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > reviewers.length) {
    fail(400, "threshold must be an integer between 1 and the number of reviewers.");
  }
  return { reviewers, threshold };
}

function requireCategory(value) {
  if (value === undefined) return "bug_bounty";
  if (!CATEGORIES.has(value)) fail(400, "category must be one of bug_bounty, contest, delivery, bounty_request.");
  return value;
}

function requireText(value, label, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail(400, `${label} must contain 1 to ${max} characters.`);
  return value.trim();
}
function requireAmount(value) {
  if (typeof value !== "string" && typeof value !== "number") fail(400, "amount must be an integer token-base-unit string.");
  const text = String(value);
  if (!/^[1-9][0-9]{0,77}$/.test(text)) fail(400, "amount must be a positive integer token-base-unit string.");
  return BigInt(text);
}

async function decodeProjectCreated(receipt, expected) {
  if (receipt.status !== "success") fail(400, "Project creation transaction reverted.");
  const { contractAddress } = config();
  const logs = receipt.logs.filter((log) => log.address.toLowerCase() === contractAddress.toLowerCase());
  for (const log of logs) {
    try {
      const decoded = decodeEventLog({ abi: bountyLockAbi, data: log.data, topics: log.topics });
      if (decoded.eventName !== "ProjectCreated") continue;
      const { projectId, owner, reviewers, threshold } = decoded.args;
      if (projectId.toLowerCase() !== expected.projectId || owner.toLowerCase() !== expected.owner.toLowerCase()) continue;
      if (!sameAddresses(reviewers, expected.reviewers) || threshold !== expected.threshold) continue;
      const state = await chain().readContract({ address: contractAddress, abi: bountyLockAbi, functionName: "getProject", args: [projectId], blockNumber: receipt.blockNumber });
      if (!state.exists || state.owner.toLowerCase() !== expected.owner.toLowerCase() || !sameAddresses(state.reviewers, expected.reviewers) || state.threshold !== expected.threshold) continue;
      return log;
    } catch (error) {
      if (error instanceof ApiError) throw error;
    }
  }
  fail(400, "No matching confirmed ProjectCreated event was found on the configured contract.");
}

async function challenge(request) {
  checkOrigin(request);
  const body = await jsonBody(request);
  if (!isAddress(body.address, { strict: false })) fail(400, "address must be a valid wallet address.");
  if (Number(body.chainId) !== config().chainId) fail(400, "Login chain does not match the configured chain.");
  await assertConfiguredChain();
  const address = normalizeAddress(body.address);
  const nonce = randomToken(32);
  const message = loginMessage({ domain: config().domain, address, chainId: config().chainId, nonce });
  await db().query(
    "INSERT INTO auth_challenges (nonce_hash, address, domain, chain_id, expires_at) VALUES ($1, $2, $3, $4, now() + ($5 * interval '1 second'))",
    [sha256(nonce), address, config().domain, config().chainId, config().challengeTtlSeconds],
  );
  return response(200, { nonce, message, expiresInSeconds: config().challengeTtlSeconds });
}

async function verify(request) {
  checkOrigin(request);
  const body = await jsonBody(request);
  if (typeof body.nonce !== "string" || typeof body.signature !== "string") fail(400, "nonce and signature are required.");
  const result = await db().query(
    "SELECT address, domain, chain_id FROM auth_challenges WHERE nonce_hash = $1 AND consumed_at IS NULL AND expires_at > now()",
    [sha256(body.nonce)],
  );
  if (!result.rowCount) fail(401, "Challenge is expired, unknown, or already used.");
  const challenge = result.rows[0];
  if (challenge.domain !== config().domain || Number(challenge.chain_id) !== config().chainId) fail(401, "Challenge domain or chain is invalid.");
  const message = loginMessage({ domain: challenge.domain, address: challenge.address, chainId: Number(challenge.chain_id), nonce: body.nonce });
  let valid;
  try {
    valid = await verifyLogin(challenge.address, message, body.signature);
  } catch {
    fail(503, "Configured RPC could not verify the wallet signature.");
  }
  if (!valid) fail(401, "Wallet signature is invalid.");

  const client = await db().connect();
  const session = randomToken();
  const csrf = randomToken();
  try {
    await client.query("BEGIN");
    const consumed = await client.query(
      "UPDATE auth_challenges SET consumed_at = now() WHERE nonce_hash = $1 AND consumed_at IS NULL AND expires_at > now() RETURNING address, chain_id",
      [sha256(body.nonce)],
    );
    if (!consumed.rowCount) fail(401, "Challenge has already been used or expired.");
    await client.query(
      "INSERT INTO auth_sessions (token_hash, address, chain_id, csrf_hash, expires_at) VALUES ($1, $2, $3, $4, now() + ($5 * interval '1 hour'))",
      [sha256(session), challenge.address, challenge.chain_id, sha256(csrf), config().sessionTtlHours],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  const headers = new Headers();
  appendCookie(headers, "bl_session", session, config().sessionTtlHours * 3600, { httpOnly: true, secure: config().origin.startsWith("https:") });
  appendCookie(headers, "bl_csrf", csrf, config().sessionTtlHours * 3600, { secure: config().origin.startsWith("https:") });
  return response(200, { address: challenge.address, chainId: Number(challenge.chain_id), csrfToken: csrf }, headers);
}

async function transactionPayload(functionName, args) {
  const { contractAddress, chainId } = config();
  return { chainId, to: contractAddress, data: encodeFunctionData({ abi: bountyLockAbi, functionName, args }), value: "0x0" };
}

async function createProject(request, session) {
  const body = await jsonBody(request);
  const projectId = getId(body.projectId);
  const { reviewers, threshold } = requirePanel(body);
  const category = requireCategory(body.category);
  if (body.isPublic !== undefined && typeof body.isPublic !== "boolean") fail(400, "isPublic must be boolean.");
  const isPublic = body.isPublic ?? false;
  const title = requireText(body.title, "title", 160);
  const description = typeof body.description === "string" ? body.description.slice(0, 5000) : "";
  if (body.conditions === null || typeof body.conditions !== "object" || Array.isArray(body.conditions)) fail(400, "conditions must be an object.");
  if (Buffer.byteLength(JSON.stringify(body.conditions)) > 16_384) fail(400, "conditions exceed 16 KB.");
  if (typeof body.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(body.txHash)) fail(400, "txHash must identify a transaction to verify; it is not accepted as proof by itself.");

  await assertConfiguredChain();
  let receipt;
  try { receipt = await chain().getTransactionReceipt({ hash: body.txHash }); } catch { fail(400, "Project creation transaction is not mined or unavailable."); }
  if (receipt.from.toLowerCase() !== session.address.toLowerCase()) fail(403, "Project creation sender does not match the authenticated wallet.");
  const log = await decodeProjectCreated(receipt, { projectId, owner: session.address, reviewers, threshold });
  const latestBlock = await chain().getBlockNumber({ cacheTime: 0 });
  const state = await chain().readContract({
    address: config().contractAddress, abi: bountyLockAbi, functionName: "getProject",
    args: [projectId], blockNumber: latestBlock,
  });
  if (!state.exists || state.owner.toLowerCase() !== session.address.toLowerCase() ||
      !sameAddresses(state.reviewers, reviewers) || state.threshold !== threshold) {
    fail(409, "Current on-chain project state does not match the verified creation event.");
  }
  const client = await db().connect();
  let project;
  let recovered = false;
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      `INSERT INTO projects
         (project_id, owner, reviewers, threshold, category, is_public, title, description, conditions, creation_tx_hash, available_balance, reserved_balance, chain_exists)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, true) RETURNING *`,
      [projectIdBytes(projectId), session.address, JSON.stringify(reviewers), threshold, category, isPublic, title, description, JSON.stringify(body.conditions), body.txHash.toLowerCase(), state.availableBalance.toString(), state.reservedBalance.toString()],
    );
    await client.query(
      `UPDATE chain_events SET projection_status = 'applied', projection_error = NULL
        WHERE chain_id = $1 AND contract_address = $2 AND tx_hash = $3 AND log_index = $4
          AND event_name = 'ProjectCreated'`,
      [config().chainId, config().contractAddress.toLowerCase(), body.txHash.toLowerCase(), log.logIndex],
    );
    await client.query("COMMIT");
    project = inserted.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") {
      const existing = await db().query(
        "SELECT * FROM projects WHERE project_id = $1 OR creation_tx_hash = $2 LIMIT 1",
        [projectIdBytes(projectId), body.txHash.toLowerCase()],
      );
      const row = existing.rows[0];
      if (!row || row.project_id.toString("hex") !== projectId.slice(2) ||
          row.owner.toLowerCase() !== session.address.toLowerCase() ||
          !sameAddresses(row.reviewers, reviewers) || Number(row.threshold) !== threshold ||
          row.category !== category || row.is_public !== isPublic ||
          row.title !== title || row.description !== description ||
          !isDeepStrictEqual(row.conditions, body.conditions) ||
          row.creation_tx_hash !== body.txHash.toLowerCase()) {
        fail(409, "Project ID or creation transaction is already registered with different metadata.");
      }
      project = row;
      recovered = true;
    } else {
      throw error;
    }
  } finally {
    client.release();
  }
  return response(recovered ? 200 : 201, { project: projectView(project), confirmedAtBlock: String(receipt.blockNumber), logIndex: log.logIndex, recovered });
}

async function submitReport(request, session, projectId) {
  const project = await db().query("SELECT 1 FROM projects WHERE project_id = $1", [projectIdBytes(projectId)]);
  if (!project.rowCount) fail(404, "Project not found.");
  const body = await jsonBody(request);
  const title = requireText(body.title, "title", 200);
  if (typeof body.text !== "string" || !body.text.trim() || Buffer.byteLength(body.text) > 100_000) fail(400, "text must contain 1 to 100000 UTF-8 bytes.");
  const text = body.text;
  const reportId = body.reportId === undefined ? keccak256(toHex(randomToken(32))) : getId(body.reportId);
  const reportHash = keccak256(toHex(toBytes(`${title}\n${text}`)));
  const inserted = await db().query(
    `INSERT INTO reports (report_id, project_id, author, report_hash, title, confidential_text)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, report_id) DO NOTHING RETURNING *`,
    [bytes32(reportId), projectIdBytes(projectId), session.address, bytes32(reportHash), title, text],
  );
  if (inserted.rowCount) return response(201, { report: reportView(inserted.rows[0]), chainAction: null });
  const existing = await db().query(
    "SELECT * FROM reports WHERE project_id = $1 AND report_id = $2",
    [projectIdBytes(projectId), bytes32(reportId)],
  );
  if (!existing.rowCount || existing.rows[0].author !== session.address ||
      !Buffer.from(existing.rows[0].report_hash).equals(bytes32(reportHash)) || existing.rows[0].title !== title) {
    fail(409, "Report recovery identifier is already used by different report data.");
  }
  return response(200, { report: reportView(existing.rows[0]), chainAction: null, recovered: true });
}

async function uploadAttachment(request, session, reportId) {
  const report = await reportFor(reportId, session.address);
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) fail(400, "A nonempty file field is required.");
  if (file.size > config().maxAttachmentBytes) fail(413, "Attachment exceeds the configured size limit.");
  const displayName = basename(file.name).split("").filter((character) => {
    const code = character.charCodeAt(0);
    return code > 31 && code !== 127;
  }).join("").slice(0, 255) || "attachment";
  const id = randomUUID();
  const storageKey = `${id}.bin`;
  await mkdir(config().storageDir, { recursive: true, mode: 0o700 });
  const fullPath = join(config().storageDir, storageKey);
  await writeFile(fullPath, Buffer.from(await file.arrayBuffer()), { flag: "wx", mode: 0o600 });
  try {
    await db().query(
      "INSERT INTO report_attachments (attachment_id, report_id, original_name, content_type, byte_length, storage_key) VALUES ($1, $2, $3, $4, $5, $6)",
      [id, bytes32(reportId), displayName, file.type || "application/octet-stream", file.size, storageKey],
    );
  } catch (error) {
    await unlink(fullPath).catch(() => undefined);
    throw error;
  }
  return response(201, { id, reportId: hex32(report.report_id), filename: displayName, size: file.size });
}

async function attachment(request, session, reportId, attachmentId) {
  await reportFor(reportId, session.address);
  const result = await db().query(
    "SELECT original_name, content_type, byte_length, storage_key FROM report_attachments WHERE attachment_id = $1 AND report_id = $2",
    [attachmentId, bytes32(reportId)],
  );
  if (!result.rowCount) fail(404, "Attachment not found.");
  const row = result.rows[0];
  let content;
  try { content = await readFile(join(config().storageDir, row.storage_key)); } catch { fail(404, "Attachment not found."); }
  const fallbackName = row.original_name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encodedName = encodeURIComponent(row.original_name).replace(/['()*]/g, (character) => (
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  ));
  return new Response(content, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": row.content_type,
      "Content-Length": String(row.byte_length),
      "Content-Disposition": `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function prepareAction(path, request, session) {
  const parts = path.split("/");
  const { contractAddress } = config();
  const client = chain();
  if (parts[2] === "projects" && parts[4] === "transactions" && parts[5] === "deposit") {
    const projectId = getId(parts[3]);
    const project = await projectFor(projectId, session.address);
    if (project.owner !== session.address) fail(403, "Only the project owner can deposit.");
    const amount = requireAmount((await jsonBody(request)).amount);
    return response(200, {
      approvalTransaction: {
        to: config().tokenAddress,
        data: encodeFunctionData({
          abi: [{ type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] }],
          functionName: "approve",
          args: [contractAddress, amount],
        }),
        value: "0x0",
        chainId: config().chainId,
      },
      escrowTransaction: await transactionPayload("depositProjectFunds", [projectId, amount]),
    });
  }
  if (parts[2] === "projects" && parts[4] === "transactions" && parts[5] === "withdraw") {
    const projectId = getId(parts[3]);
    const project = await projectFor(projectId, session.address);
    if (project.owner !== session.address) fail(403, "Only the project owner can withdraw.");
    const amount = requireAmount((await jsonBody(request)).amount);
    return response(200, { transaction: await transactionPayload("withdrawAvailable", [projectId, amount]) });
  }
  if (parts[2] === "reports" && parts[4] === "transactions" && parts[5] === "accept") {
    const reportId = getId(parts[3]);
    const report = await reportFor(reportId, session.address);
    if (report.owner !== session.address) fail(403, "Only the project owner can accept a report.");
    if (report.status !== "submitted" || report.agreed_amount !== null) fail(409, "Report already has an accepted or pending reward.");
    const body = await jsonBody(request);
    const amount = requireAmount(body.amount);
    const deadline = BigInt(body.deadline ?? -1);
    if (deadline <= BigInt(Math.floor(Date.now() / 1000)) || deadline > 18_446_744_073_709_551_615n) fail(400, "deadline must be a future uint64 timestamp.");
    const projectState = await client.readContract({ address: contractAddress, abi: bountyLockAbi, functionName: "getProject", args: [hex32(report.project_id)] });
    if (amount > projectState.availableBalance) fail(409, "Requested reward exceeds confirmed project funds.");
    const intentId = randomUUID();
    await db().query(
      "INSERT INTO acceptance_intents (intent_id, project_id, report_id, agreed_amount, deadline, prepared_by) VALUES ($1, $2, $3, $4, $5, $6)",
      [intentId, report.project_id, report.report_id, amount.toString(), deadline.toString(), session.address],
    );
    return response(200, { intentId, transaction: await transactionPayload("acceptReportAndReserve", [hex32(report.project_id), hex32(report.report_id), report.author, hex32(report.report_hash), amount, deadline]) });
  }
  if (parts[2] === "reports" && parts[4] === "transactions" && parts[5] === "vote") {
    const reportId = getId(parts[3]);
    const report = await reportFor(reportId, session.address);
    if (!report.reviewers.includes(session.address)) fail(403, "Only assigned reviewers can vote.");
    if (report.status !== "pending") fail(409, "Only a pending on-chain report can be voted on.");
    const priorVote = await client.readContract({
      address: contractAddress,
      abi: bountyLockAbi,
      functionName: "getVote",
      args: [hex32(report.project_id), hex32(report.report_id), session.address],
    });
    if (priorVote !== 0) fail(409, "Reviewer has already voted on this report.");
    const body = await jsonBody(request);
    if (typeof body.approved !== "boolean") fail(400, "approved must be boolean.");
    const { approved } = body;
    return response(200, { transaction: await transactionPayload("castVote", [hex32(report.project_id), hex32(report.report_id), approved]) });
  }
  if (parts[2] === "reports" && parts[4] === "transactions" && parts[5] === "expire") {
    const report = await reportFor(getId(parts[3]), session.address);
    if (report.status !== "pending") fail(409, "Only a pending on-chain report can be closed after its deadline.");
    const latest = await client.getBlock({ blockTag: "latest" });
    if (latest.timestamp <= BigInt(report.deadline)) fail(409, "The review deadline has not passed yet.");
    return response(200, { transaction: await transactionPayload("expireReport", [hex32(report.project_id), hex32(report.report_id)]) });
  }
  return null;
}

async function dispatch(request) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  if (path === "/api/runtime-config" && method === "GET") {
    const settings = config();
    let rpcUrl;
    try {
      rpcUrl = publicRpcUrl(settings.rpcUrl);
    } catch {
      fail(503, "The configured RPC endpoint cannot be exposed to the client.");
    }
    await assertConfiguredChain();
    const [symbol, decimals] = await Promise.all([
      chain().readContract({ address: settings.tokenAddress, abi: erc20MetadataAbi, functionName: "symbol" }),
      chain().readContract({ address: settings.tokenAddress, abi: erc20MetadataAbi, functionName: "decimals" }),
    ]);
    return response(200, {
      chainId: settings.chainId,
      rpcUrl,
      bountyLockAddress: settings.contractAddress,
      token: { address: settings.tokenAddress, symbol, decimals },
    });
  }
  if (path === "/api/auth/challenge" && method === "POST") return challenge(request);
  if (path === "/api/auth/verify" && method === "POST") return verify(request);
  if (path === "/api/board" && method === "GET") {
    const sync = await requireSynced({ allowBehind: true });
    const category = url.searchParams.get("category");
    if (category !== null && !CATEGORIES.has(category)) fail(400, "Unknown category.");
    const result = await db().query(
      `SELECT p.*, (SELECT count(*)::integer FROM reports r WHERE r.project_id = p.project_id) AS submission_count
         FROM projects p WHERE p.is_public AND ($1::text IS NULL OR p.category = $1)
        ORDER BY p.created_at DESC LIMIT 100`,
      [category],
    );
    return response(200, {
      projects: result.rows.map((row) => ({
        ...projectView(row, { includeFinance: false }),
        reviewers: undefined,
        reviewerCount: row.reviewers.length,
        submissionCount: row.submission_count,
      })),
      syncedThrough: sync.lastProcessedBlock,
    });
  }

  const session = await requireSession(request, { mutation: !["GET", "HEAD", "OPTIONS"].includes(method) });
  if (path === "/api/auth/session" && method === "GET") return response(200, { address: session.address, chainId: session.chainId });
  if (path === "/api/auth/logout" && method === "POST") {
    const jar = cookies(request);
    await db().query("DELETE FROM auth_sessions WHERE token_hash = $1", [sha256(jar.bl_session)]);
    const headers = new Headers();
    appendCookie(headers, "bl_session", "", 0, { httpOnly: true, secure: config().origin.startsWith("https:") });
    appendCookie(headers, "bl_csrf", "", 0, { secure: config().origin.startsWith("https:") });
    return response(200, { ok: true }, headers);
  }

  if (path === "/api/sync" && method === "POST") {
    try {
      const { syncEvents } = await import("../../../backend/sync.mjs");
      return response(200, await syncEvents());
    } catch (error) {
      console.error("BountyLock event synchronization failed", error);
      return response(503, { error: error?.message ?? "Chain projection synchronization failed." });
    }
  }

  if (path === "/api/projects" && method === "GET") {
    const sync = await requireSynced();
    const result = await db().query(
      `SELECT DISTINCT p.* FROM projects p LEFT JOIN reports r USING (project_id)
        WHERE p.owner = $1 OR p.reviewers @> $2::jsonb OR r.author = $1
        ORDER BY p.created_at DESC`,
      [session.address, JSON.stringify([session.address])],
    );
    return response(200, {
      projects: result.rows.map((project) => projectView(project, {
        includeFinance: project.owner.toLowerCase() === session.address.toLowerCase() ||
          project.reviewers.some((reviewer) => reviewer.toLowerCase() === session.address.toLowerCase()),
      })),
      syncedThrough: sync.lastProcessedBlock,
    });
  }
  if (path === "/api/projects/prepare" && method === "POST") {
    const body = await jsonBody(request);
    const projectId = getId(body.projectId);
    const { reviewers, threshold } = requirePanel(body);
    return response(200, { transaction: await transactionPayload("createProject", [projectId, reviewers, threshold]) });
  }
  if (path === "/api/projects" && method === "POST") return createProject(request, session);
  if (path === "/api/projects" && method === "PATCH") fail(405, "Use PATCH /api/projects/{projectId} to update a project.");

  const action = await prepareAction(path, request, session);
  if (action) return action;

  const projectReports = path.match(/^\/api\/projects\/(0x[0-9a-fA-F]{64})\/reports$/);
  if (projectReports && method === "GET") {
    const sync = await requireSynced();
    const projectId = getId(projectReports[1]);
    const selectedProject = await db().query("SELECT owner, reviewers FROM projects WHERE project_id = $1", [projectIdBytes(projectId)]);
    if (!selectedProject.rowCount) fail(404, "Project not found.");
    const project = selectedProject.rows[0];
    const isStaff = project.owner === session.address || project.reviewers.includes(session.address);
    if (!isStaff) {
      const authored = await db().query("SELECT 1 FROM reports WHERE project_id = $1 AND author = $2 LIMIT 1", [projectIdBytes(projectId), session.address]);
      if (!authored.rowCount) fail(404, "Project not found.");
    }
    const query = (url.searchParams.get("query") ?? "").trim();
    if (query.length > 120) fail(400, "Search query must not exceed 120 characters.");
    const escaped = query.replace(/[\\%_]/g, "\\$&");
    const values = [projectIdBytes(projectId)];
    let predicate = "";
    if (!isStaff) {
      values.push(session.address);
      predicate += ` AND author = $${values.length}`;
    }
    if (query) {
      values.push(`%${escaped}%`);
      predicate += ` AND (title ILIKE $${values.length} ESCAPE '\\' OR confidential_text ILIKE $${values.length} ESCAPE '\\')`;
    }
    const result = await db().query(
      `SELECT * FROM reports WHERE project_id = $1${predicate} ORDER BY submitted_at DESC`,
      values,
    );
    return response(200, { reports: result.rows.map(reportView), syncedThrough: sync.lastProcessedBlock });
  }
  if (projectReports && method === "POST") return submitReport(request, session, getId(projectReports[1]));

  const projectItem = path.match(/^\/api\/projects\/(0x[0-9a-fA-F]{64})$/);
  if (projectItem && method === "GET") {
    const sync = await requireSynced();
    const project = await projectFor(projectItem[1], session.address);
    const reportCounts = await db().query("SELECT status, count(*)::integer AS count FROM reports WHERE project_id = $1 GROUP BY status", [project.project_id]);
    return response(200, { project: projectView(project), reports: reportCounts.rows, syncedThrough: sync.lastProcessedBlock });
  }
  if (projectItem && method === "PATCH") {
    const sync = await requireSynced();
    const project = await projectFor(projectItem[1], session.address);
    if (project.owner !== session.address) fail(403, "Only the project owner can edit project metadata.");
    const body = await jsonBody(request);
    const title = body.title === undefined ? project.title : requireText(body.title, "title", 160);
    const description = body.description === undefined ? project.description : (typeof body.description === "string" && body.description.length <= 5000 ? body.description : fail(400, "description exceeds 5000 characters."));
    const conditions = body.conditions === undefined ? project.conditions : body.conditions;
    if (conditions === null || typeof conditions !== "object" || Array.isArray(conditions) || Buffer.byteLength(JSON.stringify(conditions)) > 16_384) fail(400, "conditions must be an object no larger than 16 KB.");
    const category = body.category === undefined ? project.category : requireCategory(body.category);
    if (body.isPublic !== undefined && typeof body.isPublic !== "boolean") fail(400, "isPublic must be boolean.");
    const isPublic = body.isPublic ?? project.is_public;
    const updated = await db().query(
      "UPDATE projects SET title = $2, description = $3, conditions = $4::jsonb, category = $5, is_public = $6 WHERE project_id = $1 RETURNING *",
      [project.project_id, title, description, JSON.stringify(conditions), category, isPublic],
    );
    return response(200, { project: projectView(updated.rows[0]), syncedThrough: sync.lastProcessedBlock });
  }

  const attach = path.match(/^\/api\/reports\/(0x[0-9a-fA-F]{64})\/attachments$/);
  if (attach && method === "POST") return uploadAttachment(request, session, getId(attach[1]));
  const download = path.match(/^\/api\/reports\/(0x[0-9a-fA-F]{64})\/attachments\/([0-9a-f-]{36})$/i);
  if (download && method === "GET") return attachment(request, session, getId(download[1]), download[2]);
  const reportRoute = path.match(/^\/api\/reports\/(0x[0-9a-fA-F]{64})(?:\/(history))?$/);
  if (reportRoute && method === "GET") {
    const sync = await requireSynced();
    const report = await reportFor(getId(reportRoute[1]), session.address);
    if (reportRoute[2] === "history") {
      const events = await db().query(
        `SELECT event_name, payload, tx_hash, log_index, block_number, projection_status
           FROM chain_events WHERE chain_id = $1 AND contract_address = $2
             AND payload->>'projectId' = $3 AND payload->>'reportId' = $4
           ORDER BY block_number, log_index`,
        [config().chainId, config().contractAddress.toLowerCase(), hex32(report.project_id), hex32(report.report_id)],
      );
      return response(200, { history: events.rows.map((row) => ({
        event: row.event_name,
        ...row.payload,
        txHash: row.tx_hash,
        logIndex: row.log_index,
        blockNumber: String(row.block_number),
        projectionStatus: row.projection_status,
      })), syncedThrough: sync.lastProcessedBlock });
    }
    const attachments = await db().query("SELECT attachment_id, original_name, content_type, byte_length, created_at FROM report_attachments WHERE report_id = $1 ORDER BY created_at", [report.report_id]);
    return response(200, { report: { ...reportView(report), text: report.confidential_text }, attachments: attachments.rows.map((item) => ({ id: item.attachment_id, filename: item.original_name, contentType: item.content_type, size: Number(item.byte_length), createdAt: item.created_at.toISOString() })), syncedThrough: sync.lastProcessedBlock });
  }
  return response(404, { error: "Not found." });
}

export async function handleApi(request) {
  try { return await dispatch(request); } catch (error) {
    if (error instanceof ApiError) return response(error.status, { error: error.message });
    if (error?.code === "42P01") return response(503, { error: "Database schema is not initialized; run npm run db:migrate." });
    console.error("BountyLock API error", error);
    return response(Number.isInteger(error?.status) ? error.status : 500, { error: error?.message ?? "Internal server error." });
  }
}
