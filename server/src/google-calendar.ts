import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Request, Response as ExpressResponse } from "express";
import { db, getSettings, setSetting } from "./db.js";

const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";
const CONNECTION_ID = "primary";
const ENCRYPTION_AAD = Buffer.from("key-of-solomon:google-calendar:v1");

interface StoredCredentials {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
  tokenType: string;
}

interface ConnectionRow {
  id: string;
  encryptedCredentials: string;
  calendarId: string;
  calendarSummary: string | null;
  calendarTimeZone: string | null;
  connectedAt: string;
  updatedAt: string;
  lastSuccessfulSyncAt: string | null;
  lastError: string | null;
}

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface GoogleEventResponse {
  summary?: string;
  timeZone?: string;
  items?: Array<{
    id?: string;
    status?: string;
    summary?: string;
    htmlLink?: string;
    eventType?: string;
    start?: { date?: string; dateTime?: string; timeZone?: string };
    end?: { date?: string; dateTime?: string; timeZone?: string };
  }>;
  error?: { code?: number; message?: string; status?: string };
}

export interface GoogleCalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  htmlLink?: string;
  eventType: string;
}

export interface GoogleCalendarToday {
  date: string;
  timeZone: string;
  fetchedAt: string;
  calendarSummary: string | null;
  events: GoogleCalendarEvent[];
}

export class GoogleCalendarError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 500,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "GoogleCalendarError";
  }
}

let todayCache: { key: string; expiresAt: number; value: GoogleCalendarToday } | null = null;

function enabled() {
  return process.env.GOOGLE_CALENDAR_ENABLED === "true";
}

function config() {
  return {
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() || "",
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || "",
    redirectUri: process.env.GOOGLE_OAUTH_REDIRECT_URI?.trim() || "",
    timeZone: process.env.GOOGLE_CALENDAR_TIME_ZONE?.trim() || "America/Chicago",
    encryptionSecret: process.env.GOOGLE_CALENDAR_TOKEN_ENCRYPTION_KEY || "",
  };
}

function missingConfiguration() {
  const c = config();
  const missing: string[] = [];
  if (!c.clientId) missing.push("GOOGLE_OAUTH_CLIENT_ID");
  if (!c.clientSecret) missing.push("GOOGLE_OAUTH_CLIENT_SECRET");
  if (!c.redirectUri) missing.push("GOOGLE_OAUTH_REDIRECT_URI");
  if (!c.encryptionSecret) missing.push("GOOGLE_CALENDAR_TOKEN_ENCRYPTION_KEY");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: c.timeZone }).format();
  } catch {
    missing.push("GOOGLE_CALENDAR_TIME_ZONE");
  }
  return missing;
}

function requireConfigured() {
  if (!enabled()) {
    throw new GoogleCalendarError("CALENDAR_DISABLED", "Google Calendar is disabled in the server environment.", 503);
  }
  const missing = missingConfiguration();
  if (missing.length) {
    throw new GoogleCalendarError(
      "CALENDAR_NOT_CONFIGURED",
      `Google Calendar configuration is incomplete: ${missing.join(", ")}`,
      503,
    );
  }
}

function encryptionKey() {
  const secret = config().encryptionSecret;
  if (!secret) throw new GoogleCalendarError("CALENDAR_NOT_CONFIGURED", "Google Calendar encryption key is missing.", 503);
  return createHash("sha256").update(secret, "utf8").digest();
}

function encrypt(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(ENCRYPTION_AAD);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}

function decrypt(value: string) {
  const [version, ivRaw, tagRaw, dataRaw] = value.split(".");
  if (version !== "v1" || !ivRaw || !tagRaw || !dataRaw) throw new Error("Unsupported encrypted value");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivRaw, "base64url"));
  decipher.setAAD(ENCRYPTION_AAD);
  decipher.setAuthTag(Buffer.from(tagRaw, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(dataRaw, "base64url")), decipher.final()]).toString("utf8");
}

function connection() {
  return db.prepare("SELECT * FROM google_calendar_connection WHERE id = ?").get(CONNECTION_ID) as ConnectionRow | undefined;
}

function safeLink(raw?: string) {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !["calendar.google.com", "www.google.com"].includes(url.hostname)) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function safeUpstreamError(error: unknown) {
  if (error instanceof GoogleCalendarError) return error.message;
  return "Google Calendar could not be reached.";
}

function markConnectionError(message: string) {
  db.prepare("UPDATE google_calendar_connection SET lastError = ?, updatedAt = ? WHERE id = ?")
    .run(message.slice(0, 240), new Date().toISOString(), CONNECTION_ID);
}

function credentialsFrom(row: ConnectionRow) {
  try {
    return JSON.parse(decrypt(row.encryptedCredentials)) as StoredCredentials;
  } catch {
    markConnectionError("Stored authorization cannot be decrypted; reconnect Google Calendar.");
    throw new GoogleCalendarError("NEEDS_REAUTH", "Google Calendar must be reconnected.", 409);
  }
}

type FetchResponse = Awaited<ReturnType<typeof fetch>>;

async function fetchJson<T>(url: string, init: RequestInit, timeoutMs = 15_000): Promise<{ response: FetchResponse; body: T }> {
  let response: FetchResponse;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new GoogleCalendarError("CALENDAR_UNAVAILABLE", "Google Calendar could not be reached.", 502, true);
  }
  let body: T;
  try {
    body = await response.json() as T;
  } catch {
    throw new GoogleCalendarError("CALENDAR_UPSTREAM_ERROR", "Google Calendar returned an invalid response.", 502, true);
  }
  return { response, body };
}

async function refreshCredentials(row: ConnectionRow, stored: StoredCredentials) {
  if (stored.accessToken && stored.expiresAt > Date.now() + 60_000) return stored;
  const c = config();
  const form = new URLSearchParams({
    client_id: c.clientId,
    client_secret: c.clientSecret,
    refresh_token: stored.refreshToken,
    grant_type: "refresh_token",
  });
  const { response, body } = await fetchJson<GoogleTokenResponse>(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!response.ok || !body.access_token) {
    if (body.error === "invalid_grant") {
      markConnectionError("Google authorization expired or was revoked; reconnect Google Calendar.");
      throw new GoogleCalendarError("NEEDS_REAUTH", "Google Calendar authorization expired. Reconnect it in Settings.", 409);
    }
    throw new GoogleCalendarError("TOKEN_REFRESH_FAILED", "Google Calendar authorization could not be refreshed.", 502, true);
  }
  const next: StoredCredentials = {
    ...stored,
    accessToken: body.access_token,
    expiresAt: Date.now() + Math.max(60, Number(body.expires_in) || 3600) * 1000,
    scope: body.scope || stored.scope,
    tokenType: body.token_type || stored.tokenType || "Bearer",
  };
  db.prepare("UPDATE google_calendar_connection SET encryptedCredentials = ?, updatedAt = ?, lastError = NULL WHERE id = ?")
    .run(encrypt(JSON.stringify(next)), new Date().toISOString(), CONNECTION_ID);
  return next;
}

function dateParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
  return { year: value("year"), month: value("month"), day: value("day"), hour: value("hour"), minute: value("minute"), second: value("second") };
}

function zonedMidnightUtc(year: number, month: number, day: number, timeZone: string) {
  const target = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const actual = dateParts(new Date(guess), timeZone);
    const actualComparable = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    guess += target - actualComparable;
  }
  return new Date(guess);
}

export function currentDayWindow(timeZone = config().timeZone, instant = new Date()) {
  const today = dateParts(instant, timeZone);
  const nextDate = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  const next = { year: nextDate.getUTCFullYear(), month: nextDate.getUTCMonth() + 1, day: nextDate.getUTCDate() };
  const date = `${today.year}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`;
  return {
    date,
    timeMin: zonedMidnightUtc(today.year, today.month, today.day, timeZone).toISOString(),
    timeMax: zonedMidnightUtc(next.year, next.month, next.day, timeZone).toISOString(),
  };
}

async function fetchTodayFromGoogle(credentials: StoredCredentials, row: ConnectionRow): Promise<GoogleCalendarToday> {
  const timeZone = config().timeZone;
  const window = currentDayWindow(timeZone);
  const url = new URL(`${GOOGLE_CALENDAR_API}/calendars/primary/events`);
  url.searchParams.set("timeMin", window.timeMin);
  url.searchParams.set("timeMax", window.timeMax);
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("orderBy", "startTime");
  url.searchParams.set("showDeleted", "false");
  url.searchParams.set("maxResults", "50");
  url.searchParams.set("timeZone", timeZone);
  url.searchParams.set("fields", "summary,timeZone,items(id,status,summary,start,end,htmlLink,eventType)");
  const { response, body } = await fetchJson<GoogleEventResponse>(url.toString(), {
    headers: { Authorization: `Bearer ${credentials.accessToken}` },
  });
  if (response.status === 401) {
    markConnectionError("Google authorization expired or was revoked; reconnect Google Calendar.");
    throw new GoogleCalendarError("NEEDS_REAUTH", "Google Calendar authorization expired. Reconnect it in Settings.", 409);
  }
  if (!response.ok) {
    throw new GoogleCalendarError("CALENDAR_API_ERROR", "Google Calendar events could not be loaded.", 502, response.status >= 500);
  }
  const events = (body.items || []).flatMap((item): GoogleCalendarEvent[] => {
    if (!item.id || item.status === "cancelled") return [];
    const allDay = Boolean(item.start?.date);
    const start = item.start?.dateTime || item.start?.date;
    const end = item.end?.dateTime || item.end?.date;
    if (!start || !end) return [];
    return [{
      id: item.id,
      title: item.summary?.trim() || "Busy",
      start,
      end,
      allDay,
      htmlLink: safeLink(item.htmlLink),
      eventType: item.eventType || "default",
    }];
  });
  const fetchedAt = new Date().toISOString();
  const calendarSummary = body.summary?.trim() || row.calendarSummary || null;
  const responseTimeZone = body.timeZone || timeZone;
  db.prepare(
    "UPDATE google_calendar_connection SET calendarSummary = ?, calendarTimeZone = ?, lastSuccessfulSyncAt = ?, lastError = NULL, updatedAt = ? WHERE id = ?"
  ).run(calendarSummary, responseTimeZone, fetchedAt, fetchedAt, CONNECTION_ID);
  return { date: window.date, timeZone, fetchedAt, calendarSummary, events };
}

export function googleCalendarStatus() {
  const row = connection();
  const missing = missingConfiguration();
  const settings = getSettings();
  return {
    enabled: enabled(),
    configured: enabled() && missing.length === 0,
    connected: Boolean(row),
    needsReauth: Boolean(row?.lastError?.toLowerCase().includes("reconnect") || row?.lastError?.toLowerCase().includes("revoked")),
    destination: "calendar.googleapis.com",
    missingConfiguration: missing,
    calendarSummary: row?.calendarSummary || null,
    timeZone: config().timeZone,
    connectedAt: row?.connectedAt || null,
    lastSuccessfulSyncAt: row?.lastSuccessfulSyncAt || null,
    lastError: row?.lastError || null,
    shareWithGordon: settings.shareTodayScheduleWithGordon === "true",
  };
}

export function createGoogleAuthorizationUrl(returnPath = "/app/settings") {
  requireConfigured();
  const c = config();
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60_000);
  db.prepare("DELETE FROM google_oauth_states WHERE expiresAt < ?").run(now.toISOString());
  db.prepare(
    "INSERT INTO google_oauth_states (state, encryptedCodeVerifier, returnPath, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?)"
  ).run(state, encrypt(verifier), returnPath.startsWith("/app/") ? returnPath : "/app/settings", now.toISOString(), expiresAt.toISOString());
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set("client_id", c.clientId);
  url.searchParams.set("redirect_uri", c.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", CALENDAR_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("prompt", "consent select_account");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { authorizationUrl: url.toString(), expiresAt: expiresAt.toISOString() };
}

async function exchangeCode(code: string, verifier: string) {
  const c = config();
  const form = new URLSearchParams({
    code,
    client_id: c.clientId,
    client_secret: c.clientSecret,
    redirect_uri: c.redirectUri,
    grant_type: "authorization_code",
    code_verifier: verifier,
  });
  const { response, body } = await fetchJson<GoogleTokenResponse>(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!response.ok || !body.access_token) {
    throw new GoogleCalendarError("OAUTH_EXCHANGE_FAILED", "Google authorization could not be completed.", 400);
  }
  const existing = connection();
  const previousRefresh = !body.refresh_token && existing ? credentialsFrom(existing).refreshToken : "";
  const refreshToken = body.refresh_token || previousRefresh;
  if (!refreshToken) {
    throw new GoogleCalendarError("OAUTH_REFRESH_TOKEN_MISSING", "Google did not return offline access. Reconnect and approve Calendar access.", 400);
  }
  const grantedScopes = body.scope || CALENDAR_SCOPE;
  if (!grantedScopes.split(/\s+/).includes(CALENDAR_SCOPE)) {
    throw new GoogleCalendarError("OAUTH_SCOPE_MISSING", "Calendar event read access was not granted.", 400);
  }
  return {
    accessToken: body.access_token,
    refreshToken,
    expiresAt: Date.now() + Math.max(60, Number(body.expires_in) || 3600) * 1000,
    scope: grantedScopes,
    tokenType: body.token_type || "Bearer",
  } satisfies StoredCredentials;
}

export async function completeGoogleAuthorization(state: string, code: string) {
  requireConfigured();
  const row = db.prepare("SELECT * FROM google_oauth_states WHERE state = ?").get(state) as {
    state: string; encryptedCodeVerifier: string; returnPath: string; expiresAt: string;
  } | undefined;
  if (!row) throw new GoogleCalendarError("OAUTH_STATE_INVALID", "Google authorization session is invalid or already used.", 400);
  db.prepare("DELETE FROM google_oauth_states WHERE state = ?").run(state);
  if (new Date(row.expiresAt).getTime() <= Date.now()) {
    throw new GoogleCalendarError("OAUTH_STATE_EXPIRED", "Google authorization session expired. Start again from Settings.", 400);
  }
  let verifier: string;
  try {
    verifier = decrypt(row.encryptedCodeVerifier);
  } catch {
    throw new GoogleCalendarError("OAUTH_STATE_INVALID", "Google authorization session could not be verified.", 400);
  }
  const credentials = await exchangeCode(code, verifier);
  const timestamp = new Date().toISOString();
  db.prepare(
    `INSERT INTO google_calendar_connection
       (id, encryptedCredentials, calendarId, connectedAt, updatedAt, lastError)
     VALUES (?, ?, 'primary', ?, ?, NULL)
     ON CONFLICT(id) DO UPDATE SET encryptedCredentials = excluded.encryptedCredentials,
       calendarId = 'primary', updatedAt = excluded.updatedAt, lastError = NULL`
  ).run(CONNECTION_ID, encrypt(JSON.stringify(credentials)), timestamp, timestamp);
  todayCache = null;
  try {
    await getGoogleCalendarToday(true);
  } catch (error) {
    markConnectionError(safeUpstreamError(error));
  }
  return row.returnPath;
}

export async function getGoogleCalendarToday(force = false) {
  requireConfigured();
  const row = connection();
  if (!row) throw new GoogleCalendarError("CALENDAR_NOT_CONNECTED", "Connect Google Calendar in Settings first.", 409);
  const timeZone = config().timeZone;
  const cacheKey = `${currentDayWindow(timeZone).date}:${row.updatedAt}`;
  if (!force && todayCache && todayCache.key === cacheKey && todayCache.expiresAt > Date.now()) return todayCache.value;
  try {
    const stored = credentialsFrom(row);
    const fresh = await refreshCredentials(row, stored);
    const value = await fetchTodayFromGoogle(fresh, row);
    todayCache = { key: `${value.date}:${connection()?.updatedAt || row.updatedAt}`, expiresAt: Date.now() + 60_000, value };
    return value;
  } catch (error) {
    markConnectionError(safeUpstreamError(error));
    throw error;
  }
}

export async function disconnectGoogleCalendar() {
  const row = connection();
  if (!row) return { disconnected: true, revoked: false };
  let revoked = false;
  try {
    const credentials = credentialsFrom(row);
    const form = new URLSearchParams({ token: credentials.refreshToken });
    const response = await fetch(GOOGLE_REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
    revoked = response.ok;
  } catch {
    // Local credentials are still removed even if Google is temporarily unreachable.
  }
  db.prepare("DELETE FROM google_calendar_connection WHERE id = ?").run(CONNECTION_ID);
  db.prepare("DELETE FROM google_oauth_states").run();
  setSetting("shareTodayScheduleWithGordon", "false");
  todayCache = null;
  return { disconnected: true, revoked };
}

export async function googleCalendarCallback(req: Request, res: ExpressResponse) {
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const denied = typeof req.query.error === "string" ? req.query.error : "";
  const fallback = "/app/settings";
  if (denied) {
    if (state) db.prepare("DELETE FROM google_oauth_states WHERE state = ?").run(state);
    return res.redirect(`${fallback}?googleCalendar=error&code=OAUTH_DENIED`);
  }
  if (!state || !code) return res.redirect(`${fallback}?googleCalendar=error&code=OAUTH_RESPONSE_INVALID`);
  try {
    const returnPath = await completeGoogleAuthorization(state, code);
    return res.redirect(`${returnPath}?googleCalendar=connected`);
  } catch (error) {
    const codeValue = error instanceof GoogleCalendarError ? error.code : "OAUTH_FAILED";
    return res.redirect(`${fallback}?googleCalendar=error&code=${encodeURIComponent(codeValue)}`);
  }
}
