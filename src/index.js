import { loadConfig, ConfigError } from './config.js';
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

  let resolver = null;
  if (config.mode === 'redirect') {
    const client = new OpenListClient({
      baseUrl: config.openlistUrl,
      token: config.openlistToken,
      username: config.openlistUsername,
      password: config.openlistPassword,
      userAgent: config.openlistUserAgent,
      logger,
    });
    resolver = new LinkResolver({
      client,
      ttlMs: config.linkTtlMs,
      logger,
    });
    logger.info(`segment links: redirect mode via ${config.openlistUrl} (cache ${Math.round(config.linkTtlMs / 1000)}s)`);
  } else {
    logger.info(`segment links: direct OpenList 302 via ${config.openlistPublicBase}`);
  }

  const catalogStore = new CatalogStore(config.catalogPath, {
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

  const server = createServer({ config, catalogStore, resolver, logger });
  server.on('error', (error) => {
    logger.error(`HTTP server error: ${error.message}`);
    process.exit(1);
  });

  server.listen(config.port, '0.0.0.0', () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : config.port;
    logger.info(`openlist-hls-carousel v${VERSION} listening on :${port}`);
    logger.info(`playlist: http://<host>:${port}/live.m3u8`);
    if (config.mode === 'openlist') {
      logger.info('videos are referenced through OpenList /d/ 302 URLs; watch the 115 User-Agent if playback returns 403');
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
