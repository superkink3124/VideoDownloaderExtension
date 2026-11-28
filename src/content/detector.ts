import type { RuntimeMessage } from '../shared/types.js';

function notifyTitle(): void {
  const message: RuntimeMessage = {
    type: 'PAGE_TITLE_UPDATED',
    target: 'background',
    title: document.title,
  };
  void chrome.runtime.sendMessage(message).catch(() => undefined);
}

if (document.readyState === 'complete' || document.readyState === 'interactive') {
  notifyTitle();
}
