"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { cambiarEstadoSorteo, getSorteos } from "@/lib/sorteos/actions";
import type { SorteosVentasKpis } from "@/lib/sorteos/ventas-kpis";
import type { Sorteo } from "@/lib/sorteos/types";

function formatGs(n: number) {
  const s = Math.round(n).toLocaleString("es-PY", { maximumFractionDigits: 0 });
  return `Gs. ${s}`;
}

function formatFecha(iso: string | null) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("es-PY", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

type EstadoMeta = { label: string; chip: string; dot: string };
const ESTADO_META: Record<string, EstadoMeta> = {
  activo: {
    label: "Activo",
    chip: "border-emerald-200 bg-emerald-50 text-emerald-700",
    dot: "bg-emerald-500",
  },
  pausado: {
    label: "Pausado",
    chip: "border-amber-200 bg-amber-50 text-amber-700",
    dot: "bg-amber-500",
  },
  cerrado: {
    label: "Cerrado",
    chip: "border-slate-200 bg-slate-50 text-slate-600",
    dot: "bg-slate-400",
  },
  finalizado: {
    label: "Finalizado",
    chip: "border-[#4FAEB2]/30 bg-[#4FAEB2]/10 text-[#3F8E91]",
    dot: "bg-[#4FAEB2]",
  },
};

function estadoMeta(value: string): EstadoMeta {
  return (
    ESTADO_META[value] ?? {
      label: value,
      chip: "border-slate-200 bg-slate-50 text-slate-600",
      dot: "bg-slate-400",
    }
  );
}

// ── Iconos ────────────────────────────────────────────────────────────────────

type IconProps = { className?: string };

const IconTicket = ({ className = "h-4 w-4" }: IconProps) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <path d="M3 7v2a2 2 0 0 1 0 4v2a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-2a2 2 0 0 1 0-4V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2z" />
    <line x1="13" y1="5" x2="13" y2="7" />
    <line x1="13" y1="11" x2="13" y2="13" />
    <line x1="13" y1="17" x2="13" y2="19" />
  </svg>
);

const IconCalendar = ({ className = "h-4 w-4" }: IconProps) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
    <line x1="16" y1="2" x2="16" y2="6" />
    <line x1="8" y1="2" x2="8" y2="6" />
    <line x1="3" y1="10" x2="21" y2="10" />
  </svg>
);

const IconCoins = ({ className = "h-4 w-4" }: IconProps) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <line x1="12" y1="1" x2="12" y2="23" />
    <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
  </svg>
);

const IconWallet = ({ className = "h-4 w-4" }: IconProps) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <path d="M20 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-9a2 2 0 0 0-2-2z" />
    <path d="M16 14h.01" />
    <path d="M20 7V5a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v2" />
  </svg>
);

const IconPlus = ({ className = "h-4 w-4" }: IconProps) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
);

// ── KPI card ──────────────────────────────────────────────────────────────────

type KpiAccent = "neutral" | "featured";

function KpiCard({
  label,
  value,
  sub,
  icon,
  accent = "neutral",
}: {
  label: string;
  value: string;
  sub?: string;
  icon: React.ReactNode;
  accent?: KpiAccent;
}) {
  const chipCls =
    accent === "featured"
      ? "border-[#4FAEB2]/30 bg-[#4FAEB2]/12 text-[#4FAEB2]"
      : "border-slate-200 bg-slate-50 text-slate-500";

  const cardCls =
    accent === "featured"
      ? "relative overflow-hidden rounded-2xl border border-[#4FAEB2]/55 bg-gradient-to-br from-white via-white to-[#4FAEB2]/8 p-4 shadow-[0_4px_18px_rgba(79,174,178,0.08)]"
      : "relative overflow-hidden rounded-2xl border border-[#4FAEB2]/45 bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)]";

  return (
    <div className={cardCls}>
      {accent === "featured" ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#4FAEB2] via-[#4FAEB2]/70 to-[#4FAEB2]/30"
        />
      ) : null}
      <div className="flex items-start justify-between gap-2">
        <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
          {label}
        </p>
        <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${chipCls}`}>
          {icon}
        </span>
      </div>
      <p
        className={`mt-2 text-2xl font-semibold tabular-nums tracking-tight ${
          accent === "featured" ? "text-[#3F8E91]" : "text-slate-900"
        }`}
      >
        {value}
      </p>
      {sub ? <p className="mt-1 text-[11px] text-slate-500">{sub}</p> : null}
    </div>
  );
}

// ── Tabs ──────────────────────────────────────────────────────────────────────

function NavTabs() {
  return (
    <div className="flex w-full flex-wrap gap-1 rounded-2xl border border-[#4FAEB2]/45 bg-white p-1.5 shadow-sm sm:w-fit">
      <span className="rounded-xl bg-[#4FAEB2] px-4 py-2 text-sm font-semibold text-white shadow-md shadow-[#4FAEB2]/30">
        Sorteos
      </span>
      <Link
        href="/sorteos/entradas"
        className="rounded-xl px-4 py-2 text-sm font-semibold text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
      >
        Entradas
      </Link>
      <Link
        href="/sorteos/cupones"
        className="rounded-xl px-4 py-2 text-sm font-semibold text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
      >
        Cupones
      </Link>
      <Link
        href="/sorteos/tickets"
        className="rounded-xl px-4 py-2 text-sm font-semibold text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
      >
        Tickets
      </Link>
    </div>
  );
}

// ── Componente principal ──────────────────────────────────────────────────────

export default function SorteosListClient({ ventasKpis: ventasKpisInitial }: { ventasKpis: SorteosVentasKpis }) {
  const [rows, setRows] = useState<Sorteo[]>([]);
  const [cargando, setCargando] = useState(true);
  const [cambiandoId, setCambiandoId] = useState<string | null>(null);
  const [errorEstado, setErrorEstado] = useState<string | null>(null);

  /**
   * Detener: pasa el sorteo a `cerrado` y el bot deja de vender desde ese momento (mismo efecto que el
   * cierre automático por fecha, sin margen). Reabrir: vuelve a `activo`; si la fecha del sorteo ya pasó,
   * el cierre automático lo vuelve a cerrar en menos de un minuto, por eso se avisa.
   */
  async function cambiarEstado(s: Sorteo, estado: "activo" | "cerrado") {
    const fechaPasada = s.fecha_sorteo != null && Date.parse(s.fecha_sorteo) <= Date.now();
    const pregunta =
      estado === "cerrado"
        ? `¿Detener el sorteo "${s.nombre}"?\n\nEl bot deja de vender desde ya: a quien escriba le avisa que las ventas cerraron.`
        : fechaPasada
          ? `La fecha de "${s.nombre}" ya pasó: si lo reabrís, el cierre automático lo vuelve a cerrar en un minuto.\n\nCambiá primero la fecha en Editar.`
          : `¿Reabrir las ventas de "${s.nombre}"?`;
    if (estado === "activo" && fechaPasada) {
      window.alert(pregunta);
      return;
    }
    if (!window.confirm(pregunta)) return;
    setErrorEstado(null);
    setCambiandoId(s.id);
    try {
      const actualizado = await cambiarEstadoSorteo(s.id, estado);
      setRows((prev) => prev.map((r) => (r.id === s.id ? actualizado : r)));
    } catch (e) {
      setErrorEstado(e instanceof Error ? e.message : "No se pudo cambiar el estado del sorteo.");
    } finally {
      setCambiandoId(null);
    }
  }

  /**
   * KPIs: la página `/sorteos` ya no los calcula server-side para no bloquear
   * el SSR (evita 503 en `?_rsc=` cuando Coolify está bajo carga). El cliente
   * los pide via `/api/sorteos/kpis` apenas monta. Mientras llegan, se muestra
   * un placeholder neutral ("…").
   */
  const [ventasKpis, setVentasKpis] = useState<SorteosVentasKpis>(ventasKpisInitial);
  const [kpisLoading, setKpisLoading] = useState(true);

  useEffect(() => {
    getSorteos()
      .then(setRows)
      .catch(() => setRows([]))
      .finally(() => setCargando(false));
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/sorteos/kpis", { cache: "no-store" });
        const json = (await res.json()) as { success?: boolean; data?: SorteosVentasKpis };
        if (cancelled) return;
        if (json?.data) setVentasKpis(json.data);
      } catch {
        /* sin sesión / red: dejamos los valores iniciales en cero */
      } finally {
        if (!cancelled) setKpisLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 shrink-0 rounded-full bg-[#4FAEB2] shadow-[0_0_0_3px_rgba(79,174,178,0.18)]"
            />
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#4FAEB2]">
              Sorteos
            </p>
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">Sorteos</h1>
          <p className="mt-1 text-sm text-slate-500">Gestión de sorteos y boletos</p>
        </div>
        <Link
          href="/sorteos/nuevo"
          className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-xl bg-[#4FAEB2] px-4 py-2.5 text-sm font-semibold text-white shadow-sm shadow-[#4FAEB2]/25 transition-colors hover:bg-[#3F8E91]"
        >
          <IconPlus />
          Nuevo sorteo
        </Link>
      </div>

      <NavTabs />

      {/* KPIs — métricas del sorteo ACTIVO (no por mes calendario).
          Mientras se cargan via /api/sorteos/kpis, mostramos "…" como placeholder
          para no bloquear el render del resto de la pantalla. */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label="Boletos hoy"
          value={kpisLoading ? "…" : ventasKpis.boletosHoy.toLocaleString("es-PY")}
          sub="Vendidos hoy"
          icon={<IconTicket />}
        />
        <KpiCard
          label="Boletos sorteo"
          value={kpisLoading ? "…" : ventasKpis.boletosSorteo.toLocaleString("es-PY")}
          sub={
            ventasKpis.sorteoActivoNombre
              ? `Desde el inicio · ${ventasKpis.sorteoActivoNombre}`
              : "Desde el inicio del sorteo activo"
          }
          icon={<IconCalendar />}
        />
        <KpiCard
          label="Monto hoy"
          value={kpisLoading ? "…" : formatGs(ventasKpis.montoHoy)}
          sub="Ingresos de hoy"
          icon={<IconWallet />}
        />
        <KpiCard
          label="Monto sorteo"
          value={kpisLoading ? "…" : formatGs(ventasKpis.montoSorteo)}
          sub={
            ventasKpis.sorteoActivoNombre
              ? `Desde el inicio · ${ventasKpis.sorteoActivoNombre}`
              : "Desde el inicio del sorteo activo"
          }
          icon={<IconCoins />}
          accent="featured"
        />
      </div>

      {ventasKpis.resumenSorteo ? (
        <div className="space-y-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-600">
            Resumen de cierre
            {ventasKpis.sorteoActivoNombre ? ` · ${ventasKpis.sorteoActivoNombre}` : ""}
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <KpiCard
              label="Boletas emitidas"
              value={ventasKpis.resumenSorteo.boletasEmitidas.toLocaleString("es-PY")}
              sub="Total de números entregados"
              icon={<IconTicket />}
            />
            <KpiCard
              label="Boletas precio normal"
              value={ventasKpis.resumenSorteo.boletasNormales.toLocaleString("es-PY")}
              sub={`Cobradas a ${formatGs(ventasKpis.resumenSorteo.precioNormal)} o más`}
              icon={<IconTicket />}
            />
            <KpiCard
              label="Boletas promocionales"
              value={ventasKpis.resumenSorteo.boletasPromocionales.toLocaleString("es-PY")}
              sub={`${ventasKpis.resumenSorteo.operacionesPromocionales.toLocaleString("es-PY")} operaciones con promoción`}
              icon={<IconTicket />}
            />
            <KpiCard
              label="Monto real recaudado"
              value={formatGs(ventasKpis.resumenSorteo.montoRecaudado)}
              sub="Suma de órdenes confirmadas"
              icon={<IconCoins />}
              accent="featured"
            />
            <KpiCard
              label="Total de operaciones"
              value={ventasKpis.resumenSorteo.operaciones.toLocaleString("es-PY")}
              sub="Órdenes confirmadas"
              icon={<IconWallet />}
            />
          </div>
        </div>
      ) : null}

      {/* Tabla */}
      <div className="overflow-hidden rounded-2xl border border-[#4FAEB2]/45 bg-white shadow-sm">
        <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-3">
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className="block h-5 w-1 rounded-full bg-[#4FAEB2]" />
            <h2 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-600">
              <span aria-hidden="true" className="inline-block h-1.5 w-1.5 rounded-full bg-[#4FAEB2]" />
              Sorteos
            </h2>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full border border-[#4FAEB2]/30 bg-[#4FAEB2]/10 px-2.5 py-0.5 text-[11px] font-semibold text-[#3F8E91]">
            {rows.length}
          </span>
        </div>

        {errorEstado ? (
          <div role="alert" className="border-b border-rose-100 bg-rose-50 px-5 py-2.5 text-xs font-medium text-rose-700">
            {errorEstado}
          </div>
        ) : null}

        {cargando ? (
          <div className="flex items-center justify-center gap-3 py-16 text-sm text-slate-500">
            <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-[#4FAEB2]" />
            Cargando sorteos…
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <span className="flex h-14 w-14 items-center justify-center rounded-2xl border border-[#4FAEB2]/25 bg-[#4FAEB2]/8 text-[#4FAEB2]">
              <IconTicket className="h-6 w-6" />
            </span>
            <p className="text-sm font-medium text-slate-700">No hay sorteos</p>
            <Link
              href="/sorteos/nuevo"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#4FAEB2] hover:text-[#3F8E91] hover:underline"
            >
              Crear el primero →
            </Link>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50/80 text-left text-[10px] font-semibold uppercase tracking-[0.1em] text-slate-500">
                <tr>
                  <th className="px-5 py-3">Nombre</th>
                  <th className="px-5 py-3">Estado</th>
                  <th className="px-5 py-3">Fecha sorteo</th>
                  <th className="px-5 py-3 text-right">Precio / boleto</th>
                  <th className="px-5 py-3 text-right">Máx.</th>
                  <th className="px-5 py-3 text-right">Vendidos</th>
                  <th className="px-5 py-3 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((s) => {
                  const meta = estadoMeta(s.estado);
                  return (
                    <tr key={s.id} className="transition-colors hover:bg-[#4FAEB2]/5">
                      <td className="px-5 py-3 text-sm font-semibold text-slate-900">{s.nombre}</td>
                      <td className="px-5 py-3">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${meta.chip}`}
                        >
                          <span aria-hidden="true" className={`h-1 w-1 rounded-full ${meta.dot}`} />
                          {meta.label}
                        </span>
                      </td>
                      <td className="px-5 py-3 text-sm text-slate-600">{formatFecha(s.fecha_sorteo)}</td>
                      <td className="px-5 py-3 text-right text-sm font-semibold tabular-nums text-slate-900">
                        {formatGs(s.precio_por_boleto)}
                      </td>
                      <td className="px-5 py-3 text-right text-sm tabular-nums text-slate-700">{s.max_boletos}</td>
                      <td className="px-5 py-3 text-right text-sm tabular-nums text-slate-700">
                        {s.total_boletos_vendidos}
                      </td>
                      <td className="px-5 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                        {s.estado === "activo" || s.estado === "pausado" ? (
                          <button
                            type="button"
                            onClick={() => void cambiarEstado(s, "cerrado")}
                            disabled={cambiandoId === s.id}
                            className="inline-flex items-center rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-600 shadow-sm transition-colors hover:border-rose-300 hover:bg-rose-50 disabled:opacity-60"
                          >
                            {cambiandoId === s.id ? "Deteniendo…" : "Detener"}
                          </button>
                        ) : s.estado === "cerrado" ? (
                          <button
                            type="button"
                            onClick={() => void cambiarEstado(s, "activo")}
                            disabled={cambiandoId === s.id}
                            className="inline-flex items-center rounded-xl border border-emerald-200 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-700 shadow-sm transition-colors hover:border-emerald-300 hover:bg-emerald-50 disabled:opacity-60"
                          >
                            {cambiandoId === s.id ? "Reabriendo…" : "Reabrir"}
                          </button>
                        ) : null}
                        <Link
                          href={`/sorteos/${s.id}/editar`}
                          className="inline-flex items-center rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm transition-colors hover:border-[#4FAEB2]/60 hover:bg-[#4FAEB2]/5 hover:text-[#3F8E91]"
                        >
                          Editar
                        </Link>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
