const SESSION_RULE_RESOURCE_TYPES: `${chrome.declarativeNetRequest.ResourceType}`[] = [
  'xmlhttprequest',
  'other',
  'media',
  'main_frame',
  'sub_frame',
];

export interface DeclarativeNetRequestLike {
  getSessionRules?: () => Promise<chrome.declarativeNetRequest.Rule[]>;
  updateSessionRules: (options: chrome.declarativeNetRequest.UpdateRuleOptions) => Promise<void>;
}

export interface AcquireHeaderRulesOptions {
  urls: string[];
  referer?: string;
  origin?: string;
}

function getDnrApi(override?: DeclarativeNetRequestLike): DeclarativeNetRequestLike {
  return override ?? chrome.declarativeNetRequest;
}

function extractUniqueHttpDomains(urls: string[]): string[] {
  const domains = new Set<string>();
  for (const rawUrl of urls) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        continue;
      }
      const hostname = parsed.hostname.trim().toLowerCase();
      if (hostname) {
        domains.add(hostname);
      }
    } catch {
      // Ignore malformed URLs.
    }
  }
  return Array.from(domains);
}

/**
 * Manages temporary session-scoped `declarativeNetRequest` `modifyHeaders` rules
 * for offscreen and direct download requests (`tabIds: [-1]`, no `initiatorDomains`).
 */
export class HeaderRuleManager {
  private readonly dnrOverride?: DeclarativeNetRequestLike;
  private queue: Promise<unknown> = Promise.resolve();
  private nextRuleId = 1;

  constructor(deps?: { dnr?: DeclarativeNetRequestLike }) {
    this.dnrOverride = deps?.dnr;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async acquireForUrls(opts: AcquireHeaderRulesOptions): Promise<number[]> {
    const requestHeaders: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [];
    const referer = opts.referer?.trim();
    const origin = opts.origin?.trim();

    if (referer) {
      requestHeaders.push({ header: 'Referer', operation: 'set', value: referer });
    }
    if (origin) {
      requestHeaders.push({ header: 'Origin', operation: 'set', value: origin });
    }
    if (requestHeaders.length === 0) {
      return [];
    }

    const requestDomains = extractUniqueHttpDomains(opts.urls);
    if (requestDomains.length === 0) {
      return [];
    }

    return this.enqueue(async () => {
      const dnr = getDnrApi(this.dnrOverride);
      const existingRules = dnr.getSessionRules ? await dnr.getSessionRules() : [];
      let maxExistingId = 0;
      for (const rule of existingRules) {
        if (Number.isInteger(rule.id) && rule.id > maxExistingId) {
          maxExistingId = rule.id;
        }
      }

      if (this.nextRuleId <= maxExistingId) {
        this.nextRuleId = maxExistingId + 1;
      }
      const ruleId = this.nextRuleId;
      this.nextRuleId += 1;

      const rule: chrome.declarativeNetRequest.Rule = {
        id: ruleId,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders,
        },
        condition: {
          requestDomains,
          tabIds: [-1],
          resourceTypes: [...SESSION_RULE_RESOURCE_TYPES],
        },
      };

      await dnr.updateSessionRules({ addRules: [rule] });
      return [ruleId];
    });
  }

  async releaseRuleIds(ruleIds: number[]): Promise<void> {
    const uniqueIds = Array.from(
      new Set(ruleIds.filter((id) => Number.isInteger(id) && id > 0)),
    );
    if (uniqueIds.length === 0) {
      return;
    }

    await this.enqueue(async () => {
      const dnr = getDnrApi(this.dnrOverride);
      await dnr.updateSessionRules({ removeRuleIds: uniqueIds });
    });
  }
}
