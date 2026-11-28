import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureVideoThumbnail,
  collectMediaUrls,
  collectPageMediaSnapshot,
  createDetectorMessageHandler,
  focusPageVideo,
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
      entries: [{ url: 'https://cdn.example.com/first.mp4' }],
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
      entries: [
        { url: 'https://cdn.example.com/second.mp4' },
        { url: 'https://cdn.example.com/track.m4a' },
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
      entries: [{ url: 'https://cdn.example.com/stream.m3u8' }],
      title: 'Initial Video Title',
    });
  });

  it('captures scaled <=160x90 JPEG frame when video readyState >= 2', () => {
    const video = document.createElement('video');
    Object.defineProperty(video, 'readyState', { configurable: true, value: 2 });
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1920 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1080 });

    const drawImage = vi.fn();
    const toDataURL = vi.fn(() => 'data:image/jpeg;base64,scaledframe');
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage })),
      toDataURL,
    } as unknown as HTMLCanvasElement;

    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName.toLowerCase() === 'canvas') {
        return fakeCanvas;
      }
      return origCreateElement(tagName);
    });

    const preview = captureVideoThumbnail(video);
    expect(fakeCanvas.width).toBe(160);
    expect(fakeCanvas.height).toBe(90);
    expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 160, 90);
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', 0.65);
    expect(preview).toEqual({
      thumbnailDataUrl: 'data:image/jpeg;base64,scaledframe',
    });
  });

  it('falls back to poster URL when canvas toDataURL throws SecurityError and handles data/http/invalid posters', () => {
    const taintedVideo = document.createElement('video');
    taintedVideo.setAttribute('poster', 'https://cdn.example.com/poster.jpg');
    Object.defineProperty(taintedVideo, 'readyState', { configurable: true, value: 4 });
    Object.defineProperty(taintedVideo, 'videoWidth', { configurable: true, value: 1280 });
    Object.defineProperty(taintedVideo, 'videoHeight', { configurable: true, value: 720 });

    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage: vi.fn() })),
      toDataURL: vi.fn(() => {
        throw new DOMException('Tainted canvas', 'SecurityError');
      }),
    } as unknown as HTMLCanvasElement;

    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName.toLowerCase() === 'canvas') {
        return fakeCanvas;
      }
      return origCreateElement(tagName);
    });

    expect(captureVideoThumbnail(taintedVideo)).toEqual({
      posterUrl: 'https://cdn.example.com/poster.jpg',
    });

    const dataPosterVideo = document.createElement('video');
    dataPosterVideo.setAttribute('poster', 'data:image/png;base64,AAAA');
    expect(captureVideoThumbnail(dataPosterVideo)).toEqual({
      thumbnailDataUrl: 'data:image/png;base64,AAAA',
    });

    const invalidPosterVideo = document.createElement('video');
    invalidPosterVideo.setAttribute('poster', 'javascript:alert(1)');
    expect(captureVideoThumbnail(invalidPosterVideo)).toEqual({});
  });

  it('ignores non-image data: poster URLs such as data:text/html,...', () => {
    const htmlPosterVideo = document.createElement('video');
    htmlPosterVideo.setAttribute('poster', 'data:text/html,<script>alert(1)</script>');
    expect(captureVideoThumbnail(htmlPosterVideo)).toEqual({});

    const plainPosterVideo = document.createElement('video');
    plainPosterVideo.setAttribute('poster', 'data:text/plain,not-an-image');
    expect(captureVideoThumbnail(plainPosterVideo)).toEqual({});

    const uppercaseImagePoster = document.createElement('video');
    uppercaseImagePoster.setAttribute('poster', 'DATA:IMAGE/PNG;base64,BBBB');
    expect(captureVideoThumbnail(uppercaseImagePoster)).toEqual({
      thumbnailDataUrl: 'data:IMAGE/PNG;base64,BBBB',
    });
  });

  it('emits PAGE_PREVIEW_UPDATED for an already-reported video gaining a thumbnail in the same scan that discovers a new entry', () => {
    const existingVideo = document.createElement('video');
    existingVideo.setAttribute('src', 'https://cdn.example.com/existing.mp4');
    document.body.appendChild(existingVideo);

    const detector = startMediaDetector({
      doc: document,
      debounceMs: 150,
      sendMessage: sendMessageMock,
    });

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenNthCalledWith(1, {
      type: 'PAGE_MEDIA_FOUND',
      target: 'background',
      urls: ['https://cdn.example.com/existing.mp4'],
      entries: [{ url: 'https://cdn.example.com/existing.mp4' }],
      title: 'Initial Video Title',
    });

    Object.defineProperty(existingVideo, 'readyState', { configurable: true, value: 2 });
    Object.defineProperty(existingVideo, 'videoWidth', { configurable: true, value: 640 });
    Object.defineProperty(existingVideo, 'videoHeight', { configurable: true, value: 360 });
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage: vi.fn() })),
      toDataURL: vi.fn(() => 'data:image/jpeg;base64,existingthumb'),
    } as unknown as HTMLCanvasElement;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName.toLowerCase() === 'canvas') {
        return fakeCanvas;
      }
      return origCreateElement(tagName);
    });

    const newVideo = document.createElement('video');
    newVideo.setAttribute('src', 'https://cdn.example.com/new.mp4');
    document.body.appendChild(newVideo);

    detector.rescan();

    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'PAGE_MEDIA_FOUND',
      target: 'background',
      urls: ['https://cdn.example.com/new.mp4'],
      entries: [{ url: 'https://cdn.example.com/new.mp4' }],
      pagePreview: { thumbnailDataUrl: 'data:image/jpeg;base64,existingthumb' },
      title: 'Initial Video Title',
    });
    expect(sendMessageMock).toHaveBeenCalledWith({
      type: 'PAGE_PREVIEW_UPDATED',
      target: 'background',
      pagePreview: { thumbnailDataUrl: 'data:image/jpeg;base64,existingthumb' },
      entries: [
        {
          url: 'https://cdn.example.com/existing.mp4',
          thumbnailDataUrl: 'data:image/jpeg;base64,existingthumb',
        },
      ],
    });

    detector.disconnect();
  });

  it('collectPageMediaSnapshot collects entries and selects pagePreview preferring thumbnailDataUrl and larger dimensions', () => {
    const v1 = document.createElement('video');
    v1.setAttribute('src', 'https://cdn.example.com/small.mp4');
    v1.setAttribute('poster', 'https://cdn.example.com/small-poster.jpg');
    Object.defineProperty(v1, 'videoWidth', { configurable: true, value: 640 });
    Object.defineProperty(v1, 'videoHeight', { configurable: true, value: 360 });

    const v2 = document.createElement('video');
    v2.setAttribute('poster', 'https://cdn.example.com/large-poster.jpg');
    Object.defineProperty(v2, 'readyState', { configurable: true, value: 2 });
    Object.defineProperty(v2, 'videoWidth', { configurable: true, value: 1280 });
    Object.defineProperty(v2, 'videoHeight', { configurable: true, value: 720 });
    const s2 = document.createElement('source');
    s2.setAttribute('src', 'https://cdn.example.com/large.mp4');
    v2.appendChild(s2);

    document.body.appendChild(v1);
    document.body.appendChild(v2);

    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage: vi.fn() })),
      toDataURL: vi.fn(() => 'data:image/jpeg;base64,largeframe'),
    } as unknown as HTMLCanvasElement;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName.toLowerCase() === 'canvas') {
        return fakeCanvas;
      }
      return origCreateElement(tagName);
    });

    const snapshot = collectPageMediaSnapshot(document);
    expect(snapshot).toEqual({
      urls: [
        'https://cdn.example.com/small.mp4',
        'https://cdn.example.com/large.mp4',
      ],
      entries: [
        {
          url: 'https://cdn.example.com/small.mp4',
          posterUrl: 'https://cdn.example.com/small-poster.jpg',
        },
        {
          url: 'https://cdn.example.com/large.mp4',
          thumbnailDataUrl: 'data:image/jpeg;base64,largeframe',
          posterUrl: 'https://cdn.example.com/large-poster.jpg',
        },
      ],
      pagePreview: {
        thumbnailDataUrl: 'data:image/jpeg;base64,largeframe',
        posterUrl: 'https://cdn.example.com/large-poster.jpg',
      },
      title: 'Initial Video Title',
    });
  });

  it('listens for loadeddata in capture phase and emits debounced PAGE_PREVIEW_UPDATED when thumbnail becomes available', async () => {
    const video = document.createElement('video');
    video.setAttribute('src', 'https://cdn.example.com/video.mp4');
    document.body.appendChild(video);

    const detector = startMediaDetector({
      doc: document,
      debounceMs: 150,
      sendMessage: sendMessageMock,
    });

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenLastCalledWith({
      type: 'PAGE_MEDIA_FOUND',
      target: 'background',
      urls: ['https://cdn.example.com/video.mp4'],
      entries: [{ url: 'https://cdn.example.com/video.mp4' }],
      title: 'Initial Video Title',
    });

    Object.defineProperty(video, 'readyState', { configurable: true, value: 2 });
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 360 });
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage: vi.fn() })),
      toDataURL: vi.fn(() => 'data:image/jpeg;base64,decodedframe'),
    } as unknown as HTMLCanvasElement;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName.toLowerCase() === 'canvas') {
        return fakeCanvas;
      }
      return origCreateElement(tagName);
    });

    // loadeddata does not bubble; capture-phase listener on document must catch it
    video.dispatchEvent(new Event('loadeddata', { bubbles: false }));

    await vi.advanceTimersByTimeAsync(149);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(sendMessageMock).toHaveBeenLastCalledWith({
      type: 'PAGE_PREVIEW_UPDATED',
      target: 'background',
      pagePreview: { thumbnailDataUrl: 'data:image/jpeg;base64,decodedframe' },
      entries: [
        {
          url: 'https://cdn.example.com/video.mp4',
          thumbnailDataUrl: 'data:image/jpeg;base64,decodedframe',
        },
      ],
    });

    // Subsequent loadeddata with identical thumbnail should not spam PAGE_PREVIEW_UPDATED
    video.dispatchEvent(new Event('loadeddata', { bubbles: false }));
    await vi.advanceTimersByTimeAsync(200);
    expect(sendMessageMock).toHaveBeenCalledTimes(2);

    detector.disconnect();
  });

  it('focusPageVideo scrolls and briefly highlights matching or largest video, and handles CONTENT_FOCUS_VIDEO', async () => {
    expect(focusPageVideo(document)).toBe(false);

    const smallVideo = document.createElement('video');
    smallVideo.style.outline = '1px dashed gray';
    const initialOutline = smallVideo.style.outline;
    const smallSource = document.createElement('source');
    smallSource.setAttribute('src', 'https://cdn.example.com/small.mp4');
    smallVideo.appendChild(smallSource);
    const smallScroll = vi.fn();
    smallVideo.scrollIntoView = smallScroll;
    smallVideo.getBoundingClientRect = () => ({ width: 200, height: 100 } as DOMRect);

    const largeVideo = document.createElement('video');
    largeVideo.setAttribute('src', 'https://cdn.example.com/large.mp4');
    const largeScroll = vi.fn();
    largeVideo.scrollIntoView = largeScroll;
    largeVideo.getBoundingClientRect = () => ({ width: 800, height: 450 } as DOMRect);

    document.body.appendChild(smallVideo);
    document.body.appendChild(largeVideo);

    const handler = createDetectorMessageHandler(document);
    const sendResponse = vi.fn();
    handler(
      {
        type: 'CONTENT_FOCUS_VIDEO',
        target: 'content',
        url: 'https://cdn.example.com/small.mp4',
      },
      {},
      sendResponse,
    );

    expect(sendResponse).toHaveBeenCalledWith({ ok: true, focused: true });
    expect(smallScroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(smallVideo.style.outline).toContain('3px');
    expect(smallVideo.style.outline).toContain('solid');
    expect(smallVideo.style.outline.toLowerCase()).toContain('#2563eb');
    expect(largeScroll).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1500);
    expect(smallVideo.style.outline).toBe(initialOutline);

    // Without URL, picks largest video
    expect(focusPageVideo(document)).toBe(true);
    expect(largeScroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(largeVideo.style.outline).toContain('3px');

    await vi.advanceTimersByTimeAsync(1500);
    expect(largeVideo.style.outline).toBe('');
  });
});
