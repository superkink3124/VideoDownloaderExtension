import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectMediaUrls,
  createDetectorMessageHandler,
  startMediaDetector,
} from '../src/content/detector';
import type { RuntimeMessage } from '../src/shared/types';

describe('content/detector', () => {
  let sendMessageMock: ReturnType<typeof vi.fn<(msg: RuntimeMessage) => Promise<unknown>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    document.head.innerHTML = '<title>Initial Video Title</title>';
    document.body.innerHTML = '';
    sendMessageMock = vi.fn(async () => undefined);
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: sendMessageMock,
        onMessage: {
          addListener: vi.fn(),
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('collects http/https URLs from video, audio, and source elements while ignoring blob and data URLs', () => {
    document.body.innerHTML = `
      <video src="https://cdn.example.com/movie.mp4"></video>
      <video src="blob:https://example.com/1234">
        <source src="https://cdn.example.com/fallback.webm" type="video/webm" />
        <source src="data:video/mp4;base64,AAAA" type="video/mp4" />
      </video>
      <audio src="http://cdn.example.com/audio.mp3"></audio>
      <video src="https://cdn.example.com/movie.mp4"></video>
    `;

    const urls = collectMediaUrls(document);
    expect(urls).toEqual([
      'https://cdn.example.com/movie.mp4',
      'https://cdn.example.com/fallback.webm',
      'http://cdn.example.com/audio.mp3',
    ]);
  });

  it('includes valid http/https currentSrc on media elements', () => {
    const video = document.createElement('video');
    Object.defineProperty(video, 'currentSrc', {
      configurable: true,
      value: 'https://cdn.example.com/selected.mp4',
    });
    document.body.appendChild(video);

    expect(collectMediaUrls(document)).toEqual(['https://cdn.example.com/selected.mp4']);
  });

  it('sends initial PAGE_MEDIA_FOUND and debounces dynamically added media elements without resending duplicates', async () => {
    document.body.innerHTML = `
      <video src="https://cdn.example.com/first.mp4"></video>
    `;

    const detector = startMediaDetector({
      doc: document,
      debounceMs: 200,
      sendMessage: sendMessageMock,
    });

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenLastCalledWith({
      type: 'PAGE_MEDIA_FOUND',
      target: 'background',
      urls: ['https://cdn.example.com/first.mp4'],
      title: 'Initial Video Title',
    });

    // Add two dynamic elements within debounce window
    const v2 = document.createElement('video');
    v2.setAttribute('src', 'https://cdn.example.com/second.mp4');
    const a1 = document.createElement('audio');
    a1.setAttribute('src', 'https://cdn.example.com/track.m4a');
    document.body.appendChild(v2);
    document.body.appendChild(a1);

    await vi.advanceTimersByTimeAsync(199);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(sendMessageMock).toHaveBeenLastCalledWith({
      type: 'PAGE_MEDIA_FOUND',
      target: 'background',
      urls: [
        'https://cdn.example.com/second.mp4',
        'https://cdn.example.com/track.m4a',
      ],
      title: 'Initial Video Title',
    });

    // Rescan with no new URLs should not re-emit PAGE_MEDIA_FOUND
    detector.rescan();
    expect(sendMessageMock).toHaveBeenCalledTimes(2);

    detector.disconnect();
  });

  it('sends PAGE_TITLE_UPDATED when document title changes after initial scan', async () => {
    document.body.innerHTML = `<video src="blob:https://example.com/mse"></video>`;

    const detector = startMediaDetector({
      doc: document,
      debounceMs: 100,
      sendMessage: sendMessageMock,
    });

    // No http/https media, initial title notification sent
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'PAGE_TITLE_UPDATED',
      target: 'background',
      title: 'Initial Video Title',
    });

    const titleEl = document.querySelector('title')!;
    titleEl.textContent = 'Updated Episode Title';

    await vi.advanceTimersByTimeAsync(120);

    expect(sendMessageMock).toHaveBeenLastCalledWith({
      type: 'PAGE_TITLE_UPDATED',
      target: 'background',
      title: 'Updated Episode Title',
    });

    detector.disconnect();
  });

  it('responds to GET_PAGE_METADATA and ignores background/offscreen/popup messages', () => {
    document.body.innerHTML = `<video src="https://cdn.example.com/stream.m3u8"></video>`;
    const handler = createDetectorMessageHandler(document);
    const sendResponse = vi.fn();

    const ignored = handler({ type: 'GET_TAB_STATE', target: 'background', tabId: 1 }, {}, sendResponse);
    expect(ignored).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();

    const handled = handler({ type: 'GET_PAGE_METADATA' }, {}, sendResponse);
    expect(handled).toBe(false);
    expect(sendResponse).toHaveBeenCalledWith({
      urls: ['https://cdn.example.com/stream.m3u8'],
      title: 'Initial Video Title',
    });
  });
});
