import type { RuntimeMessage } from '../shared/types.js';

chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
  if (message.target !== 'offscreen') {
    return false;
  }
  return false;
});
