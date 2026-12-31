import { serve } from '@hono/node-server';
import { getConfig } from './config.js';
import { createApp } from './app.js';

const config = getConfig();
const { app, worker } = createApp();

worker.start(800);

const server = serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    console.log(`[Email Blaster] Server aktif di http://${info.address}:${info.port}`);
    console.log(`[Email Blaster] OAuth Redirect URI: ${config.baseUrl}/api/oauth/google/callback`);
    console.log(`[Email Blaster] SQLite Database: ${config.sqlitePath}`);
  }
);

function shutdown(): void {
  worker.stop();
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
