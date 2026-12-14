# WhatsApp (Twilio)

Gamb uses WhatsApp for two things:

- **Login codes.** A player can log in or sign up with a 6-digit code sent to WhatsApp, or link a number from their profile.
- **Alerts.** Sign-in alerts, match reminders, match results and daily bonus reminders, each of which the player can turn off.

Messages go through Twilio's REST API from the backend only. Twilio credentials live in `gambknd/.env` (and Render's environment) and never reach a frontend.

## Modes

| `WHATSAPP_MODE` | What happens |
| --- | --- |
| `off` (default) | No WhatsApp. The login button and profile card are hidden. |
| `sandbox` | Twilio's shared test number (+1 415 523 8886). Free and needs no business setup, but each tester must send the join code first. |
| `live` | Your own WhatsApp sender. Needs an upgraded Twilio account and WhatsApp's approval of the sender and templates. |

Admin → Settings → WhatsApp has the switches on top of that: everything on or off, login codes, and each alert type, plus how long before a match the reminder goes out.

## Set up the sandbox (about 10 minutes)

1. In the Twilio Console, open **Messaging → Try it out → Send a WhatsApp message** and activate the sandbox. Twilio asks you to accept its terms here; that step is yours to do.
2. Note the join code shown there, such as `join silver-tiger`.
3. From your own phone, send that join code to **+1 415 523 8886** on WhatsApp. Every tester does this once. The sandbox drops a number after 3 days without messages, and it has to join again.
4. Copy the **Account SID** and **Auth Token** from the Console home page.
5. Add to `gambknd/.env`:

   ```env
   WHATSAPP_MODE=sandbox
   TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
   TWILIO_AUTH_TOKEN=your-auth-token
   TWILIO_SANDBOX_JOIN_CODE=join silver-tiger
   ```

6. Restart the API and the worker (`npm run dev`, `npm run worker`).
7. Admin → System → WhatsApp → **Send test message** to your number. It should arrive within a few seconds.

For the deployed API, add the same variables in Render → Environment, plus `PUBLIC_API_URL`, then redeploy.

### Webhooks (STOP/START replies and delivery receipts)

Twilio calls the API when a player messages the number and when a message is delivered or fails. Set `PUBLIC_API_URL` to the API's public address, for example `https://gambknd.onrender.com`. Use the API itself, not the Vercel site. Admin → System → WhatsApp then shows two URLs to paste into **Sandbox settings** in the Twilio Console:

| Sandbox setting | URL | Method |
| --- | --- | --- |
| When a message comes in | `https://<api>/api/webhooks/twilio/whatsapp/inbound` | POST |
| Status callback URL | `https://<api>/api/webhooks/twilio/whatsapp/status` | POST |

Every webhook is checked against Twilio's `X-Twilio-Signature` using the auth token. Twilio signs the exact URL it called, so `PUBLIC_API_URL` must match the address in the Console exactly. A call with a missing or wrong signature gets `403`. Without an auth token on the server, webhooks answer `503`.

The status callback is also sent with each message, so delivery receipts work even if only the first URL is set.

Render's free plan sleeps after 15 minutes without traffic. The first webhook after that wakes it, which can take longer than Twilio waits. Twilio retries, and the STOP or START still lands.

## What players get

| Message | When | Can be turned off by |
| --- | --- | --- |
| Login code | They ask for one (log in, sign up, or link a number) | Admin only |
| "Number linked" | Right after linking or signing up with WhatsApp | |
| Sign-in alert | After a login with a password or Google (not after a WhatsApp code) | Player, admin |
| Match reminder | `reminderLeadMinutes` (default 30) before a match they have open predictions on. Checked every 5 minutes, once per match. | Player, admin |
| Match results | About 10 minutes after a match they predicted on finishes: number settled, net result, balance. If predictions are still open, it waits 15 minutes more, up to 3 times. | Player, admin |
| Daily bonus | When the daily bonus reminder runs | Player, admin |

Players can also reply on WhatsApp:

- **STOP** (or `BAND`) turns their alerts off. Login codes still come when they ask for one.
- **START** (or `CHALU`, `SHURU`) turns them back on.
- **HELP** (or `MADAD`) explains the options.

Messages never mention buying tokens, payments or withdrawals.

### The 24-hour window

WhatsApp lets a business send free text only within 24 hours of the player's last message. Outside that window, only approved templates can be sent.

- **Sandbox:** login codes use the sandbox's built-in code template ("Your Gamb code is 123456"), so they always work. Alerts go out as normal text, so a player gets them only within 24 hours of messaging the sandbox number. Joining counts as a message, and so does a "Hi". The profile page tells testers this.
- **Live:** once the templates below are approved, every message uses its template and works at any time. Until then, messages are sent as text and only reach players inside the window.

The API records the time of each player's last message, so it skips alerts it knows would fail.

## Templates (live mode)

Gamb's templates are kept in code (`src/modules/whatsapp/templates.ts`). They are named after `APP_NAME`:

| Template | Category | Text |
| --- | --- | --- |
| `gamb_login_code` | Authentication | WhatsApp's standard code message, a "Copy code" button and a 5-minute expiry |
| `gamb_whatsapp_linked` | Utility | Number linked, and how to stop alerts |
| `gamb_security_alert` | Utility | New sign-in, the device and the time |
| `gamb_match_reminder` | Utility | Match, start time, number of open predictions |
| `gamb_match_results` | Utility | Match, number settled, net result, balance |
| `gamb_daily_bonus` | Marketing | Daily bonus ready |

To create them in Twilio:

```bash
npm run whatsapp:templates              # create the missing ones and list their status
npm run whatsapp:templates -- --submit  # live only: also send them to WhatsApp for approval
```

Admin → System → WhatsApp has the same two actions, with a reason that goes in the audit log, and shows each template's approval status. Running either again is safe: nothing is created or submitted twice. The sandbox can't use custom templates, so submitting is refused there.

## Going live with your own number

The sandbox is enough for a demo. A real sender needs:

1. An upgraded (paid) Twilio account.
2. A phone number that is not already on WhatsApp. A Twilio number works.
3. **Messaging → Senders → WhatsApp senders → Self Sign-up**. Meta asks you to log in to Facebook and pick or create a Meta Business Portfolio. A portfolio in your own name is allowed. Business verification is optional at first, but without it WhatsApp limits how many people you can message per day.
4. Meta reviews the display name and templates. Meta's WhatsApp Business policy does not allow real-money gambling, so Gamb must stay free-to-play: tokens with no cash value, no selling tokens and no withdrawals.
5. Then set `WHATSAPP_MODE=live` and `TWILIO_WHATSAPP_FROM` to the new number. If you use a Messaging Service, also set `TWILIO_MESSAGING_SERVICE_SID`. Submit the templates and wait for approval.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `WHATSAPP_MODE` | `off` | `off`, `sandbox` or `live` |
| `TWILIO_ACCOUNT_SID` | | `AC…` from the Twilio Console |
| `TWILIO_AUTH_TOKEN` | | Signs API calls and checks webhook signatures. Keep it secret |
| `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | | Optional API key (`SK…`) for REST calls instead of the auth token. Webhooks still use the auth token |
| `TWILIO_WHATSAPP_FROM` | `+14155238886` | The sending number, E.164. The default is the sandbox |
| `TWILIO_MESSAGING_SERVICE_SID` | | Optional, live only (`MG…`) |
| `TWILIO_SANDBOX_JOIN_CODE` | | Shown to players in sandbox mode, e.g. `join silver-tiger` |
| `TWILIO_TIMEOUT_MS` | `10000` | Twilio request timeout |
| `PUBLIC_API_URL` | | The API's public address. Twilio's webhooks are checked against it |
| `PHONE_DEFAULT_COUNTRY_CODE` | `91` | Added to a 10-digit number typed without a country code |
| `APP_NAME` | `Gamb` | Used in messages and template names |

## Limits and safety

- One code per number every 30 seconds and 6 an hour. Each IP can ask for 10 codes per 15 minutes.
- A code works once, for 5 minutes. Five wrong tries cancel it.
- Codes are stored in Redis as an HMAC, never as plain text.
- The message log (`whatsapp_messages`) keeps the kind, status and error, never the text or a code. Entries are deleted after 30 days. Admin screens show numbers masked (`+91 98•••••210`).
- Signing up with WhatsApp still asks for a name and an email (for recovery and a confirmation link). An email that already has an account is refused. That player logs in with email and links WhatsApp from the profile.
- A number links to one account only. A player who signed up with WhatsApp can't remove the number until they set a password.
- Alerts are queued on the worker (BullMQ `whatsapp` queue). In the sandbox it sends at most 1 message every 3 seconds, Twilio's sandbox limit. A WhatsApp problem never fails the action that caused the alert.

## When a message doesn't arrive

Admin → System → WhatsApp lists the latest messages with Twilio's error code.

| Code | Meaning | Fix |
| --- | --- | --- |
| 63015 | The number hasn't joined the sandbox, or its 3 days ran out | Send the join code again. The login screen shows how. |
| 63016 | Free text outside the 24-hour window | Sandbox: the player sends "Hi" first. Live: get the template approved. |
| 63003, 63024 | Not a WhatsApp number | Check the number |
| 21211 | Invalid number | Check the number |
| 20003 | Twilio rejected the credentials | Check `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` |
| 63018 | Rate limited | Wait. The queue retries. |

## Tests

`npm test` never reaches Twilio. The tests swap in a fake client (`setWhatsAppForTests`) and cover:

- login, sign-up and linking codes, including wrong codes, reuse and rate limits;
- sandbox errors;
- webhook signatures, STOP and START;
- delivery receipts;
- reminders, results and bonus alerts;
- the admin panel;
- live templates.
