import type { IThrottlerAlgorithm } from '../throttler-algorithm.interface.js';

/**
 * Leaky Bucket (Shaping mode) rate limiter.
 *
 * Requests are queued and released at the leak rate. Each accepted
 * request carries a delay (in ms) indicating when it will be processed.
 * Requests are rejected only when the queue depth exceeds capacity.
 *
 * `timeToExpire` in the storage record carries the delay in seconds —
 * the time until the queued request should be processed.
 *
 * Next-free timestamp and block expiry live in one HASH.
 *
 * Redis commands: TIME, HGET, HGETALL, HSET, PEXPIRE
 *
 * @see https://github.com/redis-developer/redis-ratelimiting-js/blob/main/server/components/rate-limiting/leaky-bucket.ts
 */
export const LeakyBucketShapingAlgorithm: IThrottlerAlgorithm = {
  script: `
    local key = KEYS[1]
    local ttl_ms = tonumber(ARGV[1])
    local limit = tonumber(ARGV[2])
    local block_duration_ms = tonumber(ARGV[3])

    local time = redis.call('TIME')
    local now = tonumber(time[1]) + tonumber(time[2]) / 1000000
    local now_ms = time[1] * 1000 + math.floor(time[2] / 1000)

    local blocked_until = tonumber(redis.call('HGET', key, 'blocked_until')) or 0
    if blocked_until > now_ms then
      return { limit + 1, -1, blocked_until - now_ms, 1 }
    end

    local leak_rate = limit / (ttl_ms / 1000)

    local data = redis.call('HGETALL', key)
    local next_free = now

    if #data > 0 then
      local fields = {}
      for i = 1, #data, 2 do
        fields[data[i]] = data[i + 1]
      end
      next_free = tonumber(fields['next_free']) or now
    end

    if next_free < now then
      next_free = now
    end

    local delay = next_free - now
    local queue_depth = delay * leak_rate

    local expire_ms = math.ceil(limit / leak_rate) * 1000 + 1000

    if queue_depth + 1 <= limit then
      local delay_ms = math.floor(delay * 1000)
      next_free = next_free + (1 / leak_rate)
      queue_depth = queue_depth + 1
      redis.call('HSET', key, 'next_free', tostring(next_free))
      redis.call('PEXPIRE', key, expire_ms)
      return { math.ceil(queue_depth), delay_ms, -1, 0 }
    end

    redis.call('HSET', key, 'next_free', tostring(next_free))
    redis.call('PEXPIRE', key, expire_ms)
    local retry_ms = math.ceil(1000 / leak_rate)

    if block_duration_ms > 0 then
      redis.call('HSET', key, 'blocked_until', now_ms + block_duration_ms)
      redis.call('PEXPIRE', key, math.max(expire_ms, block_duration_ms))
      return { limit + 1, retry_ms, block_duration_ms, 1 }
    end

    return { limit + 1, retry_ms, retry_ms, 1 }
  `,
};
