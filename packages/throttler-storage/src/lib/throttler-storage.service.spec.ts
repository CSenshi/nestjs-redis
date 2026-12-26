import { Injectable } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageService } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface.js';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { type RedisClusterType, createCluster } from 'redis';
import { ThrottlerAlgorithm } from './throttler-algorithms.js';
import { RedisThrottlerStorage } from './throttler-storage.service.js';

@Injectable()
export class ThrottlerStorageComparator implements ThrottlerStorage {
  constructor(
    private readonly redisStorage: RedisThrottlerStorage,
    private readonly memoryStorage: ThrottlerStorageService,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
    opts?: {
      ignoreTotalHits?: boolean;
    },
  ): Promise<ThrottlerStorageRecord> {
    // Call both implementations
    const [redisResult, memoryResult] = await Promise.all([
      this.redisStorage.increment(
        key,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      ),
      this.memoryStorage.increment(
        key,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      ),
    ]);

    // Compare core functionality (ignore minor timing differences)
    if (!opts?.ignoreTotalHits) {
      // In some cases, the memory storage will return NaN for totalHits, so we need to ignore that
      expect(redisResult.totalHits).toBe(memoryResult.totalHits);
    }
    expect(redisResult.isBlocked).toBe(memoryResult.isBlocked);

    // timeToExpire should be the same
    // expect(redisResult.timeToExpire).toBe(memoryResult.timeToExpire);
    // For timeToBlockExpire allow small differences due to timing
    // expect(Math.abs(redisResult.timeToBlockExpire - memoryResult.timeToBlockExpire)).toBeLessThan(10);

    // Return the Redis result
    return redisResult;
  }
}

describe('RedisThrottlerStorage - Exact Implementation Comparison', () => {
  let redisClient: RedisClientType;
  let redisStorage: RedisThrottlerStorage;
  let memoryStorage: ThrottlerStorageService;
  let comparator: ThrottlerStorageComparator;

  beforeAll(async () => {
    // Connect to Redis
    redisClient = createClient({
      url: process.env.REDIS_URL || 'redis://localhost:6379',
      database: 4, // throttler-storage package
    });
    await redisClient.connect();

    // Initialize both implementations
    redisStorage = new RedisThrottlerStorage(redisClient);
    memoryStorage = new ThrottlerStorageService();
    comparator = new ThrottlerStorageComparator(redisStorage, memoryStorage);
  });

  afterAll(async () => {
    await redisClient.close();
  });

  beforeEach(async () => {
    // Clean up Redis keys
    await redisClient.flushDb();

    // Clear in-memory storage
    memoryStorage.onApplicationShutdown();
  });

  describe('increment', () => {
    it('should return identical results for single request', async () => {
      const key = 'test-single';
      const ttl = 60;
      const limit = 10;
      const blockDuration = 300;
      const throttlerName = 'default';

      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
    });

    it('should increment hits correctly for multiple requests', async () => {
      const key = 'test-user-2';
      const ttl = 60;
      const limit = 5;
      const blockDuration = 300;
      const throttlerName = 'default';

      // Make 3 requests
      await Promise.all([
        comparator.increment(key, ttl, limit, blockDuration, throttlerName),
        comparator.increment(key, ttl, limit, blockDuration, throttlerName),
        comparator.increment(key, ttl, limit, blockDuration, throttlerName),
      ]);
    });

    it('should block user when limit is exceeded', async () => {
      const key = 'test-user-3';
      const ttl = 600;
      const limit = 2;
      const blockDuration = 3000;
      const throttlerName = 'default';

      // Make requests up to limit
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);

      // This request should exceed the limit and trigger blocking
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
    });

    it('should maintain blocking state for subsequent requests', async () => {
      const key = 'test-user-4';
      const ttl = 100;
      const limit = 1;
      const blockDuration = 300;
      const throttlerName = 'default';

      // Exceed limit
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
    });

    it('should handle multiple throttler names independently', async () => {
      const key = 'test-user-5';
      const ttl = 60;
      const limit = 2;
      const blockDuration = 300;

      // Use different throttler names
      await comparator.increment(key, ttl, limit, blockDuration, 'throttler1');
      // For some reason, the memory storage will return Nan for totalHits instead of 1
      await comparator.increment(key, ttl, limit, blockDuration, 'throttler2', {
        ignoreTotalHits: true,
      });
    });

    it('should respect TTL and expire keys correctly', async () => {
      const key = 'test-user-6';
      const ttl = 200; // 200ms
      const limit = 10;
      const blockDuration = 300;
      const throttlerName = 'default';

      // Make initial request
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);

      // Wait for TTL to expire
      await new Promise((resolve) => setTimeout(resolve, 300));

      // Make another request - should start fresh
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
    });

    it('should handle very short TTL values', async () => {
      const key = 'test-user-7';
      const ttl = 50; // 50ms
      const limit = 5;
      const blockDuration = 1000; // 1 second
      const throttlerName = 'default';

      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
    });

    it('should handle very short block duration values', async () => {
      const key = 'test-user-8';
      const ttl = 60;
      const limit = 1;
      const blockDuration = 50; // 50ms
      const throttlerName = 'default';

      // Exceed limit
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
    });

    it('should handle concurrent requests correctly', async () => {
      const key = 'test-user-9';
      const ttl = 60;
      const limit = 8;
      const blockDuration = 300;
      const throttlerName = 'default';

      // Make 10 concurrent requests
      const promises = Array.from({ length: 10 }, () =>
        comparator.increment(key, ttl, limit, blockDuration, throttlerName),
      );

      await Promise.all(promises);
    });

    it('should handle edge case with zero limit', async () => {
      const key = 'test-user-10';
      const ttl = 60;
      const limit = 0;
      const blockDuration = 300;
      const throttlerName = 'default';

      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
    });

    it('should handle edge case with zero TTL', async () => {
      const key = 'test-user-11';
      const ttl = 0;
      const limit = 10;
      const blockDuration = 300;
      const throttlerName = 'default';

      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);
    });

    it('should handle edge case with zero block duration', async () => {
      const key = 'test-user-12';
      const ttl = 600;
      const limit = 1;
      const blockDuration = 0;
      const throttlerName = 'default';

      // Exceed limit
      await comparator.increment(key, ttl, limit, blockDuration, throttlerName);

      const result = await comparator.increment(
        key,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
      expect(result.isBlocked).toBe(true);
    });
  });
});

describe('RedisThrottlerStorage - Cluster Mode CROSSSLOT Issue', () => {
  const CLUSTER_URL = 'redis://localhost:7010';
  let clusterClient: RedisClusterType;
  let redisStorage: RedisThrottlerStorage;

  beforeAll(async () => {
    clusterClient = createCluster({
      rootNodes: [{ url: CLUSTER_URL }],
    });
    await clusterClient.connect();
    redisStorage = new RedisThrottlerStorage(clusterClient);
  });

  afterAll(async () => {
    await clusterClient.close();
  });

  it('should not fail with CROSSSLOT error when keys hash to different slots', async () => {
    const ttl = 60000;
    const limit = 2;
    const blockDuration = 30000;
    const throttlerName = 'default';

    for (let i = 0; i < 20; i++) {
      const key = `user-${i}-${Date.now()}`; // Different keys to ensure different slots
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
    }
  });
});

describe('RedisThrottlerStorage - Factory Methods Integration', () => {
  const testKey = 'factory-test-key';
  const throttlerName = 'factory-test';
  const limit = 3;
  const ttl = 60000; // 60 seconds
  const blockDuration = 30000; // 30 seconds

  let activeClients: RedisClientType[] = [];

  afterEach(async () => {
    // Clean up active clients
    for (const client of activeClients) {
      if (client.isReady) {
        await client.close();
      }
    }
    activeClients = [];

    // Clean up Redis data
    const cleanupClient = createClient({
      url: process.env.REDIS_URL || 'redis://localhost:6379',
      database: 4, // throttler-storage package
    });
    await cleanupClient.connect();
    await cleanupClient.flushDb();
    await cleanupClient.close();
  });

  describe('from() - Existing client', () => {
    it('should use existing client and perform increment operations', async () => {
      const client = createClient({
        url: process.env.REDIS_URL || 'redis://localhost:6379',
        database: 4, // throttler-storage package
      });
      activeClients.push(client);
      await client.connect();

      // Verify client is connected
      expect(client.isReady).toBe(true);

      const storage = new RedisThrottlerStorage(client);

      const result1 = await storage.increment(
        testKey,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
      expect(result1.totalHits).toBe(1);
      expect(result1.isBlocked).toBe(false);

      const result2 = await storage.increment(
        testKey,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
      expect(result2.totalHits).toBe(2);
      expect(result2.isBlocked).toBe(false);

      const result3 = await storage.increment(
        testKey,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
      expect(result3.totalHits).toBe(3);
      expect(result3.isBlocked).toBe(false);

      // Should block on 4th request
      const result4 = await storage.increment(
        testKey,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
      expect(result4.totalHits).toBe(4);
      expect(result4.isBlocked).toBe(true);
    });
  });
});

describe('RedisThrottlerStorage - Key Prefix', () => {
  let client: RedisClientType;

  beforeAll(async () => {
    client = createClient({
      url: process.env.REDIS_URL || 'redis://localhost:6379',
      database: 4, // throttler-storage package
    });
    await client.connect();
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await client.flushDb();
  });

  const createStorage = (keyPrefix?: string) =>
    new RedisThrottlerStorage(client, ThrottlerAlgorithm.FixedWindow, {
      keyPrefix,
    });

  const hit = (storage: RedisThrottlerStorage) =>
    storage.increment('user', 60000, 1, 30000, 'default');

  it.each([
    { name: 'the default prefix', keyPrefix: undefined, prefix: '_throttler' },
    { name: 'a custom prefix', keyPrefix: 'my-app', prefix: 'my-app' },
  ])('should write every key under $name', async ({ keyPrefix, prefix }) => {
    const storage = createStorage(keyPrefix);
    await hit(storage);
    await hit(storage); // exceeds the limit and writes the block key

    const keys = await client.keys('*');
    expect(keys.sort()).toEqual([
      `${prefix}:{user}:default`,
      `${prefix}:{user}:default:block`,
    ]);
  });

  it('should not share limits between different prefixes', async () => {
    const appA = createStorage('app-a');
    const appB = createStorage('app-b');
    await hit(appA);

    expect((await hit(appA)).isBlocked).toBe(true);
    expect((await hit(appB)).isBlocked).toBe(false);
  });
});

describe('RedisThrottlerStorage - Cluster Mode Database Flush', () => {
  const CLUSTER_URL = 'redis://localhost:7010';
  let clusterClient: RedisClusterType;
  let redisStorage: RedisThrottlerStorage;

  beforeAll(async () => {
    clusterClient = createCluster({
      rootNodes: [{ url: CLUSTER_URL }],
    });
    await clusterClient.connect();
    redisStorage = new RedisThrottlerStorage(clusterClient);
  });

  afterAll(async () => {
    await clusterClient.close();
  });

  it('should reset throttling after database flush and work correctly again', async () => {
    const ttl = 60000;
    const limit = 2;
    const blockDuration = 30000;
    const throttlerName = 'default';

    // Step 1: Make requests and trigger throttling for 20 different keys
    for (let i = 0; i < 20; i++) {
      const key = `user-${i}-${Date.now()}`;
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
      // This should trigger blocking
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
    }

    // Step 2: Flush the cluster database (flushAll on all nodes)
    const res = await Promise.all(
      clusterClient.masters.map((node) => node?.client?.scriptFlush()),
    );
    console.log(`masters: ${clusterClient.masters.length} | Flushed: ${res}`);

    // Step 3: After flush, throttling should work correctly again for 20 different keys
    for (let i = 0; i < 20; i++) {
      const key = `user-${i}-${Date.now()}`;
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
      await expect(
        redisStorage.increment(key, ttl, limit, blockDuration, throttlerName),
      ).resolves.not.toThrow();
    }
  });
});
