import type { IThrottlerAlgorithm } from '../throttler-algorithm.interface.js';

/**
 * Sliding Window Counter rate limiter.
 *
 * Keeps two fixed-window counters (current and previous) and computes
 * a weighted count based on how far into the current window we are.
 * Atomically reads both counters, evaluates the weighted estimate,
 * and conditionally increments — preventing concurrent requests from
 * slipping past the limit.
 *
 * The current window index, both counters and the block expiry live in
 * one HASH, so the script only touches `KEYS[1]` (safe during cluster
 * slot migration).
 *
 * Redis commands: TIME, HGET, HMGET, HSET, PEXPIRE, PTTL
 *
 * @see https://github.com/redis-developer/redis-ratelimiting-js/blob/main/server/components/rate-limiting/sliding-window-counter.ts
 */
export const SlidingWindowCounterAlgorithm: IThrottlerAlgorithm = {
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

    local current_window = math.floor(now_ms / ttl_ms)
    local elapsed = (now_ms % ttl_ms) / ttl_ms

    local state = redis.call('HMGET', key, 'window', 'count', 'prev')
    local window = tonumber(state[1])
    local current_count = tonumber(state[2]) or 0
    local prev_count = tonumber(state[3]) or 0

    if window ~= current_window then
      prev_count = window == current_window - 1 and current_count or 0
      current_count = 0
    end

    local weighted_prev = prev_count * (1 - elapsed)
    local estimated = weighted_prev + current_count

    if estimated >= limit then
      local retry_ms = math.ceil(ttl_ms * (1 - elapsed))
      if block_duration_ms > 0 then
        redis.call('HSET', key, 'blocked_until', now_ms + block_duration_ms)
        redis.call('PEXPIRE', key, math.max(redis.call('PTTL', key), block_duration_ms))
        return { limit + 1, retry_ms, block_duration_ms, 1 }
      end
      return { limit + 1, retry_ms, retry_ms, 1 }
    end

    current_count = current_count + 1
    redis.call('HSET', key, 'window', current_window, 'count', current_count, 'prev', prev_count)

    if current_count == 1 then
      redis.call('PEXPIRE', key, ttl_ms * 2)
    end

    return { current_count, redis.call('PTTL', key), -1, 0 }
  `,
};
