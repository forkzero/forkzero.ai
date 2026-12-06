import { describe, it, expect } from "vitest";
import {
  humansSql,
  probeIpsSql,
  installsSql,
  versionChecksSql,
  fetchRecentReleases,
  ciSql,
  summarizeInstalls,
  summarizeVersionChecks,
  formatUsage,
  plural,
} from "./usage.mjs";

const FILTER = `"date" = DATE '2026-11-21'`;
const RELEASE = Date.parse("2026-11-21T15:08:00Z");

// The SQL itself was checked against real logs; here we only check it is scoped to the report's day.
it("all queries use the report's date filter", () => {
  for (const sql of [humansSql(FILTER), probeIpsSql(FILTER), installsSql(FILTER, [RELEASE]), versionChecksSql(FILTER, null)]) {
    expect(sql).toContain(FILTER);
  }
});

it("likely humans excludes probe IPs", () => {
  expect(humansSql(FILTER)).toContain(`c_ip NOT IN (${probeIpsSql(FILTER)})`);
});

describe("ciSql", () => {
  it("matches the lattice-ci user agent and 30 min before to 2 h after each release", () => {
    const sql = ciSql([RELEASE]);
    expect(sql).toContain("cs_user_agent LIKE 'lattice-ci/%'");
    expect(sql).toContain(`BETWEEN ${RELEASE / 1000 - 1800} AND ${RELEASE / 1000 + 7200}`);
  });

  it("uses only the user agent when releases are unknown, and ignores non-numbers", () => {
    expect(ciSql(null)).toBe("(cs_user_agent LIKE 'lattice-ci/%')");
    expect(ciSql([NaN, "1; DROP TABLE x"])).toBe("(cs_user_agent LIKE 'lattice-ci/%')");
  });
});

describe("summarizeInstalls", () => {
  it("splits users by platform and counts CI separately", () => {
    const rows = [
      { ci: "false", uri: "/lattice/install.sh", n: "4" },
      { ci: "false", uri: "/lattice/install.ps1", n: "1" },
      { ci: "true", uri: "/lattice/install.sh", n: "6" },
      { ci: "true", uri: "/lattice/install.ps1", n: "3" },
    ];
    expect(summarizeInstalls(rows)).toEqual({ unix: 4, windows: 1, ci: 9 });
  });
});

describe("summarizeVersionChecks", () => {
  it("separates user checks and machines from CI", () => {
    const rows = [
      { ci: "true", checks: "9", machines: "9" },
      { ci: "false", checks: "12", machines: "5" },
    ];
    expect(summarizeVersionChecks(rows)).toEqual({ checks: 12, machines: 5, ci: 9 });
    expect(summarizeVersionChecks([])).toEqual({ checks: 0, machines: 0, ci: 0 });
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
  const noInstalls = { unix: 0, windows: 0, ci: 0 };
  const noChecks = { checks: 0, machines: 0, ci: 0 };

  it("prints zeros rather than omitting the lines", () => {
    expect(
      formatUsage({ humans: undefined, installs: noInstalls, versionChecks: noChecks, releasesKnown: true }),
    ).toEqual(["Likely humans: 0 visitors, 0 page views", "Lattice CLI: 0 installs | 0 version checks"]);
  });

  it("shows platforms, machines and CI", () => {
    expect(
      formatUsage({
        humans: { visitors: "7", page_views: "25" },
        installs: { unix: 2, windows: 1, ci: 3 },
        versionChecks: { checks: 12, machines: 9, ci: 9 },
        releasesKnown: true,
      }),
    ).toEqual([
      "Likely humans: 7 visitors, 25 page views",
      "Lattice CLI: 3 installs (2 macOS/Linux, 1 Windows), +3 from CI | 12 version checks from 9 machines, +9 from CI",
    ]);
  });

  it("says when release-time CI could not be separated", () => {
    const [, cli] = formatUsage({
      humans: {},
      installs: { unix: 1, windows: 0, ci: 0 },
      versionChecks: { checks: 1, machines: 1, ci: 0 },
      releasesKnown: false,
    });
    expect(cli).toBe(
      "Lattice CLI: 1 install (1 macOS/Linux, 0 Windows) | 1 version check from 1 machine (release-time CI not separated: GitHub API unavailable)",
    );
  });
});

it("plural", () => {
  expect([plural(0, "check"), plural(1, "check"), plural(2, "check")]).toEqual(["0 checks", "1 check", "2 checks"]);
});
