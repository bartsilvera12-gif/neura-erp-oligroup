import type { SupabaseAdmin } from "@/lib/chat/types";
import {
  listActiveWhatsappFlowsForEmpresa,
  matchesConversationRestartKeyword,
  restartWhatsappConversationToFlowStart,
} from "@/lib/chat/resolve-whatsapp-active-flow";
import { ensureCurrentNodePresentedAfterInbound } from "@/lib/chat/flow-engine-service";

const LOG = "[purchase-intent-restart]" as const;

const PRESENT_ERR_MAX = 280;
function clipPresentError(msg: string | null | undefined): string | null {
  if (!msg) return null;
  const t = String(msg).trim();
  if (!t) return null;
  return t.length <= PRESENT_ERR_MAX ? t : t.slice(0, PRESENT_ERR_MAX) + "…";
}

export type FlowRestartIntentConfig = {
  restart_enabled: boolean;
  restart_node_code: string | null;
  restart_keywords: string[];
  restart_strong_keywords: string[];
  restart_when_completed: boolean;
  restart_when_abandoned: boolean;
  do_not_restart_when_human_taken_over: boolean;
};

const DEFAULT_SOFT_KEYWORDS = [
  "boletos",
  "boleto",
  "quiero comprar",
  "comprar",
  "participar",
  "quiero participar",
  "más números",
  "mas numeros",
  "quiero números",
  "quiero numeros",
  "otra vez",
  "comprar otra vez",
] as const;

/** Por defecto también fuerzan reinicio en pasos sensibles (cédula/comprobante). */
function defaultStrongKeywords(): string[] {
  return [
    "volver a empezar",
    "boletos",
    "boleto",
    "menu",
    "menú",
    "hola",
    "comenzar",
    "iniciar",
    "reiniciar",
    "inicio",
  ];
}

function asTrimmedStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x) => (typeof x === "string" ? x.trim() : ""))
    .filter(Boolean);
}

function normalizePhrase(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

/**
 * Coincidencia por frase completa o subcadena (frases más largas primero).
 * Devuelve la entrada de configuración que matcheó (para auditoría).
 */
export function matchRestartPhraseList(text: string, phrases: string[]): string | null {
  const n = normalizePhrase(text);
  if (!n) return null;
  const sorted = [...phrases].sort((a, b) => b.length - a.length);
  for (const p of sorted) {
    const pn = normalizePhrase(p);
    if (!pn) continue;
    if (n === pn) return p;
    if (n.includes(pn)) return p;
  }
  return null;
}

function mergeKeywordLists(base: string[], extra: string[]): string[] {
  const set = new Set<string>();
  for (const x of [...base, ...extra]) {
    const t = x.trim();
    if (t) set.add(t);
  }
  return [...set];
}

export function parseFlowRestartIntentConfig(
  flowConfig: Record<string, unknown> | null | undefined
): FlowRestartIntentConfig {
  const fc = flowConfig && typeof flowConfig === "object" ? flowConfig : {};
  const restart_enabled = fc.restart_enabled === true;

  const restart_node_code =
    typeof fc.restart_node_code === "string" && fc.restart_node_code.trim()
      ? fc.restart_node_code.trim()
      : null;

  const customSoft = asTrimmedStringArray(fc.restart_keywords);
  const restart_keywords =
    customSoft.length > 0 ? mergeKeywordLists([...DEFAULT_SOFT_KEYWORDS], customSoft) : [...DEFAULT_SOFT_KEYWORDS];

  const customStrong = asTrimmedStringArray(fc.restart_strong_keywords);
  const restart_strong_keywords =
    customStrong.length > 0
      ? mergeKeywordLists(defaultStrongKeywords(), customStrong)
      : defaultStrongKeywords();

  return {
    restart_enabled,
    restart_node_code,
    restart_keywords,
    restart_strong_keywords,
    restart_when_completed: fc.restart_when_completed !== false,
    restart_when_abandoned: fc.restart_when_abandoned !== false,
    do_not_restart_when_human_taken_over: fc.do_not_restart_when_human_taken_over !== false,
  };
}

async function fetchFlowConfigJson(
  supabase: SupabaseAdmin,
  empresaId: string,
  flowCode: string
): Promise<Record<string, unknown> | null> {
  const fc = flowCode.trim();
  if (!fc) return null;
  const { data, error } = await supabase
    .from("chat_flows")
    .select("flow_config")
    .eq("empresa_id", empresaId)
    .eq("flow_code", fc)
    .maybeSingle();
  if (error) {
    console.warn(LOG, "flow_config_load_failed", { empresaId, flowCode: fc, message: error.message });
    return null;
  }
  const raw = (data as { flow_config?: unknown } | null)?.flow_config;
  return raw && typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
}

async function isNodeCaptureSensitive(
  supabase: SupabaseAdmin,
  empresaId: string,
  flowCode: string,
  nodeCode: string | null | undefined
): Promise<boolean> {
  const nc = nodeCode?.trim();
  const fc = flowCode.trim();
  if (!fc || !nc) return false;
  const { data, error } = await supabase
    .from("chat_flow_nodes")
    .select("node_type, save_as_field")
    .eq("empresa_id", empresaId)
    .eq("flow_code", fc)
    .eq("node_code", nc)
    .eq("is_active", true)
    .maybeSingle();
  if (error || !data) return false;
  const row = data as { node_type?: string; save_as_field?: string | null };
  if (row.node_type === "image_input") return true;
  if (row.node_type === "text" && String(row.save_as_field ?? "").trim()) return true;
  return false;
}

/**
 * Nodo terminal: el flujo ya terminó en este nodo (no tiene próximo paso ni opciones
 * que lleven a otro nodo), p. ej. "confirmacion_de_compra". Un cliente parado ahí que
 * vuelve a escribir no tiene flujo que "continuar", así que cualquier mensaje debe
 * re-enganchar (reiniciar) para que el bot responda en vez de quedar mudo.
 */
async function isTerminalFlowNode(
  supabase: SupabaseAdmin,
  empresaId: string,
  flowCode: string,
  nodeCode: string | null | undefined
): Promise<boolean> {
  const nc = nodeCode?.trim();
  const fc = flowCode.trim();
  if (!fc || !nc) return false;
  const { data: node, error } = await supabase
    .from("chat_flow_nodes")
    .select("id, next_node_code")
    .eq("empresa_id", empresaId)
    .eq("flow_code", fc)
    .eq("node_code", nc)
    .eq("is_active", true)
    .maybeSingle();
  if (error || !node) return false;
  const row = node as { id: string; next_node_code?: string | null };
  if (String(row.next_node_code ?? "").trim()) return false;
  const { data: opts } = await supabase
    .from("chat_flow_options")
    .select("next_node_code")
    .eq("node_id", row.id);
  const hasOptionTarget = (opts ?? []).some((o) =>
    String((o as { next_node_code?: string | null }).next_node_code ?? "").trim()
  );
  return !hasOptionTarget;
}

/** Ventana tras una compra finalizada en la que las respuestas de cortesía no reinician el flujo. */
export const POST_PURCHASE_COURTESY_WINDOW_MS = 60 * 60 * 1000;

const COURTESY_WORDS = new Set([
  "gracias", "muchas", "mil", "gracia", "grax", "gracais", "ok", "okey", "okay", "oka", "dale", "listo", "perfecto",
  "genial", "excelente", "bueno", "buenisimo", "bien", "vale", "de", "nada", "gracias!", "si", "sii", "joya",
  "barbaro", "por", "todo", "saludos", "bendiciones", "buen", "buena", "buenas", "dia", "dias", "tarde", "tardes",
  "noche", "noches", "igualmente", "igual", "lo", "que", "mejor", "espero", "ganar", "suerte", "adios", "chau",
  "chao", "hasta", "luego", "ya", "recibi", "recibido", "entendido", "claro", "amen", "dios", "te", "bendiga", "gracie",
  "thanks", "thx", "ty", "jaja", "jeje", "haha", "mas", "todos",
  "y", "e", "a", "el", "la", "les", "le", "se", "me", "mi", "su", "tambien", "feliz", "navidad", "ano", "nuevo",
  "voy", "auto", "camioneta", "toyota", "bendecido", "bendecida", "bendecidos", "amigo", "amiga", "hermano",
  "hermana", "estimado", "estimada", "senor", "senora", "fuerte", "abrazo", "cuidese", "cuidate",
]);

/** Variantes con letras repetidas o errores de tipeo (“graciasss”, “graciad”, “okkk”, “daleee”, “jajaja”). */
function isCourtesyWord(w: string): boolean {
  if (COURTESY_WORDS.has(w)) return true;
  const collapsed = w.replace(/(.)\1+/g, "$1");
  if (COURTESY_WORDS.has(collapsed)) return true;
  if (/^grac\p{L}{0,6}$/u.test(collapsed)) return true; // gracias, graciad, gracs…
  if (/^(ja)+j?$|^(je)+j?$|^(ji)+j?$/.test(collapsed)) return true;
  return false;
}

/**
 * Mensaje de cierre/cortesía: sticker, reacción, solo emojis/símbolos, o frases cortas tipo
 * “gracias”, “ok”, “dale”, “muchas gracias 🙏”. Una frase con palabras fuera de la lista NO es cortesía.
 */
export function isCourtesyInbound(messageType: string, content: string | null | undefined): boolean {
  const t = (messageType ?? "").toLowerCase();
  if (t === "sticker" || t === "reaction") return true;
  if (t !== "text") return false;
  const n = normalizePhrase(content ?? "");
  if (!n) return false;
  const words = n
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(" ")
    .filter(Boolean);
  if (words.length === 0) return true; // solo emojis / signos
  if (words.length > 8) return false;
  // Al menos una palabra de cortesía real (no solo conectores) y todas las demás permitidas.
  return words.every(isCourtesyWord) && words.some((w) => !["y", "e", "a", "el", "la", "de", "lo", "que", "por", "me", "mi", "su", "se", "le", "les"].includes(w));
}

/**
 * ¿La conversación está parada en el nodo final de una compra completada hace menos de 1 hora?
 * (último `node_sent` de ese nodo terminal de texto).
 */
export async function isInPostPurchaseCourtesyWindow(
  supabase: SupabaseAdmin,
  empresaId: string,
  conversationId: string,
  flowCode: string | null | undefined,
  nodeCode: string | null | undefined
): Promise<boolean> {
  const fc = flowCode?.trim();
  const nc = nodeCode?.trim();
  if (!fc || !nc) return false;
  try {
    const { data: node } = await supabase
      .from("chat_flow_nodes")
      .select("node_type")
      .eq("empresa_id", empresaId)
      .eq("flow_code", fc)
      .eq("node_code", nc)
      .eq("is_active", true)
      .maybeSingle();
    if ((node as { node_type?: string } | null)?.node_type !== "text") return false;
    if (!(await isTerminalFlowNode(supabase, empresaId, fc, nc))) return false;
    const since = new Date(Date.now() - POST_PURCHASE_COURTESY_WINDOW_MS).toISOString();
    const { data: ev } = await supabase
      .from("chat_flow_events")
      .select("id")
      .eq("empresa_id", empresaId)
      .eq("conversation_id", conversationId)
      .eq("flow_code", fc)
      .eq("node_code", nc)
      .eq("event_type", "node_sent")
      .gte("created_at", since)
      .limit(1);
    return (ev ?? []).length > 0;
  } catch (e) {
    console.warn(LOG, "post_purchase_window_check_failed", { conversationId, err: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

export type MaybeRestartForPurchaseIntentArgs = {
  messageType: string;
  content: string;
  convFlow: string | null;
  convNode: string | null;
  convHuman: boolean;
  convFlowStatus: string | null;
  restartedThisMessage: boolean;
  /** Config del canal (`chat_channels.config`) para keywords de despertar; si falta, defaults del sistema. */
  channelConfig?: Record<string, unknown> | null;
};

export type MaybeRestartForPurchaseIntentResult = {
  restarted: boolean;
  flow_code: string | null;
  flow_current_node: string | null;
  new_flow_session_id: string | null;
  reason: string;
};

/**
 * Reinicio seguro por intención de compra / frases tipo “boletos”, “quiero comprar”.
 * Requiere `chat_flows.flow_config.restart_enabled` y resto de opciones por flujo.
 */
export async function maybeRestartForPurchaseIntent(
  supabase: SupabaseAdmin,
  empresaId: string,
  conversationId: string,
  args: MaybeRestartForPurchaseIntentArgs
): Promise<MaybeRestartForPurchaseIntentResult> {
  const noop = (reason: string): MaybeRestartForPurchaseIntentResult => ({
    restarted: false,
    flow_code: null,
    flow_current_node: null,
    new_flow_session_id: null,
    reason,
  });

  if (args.restartedThisMessage) return noop("already_restarted_this_message");
  if (args.messageType !== "text") return noop("not_text");
  const content = args.content?.trim() ?? "";
  if (!content) return noop("empty_content");

  if (matchesConversationRestartKeyword(content, args.channelConfig ?? undefined)) {
    return noop("handled_by_restart_keyword_branch");
  }

  const catalog = await listActiveWhatsappFlowsForEmpresa(supabase, empresaId);
  if (catalog.kind === "none") return noop("no_active_flow");

  const cf = args.convFlow?.trim() || null;
  const effectiveFlow =
    cf && catalog.allActiveCodes.includes(cf) ? cf : catalog.flowCode;

  const flowConfigJson = await fetchFlowConfigJson(supabase, empresaId, effectiveFlow);
  const cfg = parseFlowRestartIntentConfig(flowConfigJson);
  if (!cfg.restart_enabled) return noop("restart_not_enabled");

  if (cfg.do_not_restart_when_human_taken_over && (args.convHuman || args.convFlowStatus === "human")) {
    console.info(LOG, "skip_human_mode", { conversationId });
    return noop("human_taken_over");
  }

  const strongMatch = matchRestartPhraseList(content, cfg.restart_strong_keywords);
  const softMatch = matchRestartPhraseList(content, cfg.restart_keywords);
  const matched = strongMatch ?? softMatch;

  // Si no matchea ningún keyword, igual re-enganchamos cuando el cliente está en un
  // nodo TERMINAL (el flujo ya terminó, p. ej. "confirmacion_de_compra"): cualquier
  // mensaje debe hacer que el bot responda y reinicie, en vez de quedar mudo. En nodos
  // NO terminales (a mitad del flujo) se sigue exigiendo keyword.
  let reengageTerminal = false;
  if (!matched) {
    if (
      isCourtesyInbound(args.messageType, content) &&
      (await isInPostPurchaseCourtesyWindow(supabase, empresaId, conversationId, effectiveFlow, args.convNode))
    ) {
      return noop("post_purchase_courtesy");
    }
    reengageTerminal = await isTerminalFlowNode(supabase, empresaId, effectiveFlow, args.convNode);
    if (!reengageTerminal) return noop("no_keyword_match");
  }

  const isStrong = Boolean(strongMatch);

  const { data: activeRow } = await supabase
    .from("chat_flow_sessions")
    .select("id, status")
    .eq("empresa_id", empresaId)
    .eq("conversation_id", conversationId)
    .eq("flow_code", effectiveFlow)
    .eq("status", "active")
    .maybeSingle();

  const { data: latestRows } = await supabase
    .from("chat_flow_sessions")
    .select("id, status")
    .eq("empresa_id", empresaId)
    .eq("conversation_id", conversationId)
    .eq("flow_code", effectiveFlow)
    .order("created_at", { ascending: false })
    .limit(1);

  const latest = latestRows?.[0] as { id?: string; status?: string } | undefined;

  if (!isStrong && latest?.status === "completed" && !cfg.restart_when_completed) {
    console.info(LOG, "skip_completed_session_soft", { conversationId });
    return noop("completed_no_restart_soft");
  }
  if (!isStrong && latest?.status === "abandoned" && !cfg.restart_when_abandoned) {
    console.info(LOG, "skip_abandoned_session_soft", { conversationId });
    return noop("abandoned_no_restart_soft");
  }

  if (!isStrong && !reengageTerminal && activeRow && (await isNodeCaptureSensitive(supabase, empresaId, effectiveFlow, args.convNode))) {
    console.info(LOG, "skip_sensitive_step_soft", {
      conversationId,
      flow_code: effectiveFlow,
      node_code: args.convNode,
    });
    return noop("sensitive_capture_soft_blocked");
  }

  const rr = await restartWhatsappConversationToFlowStart(supabase, empresaId, conversationId, {
    preferFlowCode: effectiveFlow,
    trigger: matched ? `purchase_intent:${matched}` : "reengage_terminal_node",
    targetNodeCode: cfg.restart_node_code,
    // Nueva compra: NO heredar el revendedor de la sesión anterior. Solo se atribuye
    // si el cliente entra de nuevo con el link/código del revendedor.
    preserveReferralFromPreviousSession: false,
    intentAudit: { matched_keyword: matched ?? "(reengage_terminal_node)" },
  });

  if (!rr.restarted) {
    console.warn(LOG, "restart_failed", { conversationId, reason: rr.reason });
    return { restarted: false, flow_code: null, flow_current_node: null, new_flow_session_id: null, reason: rr.reason };
  }

  /**
   * Presentar el primer nodo inmediatamente después del restart.
   *
   * Antes este envío dependía de `ensureCurrentNodePresentedAfterInbound` invocado
   * más adelante en `whatsapp-webhook-service.ts`. El loop principal del webhook
   * tiene un try/catch externo que empuja excepciones a `errors[]` y sigue, lo
   * que producía restarts "huérfanos" sin `node_sent` y sin trazas cuando algún
   * paso intermedio (persistInbound, attach media, business automation,
   * applySorteoReferralToActiveSession, etc.) lanzaba. Al presentar aquí, antes
   * de retornar al webhook, garantizamos:
   *
   *   - `node_sent` queda registrado si el envío funciona.
   *   - `present_failed_after_purchase_intent_restart` /
   *     `present_exception_after_purchase_intent_restart` queda en
   *     `chat_flow_events` si falla, con mensaje recortado (sin secretos).
   *
   * Idempotencia: la siguiente llamada a `ensureCurrentNodePresentedAfterInbound`
   * (línea 1521 del webhook) verá el `node_sent` recién insertado y retornará
   * `already_presented`, sin reenviar. No duplica mensajes ni sesiones.
   */
  try {
    const present = await ensureCurrentNodePresentedAfterInbound(supabase, {
      conversationId,
      empresaId,
    });
    if (!present.ok) {
      try {
        await supabase.from("chat_flow_events").insert({
          empresa_id: empresaId,
          conversation_id: conversationId,
          flow_code: rr.flow_code,
          node_code: rr.flow_current_node,
          flow_session_id: rr.new_flow_session_id ?? null,
          event_type: "present_failed_after_purchase_intent_restart",
          payload: {
            status: present.status,
            error: clipPresentError(present.error ?? null),
            matched_keyword: matched,
          },
        });
      } catch (insErr) {
        console.warn(LOG, "present_failed_event_insert_failed", {
          conversationId,
          message: clipPresentError(insErr instanceof Error ? insErr.message : String(insErr)),
        });
      }
    }
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    console.warn(LOG, "present_after_restart_exception", {
      conversationId,
      message: clipPresentError(errMsg),
    });
    try {
      await supabase.from("chat_flow_events").insert({
        empresa_id: empresaId,
        conversation_id: conversationId,
        flow_code: rr.flow_code,
        node_code: rr.flow_current_node,
        flow_session_id: rr.new_flow_session_id ?? null,
        event_type: "present_exception_after_purchase_intent_restart",
        payload: {
          error: clipPresentError(errMsg),
          matched_keyword: matched,
        },
      });
    } catch (insErr) {
      console.warn(LOG, "present_exception_event_insert_failed", {
        conversationId,
        message: clipPresentError(insErr instanceof Error ? insErr.message : String(insErr)),
      });
    }
  }

  console.info(LOG, "restart_ok", {
    conversationId,
    flow_code: rr.flow_code,
    node: rr.flow_current_node,
    matched,
    isStrong,
  });

  return {
    restarted: true,
    flow_code: rr.flow_code,
    flow_current_node: rr.flow_current_node,
    new_flow_session_id: rr.new_flow_session_id ?? null,
    reason: rr.reason,
  };
}
