import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

const tempDir = mkdtempSync(join(tmpdir(), "solomon-google-calendar-test-"));
process.env.DATABASE_PATH = join(tempDir, "test.db");
process.env.LOCAL_API_TOKEN = "calendar-full-token";
process.env.GORDON_API_TOKEN = "calendar-gordon-token";
process.env.GOOGLE_CALENDAR_ENABLED = "true";
process.env.GOOGLE_OAUTH_CLIENT_ID = "google-client-id";
process.env.GOOGLE_OAUTH_CLIENT_SECRET = "google-client-secret";
process.env.GOOGLE_OAUTH_REDIRECT_URI = "http://127.0.0.1/oauth/google-calendar/callback/";
process.env.GOOGLE_CALENDAR_TIME_ZONE = "America/Chicago";
process.env.GOOGLE_CALENDAR_TOKEN_ENCRYPTION_KEY = "test-only-strong-calendar-encryption-key";

const nativeFetch = globalThis.fetch;
const upstreamRequests: Array<{ url: string; authorization?: string; body?: string }> = [];

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url === "https://oauth2.googleapis.com/token") {
    const body = String(init?.body || "");
    upstreamRequests.push({ url, body });
    const grant = new URLSearchParams(body).get("grant_type");
    if (grant === "authorization_code") {
      return new Response(JSON.stringify({
        access_token: "short-access-token",
        refresh_token: "persisted-refresh-token",
        expires_in: 1,
        scope: "https://www.googleapis.com/auth/calendar.events.readonly",
        token_type: "Bearer",
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      access_token: "refreshed-access-token",
      expires_in: 3600,
      scope: "https://www.googleapis.com/auth/calendar.events.readonly",
      token_type: "Bearer",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/primary/events")) {
    upstreamRequests.push({ url, authorization: new Headers(init?.headers).get("authorization") || undefined });
    return new Response(JSON.stringify({
      summary: "Cody's Primary Calendar",
      timeZone: "America/Chicago",
      items: [
        {
          id: "event_all_day",
          summary: "Planning day",
          status: "confirmed",
          eventType: "default",
          start: { date: "2026-07-16" },
          end: { date: "2026-07-17" },
          htmlLink: "https://www.google.com/calendar/event?eid=all-day",
          description: "Private description must never leave the backend",
          location: "Private location",
          attendees: [{ email: "private@example.com" }],
        },
        {
          id: "event_timed",
          summary: "Product review",
          status: "confirmed",
          eventType: "default",
          start: { dateTime: "2026-07-16T14:00:00-05:00" },
          end: { dateTime: "2026-07-16T14:30:00-05:00" },
          htmlLink: "https://calendar.google.com/calendar/u/0/r/eventedit/timed",
        },
      ],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (url === "https://oauth2.googleapis.com/revoke") {
    upstreamRequests.push({ url, body: String(init?.body || "") });
    return new Response("", { status: 200 });
  }
  return nativeFetch(input as any, init);
};

const { db } = await import("../src/db.js");
const { authMiddleware } = await import("../src/helpers.js");
const { agentRouter } = await import("../src/routes/agent.js");
const { integrationsRouter } = await import("../src/routes/integrations.js");
const { settingsRouter } = await import("../src/routes/misc.js");
const { currentDayWindow, googleCalendarCallback } = await import("../src/google-calendar.js");

const app = express();
app.use(express.json());
app.get("/oauth/google-calendar/callback", googleCalendarCallback);
const api = express.Router();
api.use(authMiddleware);
api.use("/agent", agentRouter);
api.use("/integrations", integrationsRouter);
api.use("/settings", settingsRouter);
app.use("/api/v1", api);
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("API did not start");
const base = `http://127.0.0.1:${address.port}`;

function apiFetch(path: string, token = "calendar-full-token", options: RequestInit = {}) {
  return nativeFetch(`${base}/api/v1${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(options.headers || {}) },
  });
}

after(async () => {
  globalThis.fetch = nativeFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test("calendar migrations and sharing default are idempotent", () => {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('google_calendar_connection','google_oauth_states') ORDER BY name"
  ).all() as Array<{ name: string }>;
  assert.deepEqual(tables.map((row) => row.name), ["google_calendar_connection", "google_oauth_states"]);
  const setting = db.prepare("SELECT value FROM settings WHERE key = 'shareTodayScheduleWithGordon'").get() as { value: string };
  assert.equal(setting.value, "false");
});

test("Google OAuth uses fixed read-only scope, PKCE, expiring state, and full-token access", async () => {
  const forbidden = await apiFetch("/integrations/google-calendar/status", "calendar-gordon-token");
  assert.equal(forbidden.status, 403);

  const connect = await apiFetch("/integrations/google-calendar/connect", "calendar-full-token", {
    method: "POST",
    body: JSON.stringify({ returnPath: "/app/settings", scope: "https://www.googleapis.com/auth/calendar" }),
  });
  assert.equal(connect.status, 200);
  const connectBody = await connect.json() as any;
  const authorizationUrl = new URL(connectBody.data.authorizationUrl);
  assert.equal(authorizationUrl.origin, "https://accounts.google.com");
  assert.equal(authorizationUrl.searchParams.get("scope"), "https://www.googleapis.com/auth/calendar.events.readonly");
  assert.equal(authorizationUrl.searchParams.get("access_type"), "offline");
  assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
  assert.ok(authorizationUrl.searchParams.get("code_challenge"));
  const state = authorizationUrl.searchParams.get("state");
  assert.ok(state);
  const stateRow = db.prepare("SELECT * FROM google_oauth_states WHERE state = ?").get(state) as any;
  assert.match(stateRow.encryptedCodeVerifier, /^v1\./);
  assert.equal(stateRow.encryptedCodeVerifier.includes("google-client-secret"), false);

  const callback = await nativeFetch(`${base}/oauth/google-calendar/callback?state=${encodeURIComponent(state!)}&code=authorization-code`, { redirect: "manual" });
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), "/app/settings?googleCalendar=connected");
  assert.equal((db.prepare("SELECT COUNT(*) count FROM google_oauth_states").get() as any).count, 0);
  const stored = db.prepare("SELECT encryptedCredentials FROM google_calendar_connection WHERE id = 'primary'").get() as any;
  assert.match(stored.encryptedCredentials, /^v1\./);
  assert.equal(stored.encryptedCredentials.includes("persisted-refresh-token"), false);

  const replay = await nativeFetch(`${base}/oauth/google-calendar/callback?state=${encodeURIComponent(state!)}&code=replay`, { redirect: "manual" });
  assert.equal(replay.headers.get("location"), "/app/settings?googleCalendar=error&code=OAUTH_STATE_INVALID");

  const tokenBodies = upstreamRequests.filter((request) => request.url === "https://oauth2.googleapis.com/token").map((request) => new URLSearchParams(request.body));
  assert.equal(tokenBodies[0].get("grant_type"), "authorization_code");
  assert.ok(tokenBodies[0].get("code_verifier"));
  assert.equal(tokenBodies[1].get("grant_type"), "refresh_token");
  assert.equal(tokenBodies[1].get("refresh_token"), "persisted-refresh-token");
  const calendarRequest = upstreamRequests.find((request) => request.url.includes("/calendar/v3/calendars/primary/events"));
  assert.equal(calendarRequest?.authorization, "Bearer refreshed-access-token");
  const calendarUrl = new URL(calendarRequest!.url);
  assert.equal(calendarUrl.searchParams.get("singleEvents"), "true");
  assert.equal(calendarUrl.searchParams.get("orderBy"), "startTime");
  assert.match(calendarUrl.searchParams.get("fields") || "", /^summary,timeZone,items/);
});

test("today endpoint returns sanitized events and Gordon receives only opted-in title/time context", async () => {
  const today = await apiFetch("/integrations/google-calendar/today");
  assert.equal(today.status, 200);
  const todayBody = await today.json() as any;
  assert.equal(todayBody.data.calendarSummary, "Cody's Primary Calendar");
  assert.equal(todayBody.data.events.length, 2);
  const serialized = JSON.stringify(todayBody.data);
  assert.equal(serialized.includes("Private description"), false);
  assert.equal(serialized.includes("Private location"), false);
  assert.equal(serialized.includes("private@example.com"), false);

  await apiFetch("/settings", "calendar-full-token", {
    method: "PATCH", body: JSON.stringify({ shareTodayScheduleWithGordon: "true" }),
  });
  const context = await apiFetch("/agent/context/today", "calendar-gordon-token");
  assert.equal(context.status, 200);
  const contextBody = await context.json() as any;
  assert.equal(contextBody.data.calendar.shared, true);
  assert.equal(contextBody.data.calendar.available, true);
  assert.deepEqual(Object.keys(contextBody.data.calendar.events[0]).sort(), ["allDay", "end", "start", "title"]);
  assert.equal(JSON.stringify(contextBody.data.calendar).includes("htmlLink"), false);
  assert.equal(JSON.stringify(contextBody.data.calendar).includes("event_all_day"), false);
});

test("disconnect revokes credentials locally and disables Gordon sharing", async () => {
  const disconnected = await apiFetch("/integrations/google-calendar/disconnect", "calendar-full-token", { method: "POST", body: "{}" });
  assert.equal(disconnected.status, 200);
  const status = await apiFetch("/integrations/google-calendar/status");
  const statusBody = await status.json() as any;
  assert.equal(statusBody.data.connected, false);
  assert.equal(statusBody.data.shareWithGordon, false);
  assert.equal((db.prepare("SELECT COUNT(*) count FROM google_calendar_connection").get() as any).count, 0);
  const revoke = upstreamRequests.find((request) => request.url === "https://oauth2.googleapis.com/revoke");
  assert.equal(new URLSearchParams(revoke?.body).get("token"), "persisted-refresh-token");
});

test("current-day boundaries honor DST in the configured IANA time zone", () => {
  const window = currentDayWindow("America/Chicago", new Date("2026-03-08T12:00:00Z"));
  assert.equal(window.date, "2026-03-08");
  assert.equal(window.timeMin, "2026-03-08T06:00:00.000Z");
  assert.equal(window.timeMax, "2026-03-09T05:00:00.000Z");
});
