'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { forChat, ZWSP } = require('../src/lib/chatText');

test('MAC addresses go into code, so Discord draws no flags (the :ba: and :af: from real alerts)', () => {
  assert.equal(forChat('Device went offline: a8:16:9d:ba:47:c0'), 'Device went offline: `a8:16:9d:ba:47:c0`');
  assert.equal(forChat('Device went offline: d2:af:27:14:f8:8b'), 'Device went offline: `d2:af:27:14:f8:8b`');
  assert.equal(forChat('mac A8-16-9D-BA-47-C0 seen'), 'mac `A8-16-9D-BA-47-C0` seen');
  assert.equal(forChat('Device went offline: 74:e6:b8:33:97:28'), 'Device went offline: `74:e6:b8:33:97:28`');
});

test('other :word: codes get an invisible space; links, times and plain text stay as they are', () => {
  assert.equal(forChat('status :warning: now'), `status :${ZWSP}warning: now`);
  assert.equal(forChat('New device on the network: (Unknown: locally administered) (192.168.0.109)'), 'New device on the network: (Unknown: locally administered) (192.168.0.109)');
  assert.equal(forChat('see https://infraloom.krajcara.com/x at 17:55'), 'see https://infraloom.krajcara.com/x at 17:55');
  assert.equal(forChat('already `a:b:c` coded'), 'already `a:b:c` coded');
  assert.ok(!forChat('fe80::ab:cd:1').includes(':ab:'), 'IPv6 pieces do not turn into emoji either');
  assert.equal(forChat(null), '');
});
