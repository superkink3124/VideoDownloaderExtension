import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureVideoThumbnail,
  collectMediaUrls,
  collectPageMediaSnapshot,
  createDetectorMessageHandler,
  focusPageVideo,
  startMediaDetector,
} from '../src/content/detector';
import { startYouTubeMainBridge } from '../src/content/youtubeMain';
import type { RuntimeMessage } from '../src/shared/types';

function setTestPageUrl(url: string): void {
  const happyWin = window as unknown as {
    happyDOM?: { setURL: (nextUrl: string) => void };
  };
  if (happyWin.happyDOM?.setURL) {
    happyWin.happyDOM.setURL(url);
    return;
  }
  window.history.pushState({}, '', url);
}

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

  it('captures finite positive video.duration onto VideoPreviewMedia and PageMediaEntry and updates on loadedmetadata/durationchange', async () => {
    const video = document.createElement('video');
    video.setAttribute('src', 'https://cdn.example.com/timed.mp4');
    document.body.appendChild(video);

    const detector = startMediaDetector({
      doc: document,
      debounceMs: 150,
      sendMessage: sendMessageMock,
    });

    expect(sendMessageMock).toHaveBeenCalledTimes(1);

    Object.defineProperty(video, 'duration', { configurable: true, value: 283.5 });
    expect(captureVideoThumbnail(video)).toEqual({ durationSeconds: 283.5 });

    video.dispatchEvent(new Event('loadedmetadata', { bubbles: false }));
    await vi.advanceTimersByTimeAsync(150);

    expect(sendMessageMock).toHaveBeenLastCalledWith({
      type: 'PAGE_PREVIEW_UPDATED',
      target: 'background',
      pagePreview: { durationSeconds: 283.5 },
      entries: [
        {
          url: 'https://cdn.example.com/timed.mp4',
          durationSeconds: 283.5,
        },
      ],
    });

    Object.defineProperty(video, 'duration', { configurable: true, value: 300 });
    video.dispatchEvent(new Event('durationchange', { bubbles: false }));
    await vi.advanceTimersByTimeAsync(150);

    expect(sendMessageMock).toHaveBeenLastCalledWith({
      type: 'PAGE_PREVIEW_UPDATED',
      target: 'background',
      pagePreview: { durationSeconds: 300 },
      entries: [
        {
          url: 'https://cdn.example.com/timed.mp4',
          durationSeconds: 300,
        },
      ],
    });

    // Ignores Infinity / NaN / <= 0 durations
    Object.defineProperty(video, 'duration', { configurable: true, value: Number.POSITIVE_INFINITY });
    expect(captureVideoThumbnail(video)).toEqual({});
    Object.defineProperty(video, 'duration', { configurable: true, value: 0 });
    expect(captureVideoThumbnail(video)).toEqual({});

    detector.disconnect();
  });

  it('uses YouTube URL/video-id thumbnail before og:image, and falls back to overlay or meta/link thumbnails when poster is absent', () => {
    // Generic site with og:image
    document.head.innerHTML = `
      <title>Generic Site</title>
      <meta property="og:image" content="https://site.example.com/og-thumb.jpg" />
      <meta name="twitter:image" content="https://site.example.com/tw-thumb.jpg" />
    `;
    document.body.innerHTML = `<video src="https://cdn.example.com/clip.mp4"></video>`;

    expect(collectPageMediaSnapshot(document).pagePreview).toEqual({
      posterUrl: 'https://site.example.com/og-thumb.jpg',
    });

    // .ytp-cued-thumbnail-overlay-image takes precedence over meta tags when not on watch/shorts URL
    document.body.innerHTML = `
      <div class="ytp-cued-thumbnail-overlay-image" style="background-image: url(&quot;https://i.ytimg.com/vi/overlay99/maxresdefault.jpg&quot;);"></div>
      <video src="blob:https://example.com/mse"></video>
    `;
    expect(collectPageMediaSnapshot(document).pagePreview).toEqual({
      posterUrl: 'https://i.ytimg.com/vi/overlay99/maxresdefault.jpg',
    });

    // YouTube watch URL overrides stale <meta og:image> and stale overlay image
    const prevHref = window.location.href;
    setTestPageUrl('https://www.youtube.com/watch?v=freshVideo1');
    try {
      expect(collectPageMediaSnapshot(document).pagePreview).toEqual({
        posterUrl: 'https://i.ytimg.com/vi/freshVideo1/hqdefault.jpg',
      });

      setTestPageUrl('https://www.youtube.com/shorts/shortVid22');
      expect(collectPageMediaSnapshot(document).pagePreview).toEqual({
        posterUrl: 'https://i.ytimg.com/vi/shortVid22/hqdefault.jpg',
      });
    } finally {
      setTestPageUrl(prevHref);
    }

    // Fallback to link[itemprop="thumbnailUrl"] and link[rel="image_src"]
    document.head.innerHTML = `
      <title>Itemprop Page</title>
      <link itemprop="thumbnailUrl" href="https://cdn.example.com/itemprop.jpg" />
      <link rel="image_src" href="https://cdn.example.com/imagesrc.jpg" />
    `;
    document.body.innerHTML = `<video src="blob:https://example.com/mse"></video>`;
    expect(collectPageMediaSnapshot(document).pagePreview).toEqual({
      posterUrl: 'https://cdn.example.com/itemprop.jpg',
    });
  });

  it('resets reported state across non-hash SPA navigations (yt-navigate-finish & popstate) while ignoring hash-only changes', async () => {
    const prevHref = window.location.href;
    setTestPageUrl('https://app.example.com/video/1');
    try {
      document.head.innerHTML = '<title>Video 1</title>';
      document.body.innerHTML = `<video src="https://cdn.example.com/shared.mp4"></video>`;

      const detector = startMediaDetector({
        doc: document,
        debounceMs: 100,
        sendMessage: sendMessageMock,
      });
      expect(sendMessageMock).toHaveBeenCalledTimes(1);

      // Hash-only URL change must NOT reset or re-emit shared.mp4
      window.history.pushState({}, '', 'https://app.example.com/video/1#t=42');
      window.dispatchEvent(new Event('popstate'));
      await vi.advanceTimersByTimeAsync(120);
      expect(sendMessageMock).toHaveBeenCalledTimes(1);

      // Real SPA navigation resets reportedUrls/title/preview and re-emits even for the same video URL
      window.history.pushState({}, '', 'https://app.example.com/video/2');
      document.title = 'Video 2';
      window.dispatchEvent(new Event('yt-navigate-finish'));
      await vi.advanceTimersByTimeAsync(120);

      expect(sendMessageMock).toHaveBeenCalledTimes(2);
      expect(sendMessageMock).toHaveBeenLastCalledWith({
        type: 'PAGE_MEDIA_FOUND',
        target: 'background',
        urls: ['https://cdn.example.com/shared.mp4'],
        entries: [{ url: 'https://cdn.example.com/shared.mp4' }],
        title: 'Video 2',
      });

      detector.disconnect();
    } finally {
      setTestPageUrl(prevHref);
    }
  });

  it('listens to validated vde-yt-player window messages and emits PAGE_MEDIA_FOUND with youtubeData and pagePreview', async () => {
    const prevHref = window.location.href;
    setTestPageUrl('https://www.youtube.com/watch?v=ytVid123');
    try {
      document.head.innerHTML = '<title>YouTube Watch</title>';
      document.body.innerHTML = `<video src="blob:https://www.youtube.com/mse"></video>`;

      const detector = startMediaDetector({
        doc: document,
        debounceMs: 100,
        sendMessage: sendMessageMock,
      });

      // Ignore spoofed messages from another source
      window.dispatchEvent(
        new MessageEvent('message', {
          source: null,
          data: {
            source: 'vde-yt-player',
            payload: {
              videoDetails: { videoId: 'ytVid123', title: 'Spoofed' },
            },
          },
        }),
      );
      expect(
        sendMessageMock.mock.calls.some((call) => call[0].type === 'PAGE_MEDIA_FOUND'),
      ).toBe(false);

      // Valid message from window emits PAGE_MEDIA_FOUND with parsed youtubeData and pagePreview
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: {
            source: 'vde-yt-player',
            payload: {
              videoDetails: {
                videoId: 'ytVid123',
                title: 'Real YT Video',
                lengthSeconds: '185',
                thumbnail: {
                  thumbnails: [
                    { url: 'https://i.ytimg.com/vi/ytVid123/maxresdefault.jpg', width: 1280, height: 720 },
                  ],
                },
              },
              streamingData: {
                formats: [
                  {
                    itag: 18,
                    url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
                    mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                    width: 640,
                    height: 360,
                    qualityLabel: '360p',
                  },
                ],
              },
            },
          },
        }),
      );

      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'PAGE_MEDIA_FOUND',
          target: 'background',
          title: 'Real YT Video',
          pagePreview: {
            posterUrl: 'https://i.ytimg.com/vi/ytVid123/maxresdefault.jpg',
            durationSeconds: 185,
          },
          youtubeData: expect.objectContaining({
            videoId: 'ytVid123',
            title: 'Real YT Video',
            durationSeconds: 185,
            thumbnailUrl: 'https://i.ytimg.com/vi/ytVid123/maxresdefault.jpg',
            cipheredOnly: false,
          }),
        }),
      );

      detector.disconnect();
    } finally {
      setTestPageUrl(prevHref);
    }
  });

  it('youtubeMain bridge reads matching ytInitialPlayerResponse or movie_player.getPlayerResponse() across SPA navigation with retry', async () => {
    const prevHref = window.location.href;
    const postMessageSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const mutableWin = window as unknown as { ytInitialPlayerResponse?: unknown };
    const prevYtInitial = mutableWin.ytInitialPlayerResponse;

    try {
      setTestPageUrl('https://www.youtube.com/watch?v=initVid1');
      mutableWin.ytInitialPlayerResponse = {
        videoDetails: { videoId: 'initVid1', title: 'Initial YT' },
        streamingData: { formats: [{ itag: 18, url: 'https://rr1.googlevideo.com/18' }] },
      };

      const bridge = startYouTubeMainBridge({
        doc: document,
        win: window,
        retryDelaysMs: [100, 300],
      });

      expect(postMessageSpy).toHaveBeenCalledTimes(1);
      expect(postMessageSpy).toHaveBeenLastCalledWith(
        {
          source: 'vde-yt-player',
          payload: expect.objectContaining({
            videoDetails: expect.objectContaining({ videoId: 'initVid1', title: 'Initial YT' }),
          }),
        },
        '*',
      );

      // Navigate SPA to second video: movie_player initially returns stale initVid1, then updates after retry
      let currentPlayerId = 'initVid1';
      const playerDiv = document.createElement('div');
      playerDiv.id = 'movie_player';
      (playerDiv as unknown as { getPlayerResponse: () => unknown }).getPlayerResponse = () => ({
        videoDetails: { videoId: currentPlayerId, title: `Video ${currentPlayerId}` },
        streamingData: { formats: [{ itag: 18, url: `https://rr1.googlevideo.com/${currentPlayerId}` }] },
      });
      document.body.appendChild(playerDiv);

      window.history.pushState({}, '', 'https://www.youtube.com/watch?v=nextVid2');
      window.dispatchEvent(new Event('yt-navigate-finish'));

      // Must NOT post stale initVid1 (from movie_player or ytInitialPlayerResponse) for nextVid2
      expect(postMessageSpy).toHaveBeenCalledTimes(1);

      // Update movie_player before retry timer fires
      currentPlayerId = 'nextVid2';
      await vi.advanceTimersByTimeAsync(100);

      expect(postMessageSpy).toHaveBeenCalledTimes(2);
      expect(postMessageSpy).toHaveBeenLastCalledWith(
        {
          source: 'vde-yt-player',
          payload: expect.objectContaining({
            videoDetails: expect.objectContaining({ videoId: 'nextVid2' }),
          }),
        },
        '*',
      );

      bridge.disconnect();
    } finally {
      mutableWin.ytInitialPlayerResponse = prevYtInitial;
      setTestPageUrl(prevHref);
    }
  });

  it('ignores vde-yt-player messages on non-YouTube pages and ignores ytd-watch-flexy outside YouTube watch/shorts paths', () => {
    const prevHref = window.location.href;
    try {
      setTestPageUrl('https://evil.example.com/fake-youtube');
      document.head.innerHTML = '<title>Third Party</title>';
      document.body.innerHTML = `
        <ytd-watch-flexy video-id="spoofVid1"></ytd-watch-flexy>
        <video src="blob:https://evil.example.com/1"></video>
      `;

      // Non-YouTube page must NOT use ytd-watch-flexy fallback thumbnail
      expect(collectPageMediaSnapshot(document).pagePreview).toBeUndefined();

      const detector = startMediaDetector({
        doc: document,
        debounceMs: 100,
        sendMessage: sendMessageMock,
      });

      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: {
            source: 'vde-yt-player',
            payload: {
              videoDetails: { videoId: 'spoofVid1', title: 'Spoofed YT' },
              streamingData: {
                formats: [{ itag: 18, url: 'https://evil.example.com/evil.mp4', mimeType: 'video/mp4' }],
              },
            },
          },
        }),
      );

      expect(
        sendMessageMock.mock.calls.some(
          (call) => call[0].type === 'PAGE_MEDIA_FOUND' && 'youtubeData' in call[0],
        ),
      ).toBe(false);

      // YouTube home `/` must also NOT extract stale ytd-watch-flexy[video-id]
      setTestPageUrl('https://www.youtube.com/');
      expect(collectPageMediaSnapshot(document).pagePreview).toBeUndefined();

      detector.disconnect();
    } finally {
      setTestPageUrl(prevHref);
    }
  });

  it('preserves high-res YouTube thumbnail from vde-yt-player during subsequent loadedmetadata/durationchange scans', async () => {
    const prevHref = window.location.href;
    setTestPageUrl('https://www.youtube.com/watch?v=hdVid99');
    try {
      document.head.innerHTML = '<title>HD Video</title>';
      document.body.innerHTML = `<video src="blob:https://www.youtube.com/mse"></video>`;
      const video = document.querySelector('video')!;

      const detector = startMediaDetector({
        doc: document,
        debounceMs: 100,
        sendMessage: sendMessageMock,
      });

      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: {
            source: 'vde-yt-player',
            payload: {
              videoDetails: {
                videoId: 'hdVid99',
                title: 'HD Video',
                lengthSeconds: '120',
                thumbnail: {
                  thumbnails: [
                    { url: 'https://i.ytimg.com/vi/hdVid99/maxresdefault.jpg', width: 1280, height: 720 },
                  ],
                },
              },
              streamingData: {
                formats: [{ itag: 18, url: 'https://rr1.googlevideo.com/18', mimeType: 'video/mp4' }],
              },
            },
          },
        }),
      );

      Object.defineProperty(video, 'duration', { configurable: true, value: 120.4 });
      video.dispatchEvent(new Event('loadedmetadata', { bubbles: false }));
      await vi.advanceTimersByTimeAsync(120);

      const previewUpdates = sendMessageMock.mock.calls
        .map((call) => call[0])
        .filter((msg) => msg.type === 'PAGE_PREVIEW_UPDATED');
      const latestUpdate = previewUpdates[previewUpdates.length - 1];
      expect(latestUpdate).toEqual({
        type: 'PAGE_PREVIEW_UPDATED',
        target: 'background',
        pagePreview: {
          posterUrl: 'https://i.ytimg.com/vi/hdVid99/maxresdefault.jpg',
          durationSeconds: 120.4,
        },
      });

      detector.disconnect();
    } finally {
      setTestPageUrl(prevHref);
    }
  });

  it('youtubeMain bridge also reads #shorts-player.getPlayerResponse() on Shorts URLs', () => {
    const prevHref = window.location.href;
    const postMessageSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    try {
      setTestPageUrl('https://www.youtube.com/shorts/shortOnly77');
      const shortsDiv = document.createElement('div');
      shortsDiv.id = 'shorts-player';
      (shortsDiv as unknown as { getPlayerResponse: () => unknown }).getPlayerResponse = () => ({
        videoDetails: { videoId: 'shortOnly77', title: 'Shorts Clip' },
        streamingData: {
          formats: [{ itag: 18, url: 'https://rr1.googlevideo.com/shortOnly77', mimeType: 'video/mp4' }],
        },
      });
      document.body.appendChild(shortsDiv);

      const bridge = startYouTubeMainBridge({
        doc: document,
        win: window,
        retryDelaysMs: [100],
      });

      expect(postMessageSpy).toHaveBeenCalledWith(
        {
          source: 'vde-yt-player',
          payload: expect.objectContaining({
            videoDetails: expect.objectContaining({ videoId: 'shortOnly77', title: 'Shorts Clip' }),
          }),
        },
        '*',
      );
      bridge.disconnect();
    } finally {
      setTestPageUrl(prevHref);
    }
  });

  it('youtubeMain bridge re-posts vde-yt-player when revisiting the same video after SPA navigation to Home', () => {
    const prevHref = window.location.href;
    const postMessageSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    try {
      setTestPageUrl('https://www.youtube.com/watch?v=revisitVidA');
      let currentPlayerResponse: unknown = {
        videoDetails: { videoId: 'revisitVidA', title: 'Revisit Video A' },
        streamingData: {
          formats: [{ itag: 18, url: 'https://rr1.googlevideo.com/revisitVidA', mimeType: 'video/mp4' }],
        },
      };
      const playerDiv = document.createElement('div');
      playerDiv.id = 'movie_player';
      (playerDiv as unknown as { getPlayerResponse: () => unknown }).getPlayerResponse = () =>
        currentPlayerResponse;
      document.body.appendChild(playerDiv);

      const bridge = startYouTubeMainBridge({
        doc: document,
        win: window,
        retryDelaysMs: [100],
      });

      expect(postMessageSpy).toHaveBeenCalledTimes(1);

      // Navigate SPA to Home `/` where no video player response is active
      currentPlayerResponse = null;
      window.history.pushState({}, '', 'https://www.youtube.com/');
      window.dispatchEvent(new Event('yt-navigate-finish'));
      expect(postMessageSpy).toHaveBeenCalledTimes(1);

      // Revisit the exact same `/watch?v=revisitVidA` URL
      currentPlayerResponse = {
        videoDetails: { videoId: 'revisitVidA', title: 'Revisit Video A' },
        streamingData: {
          formats: [{ itag: 18, url: 'https://rr1.googlevideo.com/revisitVidA', mimeType: 'video/mp4' }],
        },
      };
      window.history.pushState({}, '', 'https://www.youtube.com/watch?v=revisitVidA');
      window.dispatchEvent(new Event('yt-navigate-finish'));

      expect(postMessageSpy).toHaveBeenCalledTimes(2);
      expect(postMessageSpy).toHaveBeenLastCalledWith(
        {
          source: 'vde-yt-player',
          payload: expect.objectContaining({
            videoDetails: expect.objectContaining({ videoId: 'revisitVidA', title: 'Revisit Video A' }),
          }),
        },
        '*',
      );

      bridge.disconnect();
    } finally {
      setTestPageUrl(prevHref);
    }
  });
});
