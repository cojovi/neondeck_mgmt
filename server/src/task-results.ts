import { db } from "./db.js";
import { makeId, now, ValidationError } from "./helpers.js";

export interface TaskResultLink {
  label?: string;
  url: string;
}

export interface TaskResultInput {
  summary: string;
  details?: string;
  links: TaskResultLink[];
  nextSteps: string[];
  verification?: string;
}

function optionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) throw new ValidationError(`${field} must be ${maxLength} characters or fewer`);
  return trimmed;
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10) {
    throw new ValidationError(`${field} must be an array with no more than 10 items`);
  }
  return value.map((item) => {
    if (typeof item !== "string" || !item.trim()) {
      throw new ValidationError(`${field} entries must be non-empty strings`);
    }
    const trimmed = item.trim();
    if (trimmed.length > 500) throw new ValidationError(`${field} entries must be 500 characters or fewer`);
    return trimmed;
  });
}

function resultLinks(value: unknown): TaskResultLink[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10) {
    throw new ValidationError("result.links must be an array with no more than 10 items");
  }
  return value.map((item) => {
    if (!item || typeof item !== "object") {
      throw new ValidationError("Each result link must contain a URL");
    }
    const raw = item as Record<string, unknown>;
    const url = optionalString(raw.url, "result.links[].url", 2_000);
    if (!url) throw new ValidationError("Each result link must contain a URL");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ValidationError(`Invalid result link URL: ${url}`);
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new ValidationError("Result links must use http or https");
    }
    const label = optionalString(raw.label, "result.links[].label", 300);
    return { url, ...(label ? { label } : {}) };
  });
}

export function parseTaskResultInput(value: unknown): TaskResultInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError("Agent completion requires a result object");
  }
  const raw = value as Record<string, unknown>;
  const summary = optionalString(raw.summary, "result.summary", 4_000);
  if (!summary) throw new ValidationError("Agent completion requires result.summary");
  return {
    summary,
    details: optionalString(raw.details, "result.details", 50_000),
    links: resultLinks(raw.links),
    nextSteps: stringList(raw.nextSteps, "result.nextSteps"),
    verification: optionalString(raw.verification, "result.verification", 4_000),
  };
}

export function parseTaskResult(row: any) {
  if (!row) return undefined;
  const result = { ...row };
  for (const field of ["links", "nextSteps"]) {
    try {
      result[field] = JSON.parse(result[field] || "[]");
    } catch {
      result[field] = [];
    }
  }
  return result;
}

export function taskResultsFor(taskId: string) {
  return (db.prepare(
    "SELECT * FROM task_results WHERE taskId = ? ORDER BY createdAt DESC"
  ).all(taskId) as any[]).map(parseTaskResult);
}

export function createTaskResult(input: {
  taskId: string;
  agentName: string;
  result: TaskResultInput;
}) {
  const record = {
    id: makeId("result"),
    taskId: input.taskId,
    agentName: input.agentName,
    summary: input.result.summary,
    details: input.result.details ?? null,
    links: JSON.stringify(input.result.links),
    nextSteps: JSON.stringify(input.result.nextSteps),
    verification: input.result.verification ?? null,
    createdAt: now(),
    reviewedAt: null,
  };
  db.prepare(
    `INSERT INTO task_results
      (id, taskId, agentName, summary, details, links, nextSteps, verification, createdAt, reviewedAt)
     VALUES
      (@id, @taskId, @agentName, @summary, @details, @links, @nextSteps, @verification, @createdAt, @reviewedAt)`
  ).run(record);
  return parseTaskResult(record);
}

export function markTaskResultReviewed(taskId: string, resultId: string) {
  const reviewedAt = now();
  const changed = db.prepare(
    "UPDATE task_results SET reviewedAt = COALESCE(reviewedAt, ?) WHERE id = ? AND taskId = ?"
  ).run(reviewedAt, resultId, taskId);
  if (!changed.changes) return undefined;
  return parseTaskResult(db.prepare("SELECT * FROM task_results WHERE id = ?").get(resultId));
}
