/**
 * Content scripts share the extension's id, so the id alone does not prove a message came from the
 * extension's own code. A content script always carries its tab and the page's URL; privileged
 * messages are accepted only from the side panel, settings, offscreen document and service worker.
 */
export function fromExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  return !sender.tab || sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`) === true;
}
