import { NextRequest, NextResponse } from "next/server";
import { getUserAndEmpresa } from "@/lib/middleware/auth";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { getChatPostgresPool } from "@/lib/supabase/chat-pg-pool";
import { getSingleClientSchemaOrNull } from "@/lib/instance/single-client";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";
import { facturacionAutomaticaDesde, facturasTrabadas } from "@/lib/sorteos/facturacion-automatica";

/** GET /api/sorteos/facturacion/automatica — si está encendida, desde cuándo y qué facturas quedaron trabadas. */
export async function GET(request: NextRequest) {
  try {
    const auth = await getUserAndEmpresa(request);
    if (!auth) return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });

    const desde = facturacionAutomaticaDesde();
    const raw = getSingleClientSchemaOrNull();
    const pool = getChatPostgresPool();
    if (!desde || !raw || !pool) return NextResponse.json(successResponse({ activa: false, desde: null, trabadas: [] }));

    const trabadas = await facturasTrabadas(pool, assertAllowedChatDataSchema(raw), auth.empresa_id, desde);
    return NextResponse.json(successResponse({ activa: true, desde: desde.toISOString(), trabadas }));
  } catch (err) {
    return NextResponse.json(errorResponse(err instanceof Error ? err.message : "Error"), { status: 500 });
  }
}
