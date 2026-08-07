require('dotenv').config({ quiet: true });

const { config } = require('./config');
const { closeDatabase } = require('./db');
const { createApp } = require('./app');

let app;
let server;
let shuttingDown = false;

async function startServer() {
  app = await createApp();
  const port = config.port || Number(process.env.PORT) || 3000;
  const host = config.host || process.env.HOST || '127.0.0.1';
  server = app.listen(port, host, () => {
    console.log(`CMS AI CMS 已启动：http://${host}:${port}`);
  });
  return { app, server };
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在安全退出...`);
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeDatabase();
}

const ready = startServer().catch((error) => {
  console.error('CMS 启动失败:', error.message);
  process.exitCode = 1;
  throw error;
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    shutdown(signal)
      .then(() => { process.exitCode = 0; })
      .catch((error) => {
        console.error('CMS 关闭失败:', error.message);
        process.exitCode = 1;
      });
  });
}

module.exports = {
  ready,
  startServer,
  shutdown,
  get app() { return app; },
  get server() { return server; },
};
