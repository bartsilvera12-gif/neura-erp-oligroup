import { NextRequest, NextResponse } from "next/server";
import { getChatPostgresPool } from "@/lib/supabase/chat-pg-pool";
import { getChatServiceClientForEmpresa } from "@/app/api/chat/_chat-service-client";
import { getSingleClientSchemaOrNull, isSingleClientMode } from "@/lib/instance/single-client";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";
import { runRecontactRulesOnce } from "@/lib/chat/recontact-runner";
import type { SupabaseAdmin } from "@/lib/chat/types";

/**
 * /api/cron/recontacto-flujos — ejecuta las automatizaciones de recontacto activas
 * (Conversaciones > Flujos > Automatizaciones). Protegido por CRON_SECRET (Bearer).
 * Programar cada 1-2 minutos, ej.: curl -fsS -H "Authorization: Bearer ${CRON_SECRET}" \
 *   "http://localhost:3000/api/cron/recontacto-flujos"
 */
async function handle(request: NextRequest) {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  const auth = (request.headers.get("authorization") ?? "").trim();
  if (!secret) {
    return NextResponse.json({ ok: false, error: "cron_secret_not_configured" }, { status: 503 });
  }
  if (!auth.startsWith("Bearer ") || auth.slice("Bearer ".length).trim() !== secret) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  if (!isSingleClientMode()) {
    return NextResponse.json({ ok: false, error: "cron_disabled_in_multi_tenant" }, { status: 400 });
  }
  const dataSchemaRaw = getSingleClientSchemaOrNull();
  if (!dataSchemaRaw) {
    return NextResponse.json({ ok: false, error: "single_client_schema_missing" }, { status: 500 });
  }
  const schema = assertAllowedChatDataSchema(dataSchemaRaw);
  const pool = getChatPostgresPool();
  if (!pool) return NextResponse.json({ ok: false, error: "pool_unavailable" }, { status: 503 });
  const empQ = await pool.query<{ id: string }>(`SELECT id::text AS id FROM "${schema}".empresas LIMIT 1`);
  if ((empQ.rowCount ?? 0) === 0) {
    return NextResponse.json({ ok: false, error: "empresa_not_found" }, { status: 404 });
  }
  const empresaId = empQ.rows[0].id;
  const sb = (await getChatServiceClientForEmpresa(empresaId)) as unknown as SupabaseAdmin;

  const summary = await runRecontactRulesOnce({ supabase: sb, empresaId, dataSchema: schema });
  return NextResponse.json({ ok: true, empresaId, ...summary });
}

export async function GET(request: NextRequest) {
  try {
    return await handle(request);
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  return GET(request);
}
