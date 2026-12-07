import { type Row, transition, type TransitionResult } from "./machine.ts";

/** Machine 3 (§2.3, §8): what Google has received, apart from what the storefront shows. */
export const FEED_STATES = ["not_sent", "sent", "sent_as_spam", "withdrawn"] as const;
export type FeedState = (typeof FEED_STATES)[number];

export const FEED_EVENTS = [
  "enter_feed",
  "remove_as_spam",
  "remove_withdrawn",
  "erase",
  "republish",
] as const;
export type FeedEvent = (typeof FEED_EVENTS)[number];

const FEED_ROWS: readonly Row<FeedState, FeedEvent, never>[] = [
  { from: ["not_sent"], event: "enter_feed", to: "sent" },
  { from: ["sent"], event: "remove_as_spam", to: "sent_as_spam" },
  { from: ["sent"], event: "remove_withdrawn", to: "withdrawn" },
  // Erasure always leaves the review out of the feed.
  { from: ["sent", "sent_as_spam", "withdrawn"], event: "erase", to: "withdrawn" },
  { from: ["sent_as_spam", "withdrawn"], event: "republish", to: "sent" },
  // A review that never reached a feed stays not_sent whatever happens to it.
  {
    from: ["not_sent"],
    event: "remove_as_spam",
    to: "not_sent",
  },
  { from: ["not_sent"], event: "remove_withdrawn", to: "not_sent" },
  { from: ["not_sent"], event: "erase", to: "not_sent" },
  { from: ["not_sent"], event: "republish", to: "not_sent" },
];

export function feedTransition(from: FeedState, event: FeedEvent): TransitionResult<FeedState> {
  return transition(FEED_ROWS, from, event);
}
