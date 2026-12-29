import "server-only";
import type { Pool } from "pg";
import { NextRequest, type NextResponse } from "next/server";
import { quoteSchemaTable } from "@/lib/supabase/chat-pg-pool";
import { getFacturasServiceClientForEmpresa } from "@/lib/facturacion/facturas-service-client";
import { tasaIvaDesdeIvaTipo } from "@/lib/facturacion/factura-item-montos";
import { handleSifenBorradorPost } from "@/lib/sifen/handle-sifen-borrador-post";
import { handleSifenXmlPost } from "@/lib/sifen/handle-sifen-xml-post";
import { handleSifenFirmarPost } from "@/lib/sifen/handle-sifen-firmar-post";
import { handleSifenEnviarPost } from "@/lib/sifen/handle-sifen-enviar-post";
import { handleSifenConsultaLotePost } from "@/lib/sifen/handle-sifen-consulta-lote-post";
import { facturarVentaSorteo, obtenerClienteOcasional, topeClienteOcasionalGs } from "@/lib/sorteos/facturar-venta";

/**
 * Factura sola cada venta confirmada, a nombre del cliente ocasional, y la envía a la SET.
 *
 * Apagada por defecto. Se enciende con FACTURACION_SORTEOS_DESDE (fecha ISO con zona, p. ej.
 * 2026-12-30T00:00:00-03:00): solo toma ventas creadas desde ese momento, nunca las anteriores.
 * IVA: FACTURACION_SORTEOS_IVA = iva_10 (default) | iva_5 | exenta.
 *
 * Freno: con MAX_TRABADAS facturas sin poder aprobarse deja de crear nuevas, para no quemar
 * numeración si hay un problema general (certificado, timbrado, SET caída).
 */
const LOTE_VENTAS = 10;
const LOTE_SIFEN = 20;
const MAX_TRABADAS = 3;
const PAUSA_TRAS_ERROR_MS = 30 * 60_000;
const LOG = "[facturacion-automatica]";

/** Si falla el alta de una factura ya se gastó un número: no reintentar cada minuto. */
let pausaAltaHasta = 0;

export function facturacionAutomaticaDesde(): Date | null {
  const raw = (process.env.FACTURACION_SORTEOS_DESDE ?? "").trim();
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    console.error(LOG, "FACTURACION_SORTEOS_DESDE no es una fecha válida; queda apagada", raw);
    return null;
  }
  return d;
}

export type FacturaTrabada = { factura_id: string; numero_factura: string | null; estado: string; error: string | null };

/** Facturas de ventas rechazadas, con error de envío, o que llevan más de 10 minutos sin llegar a enviarse. */
export async function facturasTrabadas(
  pool: Pool,
  schema: string,
  empresaId: string,
  desde: Date
): Promise<FacturaTrabada[]> {
  const r = await pool.query<FacturaTrabada>(
    `SELECT f.id::text AS factura_id, f.numero_factura, COALESCE(fe.estado_sifen::text, 'sin_borrador') AS estado, fe.error
       FROM ${quoteSchemaTable(schema, "sorteo_entradas")} e
       JOIN ${quoteSchemaTable(schema, "facturas")} f ON f.id = e.factura_id
       LEFT JOIN ${quoteSchemaTable(schema, "factura_electronica")} fe ON fe.factura_id = f.id
      WHERE e.empresa_id = $1::uuid AND e.facturado_at >= $2 AND f.estado <> 'Anulado'
        AND (fe.estado_sifen IN ('error_envio', 'rechazado')
             OR ((fe.id IS NULL OR fe.estado_sifen IN ('borrador', 'generado', 'firmado'))
                 AND e.facturado_at < now() - interval '10 minutes'))
      ORDER BY e.facturado_at
      LIMIT 50`,
    [empresaId, desde]
  );
  return r.rows;
}

type Supabase = Awaited<ReturnType<typeof getFacturasServiceClientForEmpresa>>;

/** Lleva una factura desde el estado en que esté hasta enviada. Corta en el primer paso que falle. */
async function avanzarEnSifen(
  supabase: Supabase,
  empresaId: string,
  facturaId: string,
  estado: string | null
): Promise<string | null> {
  const auth = { empresa_id: empresaId };
  const req = () => new NextRequest("http://interno/facturacion-automatica", { method: "POST" });
  const params = () => Promise.resolve({ id: facturaId });
  const opts = { soloAmbienteTest: false };

  const pasos: Array<() => Promise<NextResponse>> = [];
  if (estado === "enviado") {
    pasos.push(() => handleSifenConsultaLotePost(req(), params(), auth, supabase, opts));
  } else {
    if (estado === null) pasos.push(() => handleSifenBorradorPost(req(), params(), auth, supabase));
    if (estado === null || estado === "borrador") pasos.push(() => handleSifenXmlPost(req(), params(), auth, supabase));
    if (estado !== "firmado") pasos.push(() => handleSifenFirmarPost(req(), params(), auth, supabase));
    pasos.push(() => handleSifenEnviarPost(req(), params(), auth, supabase, opts));
  }
  for (const paso of pasos) {
    const res = await paso();
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { error?: string } | null;
      return j?.error ?? `HTTP ${res.status}`;
    }
  }
  return null;
}

export async function procesarFacturacionAutomatica(pool: Pool, schema: string, empresaId: string): Promise<void> {
  const desde = facturacionAutomaticaDesde();
  if (!desde) return;

  const supabase = await getFacturasServiceClientForEmpresa(empresaId);
  const { data: cfg, error: errCfg } = await supabase
    .from("empresa_sifen_config")
    .select("activo, ambiente")
    .eq("empresa_id", empresaId)
    .maybeSingle();
  if (errCfg) throw new Error(errCfg.message);
  // En ambiente de prueba marcaría ventas reales como facturadas sin factura válida.
  if (!cfg?.activo || cfg.ambiente !== "produccion") return;

  // 1) Crear facturas nuevas, salvo que haya varias trabadas.
  const trabadas = await facturasTrabadas(pool, schema, empresaId, desde);
  if (trabadas.length >= MAX_TRABADAS) {
    console.error(LOG, "en pausa: hay facturas trabadas", trabadas.length, trabadas[0]);
  } else if (Date.now() >= pausaAltaHasta) {
    const ventas = await pool.query<{ id: string }>(
      `SELECT id::text AS id FROM ${quoteSchemaTable(schema, "sorteo_entradas")}
        WHERE empresa_id = $1::uuid AND estado_pago = 'confirmado' AND factura_id IS NULL
          AND created_at >= $2 AND monto_total > 0 AND monto_total < $3
        ORDER BY created_at
        LIMIT ${LOTE_VENTAS}`,
      [empresaId, desde, topeClienteOcasionalGs()]
    );
    if (ventas.rows.length > 0) {
      const clienteOcasionalId = await obtenerClienteOcasional(supabase, empresaId);
      const tasaIva = tasaIvaDesdeIvaTipo(process.env.FACTURACION_SORTEOS_IVA);
      for (const v of ventas.rows) {
        const r = await facturarVentaSorteo({ supabase, empresaId, entradaId: v.id, tasaIva, clienteOcasionalId });
        if (!r.ok) {
          console.error(LOG, "venta sin facturar", { entrada_id: v.id, error: r.error });
          pausaAltaHasta = Date.now() + PAUSA_TRAS_ERROR_MS;
          break;
        }
        const err = await avanzarEnSifen(supabase, empresaId, r.factura_id, null);
        console.info(LOG, "factura", { numero: r.numero_factura, error: err });
        if (err) break; // probable problema general: se reintenta en la próxima vuelta
      }
    }
  }

  // 2) Retomar las que quedaron a mitad de camino y consultar las enviadas.
  const enCurso = await pool.query<{ factura_id: string; estado: string | null }>(
    `SELECT f.id::text AS factura_id, fe.estado_sifen::text AS estado
       FROM ${quoteSchemaTable(schema, "sorteo_entradas")} e
       JOIN ${quoteSchemaTable(schema, "facturas")} f ON f.id = e.factura_id
       LEFT JOIN ${quoteSchemaTable(schema, "factura_electronica")} fe ON fe.factura_id = f.id
      WHERE e.empresa_id = $1::uuid AND e.facturado_at >= $2 AND f.estado <> 'Anulado'
        AND e.facturado_at < now() - interval '1 minute'
        AND (fe.id IS NULL OR fe.estado_sifen IN ('borrador', 'generado', 'firmado', 'enviado'))
      ORDER BY fe.updated_at NULLS FIRST
      LIMIT ${LOTE_SIFEN}`,
    [empresaId, desde]
  );
  for (const f of enCurso.rows) {
    const err = await avanzarEnSifen(supabase, empresaId, f.factura_id, f.estado);
    if (err) console.error(LOG, "sigue pendiente", { factura_id: f.factura_id, estado: f.estado, error: err });
  }
}
