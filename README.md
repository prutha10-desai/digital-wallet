# Digital Wallet

A wallet service where users add money from a bank, pay each other, and see their balance and history. It's built so that **balances are always right, no payment ever happens twice, and every rupee can be traced**, even when phones resend requests and thousands of payments land at once.

**Stack:** Node.js 22 · Express 5 · PostgreSQL 16 · Docker Compose. Only two runtime dependencies (`express`, `pg`).

---

## Quick start

### With Docker (recommended)

```bash
docker compose up --build
```

Open **http://localhost:3000** for the demo UI. The API runs on the same port, and migrations run automatically on startup. The database is published on host port **5434**, so it won't clash with a PostgreSQL you may already have on 5432.

### Windows, one click (local PostgreSQL)

Double-click **`run-wallet.bat`**. It finds your PostgreSQL install, asks for the `postgres` password (hidden), creates the databases, runs migrations and tests, starts the server, opens the UI and runs the concurrency demo.

Don't know your PostgreSQL password? With Docker Desktop running, double-click **`run-wallet-docker.bat`** instead. It runs PostgreSQL in a container on port 5433 (user and password `wallet`) and does the same steps.

### Without Docker

You need Node 20+ and PostgreSQL 16 or newer.

```bash
npm install
createdb wallet && createdb wallet_test
export DATABASE_URL=postgres://wallet:wallet@localhost:5432/wallet   # adjust to your setup
npm run migrate
npm start
```

### Run the tests

The tests use a real PostgreSQL database (`wallet_test`), because the guarantees being tested (locks, constraints, transactions) live in the database. Mocking it would test nothing useful.

```bash
# with docker compose running (its database is published on port 5434):
TEST_DATABASE_URL=postgres://wallet:wallet@localhost:5434/wallet_test npm test

# Windows PowerShell:
$env:TEST_DATABASE_URL="postgres://wallet:wallet@localhost:5434/wallet_test"; npm test
```

### See the guarantees under load

With the server running:

```bash
npm run demo:concurrency
```

This gives a user ₹1,000, then fires **200 payments of ₹10 at the same moment, each sent twice** (400 requests). Sample output:

```
Done in 1320 ms
  payments executed:      100 (expected 100)
  duplicate replays:      200
  declined reasons:       INSUFFICIENT_FUNDS
  Asha's balance:         ₹0.00 (expected ₹0.00)
  Ravi's balance:         ₹1000.00 (expected ₹1000.00)
  reconciliation:         PASSED

✅ All guarantees held.
```

---

## How each requirement is guaranteed

| Requirement | How it's enforced |
|---|---|
| **A request sent twice is carried out once** | Every money-moving request needs an `Idempotency-Key` header. The key is inserted into `idempotency_keys` (primary key: user + key) **in the same database transaction** as the payment. If two copies race, Postgres makes the second wait on the first and then return the saved response. The money and the key commit together or not at all, so there's no window where one exists without the other. |
| **A balance never goes below zero** | The sender's wallet row is locked with `SELECT ... FOR UPDATE` before checking the balance, so no other payment can spend the same money in between. As a backstop, a `CHECK (balance >= 0)` constraint makes the database itself refuse a negative balance. |
| **Many payments at once leave every balance correct** | Both accounts are locked **in ascending id order**. Two opposite transfers (A→B and B→A) therefore can't deadlock. The load test runs 300+ random cross transfers with zero deadlocks. Deadlocks and serialization failures are still retried automatically (with backoff) as a safety net. |
| **Every rupee is traceable** | A **double-entry ledger**: each transaction writes one debit and one credit row that sum to zero. A deferred database trigger rejects any transaction that doesn't balance at commit, and another trigger makes the ledger **append-only** (no `UPDATE`/`DELETE`). `GET /admin/reconciliation` proves the books balance end to end. |
| **No floating-point errors** | All money is stored and sent as integer **paise** (`BIGINT`). ₹12.50 is `1250`. |
| **A bank credit is never applied twice** | Top-ups carry the bank's reference (e.g. a UTR). A partial unique index means the same reference can't be credited twice, **even with a different idempotency key**. |

### What happens on a payment

```
POST /transfers  (Idempotency-Key: abc)
│
BEGIN
├─ INSERT idempotency key ──── already exists? → return the saved response (replay)
├─ SAVEPOINT
├─ lock sender + recipient wallets (ascending id order)
├─ balance < amount? → 422 INSUFFICIENT_FUNDS (this outcome is saved too)
├─ INSERT transaction
├─ UPDATE both balances
├─ INSERT debit + credit ledger entries
├─ save response against the key
COMMIT  ← deferred trigger checks the entries sum to zero
```

A failed attempt (e.g. insufficient funds) is stored against its key as well. A retry gets the same answer. It doesn't quietly succeed later after the balance changes, which would surprise the user.

---

## Demo UI

Open **http://localhost:3000** after starting the server. It's a single page with no build step (`public/index.html`), and it talks to the same API described below. The screenshots show two demo users, Asha and Ravi.

### 1. Create a wallet or sign in

<img src="docs/screenshots/01-signup.png" alt="Sign-up screen with a name field, Create wallet button and Sign in with an API key" width="380">

Enter a name and click **Create wallet**. This calls `POST /users`, which creates the user and their wallet and returns an API key. The key is shown **once**, right after sign-up, so you can sign in again later or on another device with **Sign in with an API key**. The server stores only a hash of the key, so a lost key can't be recovered.

### 2. The dashboard

![Dashboard showing balance, Wallet ID, Add money and Send money panels, and transaction history](docs/screenshots/02-dashboard.png)

After signing in you see everything on one screen:

- **Available balance**, read from `GET /me`. Amounts are stored as integer paise and only formatted as rupees for display.
- **Wallet ID**, your user id. Click **Copy** and share it with someone so they can pay you.
- **Add money** simulates a deposit from a linked bank account (`POST /topups`). Each top-up gets its own Idempotency-Key and a unique bank reference, so it can never be credited twice.
- **Send money** pays another user by their Wallet ID, with an optional note (`POST /transfers`).
- **History** lists the latest payments and top-ups, newest first (`GET /me/transactions`).

### 3. Recipient name preview

| Recipient found | Unknown id | Your own id |
|---|---|---|
| ![Send panel showing "You're paying: Ravi" in green](docs/screenshots/03-recipient-found.png) | ![Send panel showing "No user found with this id" in red, with the payment blocked](docs/screenshots/04-recipient-not-found.png) | ![Send panel showing "You can't pay yourself" in red](docs/screenshots/05-recipient-self.png) |

When you paste or type a Wallet ID, the page waits about 400 ms after you stop typing, then looks the id up with `GET /users/:id`:

- **Found:** shows "You're paying: Ravi" in green, so you can check you have the right person before any money moves.
- **Unknown id:** shows "No user found with this id" in red.
- **Your own id:** shows "You can't pay yourself" in red. This check happens in the browser, with no request.

While either red warning is showing, **Send** and **Send twice** refuse to send and repeat the warning under the buttons (middle screenshot). If you keep typing while a lookup is in progress, the old answer is thrown away, so the line always matches what's in the box. Text that isn't an id simply clears the line. The preview is a convenience only: the server still checks every payment itself.

### 4. Sending a payment

<img src="docs/screenshots/06-payment-sent.png" alt="Send panel showing Paid ₹250.00 after a successful payment" width="472">

Click **Send** and the page confirms with "Paid ₹250.00", then refreshes the balance and history. Behind the scenes each payment gets a fresh **Idempotency-Key**. If the network drops before the response arrives, the page retries up to three times **with the same key**. The server recognises the key and returns the original result instead of paying again, so a retry is always safe.

### 5. Send twice: duplicate protection, live

<img src="docs/screenshots/07-send-twice.png" alt="Send panel showing Sent twice → charged once (₹99.00). 1 of 2 responses was a replay." width="472">

**Send twice** fires two identical requests with the same key at the same moment, like a phone on a flaky network that resends a payment. The message shows the result: the money moved **once**, and one of the two responses was a replay of the first (the server marks it with the `Idempotent-Replayed: true` header).

### 6. History

![History table listing payments and a top-up, each with date, description, counterparty, amount and balance after](docs/screenshots/08-history.png)

Every top-up and payment appears with its date, note, counterparty (another user or **Bank**), amount and the balance right after it. Money in is green with a "+", money out has a "−". The "Send twice" payment of ₹99 appears **only once**, and each "Balance after" follows from the row below it, because every row comes straight from the double-entry ledger.

### Try it yourself

To try a payment end to end, open the page in a normal window and a private window, create two users, add money to one and pay the other using the second user's Wallet ID.

## API

All amounts are integers in **paise**. Authenticated routes need `Authorization: Bearer <apiKey>`.

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/users` | – | Create a user + wallet. Returns an API key **once**. |
| `GET` | `/users/:id` | user | Look up a user's name (to confirm a recipient). |
| `GET` | `/me` | user | Profile and balance. |
| `GET` | `/me/balance` | user | Balance. |
| `GET` | `/me/transactions?limit=20&cursor=…` | user | History, newest first, cursor-paginated. |
| `POST` | `/topups` | user + `Idempotency-Key` | Add money from the bank. Body: `{ amount, bankReference }` |
| `POST` | `/transfers` | user + `Idempotency-Key` | Pay a user. Body: `{ toUserId, amount, note? }` |
| `GET` | `/admin/reconciliation?date=YYYY-MM-DD` | admin token | End-of-day reconciliation report. |
| `GET` | `/health` | – | Liveness + DB check. |

### Example

```bash
# Create two users
ASHA=$(curl -s -X POST localhost:3000/users -H 'Content-Type: application/json' -d '{"name":"Asha"}')
ASHA_KEY=$(echo $ASHA | jq -r .apiKey)
RAVI_ID=$(curl -s -X POST localhost:3000/users -H 'Content-Type: application/json' -d '{"name":"Ravi"}' | jq -r .user.id)

# Add ₹500
curl -s -X POST localhost:3000/topups \
  -H "Authorization: Bearer $ASHA_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: topup-$(uuidgen)" \
  -d '{"amount": 50000, "bankReference": "UTR-0001"}'

# Pay Ravi ₹120. Run this twice with the same key: only one payment happens.
curl -si -X POST localhost:3000/transfers \
  -H "Authorization: Bearer $ASHA_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: pay-ravi-001" \
  -d "{\"toUserId\": \"$RAVI_ID\", \"amount\": 12000, \"note\": \"Lunch\"}"
# Second call returns the same body with header: Idempotent-Replayed: true

# Reconciliation
curl -s localhost:3000/admin/reconciliation?date=$(date +%F) -H 'Authorization: Bearer dev-admin-token'
```

### Errors

Every error has the same shape:

```json
{ "error": { "code": "INSUFFICIENT_FUNDS", "message": "Your balance is too low for this payment",
             "details": { "balance": 1000, "requested": 1001 } } }
```

| Status | Codes |
|---|---|
| 400 | `INVALID_AMOUNT`, `AMOUNT_TOO_LARGE`, `INVALID_FIELD`, `SELF_TRANSFER`, `IDEMPOTENCY_KEY_REQUIRED`, `INVALID_IDEMPOTENCY_KEY`, `INVALID_JSON` |
| 401 | `UNAUTHENTICATED` |
| 404 | `RECIPIENT_NOT_FOUND`, `USER_NOT_FOUND` |
| 409 | `DUPLICATE_BANK_REFERENCE` |
| 422 | `INSUFFICIENT_FUNDS`, `IDEMPOTENCY_KEY_REUSED` (same key, different request) |

---

## Data model

```
users ──1:1── accounts (USER_WALLET)            accounts (BANK_SETTLEMENT, system)
                 │                                   │
                 └──────────── ledger_entries ───────┘
                                    │  (2 per transaction: −amount, +amount)
                               transactions (TOPUP | TRANSFER)

idempotency_keys (user_id, key) → request_hash, saved response
```

- **`accounts.balance`** is a cached value for fast reads and locking. The **ledger is the source of truth**, and reconciliation checks that the two agree.
- **`BANK_SETTLEMENT`** is the system account that money comes from on a top-up. Its balance is negative, and `−balance` equals the total ever loaded. So `sum(wallets) == −bank balance` must always hold: money is neither created nor destroyed inside the system.

## Reconciliation report

`GET /admin/reconciliation` runs five checks. Each lists the rows that break it, so an empty list means the check passed:

1. **ledgerSumsToZero**: all ledger entries together sum to 0.
2. **balancesMatchLedger**: every account's cached balance equals the sum of its entries.
3. **transactionsBalanced**: every transaction has exactly 2 entries that sum to 0 and match its amount.
4. **noNegativeWallets**: no user wallet is below zero.
5. **moneyConserved**: money in wallets equals money loaded from the bank.

With `?date=`, it also returns that day's top-up and transfer counts and totals (IST day boundaries).

---

## Tests

22 tests against real PostgreSQL, including:

- **50 identical requests at the same moment** → exactly one payment, all 50 get the same transaction id
- **50 concurrent ₹10 payments from a ₹100 balance** → exactly 10 succeed, balance ends at 0
- **300+ random transfers in every direction, with duplicates** → total money unchanged, no negative balances, no deadlocks, reconciliation passes
- A failed attempt replays as failed, even after the balance is topped up
- Reusing a key for a different payment is refused
- The same bank reference is never credited twice
- The database rejects negative balances, unbalanced transactions and ledger edits directly, even bypassing the app
- Validation (floats, negatives, strings, huge amounts, self-pay, unknown recipient) and auth

## Project structure

```
db/migrations/001_init.sql      schema, constraints, ledger triggers
src/
  app.js                        Express app, routing, error handling
  server.js                     entry point, graceful shutdown
  config.js                     env config
  db.js                         pool, transaction helper with deadlock retry
  migrate.js                    minimal migration runner
  idempotency.js                run-exactly-once wrapper
  auth.js                       API-key auth (keys stored hashed)
  validation.js                 input parsing
  services/walletService.js     money movement, history, reconciliation
  routes/                       users, wallet, admin
public/index.html               demo UI (no build step)
docs/screenshots/               demo UI screenshots used in this README
scripts/concurrency-demo.js     load demo against a running server
test/                           integration tests
```

## Trade-offs and what I'd add next

- **Auth** is a simple API key per user, stored as a SHA-256 hash. In production: phone/OTP login, short-lived JWTs, device binding, and a PIN for payments.
- **Top-ups are simulated.** In production they would come from a payment gateway webhook with signature checks. The idempotency and unique bank-reference logic already handle duplicate webhooks.
- **Hot bank account row.** Every top-up locks the single `BANK_SETTLEMENT` row, which serializes top-ups. At scale I'd split it into N sub-accounts (pick one at random) or write the bank side to the ledger asynchronously.
- **Idempotency keys are kept forever** here. In production they'd expire after ~24–72 hours via a cleanup job.
- **Not built (yet):** rate limiting, refunds/reversals (would be a new reversing transaction, never an edit), merchant accounts and fees, KYC limits, observability (metrics, tracing), and an OpenAPI spec.

---

## Design note: 10 million users, 2,000 payments/sec at peak

- **Shard by user, keep each payment on one shard when possible.** Partition wallets, ledger and idempotency keys by `user_id` across several Postgres primaries (e.g. Citus, or app-level routing). 2,000 writes/sec is very achievable for well-indexed Postgres, so sharding is mainly for headroom and blast radius. Same-shard transfers stay a single ACID transaction exactly as in this code.
- **Cross-shard transfers become a two-step saga with an outbox.** Debit the sender and write a "transfer pending" event in one transaction on shard A (transactional outbox). A worker then credits the recipient on shard B, idempotently, keyed by the transfer id. Money is never in two places: it's either in the sender's wallet, in a "transfers in flight" account, or in the recipient's wallet, and the ledger shows which.
- **The ledger stays the source of truth.** It's append-only and double-entry, and corrections are new reversing entries. Cached balances live beside it for fast reads and locking. Old ledger partitions (monthly) move to cheaper storage but are never deleted, for audit and regulation.
- **Idempotency at every hop.** Client keys are stored on the user's shard with a 24–72 hour TTL. Bank webhooks are deduplicated by bank reference (UTR), and queue consumers dedupe by event id. Retries anywhere in the system are therefore always safe, which matters because at-least-once delivery is the realistic guarantee.
- **Separate reads from writes, and protect the hot path.** History and balance screens read from replicas or a cache. Payments always lock and read on the primary. A stateless API tier behind a load balancer scales horizontally, with PgBouncer for connections, per-user rate limits, and a hot-account strategy (sub-accounts) for big merchants and the bank settlement account.
- **Continuous reconciliation, not just end of day.** Ledger events stream to a warehouse. Automated jobs check `sum(entries) = 0`, `balance = sum(entries)` and our totals against the bank's settlement file, and alert on any mismatch within minutes. Dashboards track payment success rate, latency (p99), lock wait time and replay rate, so problems show up before users notice them.
