/**
 * Usage lines for the daily report: likely humans on the site, Lattice CLI
 * installs and version checks. Always printed, even when the counts are zero.
 *
 * SQL builders take the report's date filter; the classification and
 * formatting are pure so they can be tested without Athena.
 */

const LATTICE_REPO = "forkzero/lattice";

/** Athena returns strings, and an empty result gives undefined. */
const num = (v) => Number(v || 0);

/** Requests within this window around a release are the release workflow's E2E tests. */
const RELEASE_TEST_BEFORE_MS = 30 * 60 * 1000;
const RELEASE_TEST_AFTER_MS = 2 * 60 * 60 * 1000;

/** Crawlers and automated browsers; the report's bot sections use this too. Match against lower(cs_user_agent). */
export const BOT_UA = "bot|crawl|spider|slurp|preview|headless|lighthouse|externalagent";
/** Non-browser tools, also excluded from likely humans. */
const TOOL_UA = "scan|python|curl|wget|go-http|java|monitor|powershell";

/** Paths no visitor asks for on this site (no PHP, no WordPress); matched against lower(cs_uri_stem). */
const PROBE_PATHS = "\\.php|/wp-|/\\.env|/\\.git|xmlrpc";

/**
 * IPs that are probing rather than browsing: most of their responses that day
 * were 3xx or 4xx (scanners walking /.env, /admin, /.well-known/ get 404s and
 * directory redirects; a browser mostly gets 200 or 304), or they asked for a
 * probe path. A subquery, for `c_ip IN (...)` / `c_ip NOT IN (...)`.
 */
export function probeIpsSql(dateFilter) {
  return `
    SELECT c_ip FROM cloudfront_logs WHERE ${dateFilter} GROUP BY c_ip
    HAVING avg(if(sc_status BETWEEN 300 AND 499 AND sc_status <> 304, 1.0, 0.0)) > 0.5
        OR max(if(regexp_like(lower(cs_uri_stem), '${PROBE_PATHS}'), 1, 0)) = 1
  `;
}

/**
 * Likely humans: browser user agents (not bots or tools), not probe IPs (more
 * than half of the IP's requests that day were 4xx), and the IP loaded the
 * site's JavaScript. Scanners that fake a browser user agent fetch HTML only.
 * Returning visitors whose browser cached the JS can be missed.
 */
export function humansSql(dateFilter) {
  return `
    WITH browsers AS (
      SELECT * FROM cloudfront_logs
      WHERE ${dateFilter}
        AND cs_user_agent LIKE 'Mozilla/%'
        AND NOT regexp_like(lower(cs_user_agent), '${BOT_UA}|${TOOL_UA}')
        AND c_ip NOT IN (${probeIpsSql(dateFilter)})
    ),
    js_ips AS (SELECT DISTINCT c_ip FROM browsers WHERE cs_uri_stem LIKE '/assets/%.js'),
    views AS (
      SELECT c_ip FROM browsers
      WHERE cs_method = 'GET' AND sc_status IN (200, 304)
        AND regexp_like(cs_uri_stem, '(^|/)[^./]*$|\\.html$')
        AND cs_uri_stem NOT LIKE '/lattice/install%'
        AND c_ip IN (SELECT c_ip FROM js_ips)
    )
    SELECT COUNT(DISTINCT c_ip) AS visitors, COUNT(*) AS page_views FROM views
  `;
}

/** A request's time in epoch seconds (the log's date and time are UTC). */
const REQUEST_EPOCH = `to_unixtime(from_iso8601_timestamp(concat(CAST("date" AS varchar), 'T', "time", 'Z')))`;

/**
 * SQL boolean: the request came from Lattice CI. Lattice workflows identify
 * themselves with a `lattice-ci/` user agent; until they all do, requests from
 * 30 minutes before to 2 hours after a release count as the release's E2E tests.
 * releases: epoch ms from fetchRecentReleases, or null when unknown.
 */
export function ciSql(releases) {
  const windows = (releases ?? [])
    .filter(Number.isFinite)
    .map((p) => `${REQUEST_EPOCH} BETWEEN ${(p - RELEASE_TEST_BEFORE_MS) / 1000} AND ${(p + RELEASE_TEST_AFTER_MS) / 1000}`);
  return `(${["cs_user_agent LIKE 'lattice-ci/%'", ...windows].join(" OR ")})`;
}

/** Installer downloads by an installing client (curl, wget, PowerShell) or Lattice CI. */
export function installsSql(dateFilter, releases) {
  return `
    SELECT ${ciSql(releases)} AS ci, cs_uri_stem AS uri, COUNT(*) AS n
    FROM cloudfront_logs
    WHERE ${dateFilter}
      AND cs_uri_stem IN ('/lattice/install.sh', '/lattice/install.ps1')
      AND cs_method = 'GET' AND sc_status = 200
      AND (cs_user_agent LIKE 'curl/%' OR cs_user_agent LIKE 'Wget/%' OR cs_user_agent LIKE '%PowerShell%'
           OR cs_user_agent LIKE 'lattice-ci/%')
    GROUP BY 1, 2
  `;
}

/** Version checks: the CLI (`lattice/<version>`) fetching latest.json, split into users and CI. */
export function versionChecksSql(dateFilter, releases) {
  return `
    SELECT ${ciSql(releases)} AS ci, COUNT(*) AS checks, COUNT(DISTINCT c_ip) AS machines
    FROM cloudfront_logs
    WHERE ${dateFilter}
      AND cs_uri_stem = '/lattice/latest.json'
      AND (cs_user_agent LIKE 'lattice/%' OR cs_user_agent LIKE 'lattice-ci/%')
    GROUP BY 1
  `;
}

/**
 * Publish times (epoch ms) of recent Lattice releases, or null if GitHub
 * can't be reached. Never throws.
 */
export async function fetchRecentReleases(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${LATTICE_REPO}/releases?per_page=20`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "forkzero-daily-report" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const releases = await res.json();
    return releases.filter((r) => r.published_at).map((r) => Date.parse(r.published_at));
  } catch {
    return null;
  }
}

/** Athena returns booleans as the strings "true" / "false". */
const isCi = (row) => row.ci === "true";

/** Sums installsSql rows into { unix, windows, ci }. */
export function summarizeInstalls(rows) {
  const result = { unix: 0, windows: 0, ci: 0 };
  for (const row of rows) {
    const key = isCi(row) ? "ci" : row.uri.endsWith(".ps1") ? "windows" : "unix";
    result[key] += num(row.n);
  }
  return result;
}

/** Splits versionChecksSql rows into { checks, machines, ci }. */
export function summarizeVersionChecks(rows) {
  const users = rows.find((r) => !isCi(r));
  const ci = rows.find(isCi);
  return { checks: num(users?.checks), machines: num(users?.machines), ci: num(ci?.checks) };
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * humans: { visitors, page_views }; installs: summarizeInstalls result;
 * versionChecks: summarizeVersionChecks result; releasesKnown: false when the
 * GitHub API was unavailable, so release-time CI could not be separated.
 */
export function formatUsage({ humans, installs, versionChecks, releasesKnown }) {
  const humansLine = `Likely humans: ${plural(num(humans?.visitors), "visitor")}, ${plural(num(humans?.page_views), "page view")}`;
  const fromCi = (n) => (n ? `, +${n} from CI` : "");

  const total = installs.unix + installs.windows;
  let installPart = plural(total, "install");
  if (total) installPart += ` (${installs.unix} macOS/Linux, ${installs.windows} Windows)`;
  installPart += fromCi(installs.ci);

  let checkPart = plural(versionChecks.checks, "version check");
  if (versionChecks.checks) checkPart += ` from ${plural(versionChecks.machines, "machine")}`;
  checkPart += fromCi(versionChecks.ci);

  const note = releasesKnown ? "" : " (release-time CI not separated: GitHub API unavailable)";
  return [humansLine, `Lattice CLI: ${installPart} | ${checkPart}${note}`];
}
