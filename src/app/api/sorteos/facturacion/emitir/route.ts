import { NextRequest, NextResponse } from "next/server";
import { getFacturasSupabaseFromAuth } from "@/lib/facturacion/facturas-service-client";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { tasaIvaDesdeIvaTipo } from "@/lib/facturacion/factura-item-montos";
import { facturarVentaSorteo, obtenerClienteOcasional } from "@/lib/sorteos/facturar-venta";

/**
 * POST /api/sorteos/facturacion/emitir
 *
 * Crea la factura comercial (facturas + factura_items) para una o varias VENTAS de sorteo
 * (sorteo_entradas) confirmadas y SIN facturar, y vincula cada venta a su factura
 * (`sorteo_entradas.factura_id`) para el control de duplicados. NO emite a SIFEN: eso lo hace
 * el panel SIFEN existente sobre la factura creada (borrador -> firmar -> enviar -> KuDE).
 *
 * Emisión manual desde la pantalla. La automática vive en `lib/sorteos/facturacion-automatica.ts`.
 * Receptor: cliente ocasional (sin identificar) salvo `receptor: "comprador"`, que usa el `cliente_id` de la venta.
 *
 * Body: { entrada_ids: string[], iva_tipo?: "exenta"|"iva_5"|"iva_10", receptor?: "ocasional"|"comprador" }
 * Devuelve: { results: [{ entrada_id, ok, factura_id?, numero_factura?, error? }], creadas, fallidas }
 */
export async function POST(request: NextRequest) {
  try {
    const ctx = await getFacturasSupabaseFromAuth(request);
    if (!ctx) {
      return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    }
    const { auth, supabase } = ctx;
    const empresaId = auth.empresa_id;

    const body = (await request.json().catch(() => ({}))) as {
      entrada_ids?: unknown;
      iva_tipo?: unknown;
      receptor?: unknown;
    };

    const entradaIds = Array.isArray(body.entrada_ids)
      ? body.entrada_ids.map((x) => String(x ?? "").trim()).filter(Boolean)
      : [];
    if (entradaIds.length === 0) {
      return NextResponse.json(errorResponse("Seleccioná al menos una venta para facturar."), { status: 400 });
    }
    if (entradaIds.length > 100) {
      return NextResponse.json(errorResponse("Máximo 100 ventas por emisión."), { status: 400 });
    }

    const ivaTipoRaw = typeof body.iva_tipo === "string" ? body.iva_tipo.trim().toLowerCase() : "";
    if (ivaTipoRaw && !["exenta", "iva_5", "iva_10"].includes(ivaTipoRaw)) {
      return NextResponse.json(errorResponse("iva_tipo inválido: use 'exenta', 'iva_5' o 'iva_10'."), { status: 400 });
    }
    const tasaIvaItem = tasaIvaDesdeIvaTipo(ivaTipoRaw);

    type Result = {
      entrada_id: string;
      ok: boolean;
      factura_id?: string;
      numero_factura?: string;
      error?: string;
    };
    const results: Result[] = [];

    const clienteOcasionalId =
      body.receptor === "comprador" ? null : await obtenerClienteOcasional(supabase, empresaId);

    for (const entradaId of entradaIds) {
      try {
        const r = await facturarVentaSorteo({
          supabase,
          empresaId,
          entradaId,
          tasaIva: tasaIvaItem,
          clienteOcasionalId,
        });
        results.push({ entrada_id: entradaId, ...r });
      } catch (err) {
        results.push({ entrada_id: entradaId, ok: false, error: err instanceof Error ? err.message : "Error" });
      }
    }

    const creadas = results.filter((r) => r.ok).length;
    const fallidas = results.length - creadas;
    return NextResponse.json(successResponse({ results, creadas, fallidas }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Error";
    return NextResponse.json(errorResponse(msg), { status: 500 });
  }
}
