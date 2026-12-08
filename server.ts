import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createNocApp, type NocAppContext } from './src/server/app.ts';
import { UnconfiguredDbRepository } from './src/server/repository.ts';

async function startServer(): Promise<void> {
  let ctx: NocAppContext;
  try {
    ctx = await createNocApp();
  } catch (err) {
    const reason =
      err instanceof Error ? err.message : 'PostgreSQL indisponível.';
    console.warn(`[NOC Sentinel] Inicializando sem banco configurado: ${reason}`);
    ctx = await createNocApp({
      repo: new UnconfiguredDbRepository(reason),
    });
  }
  const { app, cfg, engine, clock } = ctx;

  // Independent background worker for SLA / rule / commitment monitoring & outbox retries
  const monitorInterval = setInterval(async () => {
    try {
      await engine.runMonitorCycle('interval-worker');
    } catch (err) {
      console.error('[NOC Monitor Worker] Falha no ciclo de monitoramento:', err);
    }
  }, 30_000);
  monitorInterval.unref();

  // Run one initial monitor/outbox check cleanly at startup
  void engine.runMonitorCycle('startup').catch((err) => {
    console.error('[NOC Monitor Worker] Erro na verificação inicial:', err);
  });

  // === Mount Vite in dev or serve dist/ in production ===
  const distDir = path.resolve(process.cwd(), 'dist');
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(distDir);

  if (isProd) {
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (req.method === 'GET' && !req.path.startsWith('/api/')) {
        res.sendFile(path.join(distDir, 'index.html'));
        return;
      }
      next();
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(cfg.port, '0.0.0.0', () => {
    console.log(
      `NOC Sentinel (${cfg.mode.toUpperCase()}) running on http://0.0.0.0:${cfg.port} @ ${clock.now().toISOString()}`,
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start NOC Sentinel server:', err);
  process.exit(1);
});
