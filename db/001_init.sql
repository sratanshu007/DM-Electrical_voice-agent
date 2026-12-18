CREATE TABLE IF NOT EXISTS calls (
  id            text PRIMARY KEY,
  from_number   text NOT NULL DEFAULT '',
  started_at    timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz,
  seconds       integer NOT NULL DEFAULT 0,
  answered_by   text NOT NULL DEFAULT 'ai',            -- ai | staff | none
  status        text NOT NULL DEFAULT 'in_progress',   -- in_progress | done
  outcome       text,                                  -- order | incomplete | no_order | transferred | call_back | voicemail
  turns         integer NOT NULL DEFAULT 0,
  flags         jsonb NOT NULL DEFAULT '[]',
  transcript    jsonb NOT NULL DEFAULT '[]',
  usage         jsonb NOT NULL DEFAULT '{}',
  draft         jsonb,
  recording_url text
);
CREATE INDEX IF NOT EXISTS calls_started ON calls (started_at);

CREATE TABLE IF NOT EXISTS orders (
  id            bigserial PRIMARY KEY,
  call_id       text NOT NULL UNIQUE REFERENCES calls(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  customer_name text NOT NULL DEFAULT '',
  phone         text NOT NULL DEFAULT '',
  items         jsonb NOT NULL,
  confirmed     boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS orders_created ON orders (created_at);

CREATE TABLE IF NOT EXISTS voicemails (
  call_id    text PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
  audio      bytea NOT NULL,
  processed  boolean NOT NULL DEFAULT false
);

-- Everything that leaves the system waits here, so a WhatsApp or internet outage only delays it.
CREATE TABLE IF NOT EXISTS outbox (
  id              bigserial PRIMARY KEY,
  kind            text NOT NULL,                       -- whatsapp | email | sheet | voicemail
  dedupe_key      text NOT NULL UNIQUE,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending',     -- pending | sent | delivered | failed
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  provider_id     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS outbox_provider ON outbox (provider_id);

CREATE TABLE IF NOT EXISTS inbound_messages (
  id          text PRIMARY KEY,
  from_number text NOT NULL,
  body        text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
