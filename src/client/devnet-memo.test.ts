import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Keypair, Transaction } from "@solana/web3.js";
import { MEMO_PROGRAM_ID } from "@solana/spl-memo";
import { signDevnetMemo, isPhantomAvailable } from "./devnet-memo.ts";

// No network: the blockhash request is answered locally, and the "wallet" records
// the transaction instead of sending it. Nothing is published.
function withFakes<T>(wallet: unknown, run: () => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const previousWindow = g.window;
  const previousFetch = globalThis.fetch;
  g.window = { solana: wallet };
  const blockhash = Keypair.generate().publicKey.toBase58();
  globalThis.fetch = (async () => new Response(JSON.stringify({
    jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: { blockhash, lastValidBlockHeight: 100 } }
  }), { headers: { "content-type": "application/json" } })) as typeof fetch;
  return run().finally(() => { g.window = previousWindow; globalThis.fetch = previousFetch; });
}

test("builds one memo instruction with the given text, paid for by the connected wallet", async () => {
  const signer = Keypair.generate();
  let sent: Transaction | null = null;
  const wallet = {
    isPhantom: true,
    connect: async () => ({ publicKey: signer.publicKey }),
    signAndSendTransaction: async (tx: Transaction) => { sent = tx; return { signature: "sig-123" }; }
  };
  const memo = `MW1:${"a".repeat(64)}`;
  const result = await withFakes(wallet, () => signDevnetMemo(memo));
  assert.deepEqual(result, { signer: signer.publicKey.toBase58(), signature: "sig-123" });
  const tx = sent as unknown as Transaction;
  assert.ok(tx.feePayer?.equals(signer.publicKey), "the wallet pays");
  assert.equal(tx.instructions.length, 1);
  assert.ok(tx.instructions[0]!.programId.equals(MEMO_PROGRAM_ID), "the instruction goes to the SPL Memo program");
  assert.equal(Buffer.from(tx.instructions[0]!.data).toString("utf8"), memo, "the memo text is exactly the package memo");
});

test("refuses without Phantom, without a public key, or without a returned signature", async () => {
  const signer = Keypair.generate();
  await assert.rejects(() => withFakes(undefined, () => signDevnetMemo("MW1:x")), /Phantom wallet is required/);
  await assert.rejects(() => withFakes({ isPhantom: true, connect: async () => ({}) }, () => signDevnetMemo("MW1:x")), /public key/);
  await assert.rejects(() => withFakes({
    isPhantom: true, connect: async () => ({ publicKey: signer.publicKey }), signAndSendTransaction: async () => ({})
  }, () => signDevnetMemo("MW1:x")), /did not return a transaction signature/);
});

test("main.tsx loads the Solana code only on demand", () => {
  const source = fs.readFileSync(new URL("./main.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from "@solana\//, "no static Solana import may remain in main.tsx");
  assert.match(source, /await import\("\.\/devnet-memo\.ts"\)/);
});

test("isPhantomAvailable reports whether window.solana is Phantom", () => {
  const g = globalThis as Record<string, unknown>;
  const previousWindow = g.window;

  g.window = { solana: { isPhantom: true } };
  assert.equal(isPhantomAvailable(), true, "Phantom present");

  g.window = { solana: { isPhantom: false } };
  assert.equal(isPhantomAvailable(), false, "non-Phantom provider");

  g.window = {};
  assert.equal(isPhantomAvailable(), false, "no solana provider");

  g.window = undefined as unknown as Window;
  assert.equal(isPhantomAvailable(), false, "no window.solana at all");

  g.window = previousWindow;
});
