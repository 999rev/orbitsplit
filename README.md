# OrbitSplit

> **Group expense splitting settled on Stellar Testnet** — built for **Stellar Hacks: Full Orbit**.

OrbitSplit turns messy group IOUs into the fewest possible on-chain Stellar payments. Add shared expenses with exact integer-stroop precision, simplify debts using a greedy matching algorithm, sign and settle payments directly on Stellar Testnet with reference memos, and verify any transaction hash live against Horizon.

---

## Why OrbitSplit?

Traditional group expense apps (Splitwise, Tricount, spreadsheets) track who owes whom — and then leave users stranded with manual bank transfers, Venmo fees, and unverified screenshots.

- **Instant & low-fee settlement:** Stellar settles cross-border XLM payments in ~5 seconds for fractions of a cent.
- **Zero rounding drift:** Every calculation uses `BigInt` **stroops** (`1 XLM = 10,000,000 stroops`), distributing any remainder stroops deterministically so net balances always sum to exactly `0`.
- **Fewer transactions:** Greedy debt simplification reduces pairwise IOUs to at most `N - 1` payments.
- **On-chain auditability:** Every settlement carries a UTF-8 byte-safe memo (max 28 bytes) referencing the group and links directly to Stellar Expert Testnet.

---

## Quick Start

### 1. Run the Web App (No Build Step)

OrbitSplit is a pure static single-page app (`index.html`, `styles.css`, `app.js`) using `@stellar/stellar-sdk@12.3.0` from CDN:

- **CDN URL:** `https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@12.3.0/dist/stellar-sdk.min.js`

Serve the folder locally with any static server (or open `index.html` directly in a modern browser):


> **Demo video:** [orbitsplit-demo.mp4](orbitsplit-demo.mp4) — real testnet settlement, recorded end to end.

```bash
# Option A: Python 3
python3 -m http.server 8080

# Option B: Node (npx)
npx --yes http-server -p 8080
```

Then open `http://localhost:8080` and click **"Load Demo Group (4 Members, 5 Expenses)"** to see exact stroop math, debt simplification, and live Friendbot-funded Stellar Testnet settlement in seconds.

### 2. Run the Headless CLI Demo

Guarantees a reproducible, verifiable Stellar Testnet transaction directly from the terminal (Node.js 18+ required):

```bash
npm install
npm run demo
```

The script (`demo.mjs`):
1. Generates two fresh Stellar Testnet keypairs (Alice and Bob).
2. Funds both via [Friendbot](https://friendbot.stellar.org).
3. Computes an exact `BigInt` stroop 50/50 dinner split settlement (`25.0000000 XLM`).
4. Builds, signs, and submits the payment with memo `OS:CLIDemo:Dinner` to Horizon Testnet.
5. Fetches the transaction back from Horizon to verify status, amount, memo, ledger, and prints the **Stellar Expert Testnet explorer URL**.

---

## Core Flow

1. **Create or load a group:** Click **Load Demo Group** for an instant 4-member, 5-expense funded testnet demo, open a shared `#group=...` link, or create a custom group and add members via public key (`G...`) or **Generate + Fund Demo Keypair**.
2. **Add shared expenses:** Pick payer, XLM amount (up to 7 decimal places), note, and participants. A live split preview shows exact stroop distribution.
3. **Compute balances & simplify debts:** Net balances always sum to `0`. A greedy debtor/creditor matcher produces the minimal transfer plan (with a savings badge comparing net remaining naive pairwise transfers vs simplified payments).
4. **Settle on Stellar Testnet:** Builds, signs, and submits a native XLM `payment` operation with a validated memo (`<= 28` UTF-8 bytes) and loading lock. Records the confirmed transaction hash in the group ledger and shows a copyable hash + Stellar Expert link.
5. **Share & export:** Click **Copy Share Link** to send a zero-secret read/settle-ready URL to teammates, or **Copy Summary** to export a plain-text breakdown of who pays whom and tx hashes.
6. **Verify panel:** Inspect any 64-character testnet transaction hash (or pasted Stellar Expert URL) live on Horizon Testnet.

---

## Architecture

```text
OrbitSplit/
├── index.html     # Single-page markup, tabs, modals, pinned Stellar SDK CDN script
├── styles.css     # Responsive dark orbital theme (no external CSS frameworks)
├── app.js         # BigInt stroop math, debt simplification, share links, Horizon/Friendbot client
├── demo.mjs       # Headless Node.js CLI demo producing a verifiable testnet tx hash
├── package.json   # Pinned @stellar/stellar-sdk dependency and "demo" script
├── README.md      # Documentation, architecture, safety notes, and roadmap
```

- **State persistence:** Stored in browser `localStorage` under separate keys:
  - `orbitsplit_groups_v1` (groups, members' public keys, expenses, confirmed settlements)
  - `orbitsplit_demo_secrets_v1` (testnet-only generated demo secret seeds)
- **Zero-secret sharing & exports:** Both `#group=...` share links and JSON exports strictly strip secret keys and include only public keys, expenses, and settlement hashes.
- **Exact arithmetic:** All monetary inputs are validated against `/^\d+(\.\d{1,7})?$/`, capped at Stellar's max `int64` stroop limit, and converted straight to `BigInt` stroops — floating-point math is never used for balances or splits.
- **Network endpoints:**
  - Horizon Testnet: `https://horizon-testnet.stellar.org`
  - Friendbot: `https://friendbot.stellar.org`
  - Explorer: `https://stellar.expert/explorer/testnet/`

---

## Testnet Safety Notes

- **Testnet Only:** OrbitSplit is hard-configured for `StellarSdk.Networks.TESTNET`. **Never** enter a Stellar mainnet secret key (`S...`).
- **Demo key storage:** Auto-generated demo keypairs store their secret seeds only in browser `localStorage` for frictionless hackathon judging. They should never be reused on mainnet or for real value.
- **Manual external signing:** When settling from a member without a stored demo key (e.g. from a shared link), the pasted testnet secret key is held strictly in memory for that single signature and immediately cleared after submission.

---

## Roadmap

- **Freighter / Stellar Wallets Kit integration** for non-custodial signing without pasting secret keys.
- **Multi-asset splits** supporting testnet **USDC** and custom Stellar assets with optional path payments.
- **QR codes** for one-scan sharing of `#group=...` links in person.
- **Soroban smart-contract escrow** for recurring group tabs, deposits, and automatic batch settlement.
- **Receipt OCR & itemized splits** (custom weights, percentages, and exact-amount overrides).

---

## License

MIT
