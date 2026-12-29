import type { Server } from "node:http";
import { createReviewerHttpServer } from "./reviewer-http";

export function startReviewerServer(): Server {
  const configuredPort = process.env.PORT;
  const port = configuredPort === undefined ? 3000 : Number(configuredPort);
  if (
    configuredPort !== undefined &&
    !/^\d+$/.test(configuredPort) ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  ) {
    throw new Error("PORT must be a valid TCP port.");
  }

  const server = createReviewerHttpServer({
    sharedSecret: process.env.REVIEWER_SHARED_SECRET,
  });
  server.listen(port, () => {
    process.stdout.write(`Reviewer server listening on port ${port}.\n`);
  });
  return server;
}

if (require.main === module) startReviewerServer();
