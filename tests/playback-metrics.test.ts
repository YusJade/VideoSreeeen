import assert from 'node:assert/strict';
import test from 'node:test';
import { PlaybackMetrics } from '../client/playback-metrics';

test('连续 waiting 只计一次，超过一分钟移出计数，切片后清空', () => {
  const metrics = new PlaybackMetrics();
  metrics.waiting(0);
  metrics.waiting(1000);
  assert.deepEqual(metrics.playback(1500), { waitsLastMinute: 1, waitingMs: 1500 });
  metrics.resume();
  metrics.waiting(2000);
  assert.deepEqual(metrics.playback(61000), { waitsLastMinute: 1, waitingMs: 59000 });
  metrics.reset();
  assert.deepEqual(metrics.playback(62000), { waitsLastMinute: 0, waitingMs: 0 });
});

test('缓存速率按新增字节计算，重连重报不计数，不泄露任务标识', () => {
  const metrics = new PlaybackMetrics();
  metrics.progress('a', 0, 0);
  metrics.progress('a', 1024, 1000);
  metrics.progress('a', 1024, 1500);
  assert.deepEqual(metrics.transfer('a', 2000), { bytesPerSecond: 512, lastProgressMs: 1000 });
  assert.deepEqual(metrics.transfer('a', 6000), { bytesPerSecond: 0, lastProgressMs: 5000 });
  metrics.progress('b', 400, 7000);
  assert.deepEqual(metrics.transfer('a', 7100), {});
  assert.deepEqual(metrics.transfer('b', 7100), { bytesPerSecond: null, lastProgressMs: 100 });
});
