import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HeaderRuleManager } from '../src/background/headerRules';

describe('HeaderRuleManager', () => {
  let activeRules: chrome.declarativeNetRequest.Rule[];
  let getSessionRulesMock: ReturnType<typeof vi.fn>;
  let updateSessionRulesMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    activeRules = [];
    getSessionRulesMock = vi.fn(async () => structuredClone(activeRules));
    updateSessionRulesMock = vi.fn(
      async (options: chrome.declarativeNetRequest.UpdateRuleOptions) => {
        if (options.removeRuleIds?.length) {
          const toRemove = new Set(options.removeRuleIds);
          activeRules = activeRules.filter((rule) => !toRemove.has(rule.id));
        }
        if (options.addRules?.length) {
          activeRules.push(...structuredClone(options.addRules));
        }
      },
    );

    vi.stubGlobal('chrome', {
      declarativeNetRequest: {
        getSessionRules: getSessionRulesMock,
        updateSessionRules: updateSessionRulesMock,
      },
    });
  });

  it('returns [] without calling updateSessionRules when neither referer nor origin is provided', async () => {
    const manager = new HeaderRuleManager();

    const ids = await manager.acquireForUrls({
      urls: ['https://cdn.example.com/master.m3u8'],
    });

    expect(ids).toEqual([]);
    expect(updateSessionRulesMock).not.toHaveBeenCalled();
  });

  it('returns [] without calling updateSessionRules when urls yield no http/https hostnames', async () => {
    const manager = new HeaderRuleManager();

    const ids = await manager.acquireForUrls({
      urls: ['blob:https://example.com/1234', 'data:video/mp4;base64,AAA', 'not a url'],
      referer: 'https://example.com/watch',
    });

    expect(ids).toEqual([]);
    expect(updateSessionRulesMock).not.toHaveBeenCalled();
  });

  it('creates a session modifyHeaders rule deduplicated by requestDomains with tabIds [-1] and explicit resourceTypes (no initiatorDomains)', async () => {
    const manager = new HeaderRuleManager();

    const ids = await manager.acquireForUrls({
      urls: [
        'https://cdn1.example.com/a/master.m3u8',
        'https://CDN1.example.com/b/seg-1.ts',
        'http://cdn2.example.net:8080/key.bin',
        'blob:https://example.com/ignored',
      ],
      referer: 'https://player.example.org/embed',
      origin: 'https://player.example.org',
    });

    expect(ids).toHaveLength(1);
    expect(Number.isInteger(ids[0]) && ids[0] > 0).toBe(true);
    expect(updateSessionRulesMock).toHaveBeenCalledTimes(1);

    const rule = activeRules[0];
    expect(rule.id).toBe(ids[0]);
    expect(rule.action).toEqual({
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'Referer', operation: 'set', value: 'https://player.example.org/embed' },
        { header: 'Origin', operation: 'set', value: 'https://player.example.org' },
      ],
    });
    expect(rule.condition).toEqual({
      requestDomains: ['cdn1.example.com', 'cdn2.example.net'],
      tabIds: [-1],
      resourceTypes: ['xmlhttprequest', 'other', 'media', 'main_frame', 'sub_frame'],
    });
    expect('initiatorDomains' in rule.condition).toBe(false);
  });

  it('generates collision-free rule IDs above existing session rules and across concurrent acquisitions', async () => {
    activeRules = [
      {
        id: 42,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: 'https://old.test/' }] },
        condition: { requestDomains: ['old.test'] },
      },
    ];

    const manager = new HeaderRuleManager();

    const [ids1, ids2] = await Promise.all([
      manager.acquireForUrls({
        urls: ['https://a.example.com/v.mp4'],
        referer: 'https://site.test/',
      }),
      manager.acquireForUrls({
        urls: ['https://b.example.com/v.mp4'],
        origin: 'https://site.test',
      }),
    ]);

    expect(ids1[0]).toBeGreaterThan(42);
    expect(ids2[0]).toBeGreaterThan(42);
    expect(ids1[0]).not.toBe(ids2[0]);
    expect(activeRules.map((r) => r.id)).toEqual([42, ids1[0], ids2[0]]);
  });

  it('releases rule IDs cleanly via updateSessionRules removeRuleIds and ignores empty release calls', async () => {
    const manager = new HeaderRuleManager();

    await manager.releaseRuleIds([]);
    expect(updateSessionRulesMock).not.toHaveBeenCalled();

    const ids = await manager.acquireForUrls({
      urls: ['https://cdn.example.com/stream.mpd'],
      referer: 'https://player.example.com/',
    });
    expect(activeRules).toHaveLength(1);

    await manager.releaseRuleIds([...ids, ...ids]);
    expect(activeRules).toHaveLength(0);
    expect(updateSessionRulesMock).toHaveBeenLastCalledWith({
      removeRuleIds: ids,
    });
  });
});
