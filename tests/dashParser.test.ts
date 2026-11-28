import { describe, expect, it } from 'vitest';
import {
  buildDashTrackPlan,
  inspectDashManifest,
} from '../src/lib/dashParser';

const BASE_URL = 'https://cdn.example.com/dash/manifest.mpd';

describe('dashParser', () => {
  it('parses static MPD with SegmentTemplate, sorts video variants, and pairs best audio', () => {
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <SegmentTemplate initialization="video/$RepresentationID$/init.mp4" media="video/$RepresentationID$/seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="360p" bandwidth="800000" width="640" height="360"/>
      <Representation id="1080p" bandwidth="4000000" width="1920" height="1080"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2" lang="en">
      <SegmentTemplate initialization="audio/$RepresentationID$/init.mp4" media="audio/$RepresentationID$/seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="aud-low" bandwidth="64000"/>
      <Representation id="aud-high" bandwidth="192000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const inspected = inspectDashManifest(mpd, BASE_URL);
    expect(inspected.isLive).toBe(false);
    expect(inspected.isDrm).toBe(false);
    expect(inspected.error).toBeUndefined();
    expect(inspected.variants).toHaveLength(2);

    expect(inspected.variants[0]).toMatchObject({
      id: '1080p',
      height: 1080,
      width: 1920,
      bandwidth: 4000000,
      container: 'fmp4',
      supported: true,
    });
    expect(inspected.variants[0].audioUrl).toContain('aud-high');
    expect(inspected.variants[1]).toMatchObject({
      id: '360p',
      height: 360,
      supported: true,
    });

    const plan = buildDashTrackPlan(mpd, BASE_URL, '1080p');
    expect(plan).toEqual({
      container: 'fmp4',
      videoInitUrl: 'https://cdn.example.com/dash/video/1080p/init.mp4',
      videoSegmentUrls: [
        'https://cdn.example.com/dash/video/1080p/seg-1.m4s',
        'https://cdn.example.com/dash/video/1080p/seg-2.m4s',
      ],
      audioInitUrl: 'https://cdn.example.com/dash/audio/aud-high/init.mp4',
      audioSegmentUrls: [
        'https://cdn.example.com/dash/audio/aud-high/seg-1.m4s',
        'https://cdn.example.com/dash/audio/aud-high/seg-2.m4s',
      ],
    });
  });

  it('supports SegmentList and SegmentBase MPDs', () => {
    const segmentListMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="v720" bandwidth="2000000" width="1280" height="720">
        <SegmentList timescale="1000" duration="2000">
          <Initialization sourceURL="v720/init.mp4"/>
          <SegmentURL media="v720/1.m4s"/>
          <SegmentURL media="v720/2.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
      <Representation id="a128" bandwidth="128000">
        <SegmentList timescale="1000" duration="2000">
          <Initialization sourceURL="a128/init.mp4"/>
          <SegmentURL media="a128/1.m4s"/>
          <SegmentURL media="a128/2.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const listInspected = inspectDashManifest(segmentListMpd, BASE_URL);
    expect(listInspected.variants[0]).toMatchObject({
      id: 'v720',
      container: 'fmp4',
      supported: true,
    });

    const listPlan = buildDashTrackPlan(segmentListMpd, BASE_URL, 'v720');
    expect(listPlan).toEqual({
      container: 'fmp4',
      videoInitUrl: 'https://cdn.example.com/dash/v720/init.mp4',
      videoSegmentUrls: [
        'https://cdn.example.com/dash/v720/1.m4s',
        'https://cdn.example.com/dash/v720/2.m4s',
      ],
      audioInitUrl: 'https://cdn.example.com/dash/a128/init.mp4',
      audioSegmentUrls: [
        'https://cdn.example.com/dash/a128/1.m4s',
        'https://cdn.example.com/dash/a128/2.m4s',
      ],
    });

    const segmentBaseMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="vbase" bandwidth="1500000" width="1280" height="720">
        <BaseURL>media/video.mp4</BaseURL>
        <SegmentBase>
          <Initialization range="0-650"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
      <Representation id="abase" bandwidth="128000">
        <BaseURL>media/audio.m4a</BaseURL>
        <SegmentBase>
          <Initialization range="0-512"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const basePlan = buildDashTrackPlan(segmentBaseMpd, BASE_URL, 'vbase');
    expect(basePlan).toEqual({
      container: 'fmp4',
      videoInitUrl: undefined,
      videoSegmentUrls: ['https://cdn.example.com/dash/media/video.mp4'],
      audioInitUrl: undefined,
      audioSegmentUrls: ['https://cdn.example.com/dash/media/audio.m4a'],
    });
  });

  it('prefers fMP4 representations over WebM when both exist', () => {
    const mixedMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/webm" codecs="vp9">
      <SegmentTemplate initialization="webm/$RepresentationID$/init.webm" media="webm/$RepresentationID$/seg-$Number$.webm" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v-webm-1080" bandwidth="3500000" width="1920" height="1080"/>
    </AdaptationSet>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <SegmentTemplate initialization="mp4/$RepresentationID$/init.mp4" media="mp4/$RepresentationID$/seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v-mp4-720" bandwidth="2000000" width="1280" height="720"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/webm" codecs="opus">
      <SegmentTemplate initialization="webm/$RepresentationID$/init.webm" media="webm/$RepresentationID$/seg-$Number$.webm" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="a-webm" bandwidth="160000"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
      <SegmentTemplate initialization="mp4/$RepresentationID$/init.mp4" media="mp4/$RepresentationID$/seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="a-mp4" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const inspected = inspectDashManifest(mixedMpd, BASE_URL);
    expect(inspected.variants.length).toBeGreaterThanOrEqual(1);
    expect(inspected.variants[0]).toMatchObject({
      id: 'v-mp4-720',
      container: 'fmp4',
      supported: true,
    });
    expect(inspected.variants[0].audioUrl).toContain('a-mp4');

    const plan = buildDashTrackPlan(mixedMpd, BASE_URL, 'v-mp4-720');
    expect(plan.container).toBe('fmp4');
    expect(plan.audioInitUrl).toContain('a-mp4');
  });

  it('marks split WebM-only video+audio pairs as unsupported and throws in buildDashTrackPlan', () => {
    const splitWebmMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/webm" codecs="vp9">
      <SegmentTemplate initialization="v/init.webm" media="v/seg-$Number$.webm" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v-webm" bandwidth="2500000" width="1280" height="720"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/webm" codecs="opus">
      <SegmentTemplate initialization="a/init.webm" media="a/seg-$Number$.webm" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="a-webm" bandwidth="128000"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const inspected = inspectDashManifest(splitWebmMpd, BASE_URL);
    expect(inspected.isLive).toBe(false);
    expect(inspected.isDrm).toBe(false);
    expect(inspected.variants).toHaveLength(1);
    expect(inspected.variants[0].supported).toBe(false);
    expect(inspected.variants[0].container).toBe('webm');
    expect(inspected.variants[0].unsupportedReason).toContain('WebM');

    expect(() => buildDashTrackPlan(splitWebmMpd, BASE_URL, 'v-webm')).toThrow(
      /WebM/,
    );
  });

  it('allows single-track .webm directly', () => {
    const singleTrackWebmMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/webm" codecs="vp9,opus">
      <Representation id="webm-single" bandwidth="2200000" width="1280" height="720">
        <BaseURL>clips/movie.webm</BaseURL>
        <SegmentBase/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const inspected = inspectDashManifest(singleTrackWebmMpd, BASE_URL);
    expect(inspected.isLive).toBe(false);
    expect(inspected.isDrm).toBe(false);
    expect(inspected.variants).toHaveLength(1);
    expect(inspected.variants[0]).toMatchObject({
      id: 'webm-single',
      container: 'webm',
      supported: true,
    });
    expect(inspected.variants[0].audioUrl).toBeUndefined();

    const plan = buildDashTrackPlan(singleTrackWebmMpd, BASE_URL, 'webm-single');
    expect(plan).toEqual({
      container: 'webm',
      videoInitUrl: undefined,
      videoSegmentUrls: ['https://cdn.example.com/dash/clips/movie.webm'],
      audioInitUrl: undefined,
      audioSegmentUrls: [],
    });
  });

  it('rejects type="dynamic" live manifests', () => {
    const dynamicMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" minimumUpdatePeriod="PT2S" availabilityStartTime="2026-01-01T00:00:00Z" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const inspected = inspectDashManifest(dynamicMpd, BASE_URL);
    expect(inspected.isLive).toBe(true);
    expect(inspected.variants).toEqual([]);
    expect(inspected.error).toMatch(/live/i);

    expect(() => buildDashTrackPlan(dynamicMpd, BASE_URL, 'v1')).toThrow(
      /live/i,
    );
  });

  it('rejects ContentProtection DRM manifests', () => {
    const drmMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const inspected = inspectDashManifest(drmMpd, BASE_URL);
    expect(inspected.isDrm).toBe(true);
    expect(inspected.variants).toEqual([]);
    expect(inspected.error).toMatch(/DRM/i);

    expect(() => buildDashTrackPlan(drmMpd, BASE_URL, 'v1')).toThrow(/DRM/i);
  });

  it('parses ISO-8601 MPD@mediaPresentationDuration into durationSeconds', () => {
    const mpdMinutesSeconds = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4M43.2S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`;
    expect(inspectDashManifest(mpdMinutesSeconds, BASE_URL).durationSeconds).toBe(283.2);

    const mpdHours = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1H2M3S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`;
    expect(inspectDashManifest(mpdHours, BASE_URL).durationSeconds).toBe(3723);

    const mpdDays = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="P0DT0H1M30.5S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`;
    expect(inspectDashManifest(mpdDays, BASE_URL).durationSeconds).toBe(90.5);

    const mpdNoDuration = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s" timescale="1000" duration="2000" startNumber="1"/>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`;
    expect(inspectDashManifest(mpdNoDuration, BASE_URL).durationSeconds).toBeUndefined();
  });
});
