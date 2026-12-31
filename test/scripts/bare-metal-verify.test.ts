import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADMIN_CLIENT_INDEX_FILE,
  ADMIN_CLIENT_MANIFEST_REL,
  ADMIN_CLIENT_OUT_DIR,
  ADMIN_CLIENT_REPO_DIR,
  ADMIN_CLIENT_REPO_INDEX,
  ADMIN_CLIENT_WRONG_INDEX,
  ADMIN_DEFAULT_PORT,
  ADMIN_READY_PATH,
} from "../../apps/admin/src/studio/build-contract.ts";
import {
  auditDeployFiles,
  buildSystemdRunArgs,
  validateAdminBuildManifest,
  validateSystemdRunText,
  validateSystemdRunTokens,
} from "../../scripts/bare-metal-verify-lib.ts";

const SCRIPT_PATH = resolve(import.meta.dirname, "../../scripts/bare-metal-verify.ts");

function makeTempTree(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "bare-metal-verify-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  return root;
}

describe("bare-metal deploy & Studio build contract", () => {
  it("overrides EnvironmentFile variables via /usr/bin/env after -- in buildSystemdRunArgs", () => {
    const built = buildSystemdRunArgs({
      service: "studio",
      unit: "reviews-studio-smoke",
      envFiles: ["/etc/archway/reviews-studio.env"],
      port: 4499,
      workingDirectory: "/opt/archway-reviews",
      user: "archway",
      extraEnv: { NODE_ENV: "production" },
    });

    const envFileIdx = built.argv.indexOf("EnvironmentFile=/etc/archway/reviews-studio.env");
    const sepIdx = built.argv.indexOf("--");
    const envBinIdx = built.argv.indexOf("/usr/bin/env");
    const portIdx = built.argv.indexOf("PORT=4499");
    const nodeEnvIdx = built.argv.indexOf("NODE_ENV=production");
    expect(envFileIdx).toBeGreaterThan(-1);
    expect(built.argv.some((arg) => arg.startsWith("Environment="))).toBe(false);
    expect(sepIdx).toBeGreaterThan(envFileIdx);
    expect(envBinIdx).toBe(sepIdx + 1);
    expect(portIdx).toBeGreaterThan(envBinIdx);
    expect(nodeEnvIdx).toBeGreaterThan(envBinIdx);
    expect(built.readyUrl).toBe(`http://127.0.0.1:4499${ADMIN_READY_PATH}`);
    expect(validateSystemdRunTokens(["systemd-run", ...built.argv])).toEqual([]);
  });

  it("rejects systemd-run combining Environment= with EnvironmentFile= in either flag order", () => {
    const beforeFile = [
      "systemd-run",
      "--unit=reviews-studio-smoke",
      "-p",
      "Environment=PORT=4499",
      "-p",
      "EnvironmentFile=/etc/archway/reviews-studio.env",
      "--",
      "node",
      "apps/admin/src/studio/server.ts",
    ];
    const violationsBefore = validateSystemdRunTokens(beforeFile, "scripts/deploy.sh");
    expect(violationsBefore).toHaveLength(1);
    expect(violationsBefore[0]?.detail).toContain("Environment=PORT=4499");
    expect(violationsBefore[0]?.detail).toContain(
      "EnvironmentFile=/etc/archway/reviews-studio.env",
    );
    expect(violationsBefore[0]?.rule).toContain("/usr/bin/env");

    // systemd.exec(5) always loads EnvironmentFile= after Environment=, even when EnvironmentFile=
    // is passed first on the command line (proved live on Ubuntu 24.04 systemd).
    const afterFile = [
      "systemd-run",
      "--unit=reviews-studio-smoke",
      "-p",
      "EnvironmentFile=/etc/archway/reviews-studio.env",
      "-p",
      "Environment=PORT=4499",
      "--",
      "node",
      "apps/admin/src/studio/server.ts",
    ];
    const violationsAfter = validateSystemdRunTokens(afterFile, "scripts/deploy.sh");
    expect(violationsAfter).toHaveLength(1);
    expect(violationsAfter[0]?.detail).toContain("Environment=PORT=4499");
    expect(violationsAfter[0]?.detail).toContain("EnvironmentFile=/etc/archway/reviews-studio.env");

    const scriptViolations = validateSystemdRunText(
      "systemd-run -E PORT=4499 \\\n  --property=EnvironmentFile=/etc/archway/reviews.env -- node apps/admin/src/studio/server.ts\n",
      "docs/rollout.md",
    );
    expect(scriptViolations).toHaveLength(1);
    expect(scriptViolations[0]?.file).toBe("docs/rollout.md");
  });

  it("rejects invalid ports, relative env files, and duplicate PORT overrides", () => {
    expect(() =>
      buildSystemdRunArgs({
        service: "studio",
        unit: "reviews-smoke",
        envFiles: ["relative.env"],
        port: 4499,
      }),
    ).toThrow(/EnvironmentFile/);
    expect(() =>
      buildSystemdRunArgs({
        service: "studio",
        unit: "reviews-smoke",
        envFiles: ["/etc/reviews.env"],
        port: 70000,
      }),
    ).toThrow(/Port/);
    expect(() =>
      buildSystemdRunArgs({
        service: "studio",
        unit: "reviews-smoke",
        envFiles: ["/etc/reviews.env"],
        port: 4499,
        extraEnv: { PORT: "4420" },
      }),
    ).toThrow(/Duplicate environment override PORT/);
  });

  it("catches missing dist/client/index.html (including wrong dist/index.html drift) and missing chunks", () => {
    expect(ADMIN_CLIENT_OUT_DIR).toBe("dist/client");
    expect(ADMIN_CLIENT_REPO_DIR).toBe("apps/admin/dist/client");
    expect(ADMIN_CLIENT_REPO_INDEX).toBe("apps/admin/dist/client/index.html");

    const wrongPathViolations = validateAdminBuildManifest(null, new Set(), {
      hasWrongLegacyIndex: true,
    });
    expect(wrongPathViolations.map((v) => v.file)).toEqual([
      ADMIN_CLIENT_REPO_INDEX,
      "apps/admin/dist/client/.vite/manifest.json",
    ]);
    expect(wrongPathViolations[0]?.detail).toContain(ADMIN_CLIENT_WRONG_INDEX);

    const validManifest = JSON.stringify({
      "index.html": {
        file: "assets/main-abc.js",
        css: ["assets/main-def.css"],
        imports: ["_vendor.js"],
        isEntry: true,
      },
      "_vendor.js": {
        file: "assets/vendor-123.js",
      },
    });
    const missingChunk = validateAdminBuildManifest(
      validManifest,
      new Set([
        ADMIN_CLIENT_INDEX_FILE,
        ADMIN_CLIENT_MANIFEST_REL,
        "assets/main-abc.js",
        "assets/main-def.css",
      ]),
    );
    expect(missingChunk).toHaveLength(1);
    expect(missingChunk[0]?.detail).toContain("assets/vendor-123.js");

    const valid = validateAdminBuildManifest(
      validManifest,
      new Set([
        ADMIN_CLIENT_INDEX_FILE,
        ADMIN_CLIENT_MANIFEST_REL,
        "assets/main-abc.js",
        "assets/main-def.css",
        "assets/vendor-123.js",
      ]),
    );
    expect(valid).toEqual([]);
  });

  it("flags wrong dist/index.html paths, misordered systemd-run, and unwired build-contract consumers", () => {
    const violations = auditDeployFiles(
      new Map([
        ["apps/admin/vite.config.ts", 'outDir: "dist/client"'],
        ["apps/admin/src/studio/server.ts", 'import "./build-contract.ts";'],
        ["scripts/studio-size.ts", 'import "../apps/admin/src/studio/build-contract.ts";'],
        [
          "apps/admin/Dockerfile",
          `ENV PORT=${ADMIN_DEFAULT_PORT}\nHEALTHCHECK CMD ${ADMIN_READY_PATH}`,
        ],
        [
          "scripts/adhoc-deploy.sh",
          `test -f ${ADMIN_CLIENT_WRONG_INDEX}\nsystemd-run -p Environment=PORT=4499 -p EnvironmentFile=/etc/reviews.env -- node apps/admin/src/studio/server.ts\n`,
        ],
      ]),
    );
    expect(violations).toEqual([
      expect.objectContaining({
        file: "scripts/adhoc-deploy.sh",
        detail: expect.stringContaining(ADMIN_CLIENT_WRONG_INDEX),
      }),
      expect.objectContaining({
        file: "scripts/adhoc-deploy.sh",
        detail: expect.stringContaining("Environment=PORT=4499"),
      }),
      expect.objectContaining({
        file: "apps/admin/vite.config.ts",
        detail: expect.stringContaining("build-contract.ts"),
      }),
    ]);
  });

  it("verifies CLI --check-build on a built temp directory and fails on wrong dist/index.html", () => {
    const badRoot = makeTempTree({
      "apps/admin/dist/index.html": "<html></html>",
    });
    const goodRoot = makeTempTree({
      "apps/admin/dist/client/index.html": "<html></html>",
      "apps/admin/dist/client/.vite/manifest.json": JSON.stringify({
        "index.html": { file: "assets/app.js", css: ["assets/app.css"], isEntry: true },
      }),
      "apps/admin/dist/client/assets/app.js": "console.log(1);",
      "apps/admin/dist/client/assets/app.css": "body{}",
    });
    try {
      expect(() =>
        execFileSync(process.execPath, [SCRIPT_PATH, "--check-build", "--root", badRoot], {
          encoding: "utf8",
          stdio: "pipe",
        }),
      ).toThrow();

      const out = execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--check-build", "--root", goodRoot],
        { encoding: "utf8" },
      );
      expect(out.trim()).toBe("admin build artifacts ok");
    } finally {
      rmSync(badRoot, { recursive: true, force: true });
      rmSync(goodRoot, { recursive: true, force: true });
    }
  });
});
