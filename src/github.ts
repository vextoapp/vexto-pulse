// GitHub: the date of the last commit on a repo's default branch. Every app's repo is under vextoapp.
// The token (fine-grained, read-only) travels in a header, never in the URL.
import { getJson } from './http.ts';

export type CommitResult = { committed_at: number | null; error: string | null };

export function parseLastCommit(json: unknown): number | null {
  const date = (json as { commit?: { committer?: { date?: string } } }[])[0]?.commit?.committer?.date;
  return date ? Date.parse(date) : null;
}

// Never throws: a failure comes back as error, so one bad repo doesn't stop the others.
export async function fetchLastCommit(token: string, repo: string, get = getJson): Promise<CommitResult> {
  try {
    const json = await get(`https://api.github.com/repos/vextoapp/${encodeURIComponent(repo)}/commits?per_page=1`, {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2026-03-10',
    });
    return { committed_at: parseLastCommit(json), error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // GitHub answers an empty repository with 409: no commits yet, not a failure.
    return message.startsWith('HTTP 409') ? { committed_at: null, error: null } : { committed_at: null, error: message };
  }
}
