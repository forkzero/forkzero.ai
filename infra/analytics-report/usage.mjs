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

/** Install requests within this window around a release are the release workflow's E2E tests. */
const RELEASE_TEST_BEFORE_MS = 30 * 60 * 1000;
const RELEASE_TEST_AFTER_MS = 2 * 60 * 60 * 1000;

/** Crawlers and automated browsers; the report's bot sections use this too. Match against lower(cs_user_agent). */
export const BOT_UA = "bot|crawl|spider|slurp|preview|headless|lighthouse|externalagent";
/** Non-browser tools, also excluded from likely humans. */
const TOOL_UA = "scan|python|curl|wget|go-http|java|monitor|powershell";

/**
 * Likely humans: browser user agents (not bots or tools), not probe IPs (more
 * than half of the IP's requests that day were 4xx), and the IP loaded the
 * site's JavaScript. Scanners that fake a browser user agent fetch HTML only.
 * Returning visitors whose browser cached the JS can be missed.
 */
export function humansSql(dateFilter) {
  return `
    WITH day AS (SELECT * FROM cloudfront_logs WHERE ${dateFilter}),
    probes AS (
      SELECT c_ip FROM day GROUP BY c_ip
      HAVING avg(if(sc_status BETWEEN 400 AND 499, 1.0, 0.0)) > 0.5
    ),
    browsers AS (
      SELECT * FROM day
      WHERE cs_user_agent LIKE 'Mozilla/%'
        AND NOT regexp_like(lower(cs_user_agent), '${BOT_UA}|${TOOL_UA}')
        AND c_ip NOT IN (SELECT c_ip FROM probes)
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

/**
 * Installer downloads by an installing client (curl, wget, PowerShell),
 * counted per minute and script so the result stays small (Athena returns at
 * most 1000 rows per page).
 */
export function installsSql(dateFilter) {
  return `
    SELECT CAST("date" AS varchar) AS day, substr("time", 1, 5) AS minute, cs_uri_stem AS uri, COUNT(*) AS n
    FROM cloudfront_logs
    WHERE ${dateFilter}
      AND cs_uri_stem IN ('/lattice/install.sh', '/lattice/install.ps1')
      AND cs_method = 'GET' AND sc_status = 200
      AND (cs_user_agent LIKE 'curl/%' OR cs_user_agent LIKE 'Wget/%' OR cs_user_agent LIKE '%PowerShell%')
    GROUP BY 1, 2, 3
  `;
}

/** Version checks are requests with the CLI's own user agent (`lattice/<version>`). */
export function versionChecksSql(dateFilter) {
  return `
    SELECT COUNT(*) AS checks, COUNT(DISTINCT c_ip) AS machines
    FROM cloudfront_logs
    WHERE ${dateFilter} AND cs_user_agent LIKE 'lattice/%'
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

/**
 * Splits install requests into real installs and release E2E tests.
 * rows: [{ day: 'YYYY-MM-DD', minute: 'HH:MM', uri, n }] (UTC, from installsSql).
 * releases: from fetchRecentReleases, or null when unknown (nothing is
 * excluded, and `filtered` is false).
 */
export function classifyInstalls(rows, releases) {
  const result = { unix: 0, windows: 0, releaseTests: 0, filtered: releases !== null };
  const published = releases ?? [];
  for (const row of rows) {
    const at = Date.parse(`${row.day}T${row.minute}Z`);
    const n = num(row.n);
    const duringRelease = published.some(
      (p) => at >= p - RELEASE_TEST_BEFORE_MS && at <= p + RELEASE_TEST_AFTER_MS,
    );
    if (duringRelease) result.releaseTests += n;
    else if (row.uri.endsWith(".ps1")) result.windows += n;
    else result.unix += n;
  }
  return result;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;


/**
 * humans: { visitors, page_views }; installs: classifyInstalls result;
 * versionChecks: { checks, machines }.
 */
export function formatUsage({ humans, installs, versionChecks }) {
  const humansLine = `Likely humans: ${plural(num(humans?.visitors), "visitor")}, ${plural(num(humans?.page_views), "page view")}`;

  const total = installs.unix + installs.windows;
  let installPart = plural(total, "install");
  if (total) installPart += ` (${installs.unix} macOS/Linux, ${installs.windows} Windows)`;
  if (installs.releaseTests) installPart += `, +${plural(installs.releaseTests, "release test")}`;
  if (!installs.filtered) installPart += " (release tests not filtered: GitHub API unavailable)";

  const checks = num(versionChecks?.checks);
  let checkPart = plural(checks, "version check");
  // Until forkzero/lattice#69 ships, the CLI checks GitHub, so zero is expected
  if (checks) checkPart += ` from ${plural(num(versionChecks?.machines), "machine")}`;
  else checkPart += " (CLI still checks GitHub, lattice#69)";

  return [humansLine, `Lattice CLI: ${installPart} | ${checkPart}`];
}
