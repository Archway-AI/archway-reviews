import { expect, it } from "vitest";
import { sampleInvitationEmail } from "../../src/service/sampling.ts";
import {
  FREE_PRODUCT_DISCLOSURE_TEXT,
  SAMPLING_DISCLOSURE_PRESETS,
} from "../../src/domain/sampling.ts";
it("separates the invitation from the disclosure and keeps only vetted wording", () => {
  const link = "https://example.com/sample";
  const { html, text } = sampleInvitationEmail(FREE_PRODUCT_DISCLOSURE_TEXT, link, "Main Street");
  const disclosure = "Received free product in exchange for an honest review";
  expect(html).toContain(`<p>${disclosure}</p>`);
  expect(text).toContain(disclosure);
  expect(html).toContain("welcome.</p><p><a href=");
  expect(text).toContain("Write your review\n" + link);
  const vetted = SAMPLING_DISCLOSURE_PRESETS.complimentary_sample;
  expect(sampleInvitationEmail(vetted, link, "").html).toContain(`<p>${vetted}</p>`);
  const prose = sampleInvitationEmail("Free sample from A & B for an honest review", link, "");
  expect(prose.html).not.toContain("Free sample from A &amp; B");
  expect(prose.html).toContain(`<p>${FREE_PRODUCT_DISCLOSURE_TEXT}</p>`);
  expect(sampleInvitationEmail("Free <sample>", link, "").html).toContain(
    FREE_PRODUCT_DISCLOSURE_TEXT,
  );
  expect(
    sampleInvitationEmail("Free sample. A 5 rating is required to keep it.", link, "").html,
  ).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
});
