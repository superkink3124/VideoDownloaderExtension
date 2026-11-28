import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const distDir = resolve(process.cwd(), 'dist');

function collectDistFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectDistFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }

  return files;
}

describe('MV3 build output', () => {
  it('emits valid manifest.json with manifest_version 3 and strict permissions', () => {
    const manifestPath = resolve(distDir, 'manifest.json');
    expect(existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      manifest_version: number;
      permissions?: string[];
      host_permissions?: string[];
      externally_connectable?: unknown;
      content_security_policy?: unknown;
      background?: { service_worker?: string; type?: string };
      action?: { default_popup?: string };
      content_scripts?: Array<{ matches?: string[]; js?: string[]; world?: string }>;
    };

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual([
      'webRequest',
      'downloads',
      'offscreen',
      'storage',
      'tabs',
      'declarativeNetRequest',
    ]);
    expect(manifest.host_permissions).toEqual(['<all_urls>']);
    expect(manifest.externally_connectable).toBeUndefined();
    if (manifest.content_security_policy !== undefined) {
      expect(JSON.stringify(manifest.content_security_policy)).not.toMatch(/https?:\/\/|wss?:\/\//i);
    }
    expect(manifest.background?.service_worker).toBe('background.js');
    expect(manifest.background?.type).toBe('module');
    expect(manifest.action?.default_popup).toBe('popup.html');
    expect(manifest.content_scripts?.[0]?.js).toContain('content.js');
    expect(manifest.content_scripts).toContainEqual(
      expect.objectContaining({
        matches: ['*://*.youtube.com/*'],
        js: ['youtube-main.js'],
        world: 'MAIN',
      }),
    );
  });

  it('emits all required entry scripts, html pages, stylesheet, and valid PNG icons', () => {
    const requiredFiles = [
      'background.js',
      'offscreen.js',
      'content.js',
      'youtube-main.js',
      'popup.js',
      'popup.css',
      'popup.html',
      'offscreen.html',
      'icons/icon16.png',
      'icons/icon48.png',
      'icons/icon128.png',
    ];

    for (const file of requiredFiles) {
      expect(existsSync(resolve(distDir, file)), `${file} should exist in dist/`).toBe(true);
    }

    const pngIcons = ['icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png'];
    for (const icon of pngIcons) {
      const bytes = readFileSync(resolve(distDir, icon));
      expect(bytes.length).toBeGreaterThanOrEqual(8);
      expect(Array.from(bytes.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    }
  });

  it('bundles content.js and youtube-main.js as self-contained IIFEs without static import or export statements', () => {
    const staticImportRe = /(?:^|[\n;])\s*import(?:\s|[{*'"])/;
    const staticExportRe = /(?:^|[\n;])\s*export(?:\s|[{*'"])/;

    for (const fileName of ['content.js', 'youtube-main.js']) {
      const js = readFileSync(resolve(distDir, fileName), 'utf8');
      expect(js, `${fileName} should not contain static import`).not.toMatch(staticImportRe);
      expect(js, `${fileName} should not contain static export`).not.toMatch(staticExportRe);
    }

    // Ensure minified ESM import/export forms are also detected by the regexes
    expect('import{a}from"b"').toMatch(staticImportRe);
    expect('import*as a from"b"').toMatch(staticImportRe);
    expect('import"b"').toMatch(staticImportRe);
    expect('export{a}').toMatch(staticExportRe);
    expect('export*from"b"').toMatch(staticExportRe);
  });

  it('contains no remote script tags, CDN links, or telemetry references in dist JS/HTML', () => {
    const distFiles = collectDistFiles(distDir).filter(
      (file) => file.endsWith('.js') || file.endsWith('.html'),
    );
    expect(distFiles.length).toBeGreaterThan(0);

    const forbiddenPatterns = [
      /<script[^>]+src=["']http/i,
      /unpkg\.com/i,
      /jsdelivr\.net/i,
      /cdnjs\.cloudflare\.com/i,
      /google-analytics/i,
      /googletagmanager/i,
    ];

    for (const file of distFiles) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(content, `${file} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('keeps total dist JS bundle size under 1 MB', () => {
    const jsFiles = collectDistFiles(distDir).filter((file) => file.endsWith('.js'));
    expect(jsFiles.length).toBeGreaterThan(0);

    const totalBytes = jsFiles.reduce((sum, file) => sum + statSync(file).size, 0);
    expect(totalBytes).toBeGreaterThan(0);
    expect(totalBytes).toBeLessThan(1048576);
  });
});
