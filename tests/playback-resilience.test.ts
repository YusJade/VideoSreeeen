import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackOperations } from '../client/playback-operations';
import { waitForPlayer } from '../client/playback-startup';

test('聊天、无关报错和重复确认不能释放控制，连续拖动只提交最终目标', () => {
  const ops = new PlaybackOperations();
  const pause = { type: 'control', action: 'pause' };
  const seek = { type: 'control', action: 'seek', position: 4 };
  assert.equal(ops.begin(pause, 1, 'pause'), 'send');
  assert.equal(ops.begin(seek, 1, 'first'), 'queued');
  assert.equal(ops.begin({ ...seek, position: 8 }, 1, 'last'), 'queued');
  ops.acknowledge(undefined, 1, false);
  ops.acknowledge('other', 2, false);
  assert.equal(ops.reject(undefined, false), false);
  assert.equal(ops.pending, true);
  assert.deepEqual(ops.acknowledge('pause', 2, false), { ...seek, position: 8 });
  ops.begin(seek, 2, 'seek');
  ops.acknowledge('pause', 2, false);
  assert.equal(ops.pending, true);
  ops.begin(pause, 2, 'next');
  assert.ok(ops.reject('seek', false));
  assert.equal(ops.pending, false);
  ops.begin(pause, 3, 'legacy');
  ops.acknowledge(undefined, 3, true);
  assert.ok(ops.pending);
  assert.equal(ops.acknowledge(undefined, 4, true), undefined);
  assert.ok(!ops.pending);
});

test('独立音轨未加载时不放行，取消后迟到的音频不会触发播放', async () => {
  const video = Object.assign(new EventTarget(), {
    readyState: 2,
    videoWidth: 640,
    seeking: false,
  });
  const audio = Object.assign(new EventTarget(), { readyState: 0 });
  const controller = new AbortController();
  let frames = 0;
  const start = (signal: AbortSignal) =>
    waitForPlayer(video as HTMLVideoElement, audio as HTMLMediaElement, signal, () => frames++);
  const old = start(controller.signal);
  await Promise.resolve();
  assert.equal(frames, 1);
  controller.abort(new DOMException('timeout', 'TimeoutError'));
  await assert.rejects(old, { name: 'TimeoutError' });
  const ready = start(new AbortController().signal);
  audio.readyState = 2;
  audio.dispatchEvent(new Event('loadeddata'));
  await ready;
  assert.equal(frames, 2);
});
