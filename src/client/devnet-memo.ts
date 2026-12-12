/**
 * Phantom signing of a Market Worlds memo on Solana Devnet.
 *
 * Kept in its own module so the Solana libraries (about 40% of the client's
 * code) are loaded only when someone signs a package, not on every page load.
 * main.tsx imports this with a dynamic import().
 */
import { Connection, PublicKey, Transaction, clusterApiUrl } from "@solana/web3.js";
import { createMemoInstruction } from "@solana/spl-memo";

type PhantomProvider = {
  isPhantom?: boolean;
  publicKey?: PublicKey;
  connect?: () => Promise<{ publicKey: PublicKey }>;
  signAndSendTransaction?: (transaction: Transaction) => Promise<{ signature: string }>;
};

/** True when a Phantom wallet provider is present on `window.solana`. */
export function isPhantomAvailable(): boolean {
  const g = globalThis as Record<string, unknown>;
  const wallet = (g.window as { solana?: PhantomProvider } | undefined)?.solana;
  return Boolean(wallet?.isPhantom);
}

/** Asks Phantom to sign and send a Devnet memo. Returns the signer and the transaction signature. */
export async function signDevnetMemo(memo: string): Promise<{ signer: string; signature: string }> {
  const g = globalThis as Record<string, unknown>;
  const wallet = (g.window as { solana?: PhantomProvider } | undefined)?.solana;
  if (!wallet?.isPhantom) {
    throw new Error("A Phantom wallet is required for the Devnet Memo.");
  }
  const connected = await wallet.connect?.();
  const publicKey = connected?.publicKey ?? wallet.publicKey;
  if (!publicKey) throw new Error("The wallet did not provide a public key.");
  const connection = new Connection(clusterApiUrl("devnet"), "confirmed");
  const transaction = new Transaction();
  transaction.feePayer = publicKey;
  transaction.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  transaction.add(createMemoInstruction(memo, [publicKey]));
  const submitted = await wallet.signAndSendTransaction?.(transaction);
  if (!submitted?.signature) {
    throw new Error("The wallet did not return a transaction signature.");
  }
  return { signer: publicKey.toBase58(), signature: submitted.signature };
}
