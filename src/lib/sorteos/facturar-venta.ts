import "server-only";
import type { AppSupabaseClient } from "@/lib/supabase/schema";
import { montosFacturaItemParaInsert, type TasaIvaItem } from "@/lib/facturacion/factura-item-montos";
import { obtenerSiguienteNumeroFacturaEmpresa } from "@/lib/facturacion/factura-suscripcion-servidor";

/**
 * Factura comercial de una venta de sorteo (`facturas` + `factura_items` + vínculo en `sorteo_entradas`).
 * La usan la pantalla de Facturación y la facturación automática. No habla con la SET.
 */

/** Desde este monto la factura no sale sin identificar al comprador. Ajustable con FACTURACION_OCASIONAL_TOPE_GS. */
export function topeClienteOcasionalGs(): number {
  const n = Number(process.env.FACTURACION_OCASIONAL_TOPE_GS);
  return Number.isFinite(n) && n > 0 ? n : 7_000_000;
}

/** Devuelve el cliente ocasional de la empresa; lo crea la primera vez. */
export async function obtenerClienteOcasional(supabase: AppSupabaseClient, empresaId: string): Promise<string> {
  const { data, error } = await supabase
    .from("clientes")
    .select("id")
    .eq("empresa_id", empresaId)
    .eq("sifen_receptor_manual", true)
    .eq("sifen_receptor_naturaleza", "no_contribuyente")
    .eq("sifen_tipo_doc_receptor", 5)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`No se pudo buscar el cliente ocasional: ${error.message}`);
  if (data?.id) return String(data.id);

  const { data: creado, error: errIns } = await supabase
    .from("clientes")
    .insert({
      empresa_id: empresaId,
      tipo_cliente: "persona",
      nombre_contacto: "CLIENTE OCASIONAL",
      nombre: "CLIENTE OCASIONAL",
      origen: "SORTEO",
      sifen_receptor_manual: true,
      sifen_receptor_naturaleza: "no_contribuyente",
      sifen_ti_ope: 2,
      sifen_tipo_doc_receptor: 5,
      sifen_num_id_de: "0",
    })
    .select("id")
    .single();
  if (errIns || !creado?.id) {
    throw new Error(`No se pudo crear el cliente ocasional: ${errIns?.message ?? "sin respuesta"}`);
  }
  return String(creado.id);
}

export type FacturarVentaResult =
  | { ok: true; factura_id: string; numero_factura: string }
  | { ok: false; error: string };

export async function facturarVentaSorteo(input: {
  supabase: AppSupabaseClient;
  empresaId: string;
  entradaId: string;
  tasaIva: TasaIvaItem;
  /** null = a nombre del comprador de la venta. */
  clienteOcasionalId: string | null;
}): Promise<FacturarVentaResult> {
  const { supabase, empresaId, entradaId, tasaIva, clienteOcasionalId } = input;

  const { data: entrada, error: entErr } = await supabase
    .from("sorteo_entradas")
    .select("id, cliente_id, nombre_participante, numero_orden, monto_total, estado_pago, factura_id, created_at")
    .eq("id", entradaId)
    .eq("empresa_id", empresaId)
    .maybeSingle();
  if (entErr) return { ok: false, error: entErr.message };
  if (!entrada) return { ok: false, error: "Venta no encontrada." };
  const e = entrada as {
    cliente_id: string | null;
    nombre_participante: string | null;
    numero_orden: number | null;
    monto_total: number | null;
    estado_pago: string | null;
    factura_id: string | null;
    created_at: string | null;
  };
  if (e.factura_id) return { ok: false, error: "Esta venta ya fue facturada." };
  if (e.estado_pago !== "confirmado") return { ok: false, error: "Solo se pueden facturar ventas confirmadas." };

  const monto = Math.round(Number(e.monto_total) || 0);
  if (monto <= 0) return { ok: false, error: "El monto de la venta no es válido." };
  if (clienteOcasionalId && monto >= topeClienteOcasionalGs()) {
    return {
      ok: false,
      error: "Por el monto, esta venta tiene que facturarse con los datos del comprador, no como cliente ocasional.",
    };
  }
  const clienteId = clienteOcasionalId ?? String(e.cliente_id ?? "").trim();
  if (!clienteId) return { ok: false, error: "La venta no tiene un cliente asociado para usar como receptor." };

  // Fecha de la venta en hora de Paraguay.
  const d = e.created_at ? new Date(e.created_at) : new Date();
  const fechaVenta = (Number.isNaN(d.getTime()) ? new Date() : d).toLocaleDateString("en-CA", {
    timeZone: "America/Asuncion",
  });

  const numeroFactura = await obtenerSiguienteNumeroFacturaEmpresa(supabase, empresaId);
  const { data: factura, error: facErr } = await supabase
    .from("facturas")
    .insert([
      {
        empresa_id: empresaId,
        cliente_id: clienteId,
        numero_factura: numeroFactura,
        fecha: fechaVenta,
        fecha_vencimiento: fechaVenta,
        monto,
        saldo: monto,
        estado: "Pendiente",
        tipo: "contado",
        moneda: "GS",
      },
    ])
    .select("id, numero_factura")
    .single();
  if (facErr || !factura?.id) return { ok: false, error: facErr?.message ?? "No se pudo crear la factura." };
  const facturaId = String(factura.id);

  const deshacer = async () => {
    await supabase.from("factura_items").delete().eq("factura_id", facturaId).eq("empresa_id", empresaId);
    await supabase.from("facturas").delete().eq("id", facturaId).eq("empresa_id", empresaId);
  };

  const ordenTxt = e.numero_orden != null ? ` — orden ${e.numero_orden}` : "";
  // Como cliente ocasional la factura no identifica al comprador: tampoco en el detalle.
  const nombreTxt = clienteOcasionalId ? "" : (e.nombre_participante ?? "").trim();
  const linea = montosFacturaItemParaInsert({
    totalLinea: monto,
    moneda: "GS",
    cantidad: 1,
    precioUnitario: monto,
    tasaIva,
  });
  const { error: itemErr } = await supabase.from("factura_items").insert({
    factura_id: facturaId,
    empresa_id: empresaId,
    descripcion: `Boleta(s) de sorteo${ordenTxt}${nombreTxt ? ` — ${nombreTxt}` : ""}`.slice(0, 200),
    cantidad: 1,
    precio_unitario: linea.precio_unitario,
    subtotal: linea.subtotal,
    iva: linea.iva,
    total: linea.total,
  });
  if (itemErr) {
    await deshacer();
    return { ok: false, error: `No se pudo registrar el detalle: ${itemErr.message}` };
  }

  // Guarda anti-duplicado: solo vincula si la venta sigue sin facturar.
  const { data: linked, error: linkErr } = await supabase
    .from("sorteo_entradas")
    .update({ factura_id: facturaId, facturado_at: new Date().toISOString() })
    .eq("id", entradaId)
    .eq("empresa_id", empresaId)
    .is("factura_id", null)
    .select("id")
    .maybeSingle();
  if (linkErr || !linked) {
    await deshacer();
    return { ok: false, error: linkErr?.message ?? "La venta ya fue facturada por otra operación." };
  }

  return { ok: true, factura_id: facturaId, numero_factura: String(factura.numero_factura ?? numeroFactura) };
}
