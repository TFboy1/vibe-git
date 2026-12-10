import { workerData, type MessagePort } from "node:worker_threads";
import pg from "pg";
import { queryPostgres } from "./storage-driver.js";

const port: MessagePort = workerData.port;
pg.types.setTypeParser(20, Number);
const client = new pg.Client({
  connectionString: workerData.url,
  connectionTimeoutMillis: 8000,
  statement_timeout: 30000
});
const connected = client.connect().then(
  () => null,
  () => "PostgreSQL 连接失败"
);
client.on("error", () => {}); // A subsequent query reports a closed connection.
port.on("message", async ({ sql, args, signal }) => {
  try {
    const error = await connected;
    if (error) throw Error(error);
    port.postMessage(await queryPostgres(client, sql, args));
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error.message : "PostgreSQL 查询失败" });
  } finally {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  }
});
