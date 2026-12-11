import type { IThrottlerAlgorithm } from '../throttler-algorithm.interface.js';

/**
 * Fixed Window Counter rate limiter.
 *
 * Stores the counter, the window reset time and the block expiry in one HASH,
 * so the script only touches `KEYS[1]` (safe during cluster slot migration).
 * The counter restarts once the window reset time has passed.
 *
 * Redis commands: TIME, HGET, HINCRBY, HSET, PEXPIRE
 *
 * @see https://github.com/redis-developer/redis-ratelimiting-js/blob/main/server/components/rate-limiting/fixed-window.ts
 */
export const FixedWindowAlgorithm: IThrottlerAlgorithm = {
  script: `
    local key = KEYS[1]
    local ttl_ms = tonumber(ARGV[1])
    local limit = tonumber(ARGV[2])
    local block_duration_ms = tonumber(ARGV[3])

    local time = redis.call('TIME')
    local now_ms = time[1] * 1000 + math.floor(time[2] / 1000)

    local blocked_until = tonumber(redis.call('HGET', key, 'blocked_until')) or 0
    if blocked_until > now_ms then
      return { limit + 1, -1, blocked_until - now_ms, 1 }
    end

    local reset_ms = tonumber(redis.call('HGET', key, 'reset_ms')) or 0
    local count = 1

    if reset_ms > now_ms then
      count = redis.call('HINCRBY', key, 'count', 1)
    else
      reset_ms = now_ms + ttl_ms
      redis.call('HSET', key, 'count', count, 'reset_ms', reset_ms)
      redis.call('PEXPIRE', key, ttl_ms)
    end

    local pttl = reset_ms - now_ms

    if count <= limit then
      return { count, pttl, -1, 0 }
    end

    if block_duration_ms > 0 then
      redis.call('HSET', key, 'blocked_until', now_ms + block_duration_ms)
      redis.call('PEXPIRE', key, math.max(pttl, block_duration_ms))
      return { count, pttl, block_duration_ms, 1 }
    end

    return { count, pttl, pttl, 1 }
  `,
};
