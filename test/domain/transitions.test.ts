// Done-when: "a transition not in a table is refused".
//
// The expected rows below are copied by hand from DESIGN-reviews.md §2.3 and §4.4. They are not
// imported from src, so this test checks the code against the spec, not against itself. Every
// (state, event, actor) combination is tried, and exactly the listed rows may be allowed.
import { describe, expect, it } from "vitest";
import { feedTransition } from "../../src/domain/feed.ts";
import { publicationTransition } from "../../src/domain/publication.ts";
import { requestTransition } from "../../src/domain/request.ts";
import { flagTransition, screeningTransition } from "../../src/domain/screening.ts";

const ACTORS = ["person", "agent", "rule", "import", "system", "reviewer"] as const;

describe("machine 1, publication (§2.3)", () => {
  const STATES = ["none", "received", "pending", "published", "rejected", "unpublished", "erased"];
  const EVENTS = [
    "submit",
    "finish_screening",
    "import_published",
    "publish",
    "reject",
    "unpublish",
    "revert",
    "submit_revision",
    "publish_revision",
    "reject_revision",
    "erase",
  ];
  const ROWS: Array<{ from: string[]; event: string; actors: string[]; to: string }> = [
    { from: ["none"], event: "submit", actors: ["reviewer", "import"], to: "received" },
    { from: ["received"], event: "finish_screening", actors: ["system"], to: "pending" },
    { from: ["received"], event: "import_published", actors: ["import"], to: "published" },
    { from: ["pending"], event: "publish", actors: ["person", "rule"], to: "published" },
    { from: ["pending"], event: "reject", actors: ["person"], to: "rejected" },
    { from: ["published"], event: "unpublish", actors: ["person"], to: "unpublished" },
    { from: ["rejected"], event: "revert", actors: ["person"], to: "pending" },
    { from: ["unpublished"], event: "revert", actors: ["person"], to: "published" },
    { from: ["published"], event: "submit_revision", actors: ["reviewer"], to: "published" },
    // Not in the spec's table: a second submit before the first publish (R3 done-when) needs it.
    { from: ["pending"], event: "submit_revision", actors: ["reviewer"], to: "pending" },
    { from: ["published"], event: "publish_revision", actors: ["person", "rule"], to: "published" },
    { from: ["published"], event: "reject_revision", actors: ["person"], to: "published" },
    {
      from: ["received", "pending", "published", "rejected", "unpublished"],
      event: "erase",
      actors: ["system"],
      to: "erased",
    },
  ];

  it("allows exactly the listed rows, and no other state, event and actor combination", () => {
    let allowed = 0;
    for (const from of STATES) {
      for (const event of EVENTS) {
        for (const actor of ACTORS) {
          const row = ROWS.find(
            (r) => r.from.includes(from) && r.event === event && r.actors.includes(actor),
          );
          const result = publicationTransition(from as never, event as never, actor);
          if (row) {
            allowed += 1;
            expect(result, `${from} --${event}--> by ${actor}`).toEqual({ ok: true, to: row.to });
          } else {
            expect(result.ok, `${from} --${event}--> by ${actor}`).toBe(false);
          }
        }
      }
    }
    expect(allowed).toBe(ROWS.reduce((n, r) => n + r.from.length * r.actors.length, 0));
  });

  it("says why a row is refused", () => {
    expect(publicationTransition("pending", "reject", "agent")).toEqual({
      ok: false,
      error: "actor_not_allowed",
    });
    expect(publicationTransition("rejected", "publish", "person")).toEqual({
      ok: false,
      error: "illegal_transition",
    });
  });

  it("lets a rule publish and nothing else, and never lets an agent decide", () => {
    for (const event of EVENTS.filter((e) => !["publish", "publish_revision"].includes(e))) {
      for (const from of STATES) {
        expect(publicationTransition(from as never, event as never, "rule").ok).toBe(false);
      }
    }
    for (const event of EVENTS) {
      for (const from of STATES) {
        expect(publicationTransition(from as never, event as never, "agent").ok).toBe(false);
      }
    }
  });

  it("treats erased as terminal", () => {
    for (const event of EVENTS) {
      for (const actor of ACTORS) {
        expect(publicationTransition("erased", event as never, actor).ok).toBe(false);
      }
    }
  });
});

describe("machine 2, screening (§2.3)", () => {
  const STATES = ["none", "not_run", "clean", "flagged", "not_applicable"];
  const EVENTS = ["create", "create_not_applicable", "finish_clean", "finish_flagged"];
  const ROWS = [
    { from: "none", event: "create", to: "not_run" },
    { from: "none", event: "create_not_applicable", to: "not_applicable" },
    { from: "not_run", event: "finish_clean", to: "clean" },
    { from: "not_run", event: "finish_flagged", to: "flagged" },
  ];

  it("allows exactly the listed rows", () => {
    for (const from of STATES) {
      for (const event of EVENTS) {
        const row = ROWS.find((r) => r.from === from && r.event === event);
        const result = screeningTransition(from as never, event as never);
        if (row) expect(result).toEqual({ ok: true, to: row.to });
        else expect(result.ok, `${from} --${event}-->`).toBe(false);
      }
    }
  });

  it("moves a flag from open to cleared or upheld, by a person only", () => {
    for (const actor of ACTORS) {
      for (const event of ["clear", "uphold"] as const) {
        const result = flagTransition("open", event, actor);
        if (actor === "person") {
          expect(result).toEqual({ ok: true, to: event === "clear" ? "cleared" : "upheld" });
        } else {
          expect(result.ok).toBe(false);
        }
      }
      for (const from of ["cleared", "upheld"] as const) {
        expect(flagTransition(from, "clear", actor).ok).toBe(false);
        expect(flagTransition(from, "uphold", actor).ok).toBe(false);
      }
    }
  });
});

describe("machine 3, feed inclusion (§2.3 and §8)", () => {
  const STATES = ["not_sent", "sent", "sent_as_spam", "withdrawn"];
  const EVENTS = ["enter_feed", "remove_as_spam", "remove_withdrawn", "erase", "republish"];
  const ROWS = [
    { from: "not_sent", event: "enter_feed", to: "sent" },
    { from: "sent", event: "remove_as_spam", to: "sent_as_spam" },
    { from: "sent", event: "remove_withdrawn", to: "withdrawn" },
    { from: "sent", event: "erase", to: "withdrawn" },
    { from: "sent_as_spam", event: "erase", to: "withdrawn" },
    { from: "withdrawn", event: "erase", to: "withdrawn" },
    { from: "sent_as_spam", event: "republish", to: "sent" },
    { from: "withdrawn", event: "republish", to: "sent" },
    // "A review rejected before it was ever sent stays not_sent."
    { from: "not_sent", event: "remove_as_spam", to: "not_sent" },
    { from: "not_sent", event: "remove_withdrawn", to: "not_sent" },
    { from: "not_sent", event: "erase", to: "not_sent" },
    { from: "not_sent", event: "republish", to: "not_sent" },
  ];

  it("allows exactly the listed rows", () => {
    for (const from of STATES) {
      for (const event of EVENTS) {
        const row = ROWS.find((r) => r.from === from && r.event === event);
        const result = feedTransition(from as never, event as never);
        if (row) expect(result, `${from} --${event}-->`).toEqual({ ok: true, to: row.to });
        else expect(result.ok, `${from} --${event}-->`).toBe(false);
      }
    }
  });
});

describe("machine 4, request (§4.4)", () => {
  const STATES = [
    "none",
    "waiting_for_trigger",
    "scheduled",
    "sent",
    "submitted",
    "bounced",
    "complained",
    "not_requested",
  ];
  const EVENTS = [
    "create_waiting",
    "create_reminder",
    "trigger_seen",
    "eligibility_failed",
    "sender_accepted",
    "sender_refused",
    "review_submitted",
    "hard_bounce",
    "complaint",
  ];
  const ROWS = [
    { from: ["none"], event: "create_waiting", to: "waiting_for_trigger" },
    { from: ["none"], event: "create_reminder", to: "scheduled" },
    { from: ["waiting_for_trigger"], event: "trigger_seen", to: "scheduled" },
    {
      from: ["waiting_for_trigger", "scheduled"],
      event: "eligibility_failed",
      to: "not_requested",
    },
    { from: ["scheduled"], event: "sender_accepted", to: "sent" },
    { from: ["scheduled"], event: "sender_refused", to: "not_requested" },
    { from: ["sent"], event: "review_submitted", to: "submitted" },
    { from: ["sent"], event: "hard_bounce", to: "bounced" },
    { from: ["sent"], event: "complaint", to: "complained" },
  ];

  it("allows exactly the listed rows", () => {
    for (const from of STATES) {
      for (const event of EVENTS) {
        const row = ROWS.find((r) => r.from.includes(from) && r.event === event);
        const result = requestTransition(from as never, event as never);
        if (row) expect(result, `${from} --${event}-->`).toEqual({ ok: true, to: row.to });
        else expect(result.ok, `${from} --${event}-->`).toBe(false);
      }
    }
  });
});
