import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { fetchDataSchemaForEmpresaId } from "@/lib/supabase/empresa-data-schema";
import { getChatPostgresPool, quoteSchemaTable } from "@/lib/supabase/chat-pg-pool";
import { assertAllowedChatDataSchema } from "@/lib/supabase/chat-data-schema";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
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
       SELECT f.numero_factura, f.fecha::text AS fecha, f.monto, f.estado,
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
       GROUP BY f.id, f.numero_factura, f.fecha, f.monto, f.estado, c.empresa, c.nombre, c.ruc, c.documento
       ORDER BY f.fecha ASC, f.numero_factura ASC
       LIMIT 20000`,
      [empresaId, desde || null, hasta || null]
    );

    const estados = new Map<string, string>(rows.map((r) => [r.numero_factura as string, (r.estado ?? "") as string]));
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

    if (formato === "pdf") {
      const pdf = await PDFDocument.create();
      const font = await pdf.embedFont(StandardFonts.Helvetica);
      const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
      const W = 842, H = 595, M = 30;
      const fmt = (n: number) => new Intl.NumberFormat("es-PY").format(Math.round(n));
      const clip = (s: string, max: number) => {
        const t = (s || "").replace(/[^\x20-\xFF]/g, "?");
        return t.length > max ? t.slice(0, max - 1) + "." : t;
      };
      const fechaFmt = (iso: string) => (DATE_RE.test(iso) ? `${iso.slice(8)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso);
      // columnas: [titulo, x, ancho, alineacion]
      const cols: { t: string; x: number; r: boolean }[] = [
        { t: "Factura", x: M, r: false },
        { t: "Fecha", x: 125, r: false },
        { t: "Cliente / Razon social", x: 180, r: false },
        { t: "RUC / CI", x: 330, r: false },
        { t: "Estado", x: 400, r: false },
        { t: "Monto", x: 505, r: true },
        { t: "Base 10%", x: 560, r: true },
        { t: "IVA 10%", x: 610, r: true },
        { t: "Base 5%", x: 660, r: true },
        { t: "IVA 5%", x: 710, r: true },
        { t: "Exenta", x: 765, r: true },
        { t: "Total IVA", x: W - M, r: true },
      ];
      const txt = (page: ReturnType<typeof pdf.addPage>, s: string, c: { x: number; r: boolean }, y: number, f = font, size = 7) => {
        const w = f.widthOfTextAtSize(s, size);
        page.drawText(s, { x: c.r ? c.x - w : c.x, y, size, font: f, color: rgb(0.1, 0.1, 0.1) });
      };
      const periodo = `${desde ? fechaFmt(desde) : "inicio"} al ${hasta ? fechaFmt(hasta) : "hoy"}`;
      let page = pdf.addPage([W, H]);
      let y = H - M;
      const totalPeriodo = data.reduce((a, r) => a + r.total_factura, 0);
      const header = () => {
        page.drawText(`Historial de facturas emitidas - ${periodo}`, { x: M, y, size: 13, font: bold });
        const resumen = `TOTAL GENERAL: Gs. ${fmt(totalPeriodo)} (${data.length} facturas)`;
        page.drawText(resumen, { x: W - M - bold.widthOfTextAtSize(resumen, 9), y: y + 2, size: 9, font: bold });
        y -= 22;
        cols.forEach((c) => txt(page, c.t, c, y, bold, 7));
        y -= 4;
        page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: rgb(0.4, 0.4, 0.4) });
        y -= 11;
      };
      header();
      const tot = { total: 0, b10: 0, i10: 0, b5: 0, i5: 0, ex: 0, iva: 0 };
      for (const r of data) {
        if (y < M + 30) {
          page = pdf.addPage([W, H]);
          y = H - M;
          header();
        }
        const vals = [
          clip(r.numero_factura, 22), fechaFmt(r.fecha), clip(r.cliente, 36), clip(r.ruc, 14),
          clip(String(estados.get(r.numero_factura) ?? ""), 20),
          fmt(r.total_factura), fmt(r.base_10), fmt(r.iva_10), fmt(r.base_5), fmt(r.iva_5), fmt(r.exenta), fmt(r.total_iva),
        ];
        vals.forEach((v, i) => txt(page, v, cols[i], y));
        y -= 11;
        tot.total += r.total_factura; tot.b10 += r.base_10; tot.i10 += r.iva_10;
        tot.b5 += r.base_5; tot.i5 += r.iva_5; tot.ex += r.exenta; tot.iva += r.total_iva;
      }
      if (y < M + 40) {
        page = pdf.addPage([W, H]);
        y = H - M;
      }
      y -= 2;
      page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.8, color: rgb(0.2, 0.2, 0.2) });
      y -= 12;
      txt(page, `TOTAL GENERAL (${data.length} facturas)`, cols[0], y, bold, 8);
      [tot.total, tot.b10, tot.i10, tot.b5, tot.i5, tot.ex, tot.iva].forEach((v, i) => txt(page, fmt(v), cols[5 + i], y, bold, 8));
      y -= 18;
      page.drawText(`Monto total facturado en el periodo: Gs. ${fmt(tot.total)}`, { x: M, y, size: 11, font: bold });
      const bytes = await pdf.save();
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="facturas-${desde || "inicio"}-a-${hasta || "hoy"}.pdf"`,
          "Cache-Control": "no-store",
        },
      });
    }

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
