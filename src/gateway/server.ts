import http from "http";

import { AccountPool } from "./account_pool";
import { GatewayConfig } from "./gateway_config";
import { OpenAiGateway } from "./openai_gateway";

export function startGatewayServer(pool: AccountPool, config: GatewayConfig): http.Server {
  const gateway = new OpenAiGateway(pool, config);

  const server = http.createServer(async (req, res) => {
    try {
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

  server.listen(config.port, config.bindAddress);

  return server;
}
