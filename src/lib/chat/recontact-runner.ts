import "server-only";
import type { SupabaseAdmin } from "@/lib/chat/types";
import { runRecontactDryRun } from "@/lib/chat/recontact-dry-run";
import {
  resolveOutboundTextContextFromIds,
  sendOutboundTextMessage,
} from "@/lib/chat/outbound-send-dispatch";

/** Ventana de sesión de WhatsApp: dejamos un margen de 1 h sobre las 24 h. */
const SESSION_WINDOW_MS = 23 * 60 * 60 * 1000;
const DEFAULT_TIMEZONE = "America/Asuncion";
/** Máximo de mensajes enviados por regla en cada corrida (protección). */
const MAX_SENDS_PER_RULE_RUN = 50;

type FullRuleRow = {
  id: string;
  empresa_id: string;
  flow_code: string;
  included_node_codes: unknown;
  excluded_node_codes: unknown;
  idle_after_seconds: number;
  max_attempts: number;
  cooldown_seconds: number;
  guard_config: unknown;
  schedule_config: unknown;
  message_config: unknown;
};

export type RecontactRunSummary = {
  rules: number;
  candidates: number;
  sent: number;
  failed: number;
  skipped_outside_schedule: number;
  details: Array<{ rule_id: string; flow_code: string; candidates: number; sent: number; note?: string }>;
};

function asObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function parseHm(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** true si "ahora" cae dentro del horario / días configurados en la regla. */
export function isWithinSchedule(scheduleRaw: unknown, now: Date): boolean {
  const sch = asObject(scheduleRaw);
  const tzRaw = typeof sch.timezone === "string" && sch.timezone.trim() ? sch.timezone.trim() : DEFAULT_TIMEZONE;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tzRaw,
      hour12: false,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: DEFAULT_TIMEZONE,
      hour12: false,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(now);
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const weekday = wdMap[get("weekday")] ?? 0;
  const minutes = (Number(get("hour")) % 24) * 60 + Number(get("minute"));

  const days = Array.isArray(sch.active_weekdays) ? (sch.active_weekdays as unknown[]).map(Number) : [];
  if (days.length > 0 && !days.includes(weekday)) return false;

  const start = parseHm(sch.window_start);
  const end = parseHm(sch.window_end);
  if (start !== null && end !== null) {
    if (start <= end) return minutes >= start && minutes <= end;
    return minutes >= start || minutes <= end; // ventana que cruza medianoche
  }
  return true;
}

/**
 * Ejecuta de verdad las reglas de recontacto activas de la empresa:
 * detecta conversaciones inactivas que cumplen la regla y envía el texto de sesión.
 */
export async function runRecontactRulesOnce(params: {
  supabase: SupabaseAdmin;
  empresaId: string;
  dataSchema: string;
}): Promise<RecontactRunSummary> {
  const { supabase, empresaId, dataSchema } = params;
  const summary: RecontactRunSummary = {
    rules: 0,
    candidates: 0,
    sent: 0,
    failed: 0,
    skipped_outside_schedule: 0,
    details: [],
  };

  const { data: rules, error } = await supabase
    .from("chat_flow_recontact_rules")
    .select("*")
    .eq("empresa_id", empresaId)
    .eq("activo", true)
    .order("prioridad", { ascending: true });
  if (error) throw new Error(error.message);

  const now = new Date();
  // Una conversación recibe a lo sumo un recontacto por corrida (la regla de mayor prioridad).
  const touched = new Set<string>();

  for (const r of (rules ?? []) as FullRuleRow[]) {
    summary.rules += 1;
    const detail = { rule_id: r.id, flow_code: r.flow_code, candidates: 0, sent: 0 } as RecontactRunSummary["details"][number];
    summary.details.push(detail);

    if (!isWithinSchedule(r.schedule_config, now)) {
      summary.skipped_outside_schedule += 1;
      detail.note = "fuera_de_horario";
      continue;
    }

    const mc = asObject(r.message_config);
    const text = typeof mc.session_text === "string" ? mc.session_text.trim() : "";
    if (mc.message_type === "whatsapp_template" || !text) {
      detail.note = "sin_texto_de_sesion";
      continue;
    }

    const dry = await runRecontactDryRun({
      supabase,
      empresaId,
      dataSchema,
      flowCode: r.flow_code,
      rule: r,
    });

    const candidates = dry.rows.filter((x) => {
      if (x.status !== "candidate" || !x.last_inbound_at) return false;
      // El texto libre solo es válido dentro de la ventana de 24 h de WhatsApp.
      return now.getTime() - new Date(x.last_inbound_at).getTime() < SESSION_WINDOW_MS;
    });
    detail.candidates = candidates.length;
    summary.candidates += candidates.length;

    let sentForRule = 0;
    for (const c of candidates) {
      if (sentForRule >= MAX_SENDS_PER_RULE_RUN) break;
      if (touched.has(c.conversation_id)) continue;

      const { data: conv } = await supabase
        .from("chat_conversations")
        .select("id, contact_id, channel_id, status, human_taken_over, flow_status, active_flow_session_id")
        .eq("id", c.conversation_id)
        .eq("empresa_id", empresaId)
        .maybeSingle();
      const cv = conv as {
        contact_id: string;
        channel_id: string;
        status: string;
        human_taken_over: boolean;
        flow_status: string;
        active_flow_session_id: string | null;
      } | null;
      if (!cv) continue;
      // Revalidación justo antes de enviar.
      const g = asObject(r.guard_config);
      if (g.skip_if_human_taken_over !== false && cv.human_taken_over) continue;
      if (g.skip_if_conversation_closed !== false && cv.status === "closed") continue;
      if (cv.flow_status !== "bot") continue;

      const { data: prevRuns } = await supabase
        .from("chat_flow_recontact_runs")
        .select("id")
        .eq("empresa_id", empresaId)
        .eq("rule_id", r.id)
        .eq("conversation_id", c.conversation_id)
        .eq("decision", "sent");
      const attemptNo = (prevRuns?.length ?? 0) + 1;

      // Reservamos el intento ANTES de enviar para que una corrida paralela no duplique el mensaje.
      const correlation = `recontact-${r.id}-${c.conversation_id}-${Date.now()}`;
      const { data: claim, error: claimErr } = await supabase
        .from("chat_flow_recontact_runs")
        .insert({
          empresa_id: empresaId,
          rule_id: r.id,
          flow_code: r.flow_code,
          conversation_id: c.conversation_id,
          flow_session_id: cv.active_flow_session_id,
          decision: "sent",
          attempt_no: attemptNo,
          correlation_id: correlation,
          payload_snapshot: { idle_minutes: c.idle_minutes, node: c.current_node },
        })
        .select("id")
        .single();
      if (claimErr || !claim?.id) {
        console.warn("[recontact-runner] claim_failed", claimErr?.message);
        continue;
      }
      const claimId = String((claim as { id: string }).id);
      touched.add(c.conversation_id);

      try {
        const ctx = await resolveOutboundTextContextFromIds(
          supabase,
          { contactId: cv.contact_id, channelId: cv.channel_id },
          { dataSchema: dataSchema, empresaId }
        );
        const send = await sendOutboundTextMessage(ctx, text.slice(0, 4096));
        if (!send.ok) throw new Error(send.error);

        const ts = new Date().toISOString();
        await supabase.from("chat_messages").insert({
          empresa_id: empresaId,
          conversation_id: c.conversation_id,
          wa_message_id: send.waMessageId,
          from_me: true,
          sender_type: "system",
          message_type: "text",
          content: text,
          raw_payload: { ...(send.raw ?? {}), neura_recontact: { rule_id: r.id, run_id: claimId } },
        });
        await supabase
          .from("chat_conversations")
          .update({ last_message_at: ts, last_message_preview: text.slice(0, 280), updated_at: ts })
          .eq("id", c.conversation_id)
          .eq("empresa_id", empresaId);

        sentForRule += 1;
        detail.sent += 1;
        summary.sent += 1;
      } catch (e) {
        summary.failed += 1;
        const msg = e instanceof Error ? e.message : String(e);
        console.warn("[recontact-runner] send_failed", { conversation: c.conversation_id, error: msg });
        // Liberamos el intento: no cuenta como enviado.
        await supabase
          .from("chat_flow_recontact_runs")
          .update({ decision: "failed", skip_reason: msg.slice(0, 300) })
          .eq("id", claimId);
      }
    }
  }

  return summary;
}
