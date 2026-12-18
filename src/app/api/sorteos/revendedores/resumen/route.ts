import { NextRequest, NextResponse } from "next/server";
import { getChatServiceClientForEmpresa } from "@/app/api/chat/_chat-service-client";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";
import { revendedorReportSlug } from "@/lib/sorteos/revendedor-report-token";
import { readCodigoVerificador } from "@/lib/sorteos/revendedor-codigo-verificador";

const VALID_STATES = ["confirmado", "pendiente_revision"];

export type RevendedorVentaDetalle = {
  id: string;
  numero_orden: number;
  fecha: string;
  comprador: string;
  boletos: number;
  monto: number;
  promo: string | null;
  estado_pago: string;
};

export type RevendedorSinCodigo = {
  ventas: number;
  ventas_pendientes: number;
  boletos: number;
  monto: number;
  detalle: RevendedorVentaDetalle[];
};

export type RevendedorResumenRow = {
  detalle?: RevendedorVentaDetalle[];
  id: string;
  nombre: string;
  codigo_referido: string | null;
  codigo_verificador: string | null;
  telefono: string | null;
  activo: boolean;
  clicks: number;
  clicks_redeemed: number;
  sesiones: number;
  ventas: number;
  ventas_pendientes: number;
  boletos: number;
  monto: number;
  conversion: number; // ventas / clicks (0..1)
  report_slug: string;
};

/**
 * GET /api/sorteos/revendedores/resumen?sorteo_id=... — módulo Revendedores.
 * READ-ONLY. Lista los revendedores del sorteo con métricas agregadas.
 * Requiere sesión ERP (operador).
 */
export async function GET(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) {
      return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    }
    const empresaId = ctx.auth.empresa_id;
    const sorteoId = (new URL(request.url).searchParams.get("sorteo_id") ?? "").trim();
    if (!sorteoId) {
      return NextResponse.json(errorResponse("sorteo_id es obligatorio"), { status: 400 });
    }

    // Período opcional (YYYY-MM-DD, hora de Paraguay -03:00). Filtra solo las ventas (órdenes).
    const sp = new URL(request.url).searchParams;
    const isoDay = /^\d{4}-\d{2}-\d{2}$/;
    const desdeQ = (sp.get("desde") ?? "").trim();
    const hastaQ = (sp.get("hasta") ?? "").trim();
    if ((desdeQ && !isoDay.test(desdeQ)) || (hastaQ && !isoDay.test(hastaQ))) {
      return NextResponse.json(errorResponse("Fechas inválidas (usar AAAA-MM-DD)"), { status: 400 });
    }
    const desdeTs = desdeQ ? `${desdeQ}T00:00:00.000-03:00` : null;
    const hastaTs = hastaQ ? `${hastaQ}T23:59:59.999-03:00` : null;
    const conPeriodo = Boolean(desdeTs || hastaTs);

    const sb = await getChatServiceClientForEmpresa(empresaId);

    // Revendedores del sorteo
    const { data: revRows, error: eRev } = await sb
      .from("sorteo_revendedores")
      .select("id, nombre, codigo_referido, telefono, activo, metadata")
      .eq("empresa_id", empresaId)
      .eq("sorteo_id", sorteoId)
      .order("nombre", { ascending: true });
    if (eRev) return NextResponse.json(errorResponse(eRev.message), { status: 400 });

    const revs = (revRows ?? []) as Array<{
      id: string;
      nombre: string;
      codigo_referido: string | null;
      telefono: string | null;
      activo: boolean;
      metadata: unknown;
    }>;

    const out: RevendedorResumenRow[] = [];
    for (const rv of revs) {
      const [clicksR, clicksRedeemedR, sesionesR, entradasR] = await Promise.all([
        sb.from("sorteo_revendedor_clicks").select("id", { count: "exact", head: true }).eq("empresa_id", empresaId).eq("revendedor_id", rv.id),
        sb.from("sorteo_revendedor_clicks").select("id", { count: "exact", head: true }).eq("empresa_id", empresaId).eq("revendedor_id", rv.id).not("redeemed_at", "is", null),
        sb.from("chat_flow_sessions").select("id", { count: "exact", head: true }).eq("empresa_id", empresaId).eq("revendedor_id", rv.id),
        (() => {
          let q = sb
            .from("sorteo_entradas")
            .select("id, numero_orden, created_at, nombre_participante, estado_pago, monto_total, cantidad_boletos, promo_nombre")
            .eq("empresa_id", empresaId)
            .eq("sorteo_id", sorteoId)
            .eq("revendedor_id", rv.id);
          if (desdeTs) q = q.gte("created_at", desdeTs);
          if (hastaTs) q = q.lte("created_at", hastaTs);
          return q;
        })(),
      ]);

      let ventas = 0;
      let ventasPend = 0;
      let boletos = 0;
      let monto = 0;
      const detalle: RevendedorVentaDetalle[] = [];
      for (const e of (entradasR.data ?? []) as Array<{
        id?: string;
        numero_orden?: number;
        created_at?: string;
        nombre_participante?: string;
        promo_nombre?: string | null;
        estado_pago?: string;
        monto_total?: unknown;
        cantidad_boletos?: unknown;
      }>) {
        const st = String(e.estado_pago ?? "");
        if (!VALID_STATES.includes(st)) continue;
        if (conPeriodo) {
          detalle.push({
            id: String(e.id ?? ""),
            numero_orden: Number(e.numero_orden ?? 0),
            fecha: String(e.created_at ?? ""),
            comprador: String(e.nombre_participante ?? ""),
            boletos: Number(e.cantidad_boletos) || 0,
            monto: Number(e.monto_total) || 0,
            promo: e.promo_nombre ?? null,
            estado_pago: st,
          });
        }
        ventas += 1;
        if (st === "pendiente_revision") ventasPend += 1;
        const m = Number(e.monto_total);
        if (Number.isFinite(m)) monto += m;
        const c = Number(e.cantidad_boletos);
        if (Number.isFinite(c) && c > 0) boletos += Math.trunc(c);
      }
      const clicks = clicksR.count ?? 0;

      out.push({
        id: rv.id,
        nombre: rv.nombre,
        codigo_referido: rv.codigo_referido,
        codigo_verificador: readCodigoVerificador(rv.metadata),
        telefono: rv.telefono,
        activo: rv.activo,
        clicks,
        clicks_redeemed: clicksRedeemedR.count ?? 0,
        sesiones: sesionesR.count ?? 0,
        ventas,
        ventas_pendientes: ventasPend,
        boletos,
        monto,
        conversion: clicks > 0 ? ventas / clicks : 0,
        report_slug: revendedorReportSlug(rv.id),
        ...(conPeriodo ? { detalle } : {}),
      });
    }

    // Orden por ventas desc para el leaderboard
    out.sort((a, b) => b.ventas - a.ventas || b.monto - a.monto);

    // Ventas sin código de vendedor (sin revendedor asignado): grupo aparte, no se mezclan con las de código.
    let sinQ = sb
      .from("sorteo_entradas")
      .select("id, numero_orden, created_at, nombre_participante, estado_pago, monto_total, cantidad_boletos, promo_nombre")
      .eq("empresa_id", empresaId)
      .eq("sorteo_id", sorteoId)
      .is("revendedor_id", null);
    if (desdeTs) sinQ = sinQ.gte("created_at", desdeTs);
    if (hastaTs) sinQ = sinQ.lte("created_at", hastaTs);
    const { data: sinRows, error: eSin } = await sinQ.order("created_at", { ascending: true }).limit(5000);
    if (eSin) return NextResponse.json(errorResponse(eSin.message), { status: 400 });
    const sinCodigo: RevendedorSinCodigo = { ventas: 0, ventas_pendientes: 0, boletos: 0, monto: 0, detalle: [] };
    for (const e of (sinRows ?? []) as Array<{
      id?: string;
      numero_orden?: number;
      created_at?: string;
      nombre_participante?: string;
      promo_nombre?: string | null;
      estado_pago?: string;
      monto_total?: unknown;
      cantidad_boletos?: unknown;
    }>) {
      const st = String(e.estado_pago ?? "");
      if (!VALID_STATES.includes(st)) continue;
      const m = Number(e.monto_total) || 0;
      const c = Number(e.cantidad_boletos) || 0;
      sinCodigo.ventas += 1;
      if (st === "pendiente_revision") sinCodigo.ventas_pendientes += 1;
      sinCodigo.monto += m;
      if (c > 0) sinCodigo.boletos += Math.trunc(c);
      sinCodigo.detalle.push({
        id: String(e.id ?? ""),
        numero_orden: Number(e.numero_orden ?? 0),
        fecha: String(e.created_at ?? ""),
        comprador: String(e.nombre_participante ?? ""),
        boletos: c,
        monto: m,
        promo: e.promo_nombre ?? null,
        estado_pago: st,
      });
    }

    const totales = {
      revendedores: out.length,
      ventas: out.reduce((s, r) => s + r.ventas, 0),
      boletos: out.reduce((s, r) => s + r.boletos, 0),
      monto: out.reduce((s, r) => s + r.monto, 0),
      clicks: out.reduce((s, r) => s + r.clicks, 0),
    };

    return NextResponse.json(successResponse({ sorteo_id: sorteoId, totales, revendedores: out, sin_codigo: sinCodigo }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Error";
    return NextResponse.json(errorResponse(msg), { status: 500 });
  }
}
