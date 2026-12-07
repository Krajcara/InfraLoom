'use strict';

// IP address tools for the assistant. Reading is for everyone; changing the register is only PREPARED by the model
// (propose_ip_change) and done when the user clicks Confirm under the answer — see ./actions.js.

const ipam = require('../ipam');
const actions = require('./actions');

function checkIp({ ip } = {}) {
  try {
    const r = ipam.check(ip);
    if (r.verdict === 'IN USE (not registered)') {
      r.note = 'Something already uses this address but it is not in the register yet. If the user is registering that same device, adding it is correct: call propose_ip_change with action "add".';
    }
    return r;
  } catch (err) { return { error: err.message }; }
}

function findFree({ count } = {}) {
  const r = ipam.freeAddresses({ count: count || 5 });
  return r.error ? { networks: [], note: `${r.error} Tell the user to add the network first.` } : r;
}

function listIps({ query } = {}) {
  const rows = ipam.listAddresses({ q: query });
  if (!rows.length) return { addresses: [], note: query ? `Nothing registered matches "${query}".` : 'The register is empty.' };
  return {
    count: rows.length,
    addresses: rows.slice(0, 80).map((r) => `${r.ip} — ${r.name}${r.kind !== 'device' ? ` [${r.kind}]` : ''}${r.node ? `, node ${r.node}` : ''}${r.vmid ? `, VMID ${r.vmid}` : ''}${r.notes ? ` (${r.notes})` : ''}`),
    ...(rows.length > 80 ? { note: `${rows.length - 80} more not shown; ask with a search word.` } : {}),
  };
}

const fn = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

const READ_DEFINITIONS = [
  fn('check_ip', 'Is an IP address free? Checks the IP register, the DHCP pool and static range, and everything else InfraLoom knows (network scanner, routers/switches/APs, monitors, hypervisors). Returns a verdict (FREE, TAKEN, IN USE, ...) and why.', {
    ip: { type: 'string', description: 'IPv4 address, e.g. 192.168.0.17' },
  }, ['ip']),
  fn('find_free_ips', 'Finds free IP addresses for a new device, VM or container, from the static range of the network (never from the DHCP pool).', {
    count: { type: 'integer', description: 'How many, 1-50 (default 5)' },
  }),
  fn('list_ip_addresses', 'Lists the IP register: which address belongs to which device, VM or container. Optional search word (name, IP, node, VMID).', {
    query: { type: 'string', description: 'Optional search word, e.g. plex or 501' },
  }),
];
const READ_HANDLERS = { check_ip: checkIp, find_free_ips: findFree, list_ip_addresses: listIps };

const PROPOSE = fn(
  'propose_ip_change',
  'Prepares a change of the IP register (add, update or remove an entry) for the user to approve. Nothing changes until the user clicks Confirm. ' +
    'Use it when the user asks to reserve, assign, add, register, change or remove an address. An address that is IN USE but not registered can and should be added when the user says which device uses it (e.g. "add 192.168.0.20, this is the atlas node").',
  {
    action: { type: 'string', enum: ['add', 'update', 'remove'] },
    ip: { type: 'string', description: 'The IPv4 address' },
    name: { type: 'string', description: 'What uses the address, e.g. technitium2 or MikroTik hEX' },
    kind: { type: 'string', enum: ipam.KINDS, description: 'device, vm, lxc, service or reserved' },
    node: { type: 'string', description: 'Proxmox node for a VM or container, e.g. ares' },
    vmid: { type: 'integer', description: 'VMID of the VM or container: the number after "LXC", "CT" or "VM" (e.g. "LXC 501" → 501). Put it here, never in notes.' },
    notes: { type: 'string', description: 'Only extra information the user explicitly gave that fits no other field. Leave empty otherwise; never repeat the IP, name, node or VMID here.' },
  },
  ['action', 'ip']
);

// Explicit requests only: the propose tool is offered when an administrator's own message asks for a change.
const CHANGE_RE = /\b(reserve|assign|allocate|register|add|record|write|save|put|set|update|change|rename|remove|delete|release|unassign|upi[sš]i|dodaj|dodeli|rezervi[sš]i|zauzmi|promeni|izmeni|obri[sš]i|oslobodi|ukloni)\b/i;

/** The propose tool for this request (or null), with a handler that creates the pending action and tells the chat. */
function proposeToolFor(user, lastMessage, onEvent) {
  if (!['superadmin', 'admin'].includes(user?.role) || !CHANGE_RE.test(String(lastMessage || ''))) return null;
  return {
    definition: PROPOSE,
    handler: async (args) => {
      try {
        const a = await actions.prepareIpChange(args || {}, user, { message: lastMessage });
        onEvent({ type: 'confirm', id: a.id, summary: a.summary, warnings: a.warnings });
        return { prepared: true, summary: a.summary, ...(a.warnings.length ? { warnings: a.warnings } : {}), note: 'Nothing is saved yet. Tell the user in one sentence to click Confirm under your answer (mention any warning).' };
      } catch (err) {
        return { prepared: false, error: err.message };
      }
    },
  };
}

module.exports = { READ_DEFINITIONS, READ_HANDLERS, proposeToolFor };
