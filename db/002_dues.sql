ALTER TABLE calls ADD COLUMN IF NOT EXISTS direction text NOT NULL DEFAULT 'in';  -- in | out

-- One row per customer phone. Reminders go only while status = active and balance > 0.
CREATE TABLE dues (
  id           bigserial PRIMARY KEY,
  name         text NOT NULL,
  phone        text NOT NULL UNIQUE,
  balance      numeric(12,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  due_date     date,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','stopped')),
  reason       text NOT NULL DEFAULT '',
  promised_on  date,
  next_msg_on  date,
  next_call_on date,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- Every change to a balance, so the shop can always see how a figure came about.
CREATE TABLE due_entries (
  id         bigserial PRIMARY KEY,
  due_id     bigint NOT NULL REFERENCES dues(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('due','payment','import')),
  amount     numeric(12,2) NOT NULL,
  balance    numeric(12,2) NOT NULL,
  ref        text UNIQUE,                 -- stops a double click from being counted twice
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE due_contacts (
  id         bigserial PRIMARY KEY,
  due_id     bigint NOT NULL REFERENCES dues(id) ON DELETE CASCADE,
  channel    text NOT NULL CHECK (channel IN ('call','whatsapp')),
  day        date NOT NULL,
  outcome    text,                        -- null while in progress
  promised   date,
  call_id    text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (due_id, channel, day)           -- never two calls, or two messages, to one person on one day
);
