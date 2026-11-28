import './popup.css';
import type { RuntimeMessage } from '../shared/types.js';

chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
  if (message.target !== 'popup') {
    return false;
  }
  return false;
});
