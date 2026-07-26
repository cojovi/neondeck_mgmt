import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "./SettingsPage";
import { api } from "../lib/api";

const toast = vi.fn();

vi.mock("../lib/api", () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}));

vi.mock("../components/ui/Toast", () => ({
  useToast: () => ({ toast }),
}));

const settings = {
  dashboardRefreshSeconds: "30",
  animationSpeed: "1",
  reducedMotion: "false",
  defaultDashboardMode: "full",
  aiProvider: "none",
  aiApiKey: "",
  aiModel: "",
  aiBaseUrl: "",
  captureAutoClassify: "true",
  captureAutoBreakdown: "true",
  browserNotificationsEnabled: "false",
  shareTodayScheduleWithGordon: "false",
};

describe("Google Calendar settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path === "/settings") return settings as any;
      return {
        enabled: true,
        configured: true,
        connected: true,
        needsReauth: false,
        destination: "calendar.googleapis.com",
        missingConfiguration: [],
        calendarSummary: "Cody's Primary Calendar",
        timeZone: "America/Chicago",
        connectedAt: "2026-07-16T01:00:00Z",
        lastSuccessfulSyncAt: "2026-07-16T01:05:00Z",
        lastError: null,
        shareWithGordon: false,
      } as any;
    });
    vi.mocked(api.patch).mockImplementation(async (_path, body: any) => ({ ...settings, ...body }));
  });

  it("shows connection health and saves the explicit Gordon sharing opt-in", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={["/app/settings"]}><SettingsPage /></MemoryRouter>);

    expect(await screen.findByText("Cody's Primary Calendar")).toBeInTheDocument();
    const sharing = screen.getByRole("checkbox", { name: /Share today’s schedule with Gordon/i });
    expect(sharing).not.toBeChecked();
    await user.click(sharing);
    await user.click(screen.getByRole("button", { name: /Save Settings/i }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/settings", expect.objectContaining({ shareTodayScheduleWithGordon: "true" })));
  });
});
