// Done-when: "the decision API type has no rating field". Checked by the compiler (vitest
// typecheck mode and `pnpm typecheck`). The runtime half, that a pending review's view carries no
// rating key, is in test/service/blind-views.test.ts, because a type check cannot see a
// `select *` cast to a narrower type.
import { expectTypeOf, test } from "vitest";
import type { DecisionCommand, DecisionRecord } from "../../src/domain/decision.ts";
import type { ScreeningInput } from "../../src/domain/screening.ts";
import type {
  BlindReviewView,
  BlindRevisionView,
  MediaModerationCommand,
  ModerationItem,
  ModerationMediaView,
  PublishedContextView,
} from "../../src/domain/views.ts";

type AllKeys<T> = T extends unknown ? keyof T : never;
type Forbidden = "rating" | "stars" | "sentiment" | "score";

test("the decision command has no rating or sentiment field, in any variant", () => {
  expectTypeOf<Extract<AllKeys<DecisionCommand>, Forbidden>>().toEqualTypeOf<never>();
  expectTypeOf<DecisionCommand>().not.toHaveProperty("rating");
  expectTypeOf<DecisionCommand>().not.toHaveProperty("sentiment");
});

test("the screening input has no rating or sentiment field", () => {
  expectTypeOf<Extract<AllKeys<ScreeningInput>, Forbidden>>().toEqualTypeOf<never>();
});

test("the views of an undecided review have no rating field", () => {
  expectTypeOf<Extract<AllKeys<BlindReviewView>, Forbidden>>().toEqualTypeOf<never>();
  expectTypeOf<Extract<AllKeys<BlindRevisionView>, Forbidden>>().toEqualTypeOf<never>();
  expectTypeOf<Extract<AllKeys<ModerationMediaView>, Forbidden>>().toEqualTypeOf<never>();
  expectTypeOf<Extract<AllKeys<MediaModerationCommand>, Forbidden>>().toEqualTypeOf<never>();
});

test("the decision record the log stores has no rating or sentiment field", () => {
  expectTypeOf<Extract<AllKeys<DecisionRecord>, Forbidden>>().toEqualTypeOf<never>();
});

test("the moderation item has no rating field, including the published context beside an edit", () => {
  expectTypeOf<Extract<AllKeys<ModerationItem>, Forbidden>>().toEqualTypeOf<never>();
  expectTypeOf<
    Extract<AllKeys<NonNullable<ModerationItem["published"]>>, Forbidden>
  >().toEqualTypeOf<never>();
  expectTypeOf<Extract<AllKeys<PublishedContextView>, Forbidden>>().toEqualTypeOf<never>();
});

test("the decision command names the revision it covers, and a revert names its decision", () => {
  expectTypeOf<
    Extract<DecisionCommand, { action: "publish" }>["revision"]
  >().toEqualTypeOf<number>();
  expectTypeOf<
    Extract<DecisionCommand, { action: "reject" }>["revision"]
  >().toEqualTypeOf<number>();
});
