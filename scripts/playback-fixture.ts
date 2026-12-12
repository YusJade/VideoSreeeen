import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { BrowserContext } from 'playwright';

export const fixtureUrl = 'https://media.example.test/clock.mp4';

// Produce a fast-start H.264 clip with moving frames. No CDN, account or pre-existing cache.
export async function playbackFixture(seconds: number) {
  await mkdir('.local', { recursive: true });
  const path = '.local/playback-' + seconds + '.mp4';
  await promisify(execFile)(
    process.env.VS_FFMPEG || 'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=24',
      '-t',
      String(seconds),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-g',
      '24',
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      '360k',
      '-movflags',
      '+faststart',
      path,
    ],
    { windowsHide: true },
  );
  return readFile(path);
}

export async function serveClockVideo(context: BrowserContext, video: Buffer) {
  await context.route(fixtureUrl, async (route) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    const start = Number(range?.[1] ?? 0);
    const end = Math.min(video.length - 1, Number(range?.[2] || video.length - 1));
    if (start > end) return route.fulfill({ status: 416 });
    await route.fulfill({
      status: range ? 206 : 200,
      contentType: 'video/mp4',
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Accept-Ranges': 'bytes',
        ...(range ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + video.length } : {}),
      },
      body: video.subarray(start, end + 1),
    });
  });
}
