import { expect, it } from "vitest";
import { sampleInvitationEmail } from "../../src/service/sampling.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
it("separates the invitation from the disclosure and preserves merchant wording", () => {
  const link = "https://example.com/sample";
  const { html, text } = sampleInvitationEmail(FREE_PRODUCT_DISCLOSURE_TEXT, link, "Main Street");
  const disclosure = "Received free product in exchange for an honest review";
  expect(html).toContain(`<p>${disclosure}</p>`);
  expect(text).toContain(disclosure);
  expect(html).toContain("welcome.</p><p><a href=");
  expect(text).toContain("Write your review\n" + link);
  expect(sampleInvitationEmail("Free <sample>", link, "").html).toContain("Free &lt;sample&gt;");
});
