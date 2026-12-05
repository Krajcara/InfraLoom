'use strict';

// Discord and Slack read text between two colons as an emoji code: in a MAC address such as a8:16:9d:ba:47:c0 the
// ":ba:" becomes the flag of Bosnia and Herzegovina, in d2:af:27:14:f8:8b the ":af:" the flag of Afghanistan.
// Before a message goes to those chats, MAC addresses are put in `code` (where no emoji is drawn and the address can
// still be copied as it is), and any other ":word:" outside code gets an invisible zero-width space after the first
// colon. Links (https://) and times (17:55) are left as they are.

const MAC_RE = /(?<![0-9A-Fa-f:`-])(?:[0-9A-Fa-f]{2}([:-]))(?:[0-9A-Fa-f]{2}\1){4}[0-9A-Fa-f]{2}(?![0-9A-Fa-f:`-])/g;
const SHORTCODE_COLON_RE = /:(?=[A-Za-z0-9_+-]+:)/g;
const ZWSP = '​';

function forChat(message) {
  const text = String(message ?? '').replace(MAC_RE, (mac) => `\`${mac}\``);
  // Only the parts outside `code` need the invisible space.
  return text
    .split('`')
    .map((part, i) => (i % 2 === 0 ? part.replace(SHORTCODE_COLON_RE, `:${ZWSP}`) : part))
    .join('`');
}

module.exports = { forChat, ZWSP };
