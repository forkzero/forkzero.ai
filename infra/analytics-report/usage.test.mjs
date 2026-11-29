import { describe, it, expect } from "vitest";
import {
  humansSql,
  installsSql,
  versionChecksSql,
  fetchRecentReleases,
  classifyInstalls,
  formatUsage,
  plural,
} from "./usage.mjs";

const FILTER = `"date" = DATE '2026-11-21'`;
const RELEASE = Date.parse("2026-11-21T15:08:00Z");

// The SQL itself was checked against real logs; here we only check it is scoped to the report's day.
it("all queries use the report's date filter", () => {
  for (const sql of [humansSql(FILTER), installsSql(FILTER), versionChecksSql(FILTER)]) {
    expect(sql).toContain(FILTER);
  }
});

describe("classifyInstalls", () => {
  it("splits by platform and adds up per-minute counts", () => {
    const rows = [
      { day: "2026-11-21", minute: "08:00", uri: "/lattice/install.sh", n: "1" },
      { day: "2026-11-21", minute: "09:00", uri: "/lattice/install.ps1", n: "1" },
      { day: "2026-11-21", minute: "10:00", uri: "/lattice/install.sh", n: "3" },
    ];
    expect(classifyInstalls(rows, [])).toEqual({ unix: 4, windows: 1, releaseTests: 0, filtered: true });
  });

  it("counts installs from 30 minutes before to 2 hours after a release as release tests", () => {
    const rows = [
      { day: "2026-11-21", minute: "14:37", uri: "/lattice/install.sh", n: "1" }, // 31 min before
      { day: "2026-11-21", minute: "14:40", uri: "/lattice/install.sh", n: "1" }, // 28 min before
      { day: "2026-11-21", minute: "15:16", uri: "/lattice/install.ps1", n: "1" },
      { day: "2026-11-21", minute: "17:08", uri: "/lattice/install.sh", n: "1" }, // exactly 2h after
      { day: "2026-11-21", minute: "17:09", uri: "/lattice/install.ps1", n: "1" }, // just past
    ];
    expect(classifyInstalls(rows, [RELEASE])).toEqual({ unix: 1, windows: 1, releaseTests: 3, filtered: true });
  });

  it("excludes nothing when releases are unknown", () => {
    const rows = [{ day: "2026-11-21", minute: "15:16", uri: "/lattice/install.sh", n: "1" }];
    expect(classifyInstalls(rows, null)).toEqual({ unix: 1, windows: 0, releaseTests: 0, filtered: false });
  });
});

describe("fetchRecentReleases", () => {
  it("returns publish times and skips drafts", async () => {
    const fetchImpl = async (url) => {
      expect(url).toBe("https://api.github.com/repos/forkzero/lattice/releases?per_page=20");
      return {
        ok: true,
        json: async () => [
          { tag_name: "v0.2.13", published_at: "2026-11-21T15:08:00Z" },
          { tag_name: "v0.3.0", published_at: null },
        ],
      };
    };
    expect(await fetchRecentReleases(fetchImpl)).toEqual([RELEASE]);
  });

  it("returns null on HTTP errors and network failures", async () => {
    expect(await fetchRecentReleases(async () => ({ ok: false }))).toBeNull();
    expect(
      await fetchRecentReleases(async () => {
        throw new Error("offline");
      }),
    ).toBeNull();
  });
});

describe("formatUsage", () => {
  const none = { unix: 0, windows: 0, releaseTests: 0, filtered: true };

  it("prints zeros rather than omitting the lines, noting why version checks are zero", () => {
    expect(formatUsage({ humans: undefined, installs: none, versionChecks: undefined })).toEqual([
      "Likely humans: 0 visitors, 0 page views",
      "Lattice CLI: 0 installs | 0 version checks (CLI still checks GitHub, lattice#69)",
    ]);
  });

  it("shows platforms, release tests and machines", () => {
    expect(
      formatUsage({
        humans: { visitors: "7", page_views: "25" },
        installs: { unix: 2, windows: 1, releaseTests: 3, filtered: true },
        versionChecks: { checks: "12", machines: "9" },
      }),
    ).toEqual([
      "Likely humans: 7 visitors, 25 page views",
      "Lattice CLI: 3 installs (2 macOS/Linux, 1 Windows), +3 release tests | 12 version checks from 9 machines",
    ]);
  });

  it("says when release tests could not be filtered", () => {
    const [, cli] = formatUsage({
      humans: {},
      installs: { unix: 1, windows: 0, releaseTests: 0, filtered: false },
      versionChecks: { checks: "1", machines: "1" },
    });
    expect(cli).toBe(
      "Lattice CLI: 1 install (1 macOS/Linux, 0 Windows) (release tests not filtered: GitHub API unavailable) | 1 version check from 1 machine",
    );
  });
});

it("plural", () => {
  expect([plural(0, "check"), plural(1, "check"), plural(2, "check")]).toEqual(["0 checks", "1 check", "2 checks"]);
});
