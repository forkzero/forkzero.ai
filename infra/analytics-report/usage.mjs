/**
 * Usage lines for the daily report: likely humans on the site, Lattice CLI
 * installs and version checks. Always printed, even when the counts are zero.
 *
 * SQL builders take the report's date filter; the classification and
 * formatting are pure so they can be tested without Athena.
 */

export const LATTICE_REPO = "forkzero/lattice";

/**
 * False while the CLI still checks api.github.com for new versions, so
 * forkzero.ai never sees those checks. Flip to true once a CLI release checks
 * a forkzero.ai URL (with its `lattice/<version>` user agent).
 */
export const VERSION_CHECKS_LIVE = false;

/** Install requests within this window around a release are the release workflow's E2E tests. */
const RELEASE_TEST_BEFORE_MS = 30 * 60 * 1000;
const RELEASE_TEST_AFTER_MS = 2 * 60 * 60 * 1000;

const NON_HUMAN_UA =
  "bot|crawl|spider|slurp|preview|headless|lighthouse|externalagent|scan|python|curl|wget|go-http|java|monitor|powershell";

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
        AND NOT regexp_like(lower(url_decode(cs_user_agent)), '${NON_HUMAN_UA}')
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

/** Installer downloads by an installing client (curl, wget, PowerShell), one row per request. */
export function installsSql(dateFilter) {
  return `
    SELECT "date" AS day, "time" AS time, cs_uri_stem AS uri
    FROM cloudfront_logs
    WHERE ${dateFilter}
      AND cs_uri_stem IN ('/lattice/install.sh', '/lattice/install.ps1')
      AND sc_status = 200
      AND (cs_user_agent LIKE 'curl/%' OR cs_user_agent LIKE 'Wget/%'
        OR url_decode(cs_user_agent) LIKE '%PowerShell%')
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
 * Recent Lattice releases ([{ tag, publishedAt: Date }]), or null if GitHub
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
    return releases
      .filter((r) => r.published_at)
      .map((r) => ({ tag: r.tag_name, publishedAt: new Date(r.published_at) }));
  } catch {
    return null;
  }
}

/**
 * Splits install requests into real installs and release E2E tests.
 * rows: [{ day: 'YYYY-MM-DD', time: 'HH:MM:SS', uri }] (UTC, from CloudFront).
 * releases: from fetchRecentReleases, or null when unknown (nothing is excluded).
 */
export function classifyInstalls(rows, releases) {
  const result = { unix: 0, windows: 0, releaseTests: 0 };
  for (const row of rows) {
    const at = new Date(`${row.day}T${row.time}Z`).getTime();
    const duringRelease = (releases || []).some((r) => {
      const published = r.publishedAt.getTime();
      return at >= published - RELEASE_TEST_BEFORE_MS && at <= published + RELEASE_TEST_AFTER_MS;
    });
    if (duringRelease) result.releaseTests++;
    else if (row.uri.endsWith(".ps1")) result.windows++;
    else result.unix++;
  }
  return result;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * humans: { visitors, page_views }; installs: classifyInstalls result;
 * versionChecks: { checks, machines }; releasesKnown: false if GitHub was unreachable.
 */
export function formatUsage({ humans, installs, versionChecks, releasesKnown = true, versionChecksLive = VERSION_CHECKS_LIVE }) {
  const visitors = Number(humans?.visitors || 0);
  const views = Number(humans?.page_views || 0);
  const humansLine = `Likely humans: ${plural(visitors, "visitor")}, ${plural(views, "page view")}`;

  const total = installs.unix + installs.windows;
  let installPart = plural(total, "install");
  if (total) installPart += ` (${installs.unix} macOS/Linux, ${installs.windows} Windows)`;
  if (installs.releaseTests) installPart += `, +${plural(installs.releaseTests, "release test")}`;
  if (!releasesKnown) installPart += " (release tests not filtered: GitHub unreachable)";

  const checks = Number(versionChecks?.checks || 0);
  const machines = Number(versionChecks?.machines || 0);
  let checkPart = plural(checks, "version check");
  if (checks) checkPart += ` from ${plural(machines, "machine")}`;
  if (!versionChecksLive) checkPart += " (CLI still checks GitHub directly)";

  return [humansLine, `Lattice CLI: ${installPart} | ${checkPart}`];
}
