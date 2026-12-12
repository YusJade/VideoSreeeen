import { waitForPlayable } from './playback-source';

/** One decoder binding owns its deadline, track readiness and cancellation. */
export class PlayerStartup extends AbortController {
  stage: 'preparing' | 'first-frame' | 'audio' | 'ready' = 'preparing';
  constructor(readonly attempt: number) {
    super();
  }
  get ready() {
    return this.stage === 'ready' && !this.signal.aborted;
  }
  get priming() {
    return !this.signal.aborted && (this.stage === 'preparing' || this.stage === 'first-frame');
  }
  watch(manual: boolean, fail: (cause: Error) => void) {
    const timer = setTimeout(
      () => fail(new DOMException('视频启动超时', 'TimeoutError')),
      manual ? 20000 : this.attempt === 0 ? 8000 : 12000,
    );
    const cancel = () => clearTimeout(timer);
    this.signal.addEventListener('abort', cancel, { once: true });
    return () => {
      cancel();
      this.signal.removeEventListener('abort', cancel);
    };
  }
  async decode(
    video: HTMLVideoElement,
    audio: HTMLMediaElement | undefined,
    current: () => boolean,
  ) {
    this.stage = 'first-frame';
    await waitForPlayer(video, audio, this.signal, () => {
      if (!current()) return;
      video.pause();
      this.stage = 'audio';
    });
    if (current()) this.stage = 'ready';
  }
}

export async function waitForPlayer(
  video: HTMLVideoElement,
  audio: HTMLMediaElement | undefined,
  signal: AbortSignal,
  onFrame: () => void,
) {
  await Promise.all([
    waitForFirstVideoFrame(video, signal).then(() => {
      if (!signal.aborted) onFrame();
    }),
    ...(audio ? [waitForPlayable(audio, signal)] : []),
  ]);
  signal.throwIfAborted();
}

/** loadedmetadata/loadeddata alone can precede the first composited frame.
 * Keep source changes cancellable and never accept a callback from an old load. */
export function waitForFirstVideoFrame(video: HTMLVideoElement, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    let callback = 0,
      disposed = false;
    const dispose = () => {
      disposed = true;
      if (callback) video.cancelVideoFrameCallback?.(callback);
      for (const name of ['loadeddata', 'canplay', 'seeked'])
        video.removeEventListener(name, check);
      video.removeEventListener('error', failed);
      signal.removeEventListener('abort', aborted);
    };
    const done = () => {
      if (disposed || signal.aborted) return;
      dispose();
      resolve();
    };
    const failed = () => {
      if (!video.error) return;
      dispose();
      reject(new Error('本机视频未能解码首帧'));
    };
    const aborted = () => {
      dispose();
      reject(signal.reason);
    };
    const check = () => {
      if (disposed) return;
      if (typeof video.requestVideoFrameCallback !== 'function') {
        if (video.readyState >= 2 && !video.seeking && video.videoWidth > 0) done();
        return;
      }
      if (callback) return;
      callback = video.requestVideoFrameCallback(() => {
        callback = 0;
        if (!video.seeking && video.readyState >= 2 && video.videoWidth > 0) done();
        else check();
      });
    };
    for (const name of ['loadeddata', 'canplay', 'seeked']) video.addEventListener(name, check);
    video.addEventListener('error', failed);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    else if (video.error) failed();
    else check();
  });
}

export const NEXT_START_WAIT_MS = 8000;
export function nextStartReady(
  members: Array<{ online: boolean; playbackReady?: boolean }>,
  elapsed: number,
) {
  return (
    elapsed >= NEXT_START_WAIT_MS ||
    members.every((member) => !member.online || member.playbackReady !== false)
  );
}
