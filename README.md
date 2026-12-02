<p align="center">
  <img src="docs/banner.svg" alt="Appointment reminders with reply handling, built on the Sent API" width="100%">
</p>

# Appointment Reminders with Reply Handling

This project is a booking portal and an admin dashboard for businesses that take appointments, built on the [Sent](https://sent.dm) messaging API. A customer picks a time online and receives a confirmation text straight away. Sent holds a reminder and delivers it before the appointment, on whichever channel suits the customer. The customer can answer the reminder with `C` to confirm or `R` to ask for a new time, and the booking updates itself. You can use it as a starting point for a clinic, a salon or a repair shop, or read it as a worked example of a Sent integration with scheduled sends, delivery tracking, signed webhooks and safe retries.

<p>
  <a href="https://github.com/parv15/appointment-reminders/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/parv15/appointment-reminders/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 22.13 or later" src="https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white">
  <img alt="Sent SDK 0.55" src="https://img.shields.io/badge/%40sentdm%2Fsentdm-0.55-000000">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-green.svg">
</p>

<p>
  <a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fparv15%2Fappointment-reminders&project-name=appointment-reminders&repository-name=appointment-reminders&env=SENT_DM_API_KEY,BUSINESS_NAME,ADMIN_PASSWORD,DATABASE_URL&envDescription=Your%20Sent%20API%20key%2C%20your%20business%20name%2C%20an%20admin%20password%20and%20a%20Postgres%20connection%20string&envLink=https%3A%2F%2Fgithub.com%2Fparv15%2Fappointment-reminders%23one-click-deploy"><img alt="Deploy with Vercel" src="https://vercel.com/button"></a>
  <a href="https://render.com/deploy?repo=https://github.com/parv15/appointment-reminders"><img alt="Deploy to Render" src="https://render.com/images/deploy-to-render-button.svg"></a>
</p>

Both buttons deploy the app with your own Postgres database, because neither Vercel nor Render keeps files between restarts on a free plan. The steps are listed under [One-click deploy](#one-click-deploy).

**Key Sent integration files**

- [`src/messenger.ts`](src/messenger.ts) is the only code that calls the Sent SDK: sends, cancels, status reads, templates and channels.
- [`src/reminders.ts`](src/reminders.ts) books, reschedules and cancels appointments and answers `C` and `R` replies.
- [`src/api.ts`](src/api.ts) and [`src/signature.ts`](src/signature.ts) receive the webhook and verify its signature.
- [`scripts/setup.ts`](scripts/setup.ts) and [`docs/templates/`](docs/templates) create the templates and register the webhook.

## The problem

A missed appointment costs a business the time slot and the income. A reminder text helps, but a reminder that only travels one way leaves the staff guessing who is coming. Most examples also stop at sending an SMS. They poll the database every minute to decide what to send, they never find out whether the message arrived, and they have no answer for a customer who writes back.

## What this repo solves

| Problem | How this repo handles it |
| --- | --- |
| Staff cannot tell who is coming | Customers reply `C` to confirm or `R` to reschedule. The dashboard flags bookings that asked for a new time, and bookings that have not replied as the appointment gets close. |
| A job that polls every minute | There is no job. The reminder is created at booking time with Sent's `scheduled_at` field, and Sent sends it. |
| A confirmation and a reminder arriving together | The customer chooses when the reminder goes out, for example 1 day or 2 hours before. A choice that would already be in the past is switched off. |
| No idea whether a text arrived | Every text shows its status and the channel it travelled on, from webhooks and from polling Sent. |
| A customer who needs a different time | Staff reschedule from one dialog. The old reminder is cancelled, a new one is scheduled and the customer is told. |
| Duplicate texts after a retry | Confirmations and reminders carry idempotency keys built from the booking. |
| Waiting for template approval | The app uses Sent's approved templates until yours are approved, then switches to yours by itself. |
| Fake or replayed webhooks | Signatures are checked in constant time, requests older than five minutes are refused and each event is processed once. |

**Contents:** [Demo](#demo) · [Why a text may not send](#why-a-text-may-not-send) · [How it works](#how-it-works) · [Features](#features) · [Stack](#stack) · [Prerequisites](#prerequisites) · [Quick start](#quick-start) · [Screenshots](#screenshots) · [When the reminder is sent](#when-the-reminder-is-sent) · [Replies and status](#replies-and-status) · [Key integration points](#key-integration-points) · [Failure behavior](#failure-behavior) · [Security design](#security-design) · [Configuration](#configuration) · [API](#api) · [Project layout](#project-layout) · [Deploying](#deploying) · [FAQ](#faq) · [Contributing](#contributing)

## Demo

<p align="center">
  <img src="docs/demo.gif" alt="A scroll through the booking portal and the admin dashboard: the page explains the flow, a time and reminder are chosen, details are entered, the booking is confirmed, and the dashboard lists every booking" width="800">
</p>

The recording scrolls through the booking portal and then the admin dashboard. It was assembled from screenshots of a real run against a Sent account, and the phone numbers are masked.

## How it works

One Next.js app serves the booking portal, the admin dashboard, the API and the webhook endpoint. Bookings are stored in a local SQLite file or in Postgres, and everything that reaches a phone goes through Sent.

```mermaid
flowchart TB
    customer([Customer]) -->|books a slot| app["This app<br/>portal, admin, webhook"]
    staff([Staff]) -->|reschedules or cancels| app
    app <--> db[("SQLite or Postgres")]
    app -->|"confirmation now,<br/>reminder with scheduled_at"| sent["Sent API"]
    sent -->|"SMS, WhatsApp or RCS"| phone([Customer phone])
    phone -->|"C or R"| sent
    sent -->|"signed webhook"| app
```

| Part | What it does | Where |
| --- | --- | --- |
| Portal | Lets the customer choose a service, day, time and reminder, enter details and watch the confirmation arrive | `app/page.tsx`, `components/` |
| Admin | Shows stats, bookings, the needs-attention flags and the activity feed, and opens the reschedule dialog | `app/admin/`, `components/` |
| Booking logic | Handles reminder timing, booking, rescheduling, cancelling, replies and status updates | `src/reminders.ts` |
| Messenger | Is the only code that calls the Sent SDK, and falls back between templates | `src/messenger.ts` |
| API and webhook | Routes every request, verifies webhook signatures and applies message events | `src/api.ts`, `src/signature.ts`, `app/api/` |
| Slots | Works out open slots from business hours in the right timezone | `src/slots.ts` |
| Sign-in | Keeps the dashboard private behind a password | `src/auth.ts` |
| Storage | Keeps bookings and the webhook events already processed | `src/store.ts` |

<p align="center">
  <img src="docs/flow.svg" alt="Sequence of a booking: the customer books, the app saves it and sends the confirmation, schedules the reminder with scheduled_at, Sent delivers both texts, the customer replies, Sent posts a signed webhook and the app updates the booking and answers" width="100%">
</p>

1. The customer picks a service, a day, a time and a reminder time on the portal, then enters a name and a mobile number.
2. `POST /api/bookings` checks that the slot is still free and that the reminder is still in the future, then saves the booking.
3. The app asks Sent to send the reminder template at the reminder time, using `scheduled_at`, and keeps the message id that Sent returns.
4. The app sends the confirmation template straight away. The portal shows it moving from queued to delivered.
5. Sent releases the reminder at the reminder time and delivers it on the best channel for that phone.
6. The customer replies `C` or `R`, and Sent posts a `message.received` webhook.
7. The app verifies the signature, updates the booking and answers on the same channel.
8. Staff see the new status on the dashboard. A booking that asked for a new time is flagged, and the Reschedule button moves it.

## Features

A booking portal, `C` and `R` reply handling and an admin dashboard in one Next.js app. Customers pick a service, a slot and when the reminder is sent, then watch the confirmation move through queued, sent and delivered. Staff see who asked to reschedule or has not replied, and can move or cancel a booking from the dashboard. Phone numbers from any country work. The details are in [docs/features.md](docs/features.md).

## Stack

| | |
| --- | --- |
| Runtime | Node.js 22.13 or later, TypeScript in strict mode |
| Framework | Next.js 16 with the App Router and React 19 |
| Data | SQLite through `node:sqlite` by default, or Postgres through `pg` when `DATABASE_URL` is set |
| Messaging | [`@sentdm/sentdm`](https://www.npmjs.com/package/@sentdm/sentdm) 0.55, the official TypeScript SDK |
| Frontend | React components in TypeScript, plain CSS and the Inter variable font bundled |
| Tooling | GitHub Actions for typecheck and build, Dependabot and Docker |

## Prerequisites

- Node.js 22.13 or later.
- A [Sent](https://app.sent.dm) account with an API key. Light onboarding is enough to start.
- To receive replies, a Sent channel that can receive messages: an SMS number, WhatsApp or RCS. A sender name is send-only.
- A public HTTPS address for the webhook. A tunnel such as [ngrok](https://ngrok.com) works while you develop.

## Quick start

```bash
git clone https://github.com/parv15/appointment-reminders.git
cd appointment-reminders
npm install
cp .env.example .env
```

Open `.env` and set `SENT_DM_API_KEY`, `BUSINESS_NAME` and `ADMIN_PASSWORD`. It is a good idea to begin with `SENT_SANDBOX=true`. In sandbox mode Sent checks every request but sends nothing, so a bad phone number, a missing template or a wrong key shows up without any cost.

```bash
npm run setup:templates
npm run dev
```

The booking portal is at <http://localhost:3000> and the admin dashboard is at <http://localhost:3000/admin/>, which asks you to sign in with `ADMIN_PASSWORD`.

To receive replies, expose the app and register the webhook:

```bash
ngrok http 3000
npm run setup:webhook -- https://YOUR-TUNNEL.ngrok-free.app
```

`setup:webhook` registers `/webhooks/sent` for message events and writes the signing secret into `.env`. Restart the app afterwards so that it picks the secret up.

### What you will see in the terminal

Starting the app while your own templates are still waiting for approval:

```text
Warning: Using "sent_Appointment_Reminder_2" for reminder until "appointment_reminder_reply" is approved (it is PENDING).
Warning: Using "sent_Appointment_Confirmation_1" for booking confirmation until "appointment_confirmation_reply" is approved (it is PENDING).
Appointment reminders listening on http://localhost:3000
```

Creating the templates. A second run skips the ones that already exist:

```text
$ npm run setup:templates
appointment_confirmation_reply: already exists, skipped
appointment_reminder_reply: already exists, skipped
```

Registering the webhook:

```text
$ npm run setup:webhook -- https://YOUR-TUNNEL.ngrok-free.app
Webhook registered: https://YOUR-TUNNEL.ngrok-free.app/webhooks/sent
Signing secret saved to .env as SENT_DM_WEBHOOK_SECRET
```

## Why a text may not send

A booking always works. A text only reaches a phone when your Sent account is allowed to send to that country, and many countries make you register before they allow business texts. If a booking shows "failed" or "blocked" the app is working. The account is missing a registration. Apply for it once and every later booking delivers. Start with `SENT_SANDBOX=true`, which validates every request and sends nothing.

| What you see | Why it happens | What to apply for |
| --- | --- | --- |
| Only your own number receives texts, others are blocked (`BUSINESS_035`) | The Sent account is not onboarded yet. | Finish identity and business verification (KYC) in the Sent dashboard. |
| A country fails with `DELIVERY_003` | The account has no sender for that country. | Add a sender for the country in **Channels**. Some countries need documents. See [Managing channels](https://docs.sent.dm/start/guides/managing-channels). |
| Texts to US phones fail | US carriers only accept registered business senders. | Register for 10DLC, the US business texting registration. Sent says most approvals take 1 to 3 business days. See the [10DLC guide](https://docs.sent.dm/start/advanced/10dlc-registration). |
| Customers cannot reply | The text came from a sender name, which is send-only. | Add a real number in that country, or connect WhatsApp. See [Two-way conversations](https://docs.sent.dm/start/guides/two-way-conversations). |
| The text has no "Reply C or R" sentence | Your reply templates are not approved yet. | Wait for Sent. Replies work without them. |

The dashboard shows Sent's error code and a hint under any booking whose text failed. [docs/sending-to-real-phones.md](docs/sending-to-real-phones.md) is the full how-to: the registration checklist, every error code, the 10DLC form text to paste, why replies must stay on one number and the order to test in. Every code is also in the [Sent error catalog](https://docs.sent.dm/reference/api/error-catalog).

## Screenshots

The screenshots come from a real run against a Sent account. Phone numbers are masked.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/portal-overview.png" alt="Booking portal with a flow diagram of the confirmation, the reminder and the reply"></td>
    <td width="50%"><img src="docs/screenshots/portal-pick-time.png" alt="Booking portal with the service, day, time and reminder choice, next to a preview of the texts"></td>
  </tr>
  <tr>
    <td align="center">The portal explains what happens after booking.</td>
    <td align="center">The customer chooses a time and a reminder and previews the texts.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/portal-booked.png" alt="Booking confirmed, with the delivered confirmation text and a checklist of what has happened"></td>
    <td width="50%"><img src="docs/screenshots/admin-login.png" alt="Admin sign-in page with a password field"></td>
  </tr>
  <tr>
    <td align="center">The confirmation page tracks each text until it is delivered.</td>
    <td align="center">The dashboard sits behind a sign-in page.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/admin-dashboard.png" alt="Admin dashboard with stats, bookings and the activity feed"></td>
    <td width="50%"><img src="docs/screenshots/admin-reschedule.png" alt="Reschedule dialog with a day, a time and a reminder choice"></td>
  </tr>
  <tr>
    <td align="center">Staff see every booking with the customer's country, avatar, text status and reply.</td>
    <td align="center">Rescheduling moves the booking and its reminder.</td>
  </tr>
</table>

## When the reminder is sent

Each customer chooses a reminder time from `REMINDER_OPTIONS`, which defaults to `1440,120,60` minutes, so 1 day, 2 hours or 1 hour before the appointment. The portal selects the longest option that still fits and disables the ones that do not.

| The appointment is | Options the customer sees | What happens |
| --- | --- | --- |
| 3 days away | 1 day, 2 hours and 1 hour before | The reminder is scheduled for the chosen time, which is 1 day before by default. |
| About 20 hours away | 2 hours and 1 hour before | The time 1 day before has already passed, so that option is disabled and 2 hours before becomes the default. |
| 70 minutes away | 1 hour before only | The reminder goes out 10 minutes after booking, as its own scheduled message and not together with the confirmation. |

The confirmation is sent at booking time and the reminder is always a separate scheduled message. Sent accepts `scheduled_at` from one minute to 30 days ahead. The app asks for at least two minutes, and the portal offers the next 14 days, so every choice fits. Slots that are closer than the shortest option plus five minutes are not offered at all. The customer sees the exact reminder time on the booking page, and the dashboard shows it for every booking.

## Replies and status

| The customer sends | What happens |
| --- | --- |
| `C`, `confirm` or `confirmed` | The booking becomes `confirmed` and a confirmation text is sent back. |
| `R` or `reschedule` | The booking becomes `reschedule_requested`, it is flagged for staff and an acknowledgement is sent back. |
| `STOP`, `HELP` or another compliance keyword | Sent handles it and the app does nothing. |
| Anything else | A text asks them to reply `C` or `R`. |

Replies stay on one number. The app sends each text from a number that can receive replies for the customer's country, so the customer answers the same number the text came from, and the app answers from the number the customer texted. A sender ID such as a brand name cannot receive replies, so a customer in a country with no number of yours gets the texts but cannot answer them. The booking page and the dashboard say so for that customer.

Matching ignores capital letters and surrounding spaces. A reply applies to the customer's next upcoming appointment, which the app finds by phone number. The answer can only be sent once a conversation window is open, and the customer's reply opens it. On SMS and RCS that happens as soon as they reply, and on WhatsApp the window lasts 24 hours after their last message.

```mermaid
stateDiagram-v2
    [*] --> scheduled: booked
    scheduled --> confirmed: customer replies C
    scheduled --> reschedule_requested: customer replies R
    confirmed --> reschedule_requested: customer replies R
    reschedule_requested --> confirmed: customer replies C
    reschedule_requested --> scheduled: staff reschedule
    confirmed --> scheduled: staff reschedule
    scheduled --> cancelled: staff cancel
    confirmed --> cancelled: staff cancel
    reschedule_requested --> cancelled: staff cancel
```

A booking needs attention when the customer asked to reschedule, or when the reminder was delivered, there is no reply and the appointment is less than `NO_REPLY_WARNING_HOURS` away, which is 3 hours by default.

Each text is `queued`, `scheduled`, `sent`, `delivered`, `failed` or `blocked`, and the dashboard shows the channel Sent used. The app learns the status from the webhook when `SENT_DM_WEBHOOK_SECRET` is set. It also asks Sent about any message that has not finished, so status tracking works before you have set up a webhook.

## Key integration points

The reminder is a single scheduled call. Sent keeps the message and releases it at `scheduled_at`, and the idempotency key makes a retried booking safe ([`src/reminders.ts`](src/reminders.ts), [`src/messenger.ts`](src/messenger.ts)):

```ts
messenger.send({
  to: appointment.phone,
  template: { name: config.templateName, parameters: textParameters(appointment) },
  scheduledAt: new Date(new Date(appointment.startsAt).getTime() - lead * 60_000),
  idempotencyKey: key,
});
```

Templates fall back until yours are approved. `SENT_TEMPLATE_NAME` is a comma-separated list, the first `APPROVED` template wins, and the approval status is checked again every five minutes ([`src/messenger.ts`](src/messenger.ts)):

```ts
const known = await templateStatuses();
return candidates.find((n) => known.get(n) === 'APPROVED') ?? candidates[0]!;
```

Webhooks are verified before anything else happens. The signature is an HMAC-SHA256 over `id.timestamp.body`, compared in constant time ([`src/signature.ts`](src/signature.ts)):

```ts
const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
const signed = `${headers.id}.${headers.timestamp}.${rawBody.toString('utf8')}`;
const expected = Buffer.from('v1,' + createHmac('sha256', key).update(signed).digest('base64'));
```

Rescheduling cannot lose the reminder. The new reminder is scheduled first, the old one is cancelled second, and the database changes last. If the cancel fails, the new reminder is cancelled again and the booking stays as it was ([`src/reminders.ts`](src/reminders.ts)):

```ts
const newReminderId = await scheduleReminder(moved, lead, `reminder-${id}-${start.getTime()}`);
try {
  if (current.reminderMessageId) await messenger.cancel(current.reminderMessageId);
} catch (err) {
  await messenger.cancel(newReminderId).catch(() => undefined);
  throw err;
}
```

## Failure behavior

| What goes wrong | What the app does |
| --- | --- |
| The reminder cannot be scheduled | The booking is not kept, and the customer sees a plain error. |
| The confirmation text fails | The booking and the reminder stay, and both the portal and the dashboard report the failure. |
| Your own templates are not approved | Sent's approved templates are used, and the dashboard says so. |
| No template is approved at all | Startup warns you and Sent blocks the text, but the booking is not affected. |
| Sent rejects the API key | The app refuses to start and names the variable to fix. |
| The customer's country has no number of yours that can send there | The text goes out from the default sender, the booking page hides the reply instructions for that customer and the dashboard says the number cannot reply. |
| The Sent account has no channel that can receive replies, such as only an alphanumeric sender ID | Texts still go out, but they are one way and customers cannot reply. The app warns at startup, shows a notice on the dashboard and hides the reply instructions on the booking page. |
| Sent blocks a text, for example because a new account may only text its verified number | The booking stays. The dashboard shows Sent's reason under the booking, and the booking page asks the customer to check the number and country. |
| The webhook secret is missing | The webhook answers 503 and replies are ignored. Texts still go out and their status is polled. |
| The same webhook arrives twice | The event id is stored, so the event is processed once. |
| A customer replies after the appointment | The reply is ignored, because replies only apply to upcoming appointments. |
| Two people pick the same slot | The second booking is refused and the portal reloads the slots. The database also allows only one active booking per slot, so two requests at the same instant cannot both win. |
| The same person submits the form twice | The second request returns the first booking and sends nothing more. |
| Saving a booking fails after Sent accepted the reminder | The reminder is cancelled again and the booking is removed, so nobody receives a reminder for a booking that does not exist. |
| Processing a webhook fails | The event is released and the app answers 500, so Sent delivers it again. An event that finished is never processed twice. |
| The reply text fails to send | The booking still updates, the error is logged and the webhook is acknowledged. |
| A customer replies from a number without a plus sign, or on an unknown channel | The number is normalised and the reply goes out on the default channel. |
| An appointment is cancelled, rescheduled or answered after the booking page loaded | The page keeps checking and shows the new state. It says plainly when the appointment was cancelled. |
| The reminder to cancel was already sent or no longer exists | Cancelling still succeeds, because there is nothing left to cancel at Sent. |
| A time that does not exist or occurs twice because of daylight saving | The slot list skips it, so every offered time is a real local time exactly once. |
| The cancellation or reschedule text fails | The cancel or move still happens, and the dashboard shows that the customer text failed. |
| Staff reschedule to the time the booking already has | Nothing changes and no new texts are sent. |
| An appointment time has passed | It moves to the Past tab and stops counting as upcoming or as needing attention. |
| Cancelling the old reminder fails during a reschedule | The new reminder is cancelled again and nothing changes. |

## Security design

Webhook signatures are verified, the dashboard sits behind a password and the booking endpoints are rate limited. The details are in [docs/security.md](docs/security.md), and [SECURITY.md](SECURITY.md) says how to report a problem.

## Configuration

All settings are environment variables, usually kept in `.env`. [`.env.example`](.env.example) is a good starting point.

| Variable | Default | Description |
| --- | --- | --- |
| `SENT_DM_API_KEY` | required | Sent API key. |
| `BUSINESS_NAME` | required | Name used in the texts. |
| `ADMIN_PASSWORD` | empty | Dashboard password. Empty leaves the dashboard open. |
| `SENT_DM_WEBHOOK_SECRET` | empty | Webhook signing secret. Without it replies are ignored. |
| `SENT_TEMPLATE_NAME` | built in | Reminder templates, comma-separated. |
| `SENT_CONFIRMATION_TEMPLATE` | built in | Confirmation templates. Empty turns it off. |
| `SENT_RESCHEDULE_TEMPLATE` | built in | Reschedule text. Empty turns it off. |
| `SENT_CANCEL_TEMPLATE` | built in | Cancellation text. Empty turns it off. |
| `REMINDER_OPTIONS` | `1440,120,60` | Minutes before the appointment customers can pick. |
| `NO_REPLY_WARNING_HOURS` | `3` | Hours before the appointment to flag no reply. |
| `SERVICES` | `Appointment` | Bookable services, comma-separated. |
| `BUSINESS_TIMEZONE` | `America/New_York` | IANA timezone for hours and texts. |
| `BOOKING_START_HOUR` | `9` | First bookable hour. |
| `BOOKING_END_HOUR` | `17` | End of the last slot. |
| `SLOT_MINUTES` | `30` | 10, 15, 20, 30, 45 or 60. |
| `DEFAULT_COUNTRY_CODE` | `+1` | Code preselected on the portal. |
| `BOOKINGS_PER_HOUR_PER_IP` | `10` | Booking requests per address per hour. |
| `PRIVACY_URL` | empty | Privacy policy link next to the consent box. |
| `TERMS_URL` | empty | Terms link next to the consent box. |
| `TRUST_PROXY` | empty | Proxies in front of the app, for rate limits. |
| `SENT_SANDBOX` | `false` | Validate requests and send nothing. |
| `PORT` | `3000` | HTTP port. |
| `DATABASE_URL` | empty | Postgres connection string. `POSTGRES_URL` also works. |
| `DATABASE_PATH` | `./data/appointments.db` | SQLite file when `DATABASE_URL` is empty. |

Template lists use the first `APPROVED` name. The built-in names are `appointment_reminder_reply` then `sent_Appointment_Reminder_2` for reminders, `appointment_confirmation_reply` then `sent_Appointment_Confirmation_1` for confirmations, `sent_Appointment_Reschedule_1` and `sent_Appointment_Cancelled`.

## API

These endpoints are open and are used by the booking portal:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/config` | Business name, services, timezone, bookable days, reminder options and mode. |
| `GET` | `/api/slots?date=YYYY-MM-DD` | Open slots for a day, as UTC instants. |
| `POST` | `/api/bookings` | Books a slot. The body has `service`, `name`, `phone` in E.164 format and `startsAt` from `/api/slots`, plus an optional `reminderMinutes`. |
| `GET` | `/api/bookings/:id` | One booking, with the delivery status and channel of its confirmation text. |
| `POST` | `/webhooks/sent` | Receives Sent webhooks. |
| `GET` | `/healthz` | Liveness check. |

These endpoints belong to the admin dashboard. Everything except the three sign-in endpoints needs a valid session when `ADMIN_PASSWORD` is set:

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/admin/login` | The sign-in page. |
| `POST` | `/api/admin/login` | Signs in with `{ "password": "..." }` and sets the session cookie. |
| `POST` | `/api/admin/logout` | Clears the session cookie. |
| `GET` | `/api/admin/session` | Says whether sign-in is required and whether the caller is signed in. |
| `GET` | `/admin/` | The dashboard. |
| `GET` | `/api/admin/appointments` | All bookings, each with an `attention` field. |
| `GET` | `/api/admin/activity` | The alerts and activity feed. |
| `GET` | `/api/admin/templates` | Which templates are preferred and which are in use. |
| `POST` | `/api/admin/appointments/:id/reschedule` | Moves a booking. The body has `startsAt` and an optional `reminderMinutes`. |
| `POST` | `/api/admin/appointments/:id/cancel` | Cancels a booking and its scheduled reminder, and texts the customer. |

```bash
curl "http://localhost:3000/api/slots?date=2026-12-03"

curl -X POST http://localhost:3000/api/bookings \
  -H "Content-Type: application/json" \
  -d '{"service": "Dental checkup", "name": "Emily Carter", "phone": "+14155551234", "startsAt": "2026-12-03T14:30:00.000Z", "reminderMinutes": 120}'
```

## Project layout

```text
appointment-reminders/
├── app/
│   ├── admin/
│   │   ├── login/page.tsx         The admin sign-in page
│   │   └── page.tsx               The admin dashboard, behind the sign-in check
│   ├── api/[...path]/route.ts     Every /api route, handled by src/api.ts
│   ├── healthz/route.ts           Liveness check
│   ├── webhooks/sent/route.ts     The Sent webhook endpoint
│   ├── globals.css                Styles and the bundled Inter font
│   ├── layout.tsx                 Root layout
│   └── page.tsx                   The booking portal
├── components/                    Portal, slot picker, message preview, dashboard and dialogs
├── docs/
│   ├── templates/                 Template definitions for setup:templates
│   ├── screenshots/               Images used in this README
│   ├── features.md                What the portal and dashboard do
│   ├── security.md                Security design
│   └── sending-to-real-phones.md  Why a text may not send, and the registrations that fix it
├── lib/client/                    Types, the fetch helper, formatters, phone and country names
├── public/fonts/                  The Inter variable font and its licence
├── scripts/
│   ├── setup.ts                   setup:templates and setup:webhook
│   └── lint-prose.ts              The prose check
├── src/
│   ├── api.ts                     Routes, validation and error handling, written against Request and Response
│   ├── bootstrap.ts               Builds the store, the Sent client and the API from the environment
│   ├── runtime.ts                 Keeps one runtime per server process
│   ├── next-handler.ts            Connects the Next.js route files to the API
│   ├── next-auth.ts               The sign-in check used by the admin pages
│   ├── reminders.ts               Booking, rescheduling, cancelling, replies and status updates
│   ├── messenger.ts               The Sent SDK wrapper, with template fallback
│   ├── slots.ts                   Business hours and open slots, timezone aware
│   ├── attention.ts               Which bookings need staff attention
│   ├── activity.ts                The alerts and activity feed
│   ├── auth.ts                    Admin session cookie and login rate limit
│   ├── rate-limit.ts              Booking rate limit
│   ├── http.ts                    Small helpers for JSON, body limits and client addresses
│   ├── signature.ts               Webhook signature verification
│   ├── replies.ts                 Reply classification
│   ├── dial-codes.ts              Dialling codes used to pick a sender that can receive replies
│   ├── errors.ts                  Turns Sent API errors into readable messages
│   ├── config.ts                  Environment validation
│   ├── store.ts                   The storage interface and shared types
│   ├── sqlite-store.ts            SQLite storage
│   └── postgres-store.ts          Postgres storage
├── Dockerfile                     Container image
├── instrumentation.ts             Starts the runtime and prints the startup warnings
└── render.yaml                    Render blueprint
```

## Deploying

The app runs as one Node process. It keeps bookings in a SQLite file by default, which fits any host with a persistent disk. Set `DATABASE_URL` to a Postgres connection string and it uses Postgres instead, which fits hosts without a disk, such as Vercel and the free Render plan.

### Docker or Node.js

```bash
docker build -t appointment-reminders .
docker run -p 3000:3000 --env-file .env -v reminders-data:/app/data appointment-reminders
```

The image reports its health at `/healthz` and fixes the permissions of `/app/data` itself, so a named volume, a host folder or a cloud disk all work. It starts as root only to make that folder writable, then runs the app as the unprivileged `node` user. Leave the volume out and add `-e DATABASE_URL=postgres://...` to use Postgres. Without Docker, run `npm run build` and then `npm start`.

Before you go live, set `ADMIN_PASSWORD` and serve the app over HTTPS. Keep the database on a persistent volume or in Postgres, and run a single instance with SQLite because the rate limits live in memory. Register the webhook for your real domain with `npm run setup:webhook -- https://your-domain`. Messages to US numbers need 10DLC registration with Sent. If you ever pasted your API key somewhere it should not be, rotate it first.

### One-click deploy

The buttons at the top of this page need a Postgres database, because neither platform keeps files between restarts on a free plan. [Neon](https://neon.tech) has a free Postgres plan, and its connection string looks like `postgres://user:password@host/dbname`. Create the database first. Connections use SSL unless the host is `localhost` or the string contains `sslmode=disable`.

**Vercel**

1. Click **Deploy with Vercel** and sign in. Vercel clones the repository into your GitHub account.
2. Enter `SENT_DM_API_KEY`, `BUSINESS_NAME`, `ADMIN_PASSWORD` and `DATABASE_URL` when Vercel asks. You can instead add a Postgres database from the **Storage** tab, and the app reads the `POSTGRES_URL` that Vercel sets.
3. Add `BUSINESS_TIMEZONE`, `SERVICES` and `DEFAULT_COUNTRY_CODE` under **Settings, Environment Variables** if the defaults do not suit you, then redeploy.
4. Open the project address. The booking page is at `/` and the dashboard is at `/admin/`.

Vercel needs no extra settings. The API, the webhook and the dashboard run as functions that may take up to 30 seconds, which covers a booking and its two Sent calls. The tables are created on the first request.

**Render**

1. Click **Deploy to Render** and sign in. Render reads [`render.yaml`](render.yaml) and builds the Docker image.
2. Enter `SENT_DM_API_KEY`, `BUSINESS_NAME`, `ADMIN_PASSWORD` and `DATABASE_URL` when Render asks.
3. Wait for the first deploy and open the service address.

The blueprint uses Render's free plan, which sleeps after a quiet period, so the first request after a pause is slow. Change `plan` in `render.yaml` to `starter` for an always-on service. To keep SQLite, add a disk under `disk` in the same file and leave `DATABASE_URL` empty. For a private fork, connect it from the Render dashboard with **New, Blueprint**.

**After either deploy**

Register the webhook for the new address from your own machine, then copy the signing secret it prints into the `SENT_DM_WEBHOOK_SECRET` setting on the platform and redeploy:

```bash
npm run setup:webhook -- https://your-project.vercel.app
```

`setup:webhook` writes the secret into your local `.env`. Replies start working once a Sent channel can receive them.

## FAQ

**Why do the texts leave out "Reply C to confirm or R to reschedule"?**

The reply wording lives in the templates, and Sent has to approve a template before it can be used. Until yours are approved, the app uses Sent's standard templates, which do not include that line. The booking page tells customers how to reply in the meantime, and the dashboard shows a notice. When your templates become `APPROVED`, the app switches to them within five minutes.

**Can I change the reminder wording?**

Yes. Edit the JSON files in [`docs/templates`](docs/templates), create new templates with `npm run setup:templates`, and put their names first in `SENT_TEMPLATE_NAME` and `SENT_CONFIRMATION_TEMPLATE`. The variable names must match the ones used in [`src/reminders.ts`](src/reminders.ts).

**Why can the customer not reply to the text?**

A sender ID that shows a brand name, or the shared route that accounts without a channel use, can only send. Replies need an SMS number, WhatsApp or RCS, which you add in the Sent dashboard. The app checks this on startup, and the dashboard shows a notice until a channel exists.

**Does it work without a webhook?**

Bookings, confirmations, reminders and delivery status all work. Customer replies need the webhook, because that is how Sent hands them to the app.

**What does sandbox mode do?**

Sent validates each request and sends nothing. Its responses are sample data, so reading a sandbox message back returns 404, and the app skips status polling. If you leave sandbox mode on in production, Sent still answers 202 but never delivers anything, so check the mode badge at the top of the page.

**Can I run more than one instance?**

Yes, with Postgres. Bookings, the one-booking-per-slot rule and the webhook event ids all live in the database. The login and booking rate limits are kept in memory, so each instance counts on its own. With SQLite, run a single instance, because a SQLite file cannot be shared safely over a network disk.

**Can a customer have several appointments?**

Yes. A reply applies to the customer's next upcoming appointment, which the app finds by phone number.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) lists the checks to run first.

## License

[MIT](LICENSE)
