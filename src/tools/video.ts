/**
 * Looking at a video clip (a screen recording, a gameplay capture, an animated GIF): frames spread over it, laid out
 * as one numbered grid, so the model sees what happens over time at about the cost of one screenshot. Uses ffmpeg,
 * run directly (no shell), on a file the sandbox lets it read.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { gridFor } from '../browser/visual.js';
import { defineTool } from './types.js';

const SHEET_WIDTH = 1280;

const INSTALL =
  'ffmpeg is not installed, and it is needed to look at video. Ask the user to install it (Linux: ' +
  '`sudo apt install ffmpeg`; macOS: `brew install ffmpeg`; Windows: `winget install Gyan.FFmpeg`).';

function run(cmd: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: 60_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}) },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error(INSTALL));
        reject(new Error(`${cmd} failed: ${(stderr || err.message).trim().split('\n').slice(-2).join(' ')}`));
      },
    );
  });
}

interface Probe {
  duration?: number;
  width?: number;
  height?: number;
}

async function probe(path: string, signal?: AbortSignal): Promise<Probe> {
  const out = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,width,height,duration',
      '-of',
      'json',
      path,
    ],
    signal,
  );
  const j = JSON.parse(out) as {
    format?: { duration?: string };
    streams?: { codec_type?: string; width?: number; height?: number; duration?: string }[];
  };
  const v = j.streams?.find((s) => s.codec_type === 'video');
  if (!v) throw new Error('This file has no video in it.');
  const d = Number(j.format?.duration ?? v.duration);
  return {
    ...(Number.isFinite(d) && d > 0 ? { duration: d } : {}),
    ...(v.width ? { width: v.width } : {}),
    ...(v.height ? { height: v.height } : {}),
  };
}

/** Times (seconds) of `n` frames spread from `from` to `to`, both ends included. */
export function frameTimes(n: number, from: number, to: number): number[] {
  if (n <= 1 || to <= from) return [from];
  return Array.from({ length: n }, (_, k) => from + ((to - from) * k) / (n - 1));
}

export const videoFramesTool = defineTool({
  name: 'video_frames',
  description:
    'Look at a video file (mp4, webm, mov, mkv, gif…): frames spread evenly over it (or over from–to), returned ' +
    "as ONE image, a grid read left to right, top to bottom, with each frame's time listed. Use it to check a " +
    'recording of a game or app, or what an animation does. Needs ffmpeg.',
  risk: 'read',
  parallel: true,
  schema: z.object({
    path: z.string().describe('The video file, absolute or relative to the working directory'),
    frames: z.number().int().min(1).max(16).optional().describe('How many frames (default 9)'),
    from: z.number().min(0).optional().describe('Start, in seconds'),
    to: z.number().min(0).optional().describe('End, in seconds'),
  }),
  primaryArg: (i) => i.path,
  describe: (i) =>
    `${i.path}${i.from !== undefined || i.to !== undefined ? ` ${i.from ?? 0}–${i.to ?? 'end'}s` : ''}`,
  async execute(input, ctx) {
    const path = ctx.sandbox.checkPath(input.path, 'read');
    const dir = mkdtempSync(join(tmpdir(), 'nexus-frames-'));
    try {
      const info = await probe(path, ctx.signal);
      const n = input.frames ?? 9;
      const end = info.duration !== undefined ? Math.max(0, info.duration - 0.05) : 0;
      const from = Math.min(input.from ?? 0, end);
      const to = Math.max(from, Math.min(input.to ?? end, end));
      const times = info.duration === undefined ? [0] : frameTimes(n, from, to);
      const { cols } = gridFor(times.length);
      const tileW = Math.floor((SHEET_WIDTH - 4 * (cols + 1)) / cols);
      // One frame at each time; seeking before the input is fast and exact enough for a look. Past the last
      // frame (the very end of a clip) ffmpeg writes nothing and still succeeds: then try half a second earlier.
      const got: number[] = [];
      const grab = async (t: number, out: string) => {
        await run(
          'ffmpeg',
          [
            '-v',
            'error',
            '-y',
            '-ss',
            t.toFixed(3),
            '-i',
            path,
            '-frames:v',
            '1',
            '-vf',
            `scale=${tileW}:-2`,
            '-q:v',
            '4',
            out,
          ],
          ctx.signal,
        );
        return existsSync(out);
      };
      for (let i = 0; i < times.length; i += 2) {
        await Promise.all(
          times.slice(i, i + 2).map(async (t, j) => {
            const k = i + j;
            const out = join(dir, `raw${k}.jpg`);
            try {
              if ((await grab(t, out)) || (t > 0 && (await grab(Math.max(0, t - 0.5), out)))) got.push(k);
            } catch (e) {
              if ((e as Error).message === INSTALL) throw e;
            }
          }),
        );
      }
      got.sort((a, b) => a - b);
      if (!got.length) return { content: 'No frame could be read from this file.', isError: true };
      // Numbered in order for ffmpeg's image sequence, skipping any time that gave no frame.
      got.forEach((k, i) =>
        renameSync(join(dir, `raw${k}.jpg`), join(dir, `f${String(i).padStart(2, '0')}.jpg`)),
      );
      const g = gridFor(got.length);
      const sheet = join(dir, 'sheet.jpg');
      if (got.length === 1) renameSync(join(dir, 'f00.jpg'), sheet);
      else
        await run(
          'ffmpeg',
          [
            '-v',
            'error',
            '-y',
            '-i',
            join(dir, 'f%02d.jpg'),
            '-frames:v',
            '1',
            '-vf',
            `tile=${g.cols}x${g.rows}:padding=4:margin=4:color=white`,
            '-q:v',
            '4',
            sheet,
          ],
          ctx.signal,
        );
      const data = readFileSync(sheet).toString('base64');
      const size = info.width && info.height ? `, ${info.width}×${info.height}` : '';
      const length = info.duration !== undefined ? `${info.duration.toFixed(1)}s` : 'a still image';
      const list = got.map((k, i) => `${i + 1} ${times[k]!.toFixed(2)}s`).join(' · ');
      return {
        content:
          `${input.path}: ${length}${size}. ` +
          (got.length > 1
            ? `${got.length} frames in a ${g.cols}×${g.rows} grid, left to right, top to bottom: ${list}.`
            : `One frame, at ${times[got[0]!]!.toFixed(2)}s.`) +
          (got.length < times.length ? ` (${times.length - got.length} could not be read.)` : '') +
          ' For a closer look at a moment, ask again with from/to around it.',
        images: [
          {
            mediaType: 'image/jpeg',
            data,
            caption: `frames of ${input.path}, left to right, top to bottom: ${list}`,
          },
        ],
      };
    } catch (e) {
      return { content: (e as Error).message, isError: true };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
});
