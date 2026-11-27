import { BlockList, isIP } from 'node:net';
import { createHash } from 'node:crypto';

// Address identity comes only from Express's explicitly trusted proxy chain.
// Never read Forwarded/X-Forwarded-For here or invent a public address for LANs.
const privateV4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) privateV4.addSubnet(network, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const reservedV6 = new BlockList();
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) reservedV6.addSubnet(network, prefix, 'ipv6');

export function normalizeClientAddress(value) {
  if (typeof value !== 'string' || value.includes('%') || !isIP(value)) return null;
  if (isIP(value) === 4) return value;
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1).toLowerCase();
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(canonical);
  if (mapped) {
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
    return [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
  }
  return canonical;
}

export function publicClientAddress(value) {
  const ip = normalizeClientAddress(value);
  if (!ip) return null;
  if (isIP(ip) === 4) return privateV4.check(ip, 'ipv4') ? null : ip;
  return globalV6.check(ip, 'ipv6') && !reservedV6.check(ip, 'ipv6') ? ip : null;
}

export function maskClientAddress(value) {
  const ip = publicClientAddress(value);
  if (!ip) return 'Unknown / Internal';
  return isIP(ip) === 4 ? `${ip.split('.').slice(0, 2).join('.')}.*.*` : `${ip.split(':').slice(0, 2).join(':')}:…/32`;
}

export function clientNetwork(req = {}) {
  let address = normalizeClientAddress(req.ip);
  const peer = req.socket?.remoteAddress;
  const trust = req.app?.get?.('trust proxy fn');
  // A trusted upstream without a usable forwarded chain identifies the proxy,
  // not the customer. Do not label that public server address as a client.
  if (peer && typeof trust === 'function' && trust(peer, 0) && !req.ips?.length) address = null;
  const sourceIp = publicClientAddress(address);
  return {
    sourceIp,
    ipHash: address ? createHash('sha256').update(address).digest('hex') : null,
    networkLabel: maskClientAddress(sourceIp),
    networkKind: sourceIp ? 'public' : address ? 'internal' : 'unknown',
  };
}
