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

没有 /data/channels.json（或 CHANNELS_FILE 指定的文件）时，按原有单频道环境变量工作。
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
  };
  if (channel.transcode !== null) {
    env.INGEST_TRANSCODE = String(channel.transcode);
  }
  if (channel.fallbackTranscode !== null) {
    env.INGEST_FALLBACK_TRANSCODE = String(channel.fallbackTranscode);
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

  let jobs;
  if (channelsConfig) {
    let channels = channelsConfig.channels;
    if (values.channel) {
      channels = channels.filter((channel) => channel.id === values.channel);
      if (channels.length === 0) {
        logger.error(`channel not found: ${values.channel}`);
        process.exitCode = 1;
        return;
      }
    }
    jobs = channels.map((channel) => buildChannelJob(channel));
    logger.info(
      `multi-channel sync: ${jobs.map((job) => job.id).join(', ')} `
      + `(interval ${Math.round(syncIntervalMs() / 1000)}s)`,
    );
  } else {
    if (values.channel) {
      logger.error('--channel requires a channels config file (CHANNELS_FILE / /data/channels.json)');
      process.exitCode = 1;
      return;
    }
    jobs = [{
      id: null,
      label: null,
      args: ['--incremental'],
      env: { ...process.env },
    }];
    logger.info(`single-channel sync (interval ${Math.round(syncIntervalMs() / 1000)}s)`);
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
    for (const job of jobs) {
      if (current.stopping) break;
      const result = await runJob(job, current);
      if (result.code !== 0 && !current.stopping) {
        failed = true;
        logger.error(
          job.id
            ? `channel ${job.id} failed${result.signal ? ` (${result.signal})` : ` with code ${result.code}`}`
            : `sync failed${result.signal ? ` (${result.signal})` : ` with code ${result.code}`}`,
        );
      }
    }
    if (values.once || current.stopping) break;
    await sleep(syncIntervalMs());
    if (current.stopping) break;
  }

  if (values.once && failed) process.exitCode = 1;
}

main().catch((error) => {
  logger.error(error.stack || error.message);
  process.exitCode = 1;
});
