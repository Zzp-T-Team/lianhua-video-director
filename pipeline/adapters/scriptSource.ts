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
 * Deterministically estimate natural short-drama episode duration when explicit `00:00—01:29`
 * timestamps are absent, based on Chinese dialogue speaking rate (~3.8 chars/s) + action beats (~3.2s/beat),
 * snapped cleanly to the segmentDurationSec grid (default 8s).
 */
/**
 * Compute Speech-First minimum episode duration floor (snapped to segmentDurationSec grid)
 * so dialogue-heavy scripts never cram >24 spoken Chinese characters into a single 8s clip
 * or cut off lines mid-sentence (3.4 chars/sec dramatic cadence + 0.55s breath pause per line + 2.4s per standalone action beat).
 */
export const computeSpeechFirstDurationFloorSec = (rawText: string, segmentDurationSec = 8): number => {
  const grid = Math.max(4, segmentDurationSec);
  const clean = rawText
    .replace(/^#+\s*[^\n]+$/gm, '')
    .replace(/^\s*(?:出场人物|主要人物|登场人物|时间|地点|场景)[:：][^\n]+$/gm, '')
    .trim();
  if (!clean) return grid;

  const dialogueLines = [
    ...clean.matchAll(/(?:^|\n)\s*(?:\*\*[^*\n]{1,24}\*\*|[^\s:：△▲#*-]{1,10}(?:[（(][^)）\n]{1,16}[)）])?)\s*[:：]\s*([^\n]+)/gu),
  ];
  let speechSec = 0;
  for (const m of dialogueLines) {
    const spoken = m[1].replace(/[（(][^)）]*[)）]/gu, '').replace(/\s+/gu, '');
    if (!spoken) continue;
    speechSec += spoken.length / 3.4 + 0.55;
  }
  const actionBeats = [...clean.matchAll(/(?:^|\n)\s*[△▲][^\n]+/gu)].length;
  // ~40% of action beats co-occur with speech; standalone physical staging needs ~1.8s minimum
  const totalFloor = Math.ceil(speechSec + actionBeats * 1.8);
  return Math.max(grid, Math.ceil(totalFloor / grid) * grid);
};

export const estimateEpisodeDurationFromText = (rawText: string, segmentDurationSec = 8): number => {
  const grid = Math.max(4, segmentDurationSec);
  const clean = rawText
    .replace(/^#+\s*[^\n]+$/gm, '')
    .replace(/^\s*(?:出场人物|主要人物|登场人物|时间|地点|场景)[:：][^\n]+$/gm, '')
    .trim();
  if (!clean) return grid * 2;

  const dialogueMatches = [
    ...clean.matchAll(/(?:^|\n)\s*(?:\*\*[^*\n]{1,24}\*\*|[^\s:：△▲#*-]{1,10}(?:[（(][^)）\n]{1,16}[)）])?)\s*[:：]\s*([^\n]+)/gu),
  ];
  const dialogueChars = dialogueMatches.reduce(
    (sum, m) => sum + m[1].replace(/[（(][^)）]*[)）]/gu, '').replace(/\s+/gu, '').length,
    0,
  );
  const actionBeats = [...clean.matchAll(/(?:^|\n)\s*[△▲][^\n]+/gu)].length;

  let estimatedSec: number;
  if (dialogueChars > 0 || actionBeats > 0) {
    estimatedSec = Math.ceil(dialogueChars / 3.8 + actionBeats * 3.2);
  } else {
    const proseChars = clean.replace(/\s+/gu, '').length;
    estimatedSec = Math.ceil(proseChars / 26);
  }

  const snapped = Math.ceil(estimatedSec / grid) * grid;
  return Math.max(grid * 2, Math.min(320, snapped));
};

/**
 * Parse a screenwriter-workbench markdown artifact, multi-chapter novel/script text,
 * or single-episode plain text script into structured EpisodeScript items.
 */
export const parseScreenwriterMarkdown = (input: {
  bookId: string;
  bookTitle: string;
  artifactId?: string;
  markdown: string;
  episodes?: number[];
}): EpisodeScript[] => {
  const { bookId, bookTitle, artifactId, markdown, episodes } = input;
  const normalizedMd = markdown.replace(/\r\n/gu, '\n');

  const summaryMap = new Map<number, string>();
  const s2Match = /^##\s*二[^\n]*$/m.exec(normalizedMd);
  const s3Match = /^##\s*三[^\n]*$/m.exec(normalizedMd);
  if (s2Match) {
    const s2End = s3Match ? s3Match.index : normalizedMd.length;
    const s2Text = normalizedMd.slice(s2Match.index, s2End);
    const s2Matches = [...s2Text.matchAll(/^#{1,4}\s*(第\s*(\d+)\s*[集章回幕][^\n]*)$/gm)];
    for (let i = 0; i < s2Matches.length; i++) {
      const epNum = Number(s2Matches[i][2]);
      const start = s2Matches[i].index ?? 0;
      const end = i + 1 < s2Matches.length ? (s2Matches[i + 1].index ?? s2Text.length) : s2Text.length;
      summaryMap.set(epNum, s2Text.slice(start, end).trim());
    }
  }

  const scriptBody = s3Match ? normalizedMd.slice(s3Match.index) : normalizedMd;
  const headingRe = /^(?:#{1,4}\s*)?(?:(第\s*(\d+)\s*[集章回幕][^\n]*)|(?:Episode|EP)\s*0*(\d+)\b([^\n]*))$/gim;
  const epMatches = [...scriptBody.matchAll(headingRe)];
  const parsed: EpisodeScript[] = [];

  if (epMatches.length === 0 && scriptBody.trim().length > 0) {
    const epNum = episodes && episodes.length > 0 ? episodes[0] : 1;
    const rawText = scriptBody.trim();
    const timeMatches = [...rawText.matchAll(/[—-]\s*(\d{1,2}:\d{2})/gu)];
    const stampedSec = timeMatches.reduce((max, tm) => Math.max(max, parseMmSsToSec(tm[1])), 0);
    return [
      {
        bookId,
        bookTitle,
        artifactId,
        episodeNumber: epNum,
        episodeTitle: `第${epNum}集 ${bookTitle}`,
        rawText,
        annotatedDurationSec: stampedSec > 0 ? stampedSec : estimateEpisodeDurationFromText(rawText),
      },
    ];
  }

  for (let i = 0; i < epMatches.length; i++) {
    const m = epMatches[i];
    const epNum = Number(m[2] || m[3]);
    if (episodes && episodes.length > 0 && !episodes.includes(epNum)) continue;
    const epTitle = (m[1] || `第${epNum}集 ${(m[4] || '').replace(/^[:：\-—\s]+/u, '').trim()}`).trim();
    const start = m.index ?? 0;
    const end = i + 1 < epMatches.length ? (epMatches[i + 1].index ?? scriptBody.length) : scriptBody.length;
    const rawText = scriptBody.slice(start, end).trim();

    const timeMatches = [...rawText.matchAll(/[—-]\s*(\d{1,2}:\d{2})/gu)];
    const stampedSec = timeMatches.reduce((max, tm) => Math.max(max, parseMmSsToSec(tm[1])), 0);
    const annotatedDurationSec = stampedSec > 0 ? stampedSec : estimateEpisodeDurationFromText(rawText);

    parsed.push({
      bookId,
      bookTitle,
      artifactId,
      episodeNumber: epNum,
      episodeTitle: epTitle,
      rawText,
      summaryText: summaryMap.get(epNum),
      annotatedDurationSec,
    });
  }

  parsed.sort((a, b) => a.episodeNumber - b.episodeNumber);
  return parsed;
};

export const fetchEpisodesFromSource = async (config: ScriptSourceConfig): Promise<EpisodeScript[]> => {
  if (config.mode === 'inline_text') {
    const raw = (config.inlineText || '').trim();
    if (!raw) throw new Error('scriptSource.inlineText is required in inline_text mode');
    const title = config.bookTitle || config.bookId || '短剧剧本';
    const parsed = parseScreenwriterMarkdown({
      bookId: config.bookId || 'inline_script',
      bookTitle: title,
      artifactId: config.artifactId,
      markdown: raw,
      episodes: config.episodes,
    });
    if (!parsed.length) throw new Error('No matching episodes parsed from inlineText');
    return parsed;
  }

  if (config.mode === 'local_file') {
    if (!config.localPath) throw new Error('scriptSource.localPath is required in local_file mode');
    const resolved = path.resolve(config.localPath);
    const raw = fs.readFileSync(resolved, 'utf8');
    if (resolved.toLowerCase().endsWith('.json')) {
      const json = JSON.parse(raw) as {
        bookId?: string;
        bookTitle?: string;
        artifactId?: string;
        markdown?: string;
        rawText?: string;
        episodes?: EpisodeScript[];
      };
      if (Array.isArray(json.episodes) && json.episodes.length > 0) {
        const items = json.episodes
          .filter((ep) => !config.episodes.length || config.episodes.includes(ep.episodeNumber))
          .map((ep) => ({
            ...ep,
            annotatedDurationSec:
              ep.annotatedDurationSec && ep.annotatedDurationSec > 0
                ? ep.annotatedDurationSec
                : estimateEpisodeDurationFromText(ep.rawText || ''),
          }));
        if (!items.length) throw new Error(`No matching episodes found in ${resolved}`);
        return items.sort((a, b) => a.episodeNumber - b.episodeNumber);
      }
      const textBody = json.markdown || json.rawText || '';
      if (textBody.trim()) {
        const stem = path.basename(resolved, path.extname(resolved));
        return parseScreenwriterMarkdown({
          bookId: json.bookId || config.bookId || stem,
          bookTitle: json.bookTitle || config.bookTitle || config.bookId || stem,
          artifactId: json.artifactId || config.artifactId,
          markdown: textBody,
          episodes: config.episodes,
        });
      }
      throw new Error(`No matching episodes found in ${resolved}`);
    }
    const baseStem = path.basename(resolved, path.extname(resolved));
    const parsed = parseScreenwriterMarkdown({
      bookId: config.bookId || baseStem,
      bookTitle: config.bookTitle || (config.bookId && config.bookId !== 'short_drama_project' ? config.bookId : baseStem),
      artifactId: config.artifactId,
      markdown: raw,
      episodes: config.episodes,
    });
    if (!parsed.length) throw new Error(`No matching episodes parsed from ${resolved}`);
    return parsed;
  }

  if (config.mode === 'sqlite_ssh') {
    const sshHost = config.sshHost || 'apiproxynew';
    const sqlitePath = config.sqlitePath || '/var/lib/screenwriter-workbench/app.db';
    const queryLines = [
      'import json, sqlite3, sys',
      'db_path, book_id, artifact_id = sys.argv[1], sys.argv[2], sys.argv[3]',
      'conn = sqlite3.connect(db_path)',
      'if artifact_id:',
      '    row = conn.execute("SELECT p.id, p.name, a.id, v.content FROM artifacts a JOIN projects p ON p.id = a.project_id JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.current_version WHERE a.id = ? LIMIT 1", (artifact_id,)).fetchone()',
      'else:',
      '    row = conn.execute("SELECT p.id, p.name, a.id, v.content FROM artifacts a JOIN projects p ON p.id = a.project_id JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.current_version WHERE p.id = ? AND a.type = \'script\' ORDER BY a.updated_at DESC LIMIT 1", (book_id,)).fetchone()',
      'if not row:',
      '    raise SystemExit(f"No script artifact found for book={book_id} artifact={artifact_id}")',
      'print(json.dumps({"bookId": row[0], "bookTitle": row[1], "artifactId": row[2], "markdown": row[3]}, ensure_ascii=False))',
    ].join('\n');

    const encoded = Buffer.from(queryLines, 'utf8').toString('base64');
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
      bookTitle: config.bookTitle || config.bookId,
      artifactId: config.artifactId,
      markdown,
      episodes: config.episodes,
    });
  }

  throw new Error(`Unsupported scriptSource.mode: ${String((config as { mode: unknown }).mode)}`);
};
