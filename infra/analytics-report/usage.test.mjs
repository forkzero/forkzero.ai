import { describe, it, expect } from "vitest";
import {
  humansSql,
  installsSql,
  versionChecksSql,
  fetchRecentReleases,
  classifyInstalls,
  formatUsage,
} from "./usage.mjs";

const FILTER = `"date" = DATE '2026-11-21'`;
const RELEASES = [{ tag: "v0.2.13", publishedAt: new Date("2026-11-21T15:08:00Z") }];

describe("SQL", () => {
  it("all queries use the report's date filter", () => {
    for (const sql of [humansSql(FILTER), installsSql(FILTER), versionChecksSql(FILTER)]) {
      expect(sql).toContain(FILTER);
    }
  });

  it("humans require a browser that loaded the JS and exclude probe IPs", () => {
    const sql = humansSql(FILTER);
    expect(sql).toContain("cs_user_agent LIKE 'Mozilla/%'");
    expect(sql).toContain("/assets/%.js");
    expect(sql).toMatch(/HAVING avg\(if\(sc_status BETWEEN 400 AND 499/);
    expect(sql).toContain("NOT LIKE '/lattice/install%'");
  });

  it("installs count only installer scripts fetched by installing clients", () => {
    const sql = installsSql(FILTER);
    expect(sql).toContain("'/lattice/install.sh', '/lattice/install.ps1'");
    expect(sql).toContain("sc_status = 200");
    expect(sql).toContain("PowerShell");
  });

  it("version checks are the CLI's user agent", () => {
    expect(versionChecksSql(FILTER)).toContain("cs_user_agent LIKE 'lattice/%'");
  });
});

describe("classifyInstalls", () => {
  it("splits by platform", () => {
    const rows = [
      { day: "2026-11-21", time: "08:00:00", uri: "/lattice/install.sh" },
      { day: "2026-11-21", time: "09:00:00", uri: "/lattice/install.ps1" },
      { day: "2026-11-21", time: "10:00:00", uri: "/lattice/install.sh" },
    ];
    expect(classifyInstalls(rows, [])).toEqual({ unix: 2, windows: 1, releaseTests: 0 });
  });

  it("counts installs from 30 minutes before to 2 hours after a release as release tests", () => {
    const rows = [
      { day: "2026-11-21", time: "14:37:00", uri: "/lattice/install.sh" }, // 31 min before
      { day: "2026-11-21", time: "14:40:00", uri: "/lattice/install.sh" }, // 28 min before
      { day: "2026-11-21", time: "15:16:00", uri: "/lattice/install.ps1" },
      { day: "2026-11-21", time: "17:08:00", uri: "/lattice/install.sh" }, // exactly 2h after
      { day: "2026-11-21", time: "17:09:00", uri: "/lattice/install.ps1" }, // just past
    ];
    expect(classifyInstalls(rows, RELEASES)).toEqual({ unix: 1, windows: 1, releaseTests: 3 });
  });

  it("excludes nothing when releases are unknown", () => {
    const rows = [{ day: "2026-11-21", time: "15:16:00", uri: "/lattice/install.sh" }];
    expect(classifyInstalls(rows, null)).toEqual({ unix: 1, windows: 0, releaseTests: 0 });
  });
});

describe("fetchRecentReleases", () => {
  it("parses published releases and skips drafts", async () => {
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
    expect(await fetchRecentReleases(fetchImpl)).toEqual(RELEASES);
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
  const none = { unix: 0, windows: 0, releaseTests: 0 };

  it("prints zeros rather than omitting the lines", () => {
    expect(
      formatUsage({ humans: undefined, installs: none, versionChecks: undefined, versionChecksLive: true }),
    ).toEqual(["Likely humans: 0 visitors, 0 page views", "Lattice CLI: 0 installs | 0 version checks"]);
  });

  it("notes that version checks are not measurable yet", () => {
    const [, cli] = formatUsage({
      humans: { visitors: "1", page_views: "1" },
      installs: none,
      versionChecks: { checks: "0", machines: "0" },
      versionChecksLive: false,
    });
    expect(cli).toBe("Lattice CLI: 0 installs | 0 version checks (CLI still checks GitHub directly)");
  });

  it("shows platforms, release tests and machines", () => {
    expect(
      formatUsage({
        humans: { visitors: "7", page_views: "25" },
        installs: { unix: 2, windows: 1, releaseTests: 3 },
        versionChecks: { checks: "12", machines: "9" },
        versionChecksLive: true,
      }),
    ).toEqual([
      "Likely humans: 7 visitors, 25 page views",
      "Lattice CLI: 3 installs (2 macOS/Linux, 1 Windows), +3 release tests | 12 version checks from 9 machines",
    ]);
  });

  it("says when release tests could not be filtered", () => {
    const [, cli] = formatUsage({
      humans: {},
      installs: { unix: 1, windows: 0, releaseTests: 0 },
      versionChecks: {},
      releasesKnown: false,
      versionChecksLive: true,
    });
    expect(cli).toBe(
      "Lattice CLI: 1 install (1 macOS/Linux, 0 Windows) (release tests not filtered: GitHub unreachable) | 0 version checks",
    );
  });
});
