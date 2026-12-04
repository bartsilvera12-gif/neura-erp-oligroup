import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { fetchDataSchemaForEmpresaId } from "@/lib/supabase/empresa-data-schema";
import { getChatPostgresPool, quoteSchemaTable } from "@/lib/supabase/chat-pg-pool";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";
import { buildXlsxBuffer, xlsxResponseHeaders, nowStamp } from "@/lib/excel/export";

/**
 * Reporte de solo lectura: desglose de IVA por factura emitida.
 * Toma `factura_items` ya guardados (subtotal / iva / total) y clasifica cada ítem por tasa:
 *  - iva = 0 → exenta; iva ≈ total/21 → 5%; resto → 10%.
 * No modifica facturas ni toca SIFEN.
 */
export interface DesgloseIvaRow {
  numero_factura: string;
  fecha: string;
  cliente: string;
  ruc: string;
  total_factura: number;
  base_10: number;
  iva_10: number;
  base_5: number;
  iva_5: number;
  exenta: number;
  total_iva: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request: NextRequest) {
  const ctx = await getTenantSupabaseFromAuth(request);
  if (!ctx) return new Response("Unauthorized", { status: 401 });
  const empresaId = ctx.auth.empresa_id;

  const sp = new URL(request.url).searchParams;
  const desde = sp.get("desde") ?? "";
  const hasta = sp.get("hasta") ?? "";
  const formato = sp.get("formato") ?? "json";
  if ((desde && !DATE_RE.test(desde)) || (hasta && !DATE_RE.test(hasta))) {
    return NextResponse.json({ success: false, error: "Fechas inválidas (use AAAA-MM-DD)." }, { status: 400 });
  }

  try {
    const schema = assertAllowedChatDataSchema(await fetchDataSchemaForEmpresaId(empresaId));
    const pool = getChatPostgresPool();
    if (!pool) throw new Error("Pool no disponible.");
    const tf = quoteSchemaTable(schema, "facturas");
    const ti = quoteSchemaTable(schema, "factura_items");
    const tc = quoteSchemaTable(schema, "clientes");

    const { rows } = await pool.query(
      `WITH it AS (
         SELECT factura_id,
           CASE WHEN COALESCE(iva,0) = 0 THEN 0
                WHEN abs(iva - round(total / 21.0)) <= 1 THEN 5
                ELSE 10 END AS tasa,
           subtotal, iva, total
         FROM ${ti} WHERE empresa_id = $1::uuid
       )
       SELECT f.numero_factura, f.fecha::text AS fecha, f.monto,
              COALESCE(NULLIF(c.empresa,''), c.nombre, '') AS cliente,
              COALESCE(NULLIF(c.ruc,''), NULLIF(c.documento,''), '') AS ruc,
              COALESCE(SUM(it.subtotal) FILTER (WHERE it.tasa = 10), 0) AS base_10,
              COALESCE(SUM(it.iva)      FILTER (WHERE it.tasa = 10), 0) AS iva_10,
              COALESCE(SUM(it.subtotal) FILTER (WHERE it.tasa = 5), 0)  AS base_5,
              COALESCE(SUM(it.iva)      FILTER (WHERE it.tasa = 5), 0)  AS iva_5,
              COALESCE(SUM(it.total)    FILTER (WHERE it.tasa = 0), 0)  AS exenta
       FROM ${tf} f
       LEFT JOIN ${tc} c ON c.id = f.cliente_id
       LEFT JOIN it ON it.factura_id = f.id
       WHERE f.empresa_id = $1::uuid
         AND f.anulado_at IS NULL
         AND ($2::date IS NULL OR f.fecha >= $2::date)
         AND ($3::date IS NULL OR f.fecha <= $3::date)
       GROUP BY f.id, f.numero_factura, f.fecha, f.monto, c.empresa, c.nombre, c.ruc, c.documento
       ORDER BY f.fecha ASC, f.numero_factura ASC
       LIMIT 20000`,
      [empresaId, desde || null, hasta || null]
    );

    const data: DesgloseIvaRow[] = rows.map((r) => {
      const iva_10 = Number(r.iva_10);
      const iva_5 = Number(r.iva_5);
      return {
        numero_factura: r.numero_factura,
        fecha: r.fecha,
        cliente: r.cliente,
        ruc: r.ruc,
        total_factura: Number(r.monto),
        base_10: Number(r.base_10),
        iva_10,
        base_5: Number(r.base_5),
        iva_5,
        exenta: Number(r.exenta),
        total_iva: iva_10 + iva_5,
      };
    });

    if (formato === "xlsx") {
      const buf = buildXlsxBuffer(data, [
        { header: "NUMERO_FACTURA", value: (r) => r.numero_factura, width: 18 },
        { header: "FECHA", value: (r) => r.fecha, width: 12 },
        { header: "CLIENTE_RAZON_SOCIAL", value: (r) => r.cliente, width: 34 },
        { header: "RUC_CI", value: (r) => r.ruc, width: 16 },
        { header: "TOTAL_FACTURA", value: (r) => r.total_factura, width: 15 },
        { header: "BASE_GRAVADA_IVA_10", value: (r) => r.base_10, width: 18 },
        { header: "IVA_10", value: (r) => r.iva_10, width: 12 },
        { header: "BASE_GRAVADA_IVA_5", value: (r) => r.base_5, width: 18 },
        { header: "IVA_5", value: (r) => r.iva_5, width: 12 },
        { header: "EXENTA", value: (r) => r.exenta, width: 12 },
        { header: "TOTAL_IVA", value: (r) => r.total_iva, width: 12 },
      ], { sheetName: "Desglose IVA" });
      return new Response(new Uint8Array(buf), {
        status: 200,
        headers: xlsxResponseHeaders(`facturas-desglose-iva-${nowStamp()}`),
      });
    }

    return NextResponse.json({ success: true, data });
  } catch (err) {
    console.error("[/api/facturas/desglose-iva]", err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: "No se pudo generar el desglose." }, { status: 500 });
  }
}
