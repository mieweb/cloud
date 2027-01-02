import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const bot = 'github-actions[bot]';
const watches = {
  contract: {
    title: 'Review upstream changes to the Cloudflare Workers contract',
    subject: 'the Cloudflare Workers contract',
    // Scope manually created trackers to their repository, including when running the CLI directly.
    configuredIssues: new Map([['mieweb/cloud', 40]]),
  },
  runtime: {
    title: 'Review Cloudflare Workers runtime compatibility changes',
    subject: 'Cloudflare Workers runtime compatibility',
  },
};

// Compare only the findings so updated versions and run links do not churn the issue.
// Legacy contract reports without a delimiter compare the entire report.
function findings(report, kind) {
  const lines = report.replaceAll('\r\n', '\n').split('\n');
  const delimiter = `<!-- ${kind}-diff -->`;
  const index = lines.indexOf(delimiter);
  if (kind === 'runtime' && report.trim() && (index < 0 || index !== lines.lastIndexOf(delimiter))) {
    throw new Error('Expected a single runtime diff delimiter');
  }
  return lines.slice(index + 1).join('\n').trim();
}

function readReport(text, number, { start, end, kind }, standalone = false) {
  const body = text?.trim() ?? '';
  const from = body.indexOf(start);
  const to = body.indexOf(end);
  if (from < 0 && to < 0) return;
  if (from < 0 || to < from || from !== body.lastIndexOf(start) || to !== body.lastIndexOf(end) ||
      (standalone && (from !== 0 || to + end.length !== body.length))) {
    throw new Error(`Check the ${kind} markers on issue #${number} before updating`);
  }
  return body.slice(from + start.length, to);
}

export async function syncCloudflareIssue(markdown, env = process.env, request = fetch, kind = 'contract') {
  if (!Object.hasOwn(watches, kind)) throw new Error('Unknown Cloudflare watch');
  const { title, subject, configuredIssues } = watches[kind];
  const markers = {
    start: `<!-- mieweb:cloudflare-${kind}:start -->`,
    end: `<!-- mieweb:cloudflare-${kind}:end -->`,
    kind,
  };
  const report = markdown.trim().replaceAll('\r\n', '\n');
  const changes = findings(report, kind);
  if (!changes) return `No Cloudflare ${kind} changes.`;
  if (report.includes(markers.start) || report.includes(markers.end)) throw new Error('Unexpected issue marker in report');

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

  async function findTracker() {
    // A copied report (even from a maintainer) must never redirect a write.
    const number = configuredIssues?.get(GITHUB_REPOSITORY.toLowerCase());
    if (number) {
      const response = await api('GET', `/${number}`);
      const issue = await response.json();
      if (issue.pull_request || issue.number !== number) {
        throw new Error(`Expected tracking issue #${number}`);
      }
      return issue;
    }

    // Repositories without a configured tracker can adopt only one created by this bot.
    let closed;
    for (let page = 1; ; page++) {
      const response = await api('GET', `?state=all&per_page=100&page=${page}`);
      for (const item of await response.json()) {
        if (item.pull_request || item.user?.login !== bot || item.title !== title) continue;
        if (item.state === 'open') return item;
        closed ??= item;
      }
      if (!response.headers.get('link')?.includes('rel="next"')) return closed;
    }
  }

  async function findReport(number) {
    let found;
    for (let page = 1; ; page++) {
      const response = await api('GET', `/${number}/comments?per_page=100&page=${page}`);
      for (const comment of await response.json()) {
        if (comment.user?.login !== bot) continue;
        const report = readReport(comment.body, number, markers, true);
        if (report === undefined) continue;
        if (found) throw new Error(`Multiple ${kind} reports on issue #${number}`);
        found = { id: comment.id, report };
      }
      if (!response.headers.get('link')?.includes('rel="next"')) return found;
    }
  }

  // Never write the body of an existing issue. The checklist and notes may have
  // changed since the GET. Only the dedicated Actions comment belongs to this job.
  const body = [markers.start, report, markers.end].join('\n');
  const issue = await findTracker();
  if (!issue) {
    const created = await api('POST', '', {
      title,
      body: `Track changes to ${subject} here. GitHub Actions maintains the latest comparison in a comment below.`,
    });
    const { number } = await created.json();
    await api('POST', `/${number}/comments`, { body });
    return `Opened issue #${number}.`;
  }

  const { number } = issue;
  const comment = await findReport(number);
  // Existing trackers may have a baseline report in their original description.
  const current = comment?.report ?? readReport(issue.body, number, markers);
  if (current !== undefined && findings(current, kind) === changes) return `Issue #${number} is unchanged.`;

  // Reopen first so a failed comment write is retried on the next run.
  if (issue.state === 'closed') await api('PATCH', `/${number}`, { state: 'open' });
  if (comment) await api('PATCH', `/comments/${comment.id}`, { body });
  else await api('POST', `/${number}/comments`, { body });
  return `Updated issue #${number}.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const kind = args[0] === '--runtime' ? 'runtime' : 'contract';
  if (kind === 'runtime') args.shift();
  if (args.length !== 1 || args[0].startsWith('--')) {
    throw new Error('Usage: node scripts/sync-cloudflare-issue.mjs [--runtime] report.md');
  }
  console.log(await syncCloudflareIssue(readFileSync(args[0], 'utf8'), process.env, fetch, kind));
}
