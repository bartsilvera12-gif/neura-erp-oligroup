import "server-only";

/**
 * Tareas de cada minuto del lado servidor (mismo esquema que `campaign-pump`: arranca con
 * `instrumentation.register`, sin depender del navegador ni de una tarea programada externa):
 *
 * Cierre de ventas: pasa a `cerrado` los sorteos activos cuya `fecha_sorteo` ya llegó.
 *
 * Facturación automática de ventas (si está encendida): va en su propio turno, porque la SET puede
 * tardar y no debe demorar el cierre de sorteos ni los recontactos.
 *
 * La ruta `/api/cron/sorteos-cierre` sigue disponible para simular (`?dryRun=1`) o disparar a mano.
 */
const INTERVAL_MS = 60_000;
const LOG = "[automation-pump]";

let started = false;
let running = false;
let facturando = false;

/** Idempotente: arranca el loop una sola vez por proceso. */
export function startAutomationPump(): void {
  if (started) return;
  started = true;
  console.info(LOG, "iniciado", { intervalMs: INTERVAL_MS });
  const timer = setInterval(() => {
    void tick();
    void tickFacturacion();
  }, INTERVAL_MS);
  if (typeof timer.unref === "function") timer.unref();
}

async function tickFacturacion(): Promise<void> {
  if (facturando) return;
  facturando = true;
  try {
    const { facturacionAutomaticaDesde, procesarFacturacionAutomatica } = await import(
      "@/lib/sorteos/facturacion-automatica"
    );
    if (!facturacionAutomaticaDesde()) return;
    const { getSingleClientSchemaOrNull } = await import("@/lib/instance/single-client");
    const { assertAllowedChatDataSchema } = await import("@/lib/supabase/chat-data-schema");
    const { getChatPostgresPool } = await import("@/lib/supabase/chat-pg-pool");
    const raw = getSingleClientSchemaOrNull();
    const pool = getChatPostgresPool();
    if (!raw || !pool) return;
    const schema = assertAllowedChatDataSchema(raw);
    const emp = await pool.query<{ id: string }>(`SELECT id::text AS id FROM "${schema}".empresas LIMIT 1`);
    const empresaId = emp.rows[0]?.id;
    if (empresaId) await procesarFacturacionAutomatica(pool, schema, empresaId);
  } catch (e) {
    console.error(LOG, "facturación automática", e instanceof Error ? e.message : e);
  } finally {
    facturando = false;
  }
}

async function tick(): Promise<void> {
  if (running) return; // no se solapan
  running = true;
  try {
    const { getSingleClientSchemaOrNull } = await import("@/lib/instance/single-client");
    const { assertAllowedChatDataSchema } = await import("@/lib/supabase/chat-data-schema");
    const { getChatPostgresPool } = await import("@/lib/supabase/chat-pg-pool");
    const raw = getSingleClientSchemaOrNull();
    if (!raw) return;
    const schema = assertAllowedChatDataSchema(raw);
    const pool = getChatPostgresPool();
    if (!pool) return;
    const emp = await pool.query<{ id: string }>(`SELECT id::text AS id FROM "${schema}".empresas LIMIT 1`);
    const empresaId = emp.rows[0]?.id;
    if (!empresaId) return;

    try {
      const { cerrarSorteosVencidos } = await import("@/lib/sorteos/sorteo-cierre-ventas");
      const cerrados = await cerrarSorteosVencidos(pool, schema, empresaId);
      if (cerrados.length > 0) console.info(LOG, "sorteos cerrados por fecha", cerrados);
    } catch (e) {
      console.error(LOG, "cierre de sorteos", e instanceof Error ? e.message : e);
    }

    try {
      const { getChatServiceClientForEmpresa } = await import("@/app/api/chat/_chat-service-client");
      const { runRecontactRulesOnce } = await import("@/lib/chat/recontact-runner");
      const sb = (await getChatServiceClientForEmpresa(empresaId)) as unknown as import("@/lib/chat/types").SupabaseAdmin;
      const r = await runRecontactRulesOnce({ supabase: sb, empresaId, dataSchema: schema });
      if (r.sent > 0 || r.failed > 0) {
        console.info(LOG, "recontacto por inactividad", { sent: r.sent, failed: r.failed });
      }
    } catch (e) {
      console.error(LOG, "recontacto", e instanceof Error ? e.message : e);
    }
  } catch (e) {
    console.error(LOG, "tick error", e instanceof Error ? e.message : e);
  } finally {
    running = false;
  }
}
