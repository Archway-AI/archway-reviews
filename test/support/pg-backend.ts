import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";

// The isolated server is local to this test. Sample only its one query process.
// macOS ps reports cumulative CPU to hundredths of a second and RSS in KiB.
export function backend(pid: number) {
  assert(Number.isSafeInteger(pid) && pid > 1);
  const output = execFileSync("/bin/ps", ["-p", String(pid), "-o", "time=", "-o", "rss="], {
    encoding: "utf8",
  }).trim();
  const match = /^(\d+):(\d+\.\d+)\s+(\d+)$/.exec(output);
  assert(match);
  return {
    cpuMs: Math.round((Number(match[1]) * 60 + Number(match[2])) * 1000),
    rssKiB: Number(match[3]),
  };
}
