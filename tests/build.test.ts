import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const distDir = resolve(process.cwd(), 'dist');

describe('MV3 build output', () => {
  it('emits valid manifest.json with manifest_version 3', () => {
    const manifestPath = resolve(distDir, 'manifest.json');
    expect(existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      manifest_version: number;
      background?: { service_worker?: string; type?: string };
      action?: { default_popup?: string };
      content_scripts?: Array<{ js?: string[] }>;
    };

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.background?.service_worker).toBe('background.js');
    expect(manifest.background?.type).toBe('module');
    expect(manifest.action?.default_popup).toBe('popup.html');
    expect(manifest.content_scripts?.[0]?.js).toContain('content.js');
  });

  it('emits all required entry scripts, html pages, stylesheet, and icons', () => {
    const requiredFiles = [
      'background.js',
      'offscreen.js',
      'content.js',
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
  });

  it('bundles content.js as classic script without ESM import statements', () => {
    const contentJs = readFileSync(resolve(distDir, 'content.js'), 'utf8');
    expect(contentJs).not.toMatch(/(?:^|\n)\s*import\s+/);
  });
});
