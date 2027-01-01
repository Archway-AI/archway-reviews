import { expect, it } from "vitest";
import { moderationCommandLabel } from "../src/studio/setup.ts";
import { setupStatus } from "./setup-fixture.ts";

const label = "Moderate pending reviews";
const ready = { status: "ready", data: setupStatus() } as const;

it("shows the store's pending moderation count, including a confirmed zero", () => {
  expect(moderationCommandLabel(label, ready)).toBe("Moderate pending reviews (4)");
  const counts = { ...ready.data.counts, pendingModeration: 0 };
  expect(moderationCommandLabel(label, { ...ready, data: setupStatus({ counts }) })).toBe(
    "Moderate pending reviews (0)",
  );
});

it("leaves moderation generic when the count is missing or no longer fresh", () => {
  const error = new Error("Unavailable");
  expect(moderationCommandLabel(label, { status: "loading" })).toBe(label);
  expect(moderationCommandLabel(label, { status: "error", error })).toBe(label);
  expect(moderationCommandLabel(label, { ...ready, refreshing: true })).toBe(label);
  expect(moderationCommandLabel(label, { ...ready, stale: true })).toBe(label);
  expect(moderationCommandLabel(label, { ...ready, refreshError: error })).toBe(label);
});
