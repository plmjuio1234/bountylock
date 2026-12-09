import test from "node:test";
import assert from "node:assert/strict";
import { verifyMessage as verifyEoaMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bountyLockAbi } from "../../apps/web/server/abi.mjs";
import { loginMessage } from "../../apps/web/server/chain.mjs";
import { publicRpcUrl } from "../../apps/web/server/config.mjs";

test("login challenge binds origin, checksum address, chain and nonce", async () => {
  const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const fields = { domain: "127.0.0.1:3001", address: account.address, chainId: 31337, nonce: "fresh-random-nonce" };
  const message = loginMessage(fields);
  const signature = await account.signMessage({ message });
  assert.equal(await verifyEoaMessage({ address: account.address, message, signature }), true);
  for (const altered of [
    message.replace(fields.domain, "evil.example"),
    message.replace(String(fields.chainId), "1"),
    message.replace(fields.nonce, "replayed-with-different-nonce"),
    message.replace(fields.address, `0x${"22".repeat(20)}`),
  ]) {
    assert.equal(await verifyEoaMessage({ address: account.address, message: altered, signature }), false);
  }
});

test("server ABI names the compiled BountyLock transaction and event surface", () => {
  assert.deepEqual(
    bountyLockAbi.filter((item) => item.type === "function").map((item) => item.name),
    ["createProject", "depositProjectFunds", "acceptReportAndReserve", "castVote", "expireReport", "withdrawAvailable", "getProject", "getReport", "getVote", "reportKey", "rewardToken"],
  );
  assert.deepEqual(
    bountyLockAbi.filter((item) => item.type === "event").map((item) => item.name).sort(),
    ["FundsWithdrawn", "ProjectCreated", "ProjectFundsDeposited", "ReportAccepted", "ReportSettled", "VoteCast"].sort(),
  );
});

test("public RPC metadata rejects embedded credentials and private paths", () => {
  assert.equal(publicRpcUrl("http://127.0.0.1:8547"), "http://127.0.0.1:8547");
  assert.equal(publicRpcUrl("https://rpc.example.test/"), "https://rpc.example.test");
  for (const value of [
    "https://user:secret@rpc.example.test",
    "https://rpc.example.test/provider-secret",
    "https://rpc.example.test/?api_key=secret",
    "https://rpc.example.test/#private",
    "file:///tmp/rpc",
  ]) {
    assert.throws(() => publicRpcUrl(value), /cannot be exposed to the client/);
  }
});
