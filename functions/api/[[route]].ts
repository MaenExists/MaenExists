import { handleApi } from "../../src/server/api.ts";
import type { Env } from "../../src/server/types.ts";

// Cloudflare Pages Function: every /api/* request lands here.
export const onRequest = (context: { request: Request; env: Env }) => handleApi(context.request, context.env);
