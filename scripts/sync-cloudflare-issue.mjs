import { readFileSync } from 'node:fs';

const start = '<!-- mieweb:cloudflare-contract:start -->';
const end = '<!-- mieweb:cloudflare-contract:end -->';
const title = 'Review upstream changes to the Cloudflare Workers contract';

function isTracker(item) {
  // A maintainer can seed the tracker before the first scheduled run. Its title can change.
  const trusted = item.user?.login === 'github-actions[bot]' ||
    ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(item.author_association);
  return !item.pull_request && trusted && (item.body?.includes(start) || item.body?.includes(end));
}

// Compare only the findings so updated versions and run links do not churn the issue.
// Without a delimiter, compare the entire report.
function findings(report) {
  const lines = report.replaceAll('\r\n', '\n').split('\n');
  return lines.slice(lines.indexOf('<!-- contract-diff -->') + 1).join('\n').trim();
}

export async function syncCloudflareIssue(markdown, env = process.env, request = fetch) {
  const report = markdown.trim().replaceAll('\r\n', '\n');
  const changes = findings(report);
  if (!changes) return 'No Cloudflare contract changes.';
  if (report.includes(start) || report.includes(end)) throw new Error('Unexpected issue marker in report');

  const { GH_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL = 'https://api.github.com' } = env;
  if (!GH_TOKEN || !GITHUB_REPOSITORY) throw new Error('GH_TOKEN and GITHUB_REPOSITORY are required');
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/issues`;

  async function api(method, suffix, data) {
    const response = await request(url + suffix, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${GH_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`GitHub issue ${method} failed (HTTP ${response.status})`);
    return response;
  }

  // Prefer an open tracker even if a newer closed one is on an earlier page.
  const section = [start, report, end].join('\n');
  let issue;
  for (let page = 1; ; page++) {
    const response = await api('GET', `?state=all&per_page=100&page=${page}`);
    const trackers = (await response.json()).filter(isTracker);
    const open = trackers.find((item) => item.state === 'open');
    if (open) {
      issue = open;
      break;
    }
    issue ??= trackers[0];
    if (!response.headers.get('link')?.includes('rel="next"')) break;
  }

  if (!issue) {
    const created = await api('POST', '', { title, body: section });
    return `Opened issue #${(await created.json()).number}.`;
  }
  const from = issue.body.indexOf(start);
  const to = issue.body.indexOf(end);
  if (from < 0 || to < from || from !== issue.body.lastIndexOf(start) || to !== issue.body.lastIndexOf(end)) {
    throw new Error(`Check the contract markers on issue #${issue.number} before updating`);
  }
  const current = issue.body.slice(from + start.length, to);
  if (findings(current) === changes) return `Issue #${issue.number} is unchanged.`;
  const body = issue.body.slice(0, from) + section + issue.body.slice(to + end.length);
  await api('PATCH', `/${issue.number}`, { body, ...(issue.state === 'closed' && { state: 'open' }) });
  return `Updated issue #${issue.number}.`;
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/sync-cloudflare-issue.mjs report.md');
  console.log(await syncCloudflareIssue(readFileSync(process.argv[2], 'utf8')));
}
