import { getChatServiceClientForEmpresa } from "@/app/api/chat/_chat-service-client";
import { buildManualPromos, type FlowOptionRow, type ManualPromo } from "@/lib/sorteos/manual-promos";
import { isPromoVisibleNow } from "@/lib/sorteos/promo-window";

/**
 * Promos vigentes que ofrece el bot (opciones de los nodos activos de los flujos activos).
 * Compartido por GET /api/sorteos/manual-promos y por la venta manual, que valida acá
 * el monto promocional en vez de confiar a ciegas en el que manda el navegador.
 */
export async function loadManualPromosForEmpresa(empresaId: string): Promise<ManualPromo[]> {
  const sb = await getChatServiceClientForEmpresa(empresaId);
  const { data: flows, error: errFlows } = await sb
    .from("chat_flows")
    .select("flow_code")
    .eq("empresa_id", empresaId)
    .eq("activo", true);
  if (errFlows) throw new Error(errFlows.message);

  const codes = ((flows ?? []) as Array<{ flow_code?: unknown }>)
    .map((f) => String(f.flow_code ?? "").trim())
    .filter((c) => c.length > 0);
  if (codes.length === 0) return [];

  const { data: nodos, error: errNodos } = await sb
    .from("chat_flow_nodes")
    .select("id")
    .eq("empresa_id", empresaId)
    .eq("is_active", true)
    .in("node_type", ["buttons", "list"])
    .in("flow_code", codes);
  if (errNodos) throw new Error(errNodos.message);

  const nodeIds = ((nodos ?? []) as Array<{ id?: unknown }>)
    .map((n) => String(n.id ?? ""))
    .filter((id) => id.length > 0);
  if (nodeIds.length === 0) return [];

  const { data: opciones, error: errOpc } = await sb
    .from("chat_flow_options")
    .select("id, label, option_value, sort_order, option_payload")
    .in("node_id", nodeIds)
    .order("sort_order", { ascending: true });
  if (errOpc) throw new Error(errOpc.message);

  const visibles = ((opciones ?? []) as FlowOptionRow[]).filter((o) => isPromoVisibleNow(o.option_payload));
  return buildManualPromos(visibles);
}
