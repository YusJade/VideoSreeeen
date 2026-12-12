import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { chromium, type Page } from 'playwright';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createApp } from '../server/index';
import { choosePlayback, closeInvitation } from './room-ui';

const assets = {
  directory: 'dist',
  binding: 'ASSETS',
  routerConfig: { has_user_worker: true },
  run_worker_first: ['/ws', '/config', '/file-relay', '/broadcast-relay'],
};
const runtime = process.env.VS_TEST_FILM_WORKER
  ? new Miniflare(
      convertV4MiniflareOptions({
        host: '127.0.0.1',
        port: 0,
        workers: [
          {
            name: 'pages',
            scriptPath: 'pages/_worker.js',
            modules: true,
            compatibilityDate: '2026-10-01',
            serviceBindings: { WATCH: 'watch' },
            assets,
          },
          {
            name: 'watch',
            scriptPath: '.local/worker-build/index.js',
            modules: true,
            compatibilityDate: '2026-10-01',
            compatibilityFlags: ['nodejs_compat'],
            durableObjects: { ROOMS: { className: 'WatchRoom', useSQLite: true } },
            bindings: { FILE_RELAY: '1', ICE_SERVERS: '[]' },
            assets,
          },
        ],
      }),
    )
  : undefined;
const app = runtime || process.env.VS_PUBLIC_URL ? undefined : createApp();
if (app) {
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
}
const origin =
  process.env.VS_PUBLIC_URL ??
  (runtime
    ? (await runtime.ready).origin
    : `http://127.0.0.1:${(app!.server.address() as { port: number }).port}`);
const config = (await (await fetch(origin + '/config')).json()) as {
  localFilm?: boolean;
  fileRelay?: boolean;
  filmEditions?: boolean;
};
assert.equal(config.localFilm, true);
if (!process.env.VS_PUBLIC_URL) assert.equal(config.fileRelay, true);
const browser = await chromium.launch({
  channel: process.platform === 'win32' ? 'msedge' : 'chrome',
  args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'],
});
const file = '.local/cache-window-fixture.mp4',
  original = await readFile(file);
const stage = (page: Page) => page.locator('#video');
const playTime = (page: Page, at: number) =>
  page.waitForFunction(
    (target) => {
      const video = document.querySelector<HTMLVideoElement>('#video')!;
      return (
        video.currentTime >= target &&
        !video.paused &&
        video.getVideoPlaybackQuality().totalVideoFrames > 1
      );
    },
    at,
    { timeout: 22000 },
  );
async function setup(host: Page, guests: Page[]) {
  await host.goto(origin);
  await host.locator('#hero-create').click();
  await host.locator('#name-input').fill('放映成员');
  await host.locator('#create-button').click();
  await host.locator('#invite-dialog').waitFor();
  const invite = await host.locator('#invite-link').inputValue();
  await closeInvitation(host);
  for (const [i, guest] of guests.entries()) {
    await guest.goto(invite);
    await guest.locator('#name-input').fill(`观众 ${i + 1}`);
    await guest.locator('#join-button').click();
  }
  await host
    .locator('#member-count')
    .filter({ hasText: String(guests.length + 1) })
    .waitFor();
  await choosePlayback(host, 'file');
  return invite;
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const appDigest = (bytes: Buffer) => digest(Buffer.from(digest(bytes)));

try {
  const matchHost = await browser.newPage({ viewport: { width: 1360, height: 940 } }),
    matchGuest = await browser.newPage();
  const unexpected: string[] = [];
  for (const page of [matchHost, matchGuest]) {
    page.on('websocket', (socket) => {
      if (/\/(?:file|broadcast)-relay/.test(socket.url())) unexpected.push('relay');
      socket.on('framesent', (event) => {
        if (typeof event.payload === 'string' && JSON.parse(event.payload).type === 'signal')
          unexpected.push('signal');
      });
    });
    page.on('request', (request) => {
      if (/^https?:/.test(request.url()) && request.resourceType() === 'media')
        unexpected.push('media');
    });
  }
  await setup(matchHost, [matchGuest]);
  await matchHost.locator('#local-sync-input').setInputFiles(file);
  await matchGuest.locator('#cache-title').filter({ hasText: '请选择本机影片' }).waitFor();
  const matchingFile = '.local/local-film-edition.webm';
  if (config.filmEditions) {
    const ffmpeg = (...args: string[]) =>
      promisify(execFile)(
        process.env.VS_FFMPEG || 'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-y', ...args],
        { windowsHide: true },
      );
    const other = '.local/local-film-other.mp4',
      cut = '.local/local-film-cut.mp4';
    await ffmpeg(
      '-i',
      file,
      '-vf',
      'scale=320:180',
      '-c:v',
      'libvpx-vp9',
      '-crf',
      '32',
      '-b:v',
      '0',
      '-threads',
      '1',
      '-an',
      matchingFile,
    );
    await ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=blue:size=320x180:rate=24',
      '-t',
      '12',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-pix_fmt',
      'yuv420p',
      other,
    );
    await ffmpeg('-i', file, '-t', '9', '-c', 'copy', cut);
    await matchGuest.locator('#local-sync-input').setInputFiles(other);
    await matchGuest
      .locator('#cache-description')
      .filter({ hasText: '画面与房间版本不一致' })
      .waitFor();
    await matchGuest.locator('#local-sync-input').setInputFiles(cut);
    await matchGuest
      .locator('#cache-description')
      .filter({ hasText: '片长与房间版本不一致' })
      .waitFor();
  } else {
    const freeBox = Buffer.from([0, 0, 0, 8, 102, 114, 101, 101]);
    await matchGuest.locator('#local-sync-input').setInputFiles({
      name: 'other.mp4',
      mimeType: 'video/mp4',
      buffer: Buffer.concat([original, freeBox]),
    });
    await matchGuest
      .locator('#cache-description')
      .filter({ hasText: '要求文件内容一致' })
      .waitFor();
  }
  await matchHost.locator('#member-count').filter({ hasText: '2' }).waitFor();
  assert.equal(await matchHost.locator('#cache-overlay').isVisible(), true);
  // Simulate a decoder that never submits its first frame. The new player must
  // reuse the selected File and the room must not unlock before recovery.
  const stall = process.env.VS_STALL_FIRST_FRAME === '1';
  if (stall)
    await matchGuest.evaluate(() => {
      const video = document.querySelector<HTMLVideoElement>('#video')!;
      video.addEventListener('loadstart', () => {
        video.dataset.loads = String(Number(video.dataset.loads || 0) + 1);
      });
      const request = video.requestVideoFrameCallback.bind(video);
      video.requestVideoFrameCallback = (callback) => {
        video.requestVideoFrameCallback = request;
        return request(() => {
          video.pause();
          video.dataset.stalledSource = video.currentSrc;
        });
      };
    });
  await matchGuest
    .locator('#local-sync-input')
    .setInputFiles(config.filmEditions ? matchingFile : file);
  if (stall) {
    await matchGuest.waitForFunction(
      () => !!document.querySelector<HTMLVideoElement>('#video')?.dataset.stalledSource,
    );
    await matchGuest.waitForTimeout(800);
    assert.ok(await matchHost.locator('#cache-overlay').isVisible());
    assert.ok(await matchHost.locator('#play-button').isDisabled());
  }
  await matchGuest
    .locator('#cache-overlay')
    .waitFor({ state: 'hidden' })
    .catch(async (error) => {
      for (const page of [matchHost, matchGuest])
        console.log(
          await page.evaluate(() => {
            const v = document.querySelector<HTMLVideoElement>('#video')!;
            return {
              title: document.querySelector('#cache-title')?.textContent,
              hint: document.querySelector('#cache-description')?.textContent,
              time: v.currentTime,
              ready: v.readyState,
              paused: v.paused,
              error: v.error?.code,
              frames: v.getVideoPlaybackQuality().totalVideoFrames,
              sameSource: v.currentSrc === v.dataset.stalledSource,
              loads: v.dataset.loads,
              toast: document.querySelector('#toast')?.textContent,
            };
          }),
        );
      throw error;
    });
  await matchHost.locator('#cache-overlay').waitFor({ state: 'hidden' });
  if (stall) {
    assert.ok(
      await stage(matchGuest).evaluate(
        (v: HTMLVideoElement) => v.currentSrc === v.dataset.stalledSource,
      ),
    );
    console.log(JSON.stringify({ stalledFrameRecoveredWithSameFile: true }));
  }
  await matchHost.locator('#play-button').click();
  await Promise.all([playTime(matchHost, 0.4), playTime(matchGuest, 0.4)]).catch(async (error) => {
    const pages = await Promise.all(
      [matchHost, matchGuest].map((page) =>
        page.evaluate(() => {
          const video = document.querySelector<HTMLVideoElement>('#video')!;
          return {
            time: video.currentTime,
            duration: video.duration,
            paused: video.paused,
            frames: video.getVideoPlaybackQuality().totalVideoFrames,
            state: document.querySelector('#local-sync-status')?.textContent,
            toast: document.querySelector('#toast')?.textContent,
          };
        }),
      ),
    );
    console.log(JSON.stringify(pages));
    throw error;
  });
  await matchHost.locator('#play-button').click();
  await matchGuest.waitForFunction(
    () => document.querySelector<HTMLVideoElement>('#video')!.paused,
  );
  await matchHost.locator('#seek').fill('6');
  await matchHost.locator('#seek').dispatchEvent('change');
  await matchGuest.waitForFunction(
    () => Math.abs(document.querySelector<HTMLVideoElement>('#video')!.currentTime - 6) < 0.5,
  );
  assert.deepEqual(unexpected, []);
  for (const page of [matchHost, matchGuest]) {
    assert.match(await stage(page).evaluate((v: HTMLVideoElement) => v.currentSrc), /^blob:/);
    assert.equal(
      await page.evaluate(async () => {
        try {
          await (await navigator.storage.getDirectory()).getDirectoryHandle('videosreeeen-disk');
          return false;
        } catch (error) {
          return error instanceof DOMException && error.name === 'NotFoundError';
        }
      }),
      true,
    );
    await page.close();
  }
  console.log(
    JSON.stringify({
      sameFile: true,
      differentEncodingAndResolution: config.filmEditions === true,
      rejectedDifferentContent: true,
      seekAndPauseSynced: true,
      networkMediaTransfers: unexpected.length,
    }),
  );

  const transferHost = await browser.newPage(),
    transferGuest = await browser.newPage();
  let relayedBytes = 0,
    directBytes = 0,
    readyHash = '';
  if (config.fileRelay)
    for (const page of [transferHost, transferGuest])
      await page.addInitScript(() => {
        const Native = RTCPeerConnection;
        window.RTCPeerConnection = class extends Native {
          constructor() {
            super({ iceTransportPolicy: 'relay', iceServers: [] });
          }
        };
      });
  transferGuest.on('websocket', (socket) => {
    const path = new URL(socket.url()).pathname;
    if (path === '/file-relay')
      socket.on('framereceived', (frame) => {
        if (typeof frame.payload !== 'string') relayedBytes += frame.payload.length - 100;
      });
    if (path === '/ws')
      socket.on('framesent', (frame) => {
        if (typeof frame.payload !== 'string') return;
        const message = JSON.parse(frame.payload);
        if (message.type === 'cache' && message.state === 'ready') {
          readyHash = message.fingerprint;
          directBytes = message.peerBytes ?? 0;
        }
      });
  });
  await setup(transferHost, [transferGuest]);
  await transferHost.locator('#local-mode-transfer').click();
  await transferHost.locator('#peer-movie-input').setInputFiles(file);
  await transferHost.locator('#cache-title').filter({ hasText: '原片已就绪' }).waitFor();
  await transferGuest.locator('#cache-button').click();
  await transferGuest.locator('#cache-overlay').waitFor({ state: 'hidden', timeout: 45000 });
  assert.equal(relayedBytes, config.fileRelay ? original.length : 0);
  assert.equal(directBytes, config.fileRelay ? 0 : original.length);
  assert.equal(readyHash, appDigest(original));
  await transferHost.locator('#play-button').click();
  await playTime(transferGuest, 0.4);
  await transferHost.locator('#leave-button').click();
  await playTime(transferGuest, 1.4);
  await transferHost.close();
  await transferGuest.close();
  console.log(
    JSON.stringify({
      fileRelay: config.fileRelay === true,
      webrtcBlocked: config.fileRelay === true,
      relayedBytes,
      directBytes,
      verified: true,
      senderLeftAfterPlayback: true,
    }),
  );

  const liveHost = await browser.newPage(),
    liveGuest = await browser.newPage();
  let senderEnd = 0,
    receivedEnd = 0;
  liveHost.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname === '/broadcast-relay')
      socket.on('framesent', (frame) => {
        if (typeof frame.payload === 'string' && JSON.parse(frame.payload).type === 'file-end')
          senderEnd++;
      });
  });
  let holding = false;
  let queued: Array<string | Buffer> = [];
  let release = () => {};
  await liveGuest.routeWebSocket(
    (url) => url.pathname === '/broadcast-relay',
    (route) => {
      const server = route.connectToServer();
      server.onMessage((data) => {
        if (typeof data === 'string' && JSON.parse(data).type === 'file-end') receivedEnd++;
        if (holding) queued.push(data);
        else route.send(data);
      });
      release = () => {
        holding = false;
        for (const data of queued) route.send(data);
        queued = [];
      };
    },
  );
  await setup(liveHost, [liveGuest]);
  await liveHost.locator('#local-mode-live').click();
  await liveHost.locator('#local-video-input').setInputFiles(file);
  await liveHost.locator('#current-playback').filter({ hasText: '本地视频' }).waitFor();
  await liveHost.locator('#play-button').click();
  await playTime(liveGuest, 0.2);
  const before = await stage(liveGuest).evaluate((video: HTMLVideoElement) => ({
    time: video.currentTime,
    ahead: video.buffered.end(video.buffered.length - 1) - video.currentTime,
  }));
  holding = true;
  await new Promise((resolve) => setTimeout(resolve, 3400));
  const after = await stage(liveGuest).evaluate((video: HTMLVideoElement) => ({
    time: video.currentTime,
    paused: video.paused,
  }));
  assert.ok(queued.length > 0);
  release();
  assert.ok(before.ahead >= 4.2);
  assert.equal(after.paused, false);
  assert.ok(after.time >= before.time + 2.5);
  await liveGuest
    .waitForFunction(
      () => {
        const video = document.querySelector<HTMLVideoElement>('#video')!;
        return video.ended && video.currentTime > 9;
      },
      undefined,
      { timeout: 23000 },
    )
    .catch(async (error) => {
      const player = await stage(liveGuest).evaluate((video: HTMLVideoElement) => ({
        time: video.currentTime,
        duration: video.duration,
        ended: video.ended,
        paused: video.paused,
        ready: video.readyState,
      }));
      console.log(JSON.stringify({ senderEnd, receivedEnd, player }));
      throw error;
    });
  assert.equal(senderEnd, 1);
  assert.equal(receivedEnd, 1);
  console.log(
    JSON.stringify({
      liveFile: true,
      startupBuffer: before.ahead,
      downstreamDelayMs: 3400,
      keptPlaying: true,
      reachedEnd: true,
    }),
  );
} finally {
  await browser.close();
  await app?.close();
  await runtime?.dispose();
}
