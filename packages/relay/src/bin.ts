#!/usr/bin/env node
import path from 'node:path';
import { DirectoRelay } from './index.js';

function getArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const port = Number(getArg('--port', process.env.PORT ?? '7777'));
const host = getArg('--host', process.env.HOST ?? '127.0.0.1')!;
const dataFile = getArg('--data', process.env.DIRECTO_DATA ?? path.resolve(process.cwd(), '.directo-data/relay.jsonl'));

const relay = new DirectoRelay({ port, host, storagePath: dataFile });

relay.start().then((url) => {
  console.log(`\n⚡ Directo Sovereign Relay (NIP-01 / DOCP-1) listening on ${url}`);
  console.log(`   Health & NIP-11: http://${host}:${relay.port}/health`);
  console.log(`   Storage:         ${dataFile}`);
  console.log(`   Loaded events:   ${relay.eventCount}\n`);
});

process.on('SIGINT', async () => {
  console.log('\nShutting down Directo Sovereign Relay...');
  await relay.stop();
  process.exit(0);
});
