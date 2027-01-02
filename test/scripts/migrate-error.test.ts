import { describe, expect, it } from "vitest";
import { describeMigrationError } from "../../scripts/migrate.ts";

describe("scripts/migrate.ts failure line", () => {
  const url = "postgres://owner:s3cret@db.internal:5432/reviews";

  it("prints the SQLSTATE and message without the connection string or credentials", () => {
    const error = Object.assign(
      new Error(`relation "review" already exists (via ${url}, postgresql://a:b@replica/x)`),
      { code: "42P07", detail: "Key (email)=(buyer@example.com) already exists." },
    );
    const line = describeMigrationError(error, url);
    expect(line).toBe(
      '42P07: relation "review" already exists (via [DATABASE_URL], postgresql://[redacted]@replica/x)',
    );
    expect(line).not.toContain("s3cret");
    expect(line).not.toContain("buyer@example.com");
  });

  it("keeps a Node network error code and message", () => {
    const error = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
    });
    expect(describeMigrationError(error, url)).toBe(
      "ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:5432",
    );
  });
});
