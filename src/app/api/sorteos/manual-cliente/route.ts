import { NextRequest, NextResponse } from "next/server";
import { getChatServiceClientForEmpresa } from "@/app/api/chat/_chat-service-client";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { successResponse, errorResponse } from "@/lib/api/response";
import { API_ERRORS } from "@/lib/api/errors";

export const dynamic = "force-dynamic";

/** Parte un nombre completo en nombre / apellido (mitad y mitad; con 1 sola palabra, solo nombre). */
function splitNombre(full: string): { nombre: string; apellido: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { nombre: parts[0] ?? "", apellido: "" };
  const n = Math.ceil(parts.length / 2);
  return { nombre: parts.slice(0, n).join(" "), apellido: parts.slice(n).join(" ") };
}

/**
 * GET /api/sorteos/manual-cliente?cedula=... — busca un comprador previo por cédula para
 * autocompletar la venta manual. Solo lee: no crea ni modifica clientes ni compras anteriores.
 * Prioriza la última compra del sorteo (trae ciudad y teléfono de contacto) y cae a la ficha del cliente.
 */
export async function GET(request: NextRequest) {
  try {
    const ctx = await getTenantSupabaseFromAuth(request);
    if (!ctx) {
      return NextResponse.json(errorResponse(API_ERRORS.UNAUTHORIZED), { status: 401 });
    }
    const empresaId = ctx.auth.empresa_id;
    const cedula = (request.nextUrl.searchParams.get("cedula") ?? "").trim();
    if (cedula.length < 3) {
      return NextResponse.json(successResponse(null));
    }

    const sb = await getChatServiceClientForEmpresa(empresaId);

    const { data: ents } = await sb
      .from("sorteo_entradas")
      .select("nombre_participante, whatsapp_numero, telefono_contacto, ciudad, created_at")
      .eq("empresa_id", empresaId)
      .eq("documento", cedula)
      .order("created_at", { ascending: false })
      .limit(1);
    const e = ((ents ?? []) as Array<Record<string, unknown>>)[0];

    const { data: clis } = await sb
      .from("clientes")
      .select("nombre, telefono, ciudad")
      .eq("empresa_id", empresaId)
      .eq("documento", cedula)
      .is("deleted_at", null)
      .limit(1);
    const c = ((clis ?? []) as Array<Record<string, unknown>>)[0];

    if (!e && !c) {
      return NextResponse.json(successResponse(null));
    }

    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const nombreFull = str(e?.nombre_participante) || str(c?.nombre);
    const { nombre, apellido } = splitNombre(nombreFull);
    return NextResponse.json(
      successResponse({
        nombre,
        apellido,
        telefono: str(e?.telefono_contacto) || str(e?.whatsapp_numero) || str(c?.telefono),
        ciudad: str(e?.ciudad) || str(c?.ciudad),
      })
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Error";
    return NextResponse.json(errorResponse(msg), { status: 500 });
  }
}
