# Shop voice agent: deploy guide

Answers the shop's phone in Hindi/Hinglish, writes down the order, sends WhatsApp to the customer and the owner, and sends a daily report. It never quotes a price.

```
Caller -> shop number (forwarded) -> Plivo -> this server
  hear + understand : Gemini 3.1 Flash-Lite -> Gemini Priority -> Sarvam
  speak             : saved recordings -> Sarvam Bulbul V4 Flash -> Gemini TTS
  all AI down       : caller's message is recorded, the order is read from it later
  server down       : Plivo rings the staff (fallback.xml)
After the call -> PostgreSQL -> WhatsApp / Google Sheet / email, retried until sent
```

## Tested and not tested

**Tested:** 53 automated tests, including whole simulated calls on a real PostgreSQL with each service switched off in turn. The Plivo signature check matches Plivo's own SDK.

**Not tested, because it needs your accounts:** a real phone call (incoming or reminder), real Gemini/Sarvam/WhatsApp responses, voice quality, `RECORD_CALLS=true`, and the Docker build. Do steps 6 and 8 before the shop's number is forwarded.

## 1. Start these first (they need approval)

| What | Where | Note |
|---|---|---|
| Indian phone number | Plivo console | Needs KYC: GST and company documents |
| WhatsApp Business number | Meta Business / WhatsApp Manager | A number that is not in use on the WhatsApp app |
| Meta business verification | Meta Business settings | Upload the Udyam / GST certificate |

Also create: a **paid** Gemini API key (the free plan fails under load and may use caller data for training) and a Sarvam key with credits.

## 2. Server

Ubuntu 24.04, 2 vCPU, 4 GB RAM, an Indian region (Mumbai) for a quick reply. Open ports 22, 80 and 443 only. Install Docker with the Compose plugin. Point a domain such as `calls.example.com` to the server's IP.

```bash
sudo mkdir -p /opt/shop-agent && cd /opt/shop-agent   # unzip the project here
cp .env.example .env && chmod 600 .env
nano .env
```

Every setting is explained in `.env`. Write comments on their own line, never after a value.

## 3. Start

```bash
docker compose up -d --build
docker compose logs -f app        # wait for "ready"
```

The first start creates the database tables and makes the 20 fixed recordings.

## 4. Check the keys

```bash
docker compose exec app npm run check
```

Every line must say `OK`. It makes one small paid request per service, backups included, and prints how long each took.

If Gemini understanding often takes over 2500 ms or voice over 800 ms, raise `BRAIN_TIMEOUT_MS` (default 3000) or `TTS_FIRST_BYTE_MS` (default 800) in `.env`. Otherwise the backup will be used too often. For Sarvam, what matters is the time to the first sound, which is shorter than the total shown.

## 5. Listen to the recordings

```bash
docker compose exec app npm run build-lines
docker compose cp app:/data/lines ./lines      # play the .wav files
```

To change wording edit `src/lines.js`. To change the voice set `SARVAM_SPEAKER`. Then run `docker compose up -d --build` and `build-lines` again.

## 6. Connect Plivo

Plivo console > Voice > Applications > new application:

| Field | Value | Method |
|---|---|---|
| Answer URL | `https://DOMAIN/plivo/answer` | POST |
| Hangup URL | `https://DOMAIN/plivo/hangup` | POST |
| Fallback Answer URL | your copy of `deploy/fallback.xml` **on another server** | GET |

Assign the number to this application. Keep the fallback file on a different server, such as the company website: if it sits on this one, it goes down together with it.

Now call the Plivo number directly and place an order.

## 7. Connect WhatsApp

1. Meta app > WhatsApp > Configuration. Callback URL `https://DOMAIN/whatsapp/webhook`, verify token = `WHATSAPP_VERIFY_TOKEN`. Subscribe to `messages`.
2. Create a permanent System User token with `whatsapp_business_messaging` and `whatsapp_business_management`.
3. Submit the templates, then wait until all are **Approved**:

```bash
docker compose exec app npm run create-templates
```

Messages queued before approval fail and are listed on `/ops`.

**Google Sheet (optional):** follow the notes at the top of `deploy/google-sheet.gs`.

## 8. Test calls before going live

Make at least 20 calls from different phones, some from a noisy street. Compare every order with what was said.

- [ ] Items, sizes and quantities are right ("दो", "दस", "बारह")
- [ ] Asking for a price: it does not give one
- [ ] Correcting an item after the list is read back
- [ ] Interrupting it: it stops at once
- [ ] Hanging up halfway: the owner still gets a follow-up alert
- [ ] Asking for a person: staff phone rings; if not picked up, it takes a message
- [ ] WhatsApp reaches the customer and the owner; the row is in the Sheet
- [ ] The report arrives at `DAILY_REPORT_TIME`
- [ ] Wrong `GEMINI_API_KEY`: the call still works (Sarvam)
- [ ] Wrong `GEMINI_API_KEY` and `SARVAM_API_KEY`: it records a message
- [ ] `docker compose stop app`: the staff phone rings
- [ ] **Forward the shop number and call: does `/shop` show the caller's own number?** If it shows the shop's number, put that in `SHOP_NUMBERS` and the AI will ask each caller for a WhatsApp number.

Then open `/ops` to inspect estimated usage, per-minute AI cost, and service health across your monthly plan.

If quantities are often wrong, set `BRAIN_MODE=transcribe` and repeat the test. It costs a little more.

## 9. Go live

Forward the shop's number to the Plivo number. Ask the phone company what forwarded calls cost. `STAFF_NUMBER` must be a phone that does not forward to Plivo, or calls will loop.

## 10. Payment reminders (optional)

Customers who owe money get a WhatsApp message every 3 days and a call every 7 days. **When the balance becomes 0, both stop at once**, including a message already queued or a phone already ringing.

The shop keeps balances on `/shop/dues`: add a due, record a payment, or paste the outstanding list from Excel or Tally. The system cannot see a UPI or cash payment by itself. Someone must record it there, or paste a fresh list.

**WhatsApp only (start with this):** set `DUES_ENABLED=true` and `DUES_PAY_INFO`, restart, run `create-templates` again and wait for `payment_reminder` to be approved.

**Calls:** leave `DUES_CALLS_ENABLED=false` until all of this is done:

1. Ask Plivo support, in writing, to declare your automated (A2P) service calls and your number to the telecom operator. TRAI's 18 September 2026 amendment treats undeclared automated calls as spam. Penalties reach all your telecom lines.
2. Ask them to confirm that your number series is allowed for payment reminders. Plivo's India page lists landline-series numbers for service calls.
3. Get their answer in writing, set `PLIVO_AUTH_ID` and `DUES_CALLS_ENABLED=true`, then restart. The extra recordings are made at start.
4. Call your own phones first: add yourself with a small due.

What the call does:

- Asks for the customer by name. **The amount is spoken only after they confirm**, so family or staff do not hear it.
- "I will pay on Monday": no reminder until the day after.
- "Already paid", "the amount is wrong" or "wrong number": reminders pause and the owner is told to check.
- "Do not call me", or STOP on WhatsApp: reminders stop until the shop turns them on again.
- Calls only between `DUES_START_TIME` and `DUES_END_TIME`, not on Sunday, one at a time, never twice a day to one person.

Add only the shop's own customers, for real dues, who gave their number to the shop. Reminder messages count towards `MONTHLY_MESSAGES`; reminder calls do not use `MONTHLY_MINUTES`.

**Updating an installation that is already running:** take a backup, replace the files but keep `.env`, copy the new settings from `.env.example`, then run `docker compose up -d --build`. The new tables are created at start and old data is kept.

## Daily running

| Page | For | Login |
|---|---|---|
| `/shop` | Owner: orders, conversations, follow-ups | `shop` |
| `/shop/dues` | Owner: balances, payments, reminders | `shop` |
| `/ops` | Operations: usage, service health, and retry queue | `ops` |

```bash
docker compose up -d --build       # update; running calls finish, new ones ring the staff
docker compose logs --since 1h app
crontab -e                         # 30 2 * * * /opt/shop-agent/deploy/backup.sh
```

Add an uptime monitor on `https://DOMAIN/health`. Copy the `backups` folder to another machine as well.

Restore: `gunzip -c backups/agent-DATE.sql.gz | docker compose exec -T db psql -U agent agent` into an empty database.

## Good to know

- **Turn detection uses loudness.** In a very noisy place it can react late or cut in. `END_SILENCE_MS` (default 700) sets how long a pause ends a sentence.
- **Limits only warn.** At 80% and 100% of the monthly minutes or messages the configured owner and alert contacts are notified. Calls keep working.
- **Minutes** include time spent talking to staff after a transfer, because Plivo bills it.
- **One installation serves one shop.** For another shop, install a second copy with its own `.env`.
- **Personal data.** Calls and messages are deleted after `RETENTION_DAYS`. Customer balances are kept. Backups are kept for 14 days. Tell customers if calls are recorded.
- **Gemini model.** Google may stop 3.1 Flash-Lite from 7 May 2027. Change `GEMINI_MODEL`, restart, and repeat the test calls.

## Code map

| File | Job |
|---|---|
| `src/app.js` | Plivo, WhatsApp and page addresses, live audio connection |
| `src/session.js` | One call: turns, interruptions, read-back, voicemail |
| `src/brain.js` | Prompt, understanding, backups |
| `src/tts.js`, `src/lines.js` | Voice, backups, fixed recordings |
| `src/dues.js`, `src/reminder.js` | Balances, reminder timetable, reminder call |
| `src/store.js`, `src/outbox.js`, `src/jobs.js` | Saving, sending with retries, daily report |

Run the tests: `npm ci && TEST_DATABASE_URL=postgres://user:pass@localhost/empty_db npm test`. That database is wiped.
