import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { createApp } from '../server/index';
import { closeInvitation } from './room-ui';

// All media requests are intercepted. The input is the generated 12-second fixture.
await promisify(execFile)(
  process.env.VS_FFMPEG || 'ffmpeg',
  [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-stream_loop',
    '2',
    '-i',
    '.local/cache-window-fixture.mp4',
    '-c',
    'copy',
    '-hls_time',
    '2',
    '-hls_list_size',
    '0',
    '-f',
    'hls',
    '.local/vs-recovery.m3u8',
  ],
  { windowsHide: true },
);
const app = createApp();
app.server.listen(0, '127.0.0.1');
await once(app.server, 'listening');
const site = 'http://127.0.0.1:' + (app.server.address() as { port: number }).port;
const stream = 'https://media.example.test/vs-recovery.m3u8';
const browser = await chromium.launch({
  channel: process.platform === 'win32' ? 'msedge' : 'chrome',
  args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'],
});
try {
  const host = await browser.newPage(),
    viewer = await browser.newPage();
  const commands: string[] = [];
  let fail = true,
    blocked = 0;
  viewer.on('websocket', (socket) =>
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const { type } = JSON.parse(payload);
      if (['control', 'media', 'mode'].includes(type)) commands.push(type);
    }),
  );
  for (const page of [host, viewer]) {
    await page.route(site + '/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), mediaRelay: false } });
    });
    await page.route('https://media.example.test/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      assert.match(path, /^\/vs-recovery(?:\.m3u8|\d+\.ts)$/);
      const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
      if (page === viewer && fail && path.endsWith('.m3u8')) {
        blocked++;
        return route.fulfill({ status: 404, headers });
      }
      await route.fulfill({
        path: '.local' + path,
        headers,
        contentType: path.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl',
      });
    });
  }
  await host.goto(site);
  await host.locator('#hero-create').click();
  await host.locator('#name-input').fill('HLS 放映');
  await host.locator('#create-button').click();
  await host.locator('#invite-dialog').waitFor();
  const link = await host.locator('#invite-link').inputValue();
  await closeInvitation(host);
  await viewer.goto(link);
  await viewer.locator('#name-input').fill('HLS 观众');
  await viewer.locator('#join-button').click();
  await host.locator('#member-count').filter({ hasText: '2' }).waitFor();
  await host.locator('#source-url').fill(stream);
  await host.locator('#source-form button').click();
  await host.waitForFunction(
    () => document.querySelector<HTMLVideoElement>('#video')!.videoWidth > 0,
  );
  await host.locator('#play-button').click();
  await viewer.locator('#retry-video').waitFor();
  assert.ok(blocked > 0);
  await host.waitForFunction(
    () => document.querySelector<HTMLVideoElement>('#video')!.currentTime > 1,
  );
  fail = false;
  await viewer.locator('#retry-video').click();
  await viewer.waitForFunction(() => {
    const video = document.querySelector<HTMLVideoElement>('#video')!;
    return (
      !video.paused &&
      video.videoWidth === 640 &&
      video.currentTime > 1 &&
      video.getVideoPlaybackQuality().totalVideoFrames > 3 &&
      (video as any).webkitAudioDecodedByteCount > 0
    );
  });
  const times = await Promise.all(
    [host, viewer].map((page) =>
      page.locator('#video').evaluate((video: HTMLVideoElement) => video.currentTime),
    ),
  );
  assert.ok(Math.abs(times[0]! - times[1]!) < 2);
  assert.deepEqual(commands, []);
  console.log(JSON.stringify({ blocked, times, viewerCommands: commands.length }));
} finally {
  await browser.close();
  await app.close();
}
