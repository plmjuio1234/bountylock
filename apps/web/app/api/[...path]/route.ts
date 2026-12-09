import { handleApi } from "../../../server/api.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handleApi;
export const POST = handleApi;
export const PATCH = handleApi;
