import crypto from 'node:crypto';
import redisService from './redisService.js';

// Capacity protection has no reputation or enforcement side effects. Redis
// provides fleet-wide atomic counters when available; bounded local counters are
// a conservative availability fallback, while durable blocks remain in Postgres.
const increment = `local count=redis.call('INCRBY',KEYS[1],ARGV[1]); if redis.call('PTTL',KEYS[1])<0 then redis.call('PEXPIRE',KEYS[1],ARGV[2]); end; return count`;
const leaseScript = `redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',ARGV[1]); if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[2]) then return 0 end; redis.call('ZADD',KEYS[1],ARGV[3],ARGV[4]); redis.call('PEXPIRE',KEYS[1],ARGV[5]); return 1`;
const validLimit = (limit, seconds) => { if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(seconds) || seconds < 1) throw new Error('Invalid security capacity limit'); };
export class SecurityCapacityStore {
  constructor({ now = () => Date.now(), redis = redisService, maxKeys = 20000 } = {}) { this.now = now; this.redis = redis; this.maxKeys = maxKeys; this.counters = new Map(); this.leases = new Map(); }
  async consume(identity, rule, { limit, seconds = 60, amount = 1 } = {}) {
    validLimit(limit, seconds);
    if (!Number.isInteger(amount) || amount < 1) throw new Error('Invalid security capacity amount');
    const now = this.now(), bucket = Math.floor(now / (seconds * 1000)), until = (bucket + 1) * seconds * 1000;
    const key = crypto.createHash('sha256').update(`${identity}:${rule}:${bucket}`).digest('hex');
    let count = null;
    if (this.redis?.isRedisConnected?.()) {
      try { count = await this.redis.redis('eval', increment, 1, `paymi:security-capacity:${key}`, amount, Math.max(1, until - now)); } catch { count = null; }
    }
    if (count === null || !Number.isFinite(Number(count))) {
      if (this.counters.size >= this.maxKeys && !this.counters.has(key)) {
        for (const [entry, value] of this.counters) if (value.until <= now) this.counters.delete(entry);
        if (this.counters.size >= this.maxKeys) this.counters.delete(this.counters.keys().next().value);
      }
      count = Math.min((this.counters.get(key)?.count || 0) + amount, limit * 100 + 1);
      this.counters.set(key, { count, until });
    }
    return { allowed: count <= limit, count, limit, rule, retryAfter: Math.max(1, Math.ceil((until - now) / 1000)) };
  }
  async lease(identity, limit, seconds) {
    validLimit(limit, seconds);
    if (this.redis?.isRedisConnected?.()) {
      const id = crypto.randomUUID(), now = this.now();
      const key = `paymi:security-leases:${crypto.createHash('sha256').update(identity).digest('hex')}`;
      let admitted;
      try { admitted = await this.redis.redis('eval', leaseScript, 1, key, now, limit, now + seconds * 1000, id, seconds * 1000); } catch { admitted = null; }
      if (admitted !== null && admitted !== undefined) {
        if (Number(admitted) !== 1) return null;
        let released = false;
        return async () => {
          if (released) return; released = true;
          // Expiry releases a lease even if Redis is unavailable at finish.
          await this.redis.redis('zrem', key, id);
        };
      }
    }
    const now = this.now(), leases = (this.leases.get(identity) || []).filter(entry => entry.until > now);
    if (leases.length >= limit) return null;
    if (this.leases.size >= this.maxKeys && !this.leases.has(identity)) {
      for (const [key, entries] of this.leases) if (entries.every(entry => entry.until <= now)) this.leases.delete(key);
      if (this.leases.size >= this.maxKeys) return null;
    }
    const id = crypto.randomUUID(); leases.push({ id, until: now + seconds * 1000 }); this.leases.set(identity, leases);
    let released = false;
    return async () => {
      if (released) return; released = true;
      const remaining = (this.leases.get(identity) || []).filter(entry => entry.id !== id && entry.until > this.now());
      if (remaining.length) this.leases.set(identity, remaining); else this.leases.delete(identity);
    };
  }
}
export const securityCapacity = new SecurityCapacityStore();
