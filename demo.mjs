/**
 * OrbitSplit — Headless Stellar Testnet Demo Script
 *
 * Generates two fresh testnet keypairs (Alice and Bob), funds both via Friendbot,
 * computes an exact integer-stroop 50/50 split settlement, builds & signs a real
 * Stellar testnet payment with a memo, submits it to Horizon, verifies it back,
 * and prints the transaction hash + Stellar Expert explorer URL.
 *
 * Usage:
 *   npm install
 *   npm run demo
 */

import StellarSdk from '@stellar/stellar-sdk';

const { Horizon, Keypair, TransactionBuilder, Networks, Operation, Asset, Memo } = StellarSdk;

const HORIZON_TESTNET_URL = 'https://horizon-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';
const EXPLORER_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';
const STROOPS_PER_XLM = 10_000_000n;

function formatStroopsExact(stroops) {
  const abs = stroops < 0n ? -stroops : stroops;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, '0');
  return `${stroops < 0n ? '-' : ''}${whole}.${frac}`;
}

async function fundWithFriendbot(label, publicKey) {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Friendbot failed for ${label} (${res.status}): ${body}`);
  }
  await res.json();
}

function formatHorizonError(err) {
  const data = err?.response?.data;
  if (data?.extras?.result_codes) {
    return `${data.title || 'Horizon error'}: ${JSON.stringify(data.extras.result_codes)}`;
  }
  return err?.message || String(err);
}

async function main() {
  console.log('=== OrbitSplit Stellar Testnet CLI Demo ===\n');

  const server = new Horizon.Server(HORIZON_TESTNET_URL);

  // 1. Generate two testnet keypairs
  const alice = Keypair.random();
  const bob = Keypair.random();
  console.log(`Generated Alice (creditor): ${alice.publicKey()}`);
  console.log(`Generated Bob   (debtor):   ${bob.publicKey()}\n`);

  // 2. Fund both via Friendbot
  console.log('Funding both accounts via Stellar Testnet Friendbot...');
  await Promise.all([
    fundWithFriendbot('Alice', alice.publicKey()),
    fundWithFriendbot('Bob', bob.publicKey()),
  ]);
  console.log('Both accounts funded with test XLM.\n');

  // 3. Compute exact split settlement in integer stroops (avoiding floats)
  const dinnerTotalStroops = 50n * STROOPS_PER_XLM; // 50.0000000 XLM
  const settlementStroops = dinnerTotalStroops / 2n; // Bob owes Alice 25.0000000 XLM
  const settlementAmount = formatStroopsExact(settlementStroops);
  const memoText = 'OS:CLIDemo:Dinner';

  console.log('Scenario: Alice paid 50.0000000 XLM for Dinner, split 50/50 with Bob.');
  console.log(`Settlement: Bob -> Alice | ${settlementAmount} XLM (${settlementStroops} stroops) | Memo: "${memoText}"\n`);

  // 4. Load Bob's account, fetch base fee, build, sign, and submit transaction
  const [bobAccount, baseFee] = await Promise.all([
    server.loadAccount(bob.publicKey()),
    server.fetchBaseFee(),
  ]);

  const tx = new TransactionBuilder(bobAccount, {
    fee: String(baseFee),
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: alice.publicKey(),
        asset: Asset.native(),
        amount: settlementAmount,
      })
    )
    .addMemo(Memo.text(memoText))
    .setTimeout(60)
    .build();

  tx.sign(bob);

  console.log('Submitting settlement transaction to Horizon Testnet...');
  const submitResult = await server.submitTransaction(tx);
  const txHash = submitResult.hash;

  // 5. Read back from Horizon to verify transaction details
  const [verifiedTx, opsResp] = await Promise.all([
    server.transactions().transaction(txHash).call(),
    server.operations().forTransaction(txHash).limit(10).call(),
  ]);

  const paymentOp = opsResp.records.find((op) => op.type === 'payment');

  console.log('\n--- Verified On-Chain Settlement ---');
  console.log(`Status:   ${verifiedTx.successful ? 'SUCCESS' : 'FAILED'}`);
  console.log(`Tx Hash:  ${verifiedTx.hash}`);
  console.log(`Ledger:   ${verifiedTx.ledger_attr}`);
  console.log(`From:     ${paymentOp?.from || 'n/a'}`);
  console.log(`To:       ${paymentOp?.to || 'n/a'}`);
  console.log(`Amount:   ${paymentOp?.amount || 'n/a'} XLM`);
  console.log(`Memo:     ${verifiedTx.memo} (${verifiedTx.memo_type})`);
  console.log(`Fee:      ${verifiedTx.fee_charged} stroops`);
  console.log(`Explorer: ${EXPLORER_TX_BASE}${txHash}`);
  console.log('------------------------------------\n');
}

main().catch((err) => {
  console.error('\nOrbitSplit demo failed:', formatHorizonError(err));
  process.exit(1);
});
