// The key that opens the panel's data. It arrives in the address, after the #,
// and is taken out of it at once: an address bar ends up in screenshots and in
// links people copy. It then lives as long as this tab does.

const NAME = 'stoxastic-key';
const channel = new BroadcastChannel(NAME);

export const key = () => sessionStorage.getItem(NAME) ?? '';

/** Take a key out of the address, when one is there. Returns whether there was. */
export function takeKey(): boolean {
  const given = /^#([\w-]{20,})$/.exec(location.hash)?.[1];
  if (!given) return false;
  sessionStorage.setItem(NAME, given);
  history.replaceState(history.state, '', location.pathname + location.search);
  return true;
}

/** A link opened in a new tab has no key. Another open tab of this same panel can hand it over. */
export function borrowKey(): Promise<void> {
  if (key()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      channel.removeEventListener('message', heard);
      resolve();
    };
    const heard = (event: MessageEvent) => {
      if (typeof event.data?.key !== 'string') return;
      sessionStorage.setItem(NAME, event.data.key);
      done();
    };
    channel.addEventListener('message', heard);
    channel.postMessage('key?');
    setTimeout(done, 250);
  });
}

channel.addEventListener('message', (event) => {
  if (event.data === 'key?' && key()) channel.postMessage({ key: key() });
});
