// The extension-only edition's service worker: the translator first, then the same background.js as the desktop one.
import './gateway.ts';
import '../extension/background.js';

const setup = () => chrome.tabs.create({ url: chrome.runtime.getURL('setup.html') });
chrome.runtime.onInstalled.addListener(({ reason }) => reason === 'install' && setup());
chrome.action.onClicked.addListener(setup);
