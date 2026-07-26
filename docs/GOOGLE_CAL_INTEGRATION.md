# Google Calendar Integration

Key of Solomon implements a compact **Today’s Calendar** dashboard card backed
by Google's server-side OAuth flow—not an embedded Google Calendar iframe.

## Dashboard design

The calendar occupies the right-rail space formerly used by **AI Insight**. AI
summaries remain available in Agent Center.

The card would show:

- Today’s date and connection status.
- All-day events first.
- Timed events in chronological order.
- A brighter accent for the current event.
- Muted styling for completed events.
- Up to 5–6 visible entries, then “+3 more.”
- Clicking an event opens it in Google Calendar.
- A compact **Open Calendar** link.
- When disconnected, a **Connect Google Calendar** button.

“Connect Google Calendar” is more accurate than “Sign in with Google”: Google is authorizing calendar access, not signing you into Key of Solomon.

## Authentication flow

```text
Connect Google Calendar
        ↓
Google account chooser and consent
        ↓
Key of Solomon OAuth callback
        ↓
Encrypted refresh token stored locally
        ↓
Backend fetches only today’s events
        ↓
Dashboard receives sanitized event data
```

The backend should request only:

```text
https://www.googleapis.com/auth/calendar.events.readonly
```

That permits reading events without creating, modifying, or deleting them. Google recommends requesting the narrowest scope possible. [Google Calendar scope documentation](https://developers.google.com/workspace/calendar/api/auth).

The refresh token and Google client secret would never enter the frontend. Google’s server-side flow supports offline access, allowing Key of Solomon to refresh expired access tokens without making you log in every day. [Google OAuth web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server).

## Google Cloud setup

You would need to:

1. Create or select a Google Cloud project.
2. Enable the Google Calendar API.
3. Configure the OAuth consent screen.
4. Create an OAuth client with type **Web application**.
5. Add exact callback URLs such as:

```text
http://localhost:8787/oauth/google-calendar/callback/
https://<key-of-solomon-tailnet-host>/oauth/google-calendar/callback/
```

6. Add your Google account as a test user during development.

One caveat: Google OAuth projects left in **Testing** status generally expire non-basic authorizations after seven days. For durable daily use:

- Google Workspace account: use an Internal application when available.
- Personal Gmail: begin in Testing, then move to the appropriate production/verification state. [Google OAuth audience documentation](https://support.google.com/cloud/answer/15549945).

## Implemented Key of Solomon surfaces

Backend:

- OAuth state and callback validation.
- Encrypted refresh-token persistence.
- Automatic access-token refresh.
- Google connection status endpoint.
- Today-only event endpoint using `timeMin`, `timeMax`, `singleEvents=true`, and `orderBy=startTime`.
- Disconnect/revoke operation.
- Graceful `NEEDS_REAUTH` handling.

Frontend:

- **Connect Google Calendar** control in Settings.
- Connected-account status and Disconnect button.
- Compact dashboard card.
- Refresh alongside the normal dashboard cycle.
- Loading, empty-day, expired-authorization, and API-error states.

Private environment configuration:

```dotenv
GOOGLE_CALENDAR_ENABLED=false
GOOGLE_OAUTH_CLIENT_ID=
GOOGLE_OAUTH_CLIENT_SECRET=
GOOGLE_OAUTH_REDIRECT_URI=http://localhost:8787/oauth/google-calendar/callback/
GOOGLE_CALENDAR_TIME_ZONE=America/Chicago
GOOGLE_CALENDAR_TOKEN_ENCRYPTION_KEY=
```

These values belong in the ignored `.env` on the MacBook that runs Key of
Solomon. They do **not** belong in Gordon's `.openclaw` directory or on the
OpenClaw Mac Mini. Key of Solomon owns the Google OAuth exchange and encrypted
token storage; Gordon receives neither Google credentials nor raw Calendar API
responses.

The OAuth redirect URI must exactly match one of the authorized redirect URIs
on the Google Cloud OAuth client, including scheme, host, port, path, and
trailing slash. Use the localhost value above when opening Key of Solomon
locally. When using the tailnet HTTPS address, set this variable to the matching
Key of Solomon Tailscale hostname and register that exact callback with Google.

## Gordon integration

The implementation includes this optional, database-backed Settings preference:

```text
Share today’s schedule with Gordon
```

Internal setting key: `shareTodayScheduleWithGordon`, default `false`. This is a
user preference rather than an environment secret and should appear under the
Google Calendar connection controls in Settings. Connecting Google Calendar
does not enable sharing automatically; the owner must separately opt in.

When enabled, Gordon receives only normalized event titles and times through `/agent/context/today`. That lets him:

- Avoid suggesting work during meetings.
- Identify useful work windows.
- Include schedule-aware reminders.
- Notice calendar/task conflicts.

It is opt-in, and event descriptions, locations, attendees, organizers,
conference links, attachments, and other private details stay excluded. Turning
the preference off removes calendar data from future Gordon context responses
without disconnecting Google Calendar or deleting the local connection.
