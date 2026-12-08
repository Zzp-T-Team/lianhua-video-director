import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { EpisodeScript, ScriptSourceConfig } from '../types';

const parseMmSsToSec = (mmss: string): number => {
  const parts = mmss.trim().split(':').map((n) => Number(n));
  if (parts.length === 2 && parts.every((n) => Number.isFinite(n))) {
    return parts[0] * 60 + parts[1];
  }
  return 0;
};

/**
 * Parse a screenwriter-workbench markdown artifact into structured EpisodeScript items.
 * Handles sections `## 二 逐集概述` and `## 三 逐集正式剧本`.
 */
export const parseScreenwriterMarkdown = (input: {
  bookId: string;
  bookTitle: string;
  artifactId?: string;
  markdown: string;
  episodes?: number[];
}): EpisodeScript[] => {
  const { bookId, bookTitle, artifactId, markdown, episodes } = input;

  // Parse summaries from section 2 if present
  const summaryMap = new Map<number, string>();
  const s2Match = /^## 二[^\n]*$/m.exec(markdown);
  const s3Match = /^## 三[^\n]*$/m.exec(markdown);
  if (s2Match) {
    const s2End = s3Match ? s3Match.index : markdown.length;
    const s2Text = markdown.slice(s2Match.index, s2End);
    const s2Matches = [...s2Text.matchAll(/^### (第\s*(\d+)\s*集[^\n]*)$/gm)];
    for (let i = 0; i < s2Matches.length; i++) {
      const epNum = Number(s2Matches[i][2]);
      const start = s2Matches[i].index ?? 0;
      const end = i + 1 < s2Matches.length ? (s2Matches[i + 1].index ?? s2Text.length) : s2Text.length;
      summaryMap.set(epNum, s2Text.slice(start, end).trim());
    }
  }

  // Parse full episode scripts from section 3 (or whole markdown fallback)
  const scriptBody = s3Match ? markdown.slice(s3Match.index) : markdown;
  const epMatches = [...scriptBody.matchAll(/^### (第\s*(\d+)\s*集[^\n]*)$/gm)];
  const parsed: EpisodeScript[] = [];

  for (let i = 0; i < epMatches.length; i++) {
    const m = epMatches[i];
    const epNum = Number(m[2]);
    if (episodes && episodes.length > 0 && !episodes.includes(epNum)) continue;
    const epTitle = m[1].trim();
    const start = m.index ?? 0;
    const end = i + 1 < epMatches.length ? (epMatches[i + 1].index ?? scriptBody.length) : scriptBody.length;
    const rawText = scriptBody.slice(start, end).trim();

    // Compute annotated end timestamp from scene headers like `**第2场｜00:02—01:29**`
    const timeMatches = [...rawText.matchAll(/[—-]\s*(\d{1,2}:\d{2})/gu)];
    const annotatedDurationSec = timeMatches.reduce((max, tm) => Math.max(max, parseMmSsToSec(tm[1])), 0);

    parsed.push({
      bookId,
      bookTitle,
      artifactId,
      episodeNumber: epNum,
      episodeTitle: epTitle,
      rawText,
      summaryText: summaryMap.get(epNum),
      annotatedDurationSec: annotatedDurationSec > 0 ? annotatedDurationSec : undefined,
    });
  }

  parsed.sort((a, b) => a.episodeNumber - b.episodeNumber);
  return parsed;
};

export const fetchEpisodesFromSource = async (config: ScriptSourceConfig): Promise<EpisodeScript[]> => {
  if (config.mode === 'local_file') {
    if (!config.localPath) throw new Error('scriptSource.localPath is required in local_file mode');
    const resolved = path.resolve(config.localPath);
    const raw = fs.readFileSync(resolved, 'utf8');
    if (resolved.toLowerCase().endsWith('.json')) {
      const json = JSON.parse(raw) as {
        bookId?: string;
        bookTitle?: string;
        artifactId?: string;
        episodes?: EpisodeScript[];
      };
      const items = (json.episodes || []).filter(
        (ep) => !config.episodes.length || config.episodes.includes(ep.episodeNumber),
      );
      if (!items.length) throw new Error(`No matching episodes found in ${resolved}`);
      return items.sort((a, b) => a.episodeNumber - b.episodeNumber);
    }
    const parsed = parseScreenwriterMarkdown({
      bookId: config.bookId || path.basename(resolved, path.extname(resolved)),
      bookTitle: config.bookId || path.basename(resolved, path.extname(resolved)),
      artifactId: config.artifactId,
      markdown: raw,
      episodes: config.episodes,
    });
    if (!parsed.length) throw new Error(`No matching episodes parsed from markdown ${resolved}`);
    return parsed;
  }

  if (config.mode === 'sqlite_ssh') {
    const sshHost = config.sshHost || 'apiproxynew';
    const sqlitePath = config.sqlitePath || '/var/lib/screenwriter-workbench/app.db';
    const queryScript = `
import json, sqlite3, sys
db_path = sys.argv[1]
book_id = sys.argv[2]
artifact_id = sys.argv[3]
conn = sqlite3.connect(db_path)
if artifact_id:
    row = conn.execute("""
        SELECT p.id, p.name, a.id, v.content
        FROM artifacts a
        JOIN projects p ON p.id = a.project_id
        JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.current_version
        WHERE a.id = ?
        LIMIT 1
    """, (artifact_id,)).fetchone()
else:
    row = conn.execute("""
        SELECT p.id, p.name, a.id, v.content
        FROM artifacts a
        JOIN projects p ON p.id = a.project_id
        JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.current_version
        WHERE p.id = ? AND a.type = 'script'
        ORDER BY a.updated_at DESC
        LIMIT 1
    """, (book_id,)).fetchone()
if not row:
    raise SystemExit(f"No script artifact found for book={book_id} artifact={artifact_id}")
print(json.dumps({"bookId": row[0], "bookTitle": row[1], "artifactId": row[2], "markdown": row[3]}, ensure_ascii=False))
`.trim();

    const encoded = Buffer.from(queryScript, 'utf8').toString('base64');
    const remoteCmd = `python3 -c "import base64,sys; exec(base64.b64decode('${encoded}').decode('utf-8'))" "${sqlitePath}" "${config.bookId}" "${config.artifactId || ''}"`;
    const res = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', sshHost, remoteCmd], {
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
      windowsHide: true,
    });
    if (res.status !== 0) {
      throw new Error(`SSH script fetch failed (exit ${res.status}): ${res.stderr || res.stdout}`);
    }
    const payload = JSON.parse(res.stdout.trim()) as {
      bookId: string;
      bookTitle: string;
      artifactId: string;
      markdown: string;
    };
    const parsed = parseScreenwriterMarkdown({
      bookId: payload.bookId,
      bookTitle: payload.bookTitle,
      artifactId: payload.artifactId,
      markdown: payload.markdown,
      episodes: config.episodes,
    });
    if (!parsed.length) {
      throw new Error(`Fetched ${payload.bookTitle} (${payload.artifactId}) but found none of episodes [${config.episodes.join(',')}]`);
    }
    return parsed;
  }

  if (config.mode === 'http') {
    if (!config.baseUrl) throw new Error('scriptSource.baseUrl is required in http mode');
    const url = `${config.baseUrl.replace(/\/+$/u, '')}/api/projects/${encodeURIComponent(config.bookId)}/script`;
    const headers: Record<string, string> = {};
    if (config.authToken) headers.Authorization = `Bearer ${config.authToken}`;
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`HTTP script fetch failed (${response.status}) from ${url}`);
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = (await response.json()) as {
        bookId?: string;
        bookTitle?: string;
        artifactId?: string;
        markdown?: string;
        episodes?: EpisodeScript[];
      };
      if (json.episodes?.length) {
        return json.episodes
          .filter((ep) => !config.episodes.length || config.episodes.includes(ep.episodeNumber))
          .sort((a, b) => a.episodeNumber - b.episodeNumber);
      }
      if (json.markdown) {
        return parseScreenwriterMarkdown({
          bookId: json.bookId || config.bookId,
          bookTitle: json.bookTitle || config.bookId,
          artifactId: json.artifactId || config.artifactId,
          markdown: json.markdown,
          episodes: config.episodes,
        });
      }
      throw new Error(`Unexpected JSON script response from ${url}`);
    }
    const markdown = await response.text();
    return parseScreenwriterMarkdown({
      bookId: config.bookId,
      bookTitle: config.bookId,
      artifactId: config.artifactId,
      markdown,
      episodes: config.episodes,
    });
  }

  throw new Error(`Unsupported scriptSource.mode: ${String((config as { mode: unknown }).mode)}`);
};
