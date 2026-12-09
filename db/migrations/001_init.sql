-- Digital Wallet schema
-- All money is stored as BIGINT paise (1 rupee = 100 paise). Never floats.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  api_key_hash  text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- One wallet per user, plus system accounts (e.g. the bank settlement account
-- that money "comes from" when a user tops up).
CREATE TABLE accounts (
  id          bigserial PRIMARY KEY,
  user_id     uuid UNIQUE REFERENCES users(id),
  kind        text NOT NULL CHECK (kind IN ('USER_WALLET', 'BANK_SETTLEMENT')),
  code        text UNIQUE,
  balance     bigint NOT NULL DEFAULT 0,
  currency    char(3) NOT NULL DEFAULT 'INR',
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- Last line of defence: the database itself refuses a negative user balance.
  CONSTRAINT user_wallet_non_negative CHECK (kind <> 'USER_WALLET' OR balance >= 0),
  CONSTRAINT owner_matches_kind CHECK ((kind = 'USER_WALLET') = (user_id IS NOT NULL))
);

-- The bank settlement account goes negative as money enters the system:
-- -(its balance) == total money ever loaded into wallets.
INSERT INTO accounts (kind, code) VALUES ('BANK_SETTLEMENT', 'BANK_SETTLEMENT');

-- A business event (a top-up or a transfer). Its money movement lives in ledger_entries.
CREATE TABLE transactions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL CHECK (kind IN ('TOPUP', 'TRANSFER')),
  amount        bigint NOT NULL CHECK (amount > 0),
  initiated_by  uuid NOT NULL REFERENCES users(id),
  external_ref  text,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT topup_has_bank_ref CHECK (kind <> 'TOPUP' OR external_ref IS NOT NULL)
);

-- A bank credit can only ever be applied once, even if it arrives with a
-- different idempotency key.
CREATE UNIQUE INDEX transactions_topup_external_ref_key
  ON transactions (external_ref) WHERE kind = 'TOPUP';
CREATE INDEX transactions_created_at_idx ON transactions (created_at);

-- Double-entry ledger: every transaction writes one debit (negative) and one
-- credit (positive) row. Entries for a transaction always sum to zero.
CREATE TABLE ledger_entries (
  id              bigserial PRIMARY KEY,
  transaction_id  uuid NOT NULL REFERENCES transactions(id),
  account_id      bigint NOT NULL REFERENCES accounts(id),
  amount          bigint NOT NULL CHECK (amount <> 0),
  balance_after   bigint NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id, id DESC);
CREATE INDEX ledger_entries_transaction_idx ON ledger_entries (transaction_id);

-- The ledger is append-only. Mistakes are fixed with a new reversing
-- transaction, never by editing history.
CREATE FUNCTION forbid_ledger_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only (% is not allowed)', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();

-- At COMMIT, check that every transaction we touched balances to zero.
CREATE FUNCTION check_transaction_balanced() RETURNS trigger AS $$
DECLARE
  total bigint;
BEGIN
  SELECT COALESCE(SUM(amount), 0) INTO total
    FROM ledger_entries WHERE transaction_id = NEW.transaction_id;
  IF total <> 0 THEN
    RAISE EXCEPTION 'transaction % is unbalanced (sum = %)', NEW.transaction_id, total;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_transaction_balanced();

-- Idempotency: one row per (user, Idempotency-Key). The stored response is
-- replayed for any retry of the same request.
CREATE TABLE idempotency_keys (
  user_id          uuid NOT NULL REFERENCES users(id),
  key              text NOT NULL,
  request_hash     text NOT NULL,
  response_status  int,
  response_body    jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
