import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { chromium, type Page } from 'playwright';
import { createApp } from '../server/index';
import { choosePlayback, closeInvitation } from './room-ui';

type IterableDirectory = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };

const fixture = process.argv[2] ?? '.local/cache-window-fixture.mp4';
const original = await readFile(fixture);
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const app = createApp({ fileRelay: false });
app.server.listen(0, '127.0.0.1');
await once(app.server, 'listening');
const origin =
  process.env.VS_PUBLIC_URL || `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
const browser = await chromium.launch({
  channel: process.platform === 'win32' ? 'msedge' : 'chrome',
  args: ['--mute-audio'],
});
const cacheHashes = (page: Page) =>
  page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    let jobs: FileSystemDirectoryHandle;
    try {
      jobs = await root.getDirectoryHandle('videosreeeen-disk');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return [];
      throw error;
    }
    const hashes: string[] = [];
    for await (const entry of (jobs as IterableDirectory).values()) {
      if (entry.kind !== 'directory') continue;
      const file = await (
        await (entry as FileSystemDirectoryHandle).getFileHandle('video.mp4')
      ).getFile();
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      hashes.push(
        Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
      );
    }
    return hashes;
  });
try {
  const host = await browser.newPage();
  const guest = await browser.newPage();
  const autoResume = process.env.VS_PEER_AUTO_RESUME === '1';
  const closeChannel = process.env.VS_TEST_PEER_CHANNEL_CLOSE === '1';
  const iceFixture = process.env.VS_TEST_PEER_ICE;
  if (iceFixture) {
    for (const page of [host, guest]) {
      await page.addInitScript((mode) => {
        const originalDescription = RTCPeerConnection.prototype.setRemoteDescription as (
          this: RTCPeerConnection,
          description: RTCSessionDescriptionInit,
        ) => Promise<void>;
        const originalCandidate = RTCPeerConnection.prototype.addIceCandidate as (
          this: RTCPeerConnection,
          candidate?: RTCIceCandidateInit | null,
        ) => Promise<void>;
        const generations = new WeakMap<RTCPeerConnection, Set<string>>();
        RTCPeerConnection.prototype.setRemoteDescription = function (
          this: RTCPeerConnection,
          description: RTCSessionDescriptionInit,
        ) {
          const match = /^a=ice-ufrag:(.+)\r?$/m.exec(description.sdp ?? '');
          const seen = generations.get(this) ?? new Set<string>();
          if (match) seen.add(match[1]!);
          generations.set(this, seen);
          return originalDescription.call(this, {
            ...description,
            sdp:
              mode === 'blocked' || seen.size <= 1
                ? description.sdp?.replace(/^a=(?:candidate:.*|end-of-candidates)\r?\n/gm, '')
                : description.sdp,
          });
        } as typeof RTCPeerConnection.prototype.setRemoteDescription;
        RTCPeerConnection.prototype.addIceCandidate = function (
          this: RTCPeerConnection,
          candidate?: RTCIceCandidateInit | null,
        ) {
          if (mode === 'blocked' || (generations.get(this)?.size ?? 0) <= 1)
            return Promise.reject(
              new DOMException('Simulated expired candidate', 'OperationError'),
            );
          return originalCandidate.call(this, candidate);
        } as typeof RTCPeerConnection.prototype.addIceCandidate;
      }, iceFixture);
    }
  }
  await host.addInitScript(`
    window.__welcomes = 0;
    WebSocket = new Proxy(WebSocket, { construct(target, args) {
      const socket = Reflect.construct(target, args);
      if (new URL(args[0], location.href).pathname === '/ws') {
        window.__roomSocket = socket;
        socket.addEventListener('message', (event) => {
          if (JSON.parse(event.data).type === 'welcome') window.__welcomes++;
        });
      }
      return socket;
    }});
  `);
  await guest.addInitScript(`
    const originalSend = RTCDataChannel.prototype.send;
    window.__offsets = [];
    window.__allowOtherBlocks = false;
    RTCDataChannel.prototype.send = function (data) {
      if (this.label === 'cache' && typeof data === 'string') {
        const message = JSON.parse(data);
        if (message.type === 'get') {
          window.__cacheChannel = this;
          window.__offsets.push(message.offset);
          if (!window.__allowOtherBlocks && message.offset !== window.__offsets[0]) return;
        }
      }
      return originalSend.call(this, data);
    };
  `);
  const videoRequests: string[] = [];
  for (const page of [host, guest]) {
    page.on('request', (request) => {
      if (
        /^https?:/.test(request.url()) &&
        (request.resourceType() === 'media' || /\/cache-plan\//.test(request.url()))
      )
        videoRequests.push(request.url());
    });
  }
  await host.goto(origin);
  await host.locator('#hero-create').click();
  await host.locator('#name-input').fill('提供者');
  await host.locator('#create-button').click();
  await host.locator('#invite-dialog').waitFor();
  const invite = await host.locator('#invite-link').inputValue();
  await closeInvitation(host);
  await guest.goto(invite);
  await guest.locator('#name-input').fill('观众');
  await guest.locator('#join-button').click();
  await host.locator('#member-count').filter({ hasText: '2' }).waitFor();
  await choosePlayback(host, 'file');
  await host.locator('#peer-movie-input').setInputFiles(fixture);
  await host.locator('#cache-title').filter({ hasText: '原片已就绪' }).waitFor();
  assert.deepEqual(await cacheHashes(host), []);
  assert.equal(await host.locator('#cache-overlay').isVisible(), true);
  await host.locator('#cache-stream').click();
  await host.locator('#welcome').waitFor();
  await guest.locator('#welcome').waitFor();
  await host.locator('#peer-movie-input').setInputFiles(fixture);
  await host.locator('#cache-title').filter({ hasText: '原片已就绪' }).waitFor();
  if (!iceFixture) {
    await host.evaluate('window.__roomSocket.close()');
    await host.waitForFunction('window.__welcomes === 2');
    await host.locator('#cache-title').filter({ hasText: '原片已就绪' }).waitFor();
  }
  await guest.locator('#cache-button').click();
  if (iceFixture === 'blocked') {
    await guest
      .locator('#cache-title')
      .filter({ hasText: '未能建立成员直连' })
      .waitFor({ timeout: 45000 });
    assert.equal(await guest.locator('#cache-progress').evaluate((el) => el.style.width), '0%');
    assert.deepEqual(videoRequests, []);
    console.log(JSON.stringify({ directConnectionBlocked: true, receivedBytes: 0 }));
  } else {
    await guest
      .locator('#cache-title')
      .filter({ hasText: '下载已暂停' })
      .waitFor({ timeout: 45000 });
    assert.ok(
      parseFloat(await guest.locator('#cache-progress').evaluate((el) => el.style.width)) > 0,
    );
    if (closeChannel) await guest.evaluate('window.__cacheChannel.close()');
    await guest.evaluate('window.__allowOtherBlocks = true');
    if (autoResume) {
      const before = await host.evaluate<number>('window.__welcomes');
      await host.evaluate('window.__roomSocket.close()');
      await host.waitForFunction((n) => (window as any).__welcomes > n, before);
    } else await guest.locator('#cache-button').click();
    for (const page of [host, guest]) {
      await page.locator('#cache-overlay').waitFor({ state: 'hidden', timeout: 45000 });
    }
    assert.deepEqual(await cacheHashes(host), []);
    assert.deepEqual(await cacheHashes(guest), [hash(original)]);
    const requestedOffsets = await guest.evaluate<number[]>('window.__offsets');
    assert.equal(requestedOffsets.filter((offset) => offset === requestedOffsets[0]).length, 1);
    assert.deepEqual(videoRequests, []);
    await host.locator('#play-button').click();
    await guest.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('#video')!;
      return !video.paused && video.videoWidth > 0 && video.currentTime > 0.3;
    });
    await host.locator('#leave-button').click();
    const position = await guest
      .locator('#video')
      .evaluate((video: HTMLVideoElement) => video.currentTime);
    await guest.waitForFunction((position) => {
      const video = document.querySelector<HTMLVideoElement>('#video')!;
      return !video.paused && video.currentTime > position + 0.5;
    }, position);
    // After the original provider has gone, a late viewer can only receive
    // verified bytes from the previous viewer. The room's file relay is off.
    let late: Page | undefined;
    if (autoResume && !process.env.VS_PUBLIC_URL) {
      await guest.locator('#play-button').click();
      await guest.waitForFunction(() => document.querySelector<HTMLVideoElement>('#video')!.paused);
      await guest.locator('#member-count').filter({ hasText: '1' }).waitFor();
      late = await browser.newPage();
      const lateTraffic: string[] = [];
      late.on('request', (request) => {
        if (/^https?:/.test(request.url()) && request.resourceType() === 'media')
          lateTraffic.push('media');
      });
      late.on('websocket', (socket) => {
        if (new URL(socket.url()).pathname === '/file-relay') lateTraffic.push('relay');
      });
      await late.goto(invite);
      await late.locator('#name-input').fill('后来观众');
      await late.locator('#join-button').click();
      await late.locator('#cache-button').click();
      await late.locator('#cache-overlay').waitFor({ state: 'hidden', timeout: 45000 });
      assert.deepEqual(await cacheHashes(late), [hash(original)]);
      assert.deepEqual(lateTraffic, []);
      await guest.locator('#play-button').click();
      await late.waitForFunction(() => {
        const v = document.querySelector<HTMLVideoElement>('#video')!;
        return !v.paused && v.currentTime > 1.5 && v.getVideoPlaybackQuality().totalVideoFrames > 3;
      });
    }
    const duration = await guest
      .locator('#video')
      .evaluate((video: HTMLVideoElement) => video.duration);
    await guest.locator('#seek').fill(String(duration - 0.7));
    await guest.locator('#seek').dispatchEvent('change');
    await guest.locator('#cache-title').filter({ hasText: '缓存已清理' }).waitFor();
    if (late) {
      await late.locator('#cache-title').filter({ hasText: '缓存已清理' }).waitFor();
      assert.deepEqual(await cacheHashes(late), []);
    }
    assert.deepEqual(await cacheHashes(guest), []);
    assert.deepEqual(await cacheHashes(host), []);
    assert.equal(hash(await readFile(fixture)), hash(original));
    console.log(
      JSON.stringify({
        directBytes: original.length,
        cacheSha256: hash(original),
        hostLeft: true,
        cacheDeleted: true,
        resumedAfterBlockTimeout: true,
        senderReconnected: !iceFixture,
        iceRestartRecovered: iceFixture === 'restart',
        channelClosedBeforeRetry: closeChannel,
        senderUsedOriginal: true,
        lateViewerVerifiedFromGuest: !!late,
        autoResumedAfterSenderReturned: autoResume,
      }),
    );
  }
} finally {
  await browser.close();
  await app.close();
}
