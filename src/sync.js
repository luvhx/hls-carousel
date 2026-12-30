#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ChannelConfigError,
  loadChannelsConfig,
} from './channels.js';
import { createLogger } from './util.js';

const logger = createLogger('sync');
const INGEST_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ingest.js');

const USAGE = `hls-carousel sync

扫描一个或多个源目录，增量生成 HLS 分片和 channel catalog。

用法：
  node src/sync.js [选项]

  --once                 只执行一轮同步后退出
  --channel <id>         只同步 channels.json 中指定 id 的频道
  -h, --help             显示帮助

频道定义来自 /data/channels.json（或 CHANNELS_FILE 指定的文件）。
`;

function parseCli() {
  try {
    return parseArgs({
      options: {
        once: { type: 'boolean', default: false },
        channel: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: false,
    });
  } catch (error) {
    console.error(`参数错误：${error.message}\n`);
    console.error(USAGE);
    process.exit(2);
  }
}

function syncIntervalMs() {
  const value = Number.parseInt(process.env.SYNC_INTERVAL ?? '300', 10);
  if (!Number.isInteger(value) || value < 30) return 300_000;
  return value * 1000;
}

function retryIntervalMs() {
  const value = Number.parseInt(process.env.SYNC_RETRY_INTERVAL ?? '300', 10);
  if (!Number.isInteger(value) || value < 30) return 300_000;
  return value * 1000;
}

function buildChannelJob(channel) {
  const args = [
    '--incremental',
    '--catalog', channel.catalogPath,
    '--state', channel.statePath,
    '--dest', channel.dest,
    '--channel-name', channel.name,
  ];
  if (channel.source.type === 'openlist') {
    args.push('--openlist-input', channel.source.path);
  } else {
    args.push('--input', channel.source.path);
  }
  if (channel.hlsTime !== null) args.push('--hls-time', String(channel.hlsTime));
  if (channel.concurrency !== null) args.push('--concurrency', String(channel.concurrency));
  if (channel.epoch) args.push('--epoch', channel.epoch);
  if (channel.segmentUrlTemplate) args.push('--url-template', channel.segmentUrlTemplate);

  const env = {
    ...process.env,
    // The source is explicitly selected above; do not let the legacy global
    // env variables leak into a per-channel ingest run.
    INGEST_INPUT: '',
    INGEST_OPENLIST_INPUT: '',
    HLS_TIME: channel.hlsTime !== null ? String(channel.hlsTime) : '10',
    INGEST_CONCURRENCY: channel.concurrency !== null ? String(channel.concurrency) : '4',
    INGEST_TRANSCODE: channel.transcode !== null ? String(channel.transcode) : 'false',
    INGEST_FALLBACK_TRANSCODE: channel.fallbackTranscode !== null
      ? String(channel.fallbackTranscode)
      : 'false',
  };
  if (channel.epoch) {
    env.CHANNEL_EPOCH = channel.epoch;
  } else {
    delete env.CHANNEL_EPOCH;
  }

  return {
    id: channel.id,
    label: channel.name,
    args,
    env,
  };
}

function runJob(job, current) {
  return new Promise((resolve) => {
    if (current.stopping) {
      resolve({ code: 0, stopped: true });
      return;
    }
    logger.info(job.id ? `同步频道 ${job.id} (${job.label})` : '同步单频道');
    const child = spawn(process.execPath, [INGEST_PATH, ...job.args], {
      env: job.env,
      stdio: 'inherit',
      cwd: process.cwd(),
    });
    current.child = child;
    child.on('error', (error) => {
      current.child = null;
      resolve({ code: 1, error });
    });
    child.on('exit', (code, signal) => {
      current.child = null;
      resolve({
        code: code ?? (signal ? 1 : 0),
        signal,
        stopped: current.stopping,
      });
    });
  });
}

async function main() {
  const { values } = parseCli();
  if (values.help) {
    console.log(USAGE);
    return;
  }

  let channelsConfig;
  try {
    channelsConfig = await loadChannelsConfig();
  } catch (error) {
    if (error instanceof ChannelConfigError) {
      logger.error(`channel configuration error: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  let channels = channelsConfig.channels;
  if (values.channel) {
    channels = channels.filter((channel) => channel.id === values.channel);
    if (channels.length === 0) {
      logger.error(`channel not found: ${values.channel}`);
      process.exitCode = 1;
      return;
    }
  }
  const jobs = channels.filter((channel) => channel.source).map((channel) => buildChannelJob(channel));
  if (jobs.length === 0) {
    logger.info('no syncable channels (channels without source are manual-catalog channels)');
  } else {
    logger.info(
      `channel sync: ${jobs.map((job) => job.id).join(', ')} `
      + `(interval ${Math.round(syncIntervalMs() / 1000)}s)`,
    );
  }

  const current = { stopping: false, child: null };
  let sleepTimer = null;
  let sleepResolve = null;

  const stop = () => {
    current.stopping = true;
    if (current.child && !current.child.killed) {
      current.child.kill('SIGTERM');
    }
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (sleepResolve) {
      const resolve = sleepResolve;
      sleepResolve = null;
      resolve();
    }
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const sleep = (ms) => new Promise((resolve) => {
    if (current.stopping) {
      resolve();
      return;
    }
    sleepResolve = resolve;
    sleepTimer = setTimeout(() => {
      sleepTimer = null;
      sleepResolve = null;
      resolve();
    }, ms);
  });

  let failed = false;
  for (;;) {
    let roundFailed = false;
    for (const job of jobs) {
      if (current.stopping) break;
      const result = await runJob(job, current);
      if (result.code !== 0 && !current.stopping) {
        failed = true;
        roundFailed = true;
        logger.error(
          job.id
            ? `channel ${job.id} failed${result.signal ? ` (${result.signal})` : ` with code ${result.code}`}`
            : `sync failed${result.signal ? ` (${result.signal})` : ` with code ${result.code}`}`,
        );
      }
    }
    if (values.once || current.stopping) break;
    const waitMs = roundFailed
      ? Math.min(syncIntervalMs(), retryIntervalMs())
      : syncIntervalMs();
    if (roundFailed) {
      logger.warn(`retrying failed channels in ${Math.round(waitMs / 1000)}s`);
    }
    await sleep(waitMs);
    if (current.stopping) break;
  }

  if (values.once && failed) process.exitCode = 1;
}

main().catch((error) => {
  logger.error(error.stack || error.message);
  process.exitCode = 1;
});
