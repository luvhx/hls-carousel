import { loadConfig, ConfigError } from './config.js';
import {
  ChannelConfigError,
  channelRuntimeConfig,
  loadChannelsConfig,
} from './channels.js';
import { CatalogStore } from './catalog.js';
import { OpenListClient } from './openlist.js';
import { LinkResolver, createServer } from './server.js';
import { VERSION, createLogger } from './util.js';

const logger = createLogger('channel');

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error(`configuration error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }

  let channelsConfig = null;
  try {
    channelsConfig = await loadChannelsConfig();
  } catch (error) {
    if (error instanceof ChannelConfigError) {
      logger.error(`channel configuration error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }

  let client = null;
  if (config.mode === 'redirect') {
    client = new OpenListClient({
      baseUrl: config.openlistUrl,
      token: config.openlistToken,
      username: config.openlistUsername,
      password: config.openlistPassword,
      userAgent: config.openlistUserAgent,
      logger,
    });
    logger.info(`segment links: redirect mode via ${config.openlistUrl} (cache ${Math.round(config.linkTtlMs / 1000)}s)`);
  } else {
    logger.info(
      config.segmentUrlTemplate
        ? 'segment links: direct URLs from SEGMENT_PUBLIC_BASE/SEGMENT_URL_TEMPLATE'
        : 'segment links: direct URLs from catalog segment.url fields',
    );
  }

  let resolver = null;
  let catalogStore = null;
  let channelContexts = null;

  if (channelsConfig) {
    channelContexts = channelsConfig.channels.map((channel) => {
      const channelConfig = channelRuntimeConfig(config, channel);
      const channelResolver = config.mode === 'redirect'
        ? new LinkResolver({
          client,
          ttlMs: config.linkTtlMs,
          logger,
        })
        : null;
      const store = new CatalogStore(channelConfig.catalogPath, {
        logger,
        onReload: () => channelResolver?.clear(),
      });
      return {
        id: channel.id,
        name: channel.name,
        config: channelConfig,
        catalogStore: store,
        resolver: channelResolver,
      };
    });
    for (const context of channelContexts) {
      try {
        await context.catalogStore.get();
      } catch (error) {
        logger.warn(`[${context.id}] ${error.message}`);
      }
    }
    logger.info(
      `multi-channel mode: ${channelContexts.length} channels `
      + `(${channelContexts.map((context) => context.id).join(', ')})`,
    );
  } else {
    resolver = config.mode === 'redirect'
      ? new LinkResolver({
        client,
        ttlMs: config.linkTtlMs,
        logger,
      })
      : null;
    catalogStore = new CatalogStore(config.catalogPath, {
      logger,
      onReload: () => resolver?.clear(),
    });

    // Load eagerly so a bad catalog shows up in the logs, but do not prevent the
    // HTTP server from starting: the ingest container may populate it later.
    try {
      await catalogStore.get();
    } catch (error) {
      logger.warn(error.message);
    }
  }

  const server = createServer({
    config,
    catalogStore,
    resolver,
    channels: channelContexts,
    defaultChannel: channelsConfig?.defaultChannel ?? null,
    logger,
  });
  server.on('error', (error) => {
    logger.error(`HTTP server error: ${error.message}`);
    process.exit(1);
  });

  server.listen(config.port, '0.0.0.0', () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : config.port;
    logger.info(`hls-carousel v${VERSION} listening on :${port}`);
    if (channelContexts) {
      logger.info(`channel list: http://<host>:${port}/`);
      for (const context of channelContexts) {
        logger.info(`playlist [${context.id}]: http://<host>:${port}/${context.id}/live.m3u8`);
      }
    } else {
      logger.info(`playlist: http://<host>:${port}/live.m3u8`);
    }
    if (config.mode === 'direct') {
      logger.info('segment URLs come from catalog/url template; media bytes stay off this service');
    }
  });

  const shutdown = (signal) => {
    logger.info(`${signal} received, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  logger.error(error.stack || error.message);
  process.exit(1);
});
