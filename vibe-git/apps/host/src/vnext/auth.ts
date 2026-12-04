import type { FastifyRequest } from "fastify";
import type { V20Service } from "../v20/service.js";
import { forbidden } from "../domain/errors.js";

export function requireBrowserAction(request: FastifyRequest): void {
  if (request.headers["x-vibe-action"] !== "1") throw forbidden("请在本项目 Web 工作台操作");
  if (request.headers["sec-fetch-site"] === "cross-site") throw forbidden("不接受跨站写入");
}

export function authenticateVNext(request: FastifyRequest, service: V20Service) {
  if (request.headers.authorization) return service.authenticateBearer(request.headers.authorization);
  if (request.method !== "GET" && request.method !== "HEAD") requireBrowserAction(request);
  return service.authenticateSession(request.headers.cookie);
}
