import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Tasks } from "./Tasks";
import { api } from "../lib/api";

vi.mock("../lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }));

describe("Task deep links", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens task detail directly from a stable route", async () => {
    const task = { id: "task_deep", title: "Deep-linked task", source: "user", status: "todo", priority: "medium", tags: [], agentCandidate: false, createdAt: "2026-07-15T12:00:00Z", updatedAt: "2026-07-15T12:00:00Z", subtasks: [], notes: [], attachments: [], results: [], parentTask: null };
    vi.mocked(api.get).mockImplementation(async (path: string) => path.startsWith("/tasks?") ? [task] as any : task as any);
    render(<MemoryRouter initialEntries={["/app/tasks/task_deep"]}><Routes><Route path="/app/tasks/:taskId" element={<Tasks />} /></Routes></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Task Details" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Deep-linked task" })).toBeInTheDocument());
  });

  it("surfaces an unread agent result with its answer and source", async () => {
    const result = {
      id: "result_1",
      taskId: "task_result",
      agentName: "Gordon",
      summary: "Use the primary-source protocol security article as the blog foundation.",
      details: "It matches the site's security focus and gives the draft a concrete technical angle.",
      links: [{ label: "Selected protocol article", url: "https://example.com/protocol-security" }],
      nextSteps: ["Draft an original outline"],
      verification: "Publication date and source were confirmed",
      createdAt: "2026-07-26T12:00:00Z",
    };
    const listTask = {
      id: "task_result", title: "Find an article to blog about", source: "user", status: "done",
      priority: "medium", tags: [], agentCandidate: true, createdAt: "2026-07-26T11:00:00Z",
      updatedAt: "2026-07-26T12:00:00Z", latestResultId: result.id,
      latestResultSummary: result.summary, resultPendingReview: true,
    };
    const detailTask = {
      ...listTask, subtasks: [], notes: [], attachments: [], results: [result], parentTask: null,
    };
    vi.mocked(api.get).mockImplementation(async (path: string) => path.startsWith("/tasks?") ? [listTask] as any : detailTask as any);

    render(<MemoryRouter initialEntries={["/app/tasks/task_result"]}><Routes><Route path="/app/tasks/:taskId" element={<Tasks />} /></Routes></MemoryRouter>);

    expect(await screen.findByRole("heading", { name: "Agent Result" })).toBeInTheDocument();
    expect(screen.getAllByText(result.summary).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Selected protocol article" })).toHaveAttribute("href", "https://example.com/protocol-security");
    expect(screen.getByRole("button", { name: /Mark reviewed/i })).toBeInTheDocument();
  });
});
