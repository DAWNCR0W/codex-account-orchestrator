import http from "http";

import { AccountPool } from "./account_pool";
import { authorizeGatewayRequest } from "./client_auth";
import { GatewayConfig } from "./gateway_config";
import { GatewayMetrics, handleMonitoringRequest } from "./monitoring";
import { OpenAiGateway } from "./openai_gateway";

export function startGatewayServer(pool: AccountPool, config: GatewayConfig): http.Server {
  if (config.remote && (config.clients ?? []).length === 0) {
    throw new Error("Remote gateway requires at least one authenticated client.");
  }
  const gateway = new OpenAiGateway(pool, config);
  const metrics = new GatewayMetrics();

  const server = http.createServer(async (req, res) => {
    const clientId = authorizeGatewayRequest(req, res, config);
    if (!clientId) return;
    const startedAtMs = metrics.requestStarted(clientId);
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      metrics.requestFinished(clientId, res.statusCode, startedAtMs, res.writableFinished);
    };
    res.once("finish", finish);
    res.once("close", finish);
    try {
      if (req.url && new URL(req.url, "http://localhost").pathname === "/health") metrics.healthChecked();
      if (await handleMonitoringRequest(req, res, pool, config, metrics)) return;
      await gateway.handleRequest(req, res);
    } catch {
      if (res.headersSent || res.writableEnded || res.destroyed) {
        res.destroy();
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "gateway_error" }));
    }
  });

  server.maxConnections = config.remote ? config.maxConnections : Number.POSITIVE_INFINITY;

  server.listen(config.port, config.bindAddress);

  return server;
}
