import { createApp } from "./app.js";
import { closeDatabase, connectDatabase, ensureAppIndexes } from "./config/db.js";
import { env } from "./config/env.js";

async function startServer(): Promise<void> {
  if (env.mongodbUri) {
    const db = await connectDatabase();
    await ensureAppIndexes(db);
    console.log(`Connected to MongoDB database '${env.mongodbDbName}'`);
  } else {
    console.warn(
      "MONGODB_URI is not configured; database-backed routes will be unavailable."
    );
  }

  const app = createApp();
  const server = app.listen(env.port, () => {
    console.log(`CaterPro API server listening on port ${env.port}`);
  });

  const shutdown = (signal: string): void => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await closeDatabase();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

startServer().catch((error: unknown) => {
  console.error("Failed to start CaterPro API server:", error);
  process.exit(1);
});
