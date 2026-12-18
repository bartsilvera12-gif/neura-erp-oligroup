"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import { createRevendedor, deleteRevendedor } from "@/lib/sorteos/revendedores-actions";

type SorteoLite = { id: string; nombre: string; estado: string };

type RevRow = {
  id: string;
  nombre: string;
  codigo_referido: string | null;
  codigo_verificador: string | null;
  telefono: string | null;
  activo: boolean;
  clicks: number;
  clicks_redeemed: number;
  sesiones: number;
  ventas: number;
  ventas_pendientes: number;
  boletos: number;
  monto: number;
  conversion: number;
  report_slug: string;
  detalle?: VentaDetalle[];
};

type VentaDetalle = {
  id: string;
  numero_orden: number;
  fecha: string;
  comprador: string;
  boletos: number;
  monto: number;
  promo: string | null;
  estado_pago: string;
};

function diaPY(offsetDias: number): string {
  const d = new Date(Date.now() + offsetDias * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Asuncion" }).format(d);
}

type Resumen = {
  sorteo_id: string;
  totales: { revendedores: number; ventas: number; boletos: number; monto: number; clicks: number };
  revendedores: RevRow[];
  sin_codigo?: {
    ventas: number;
    ventas_pendientes: number;
    boletos: number;
    monto: number;
    detalle: VentaDetalle[];
  };
};

function fmtGs(n: number) {
  return `${Math.round(n).toLocaleString("es-PY")} ₲`;
}

export default function RevendedoresModulePage() {
  const [sorteos, setSorteos] = useState<SorteoLite[]>([]);
  const [sorteoId, setSorteoId] = useState<string>("");
  const [data, setData] = useState<Resumen | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copiedBuy, setCopiedBuy] = useState<string | null>(null);
  const [qrRev, setQrRev] = useState<RevRow | null>(null);
  const [verSinCodigo, setVerSinCodigo] = useState(false);

  // Alta de revendedor (antes vivía en el editor del sorteo).
  const [showForm, setShowForm] = useState(false);
  const [nNombre, setNNombre] = useState("");
  const [nTelefono, setNTelefono] = useState("");
  const [nCodigo, setNCodigo] = useState("");
  const [nVerificador, setNVerificador] = useState("");
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);

  // Cargar sorteos para el selector; default = activo.
  useEffect(() => {
    void (async () => {
      try {
        const res = await fetchWithSupabaseSession("/api/sorteos", { cache: "no-store" });
        const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: unknown };
        const rows = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
        const list: SorteoLite[] = rows.map((r) => ({
          id: String(r.id),
          nombre: String(r.nombre ?? ""),
          estado: String(r.estado ?? ""),
        }));
        setSorteos(list);
        const activo = list.find((s) => s.estado === "activo") ?? list[0];
        if (activo) setSorteoId(activo.id);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Error cargando sorteos");
      }
    })();
  }, []);

  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [detalleRevId, setDetalleRevId] = useState<string | null>(null);
  const conPeriodo = Boolean(desde || hasta);

  const load = useCallback(async (sid: string) => {
    const d = desde;
    const h = hasta;
    if (!sid) return;
    setLoading(true);
    setErr(null);
    try {
      const qs = `sorteo_id=${encodeURIComponent(sid)}${d ? `&desde=${d}` : ""}${h ? `&hasta=${h}` : ""}`;
      const res = await fetchWithSupabaseSession(`/api/sorteos/revendedores/resumen?${qs}`, { cache: "no-store" });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: Resumen; error?: string };
      if (!res.ok || !json.success || !json.data) {
        setErr(json.error ?? `Error ${res.status}`);
        setData(null);
        return;
      }
      setData(json.data);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error de red");
    } finally {
      setLoading(false);
    }
  }, [desde, hasta]);

  useEffect(() => {
    if (sorteoId) void load(sorteoId);
  }, [sorteoId, load]);

  const reportUrl = useCallback((token: string) => {
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return `${origin}/r/reporte/${token}`;
  }, []);

  // Enlace de compra/referido que el revendedor comparte con los compradores:
  // /r/{codigo}?sorteo={uuid} → redirige a WhatsApp con mensaje precargado.
  const buyUrl = useCallback(
    (codigo: string | null) => {
      const origin = typeof window !== "undefined" ? window.location.origin : "";
      const c = encodeURIComponent((codigo ?? "").trim());
      return `${origin}/r/${c}?sorteo=${encodeURIComponent(sorteoId)}`;
    },
    [sorteoId]
  );

  const copyBuyLink = useCallback(
    async (rev: RevRow) => {
      if (!rev.codigo_referido) return;
      const url = buyUrl(rev.codigo_referido);
      try {
        await navigator.clipboard.writeText(url);
        setCopiedBuy(rev.id);
        window.setTimeout(() => setCopiedBuy((c) => (c === rev.id ? null : c)), 2500);
      } catch {
        window.prompt("Copiá el enlace de compra:", url);
      }
    },
    [buyUrl]
  );

  const qrImgUrl = useCallback(
    (link: string) => `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(link)}`,
    []
  );

  const copyLink = useCallback(
    async (rev: RevRow) => {
      const url = reportUrl(rev.report_slug);
      try {
        await navigator.clipboard.writeText(url);
        setCopied(rev.id);
        window.setTimeout(() => setCopied((c) => (c === rev.id ? null : c)), 2500);
      } catch {
        window.prompt("Copiá el link del reporte:", url);
      }
    },
    [reportUrl]
  );

  const handleCreate = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!sorteoId || creating) return;
      setCreateErr(null);
      setCreating(true);
      try {
        await createRevendedor(sorteoId, {
          nombre: nNombre,
          telefono: nTelefono.trim() || null,
          codigo_referido: nCodigo,
          codigo_verificador: nVerificador,
          activo: true,
        });
        setNNombre("");
        setNTelefono("");
        setNCodigo("");
        setNVerificador("");
        setShowForm(false);
        await load(sorteoId);
      } catch (ex) {
        setCreateErr(ex instanceof Error ? ex.message : "No se pudo crear el revendedor");
      } finally {
        setCreating(false);
      }
    },
    [sorteoId, creating, nNombre, nTelefono, nCodigo, nVerificador, load]
  );

  // Borrado de revendedor (conserva su historial de ventas/boletas en el servidor).
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const handleDelete = useCallback(
    async (rev: RevRow) => {
      if (deletingId) return;
      const ok = window.confirm(
        `¿Eliminar al revendedor "${rev.nombre || "(sin nombre)"}"?\n\n` +
          `Sus ventas y boletas ya registradas se conservan (quedan sin vínculo a este revendedor). ` +
          `Esta acción no se puede deshacer.`
      );
      if (!ok) return;
      setDeletingId(rev.id);
      setErr(null);
      try {
        await deleteRevendedor(rev.id);
        await load(sorteoId);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "No se pudo eliminar el revendedor");
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, load, sorteoId]
  );

  // Descarga por revendedor: clave `${revId}:${format}` mientras genera.
  const [downloading, setDownloading] = useState<string | null>(null);
  const downloadExport = useCallback(
    async (format: "xlsx" | "pdf", revendedorId: string) => {
      if (!sorteoId || downloading) return;
      setDownloading(`${revendedorId}:${format}`);
      setErr(null);
      try {
        const res = await fetchWithSupabaseSession(
          `/api/sorteos/revendedores/export?sorteo_id=${encodeURIComponent(sorteoId)}&format=${format}&revendedor_id=${encodeURIComponent(revendedorId)}`,
          { cache: "no-store" }
        );
        if (!res.ok) {
          const j = (await res.json().catch(() => ({}))) as { error?: string };
          setErr(j.error ?? `Error ${res.status}`);
          return;
        }
        const blob = await res.blob();
        const cd = res.headers.get("Content-Disposition") ?? "";
        const m = cd.match(/filename="([^"]+)"/);
        const filename = m?.[1] ?? `reporte.${format}`;
        const objUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = objUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(objUrl), 4000);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Error al descargar");
      } finally {
        setDownloading(null);
      }
    },
    [sorteoId, downloading]
  );

  const totales = data?.totales;
  const revs = useMemo(() => data?.revendedores ?? [], [data]);
  const sinVerificador = revs.filter((r) => !r.codigo_verificador).length;

  const [asignando, setAsignando] = useState(false);
  const asignarVerificadores = useCallback(async () => {
    if (!sorteoId || asignando) return;
    setAsignando(true);
    setErr(null);
    try {
      const res = await fetchWithSupabaseSession("/api/sorteos/revendedores/verificadores", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sorteo_id: sorteoId }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string };
      if (!res.ok || !json.success) {
        setErr(json.error ?? `Error ${res.status}`);
        return;
      }
      await load(sorteoId);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error de red");
    } finally {
      setAsignando(false);
    }
  }, [sorteoId, asignando, load]);

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4FAEB2]">Sorteos</div>
          <h1 className="text-xl font-bold text-slate-900">Revendedores</h1>
          <p className="text-sm text-slate-500 mt-0.5">Rendimiento por vendedor y link de reporte para compartir.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm">
            <span className="text-slate-500">Sorteo</span>
            <select
              value={sorteoId}
              onChange={(e) => setSorteoId(e.target.value)}
              className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-800 shadow-sm focus:border-[#4FAEB2] focus:outline-none"
            >
              {sorteos.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.nombre} {s.estado === "activo" ? "• activo" : `• ${s.estado}`}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={!sorteoId}
            onClick={() => {
              setCreateErr(null);
              setShowForm((v) => !v);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#4FAEB2] px-3 py-2 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-[#3F8E91] disabled:opacity-50"
          >
            {showForm ? "Cerrar" : "+ Nuevo revendedor"}
          </button>
        </div>
      </div>

      {/* Alta de revendedor */}
      {showForm ? (
        <form
          onSubmit={handleCreate}
          className="mb-5 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="sm:col-span-1">
              <label className="mb-1 block text-xs font-medium text-slate-600">Nombre</label>
              <input
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-[#4FAEB2] focus:outline-none"
                value={nNombre}
                onChange={(e) => setNNombre(e.target.value)}
                placeholder="Nombre del vendedor"
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-600">Teléfono (opcional)</label>
              <input
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-[#4FAEB2] focus:outline-none"
                value={nTelefono}
                onChange={(e) => setNTelefono(e.target.value)}
                placeholder="09xx xxx xxx"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-600">Código referido (único)</label>
              <input
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-mono focus:border-[#4FAEB2] focus:outline-none"
                value={nCodigo}
                onChange={(e) => setNCodigo(e.target.value)}
                placeholder="TRIPLE70001"
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-600">Código verificador (4 dígitos)</label>
              <input
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-mono tracking-widest focus:border-[#4FAEB2] focus:outline-none"
                value={nVerificador}
                onChange={(e) => setNVerificador(e.target.value.replace(/\D/g, "").slice(0, 4))}
                placeholder="1234"
                inputMode="numeric"
                pattern="\d{4}"
                minLength={4}
                maxLength={4}
                title="Exactamente 4 dígitos"
                required
              />
            </div>
          </div>
          {createErr ? (
            <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
              {createErr}
            </div>
          ) : null}
          <div className="mt-3 flex items-center gap-2">
            <button
              type="submit"
              disabled={creating}
              className="rounded-lg bg-[#4FAEB2] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#3F8E91] disabled:opacity-50"
            >
              {creating ? "Guardando…" : "Crear revendedor"}
            </button>
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50"
            >
              Cancelar
            </button>
          </div>
        </form>
      ) : null}

      {/* Filtro por período */}
      <div className="mb-4 flex flex-wrap items-end gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <label className="text-xs font-medium text-slate-600">
          <span className="mb-1 block">Desde</span>
          <input
            type="date"
            value={desde}
            max={hasta || undefined}
            onChange={(e) => setDesde(e.target.value)}
            className="rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-[#4FAEB2] focus:outline-none"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          <span className="mb-1 block">Hasta</span>
          <input
            type="date"
            value={hasta}
            min={desde || undefined}
            onChange={(e) => setHasta(e.target.value)}
            className="rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-[#4FAEB2] focus:outline-none"
          />
        </label>
        <button
          type="button"
          onClick={() => {
            const d = diaPY(0);
            setDesde(d);
            setHasta(d);
          }}
          className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
        >
          Hoy
        </button>
        <button
          type="button"
          onClick={() => {
            const d = diaPY(-1);
            setDesde(d);
            setHasta(d);
          }}
          className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
        >
          Ayer
        </button>
        {conPeriodo ? (
          <button
            type="button"
            onClick={() => {
              setDesde("");
              setHasta("");
              setDetalleRevId(null);
            }}
            className="rounded-lg px-3 py-2 text-sm font-medium text-[#3F8E91] hover:underline"
          >
            Quitar filtro
          </button>
        ) : null}
        <p className="text-[11px] text-slate-400 basis-full">
          {conPeriodo
            ? "Ventas, boletos y monto corresponden al período elegido (suma del monto real de cada orden, respetando promociones). Los clics son acumulados."
            : "Sin fecha: se muestran los acumulados del sorteo."}
        </p>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
        {[
          { label: "Revendedores", value: totales ? String(totales.revendedores) : "…" },
          { label: "Ventas atribuidas", value: totales ? String(totales.ventas) : "…" },
          { label: "Boletos vendidos", value: totales ? String(totales.boletos) : "…" },
          { label: "Monto total", value: totales ? fmtGs(totales.monto) : "…" },
        ].map((k) => (
          <div key={k.label} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{k.label}</div>
            <div className="mt-1 text-2xl font-bold text-slate-900 tabular-nums">{k.value}</div>
          </div>
        ))}
      </div>

      {err ? (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{err}</div>
      ) : null}

      {!loading && sinVerificador > 0 ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span>
            {sinVerificador === 1
              ? "1 revendedor no tiene código verificador."
              : `${sinVerificador} revendedores no tienen código verificador.`}
          </span>
          <button
            type="button"
            disabled={asignando}
            onClick={() => void asignarVerificadores()}
            className="rounded-lg bg-[#4FAEB2] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#3F8E91] disabled:opacity-50"
          >
            {asignando ? "Asignando…" : "Asignar códigos automáticamente"}
          </button>
        </div>
      ) : null}

      {/* Leaderboard */}
      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] uppercase tracking-wide text-slate-500">
                <th className="px-4 py-3 font-semibold">#</th>
                <th className="px-4 py-3 font-semibold">Vendedor</th>
                <th className="px-4 py-3 font-semibold">Código</th>
                <th className="px-4 py-3 font-semibold">Verificador</th>
                <th className="px-4 py-3 font-semibold text-right">Clics</th>
                <th className="px-4 py-3 font-semibold text-right">Ventas</th>
                <th className="px-4 py-3 font-semibold text-right">Boletos</th>
                <th className="px-4 py-3 font-semibold text-right">Monto</th>
                <th className="px-4 py-3 font-semibold text-right">Conv.</th>
                <th className="px-4 py-3 font-semibold text-right">Reporte</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={10} className="px-4 py-8 text-center text-slate-400">Cargando…</td>
                </tr>
              ) : revs.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-4 py-8 text-center text-slate-400">
                    Este sorteo no tiene revendedores cargados.
                  </td>
                </tr>
              ) : (
                revs.map((rev, i) => (
                  <Fragment key={rev.id}>
                  <tr className="hover:bg-slate-50/60">
                    <td className="px-4 py-3 text-slate-400 tabular-nums">{i + 1}</td>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900">{rev.nombre || "(sin nombre)"}</div>
                      {rev.telefono ? <div className="text-[11px] text-slate-400 font-mono">{rev.telefono}</div> : null}
                      {!rev.activo ? <span className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5">inactivo</span> : null}
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-mono text-xs bg-slate-100 rounded px-1.5 py-0.5 text-slate-700">{rev.codigo_referido ?? "—"}</span>
                    </td>
                    <td className="px-4 py-3">
                      {rev.codigo_verificador ? (
                        <span className="font-mono text-xs font-semibold tracking-widest bg-[#4FAEB2]/10 text-[#3F8E91] rounded px-1.5 py-0.5">
                          {rev.codigo_verificador}
                        </span>
                      ) : (
                        <Link
                          href={`/sorteos/${sorteoId}/revendedores/${rev.id}/editar`}
                          className="text-[11px] font-medium text-amber-700 hover:underline"
                        >
                          Asignar
                        </Link>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-slate-700">{rev.clicks}</td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      <span className="font-semibold text-slate-900">{rev.ventas}</span>
                      {rev.ventas_pendientes > 0 ? <span className="text-[10px] text-amber-600 ml-1">({rev.ventas_pendientes} pend.)</span> : null}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-slate-700">{rev.boletos}</td>
                    <td className="px-4 py-3 text-right tabular-nums font-medium text-slate-900">{fmtGs(rev.monto)}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-slate-600">
                      {rev.clicks > 0 ? `${Math.round(rev.conversion * 100)}%` : "—"}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        {conPeriodo ? (
                          <button
                            type="button"
                            onClick={() => setDetalleRevId((c) => (c === rev.id ? null : rev.id))}
                            title="Ver las ventas del período"
                            className="inline-flex items-center rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/10 px-2.5 py-1.5 text-[11px] font-semibold text-[#3F8E91] hover:bg-[#4FAEB2]/20"
                          >
                            {detalleRevId === rev.id ? "Ocultar ventas" : "Ver ventas"}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={downloading !== null}
                          onClick={() => void downloadExport("xlsx", rev.id)}
                          title="Descargar Excel de este vendedor (con detalle de compradores)"
                          className="inline-flex items-center rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-100 disabled:opacity-50"
                        >
                          {downloading === `${rev.id}:xlsx` ? "…" : "Excel"}
                        </button>
                        <button
                          type="button"
                          disabled={downloading !== null}
                          onClick={() => void downloadExport("pdf", rev.id)}
                          title="Descargar PDF de este vendedor (con detalle de compradores)"
                          className="inline-flex items-center rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-100 disabled:opacity-50"
                        >
                          {downloading === `${rev.id}:pdf` ? "…" : "PDF"}
                        </button>
                        {rev.codigo_referido ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void copyBuyLink(rev)}
                              title="Copiar el enlace de compra que el revendedor comparte con los compradores"
                              className="rounded-lg border border-[#4FAEB2]/40 bg-[#4FAEB2]/10 px-2.5 py-1.5 text-[11px] font-semibold text-[#3F8E91] transition-colors hover:bg-[#4FAEB2]/20"
                            >
                              {copiedBuy === rev.id ? "¡Copiado!" : "Copiar compra"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setQrRev(rev)}
                              title="Ver QR del enlace de compra"
                              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 transition-colors hover:border-[#4FAEB2]/60 hover:text-[#3F8E91]"
                            >
                              QR
                            </button>
                          </>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => void copyLink(rev)}
                          title="Copiar el link de reporte público (solo métricas de ventas)"
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 transition-colors hover:border-[#4FAEB2]/60 hover:text-[#3F8E91]"
                        >
                          {copied === rev.id ? "¡Copiado!" : "Copiar reporte"}
                        </button>
                        <a
                          href={reportUrl(rev.report_slug)}
                          target="_blank"
                          rel="noreferrer"
                          className="rounded-lg bg-[#4FAEB2] px-2.5 py-1.5 text-[11px] font-semibold text-white shadow-sm transition-colors hover:bg-[#3F8E91]"
                        >
                          Abrir
                        </a>
                        <Link
                          href={`/sorteos/${sorteoId}/revendedores/${rev.id}/editar`}
                          title="Editar todos los datos del revendedor"
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 transition-colors hover:border-[#4FAEB2]/60 hover:text-[#3F8E91]"
                        >
                          Editar
                        </Link>
                        <button
                          type="button"
                          disabled={deletingId !== null}
                          onClick={() => void handleDelete(rev)}
                          title="Eliminar revendedor (se conservan sus ventas y boletas)"
                          className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 transition-colors hover:bg-rose-100 disabled:opacity-50"
                        >
                          {deletingId === rev.id ? "Eliminando…" : "Eliminar"}
                        </button>
                      </div>
                    </td>
                  </tr>
                  {conPeriodo && detalleRevId === rev.id ? (
                    <tr className="bg-slate-50/70">
                      <td colSpan={10} className="px-4 py-3">
                        {(rev.detalle ?? []).length === 0 ? (
                          <div className="text-sm text-slate-500">Sin ventas en el período.</div>
                        ) : (
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="text-left uppercase text-[10px] text-slate-500">
                                <th className="py-1 pr-3">Orden</th>
                                <th className="py-1 pr-3">Fecha</th>
                                <th className="py-1 pr-3">Comprador</th>
                                <th className="py-1 pr-3">Promo</th>
                                <th className="py-1 pr-3 text-right">Boletos</th>
                                <th className="py-1 text-right">Monto</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(rev.detalle ?? []).map((v) => (
                                <tr key={v.id} className="border-t border-slate-200">
                                  <td className="py-1 pr-3 tabular-nums">#{v.numero_orden}</td>
                                  <td className="py-1 pr-3">
                                    {new Date(v.fecha).toLocaleString("es-PY", { timeZone: "America/Asuncion" })}
                                  </td>
                                  <td className="py-1 pr-3">{v.comprador || "—"}</td>
                                  <td className="py-1 pr-3">{v.promo || "—"}</td>
                                  <td className="py-1 pr-3 text-right tabular-nums">{v.boletos}</td>
                                  <td className="py-1 text-right tabular-nums font-medium">{fmtGs(v.monto)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </td>
                    </tr>
                  ) : null}
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Ventas sin código de vendedor (grupo aparte) */}
      {!loading && data?.sin_codigo ? (
        <div className="mt-5 rounded-2xl border border-amber-200 bg-amber-50/50 p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Ventas sin código de vendedor</h2>
              <p className="text-xs text-slate-500">
                Órdenes que no tienen revendedor asignado. No están sumadas en la tabla de vendedores de arriba.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-4 text-right">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Ventas</div>
                <div className="text-sm font-bold tabular-nums text-slate-900">
                  {data.sin_codigo.ventas}
                  {data.sin_codigo.ventas_pendientes > 0 ? (
                    <span className="text-[10px] font-normal text-amber-600 ml-1">({data.sin_codigo.ventas_pendientes} pend.)</span>
                  ) : null}
                </div>
              </div>
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Boletos</div>
                <div className="text-sm font-bold tabular-nums text-slate-900">{data.sin_codigo.boletos}</div>
              </div>
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Monto sin código</div>
                <div className="text-sm font-bold tabular-nums text-slate-900">{fmtGs(data.sin_codigo.monto)}</div>
              </div>
              <button
                type="button"
                onClick={() => setVerSinCodigo((v) => !v)}
                className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
              >
                {verSinCodigo ? "Ocultar ventas sin código" : "Ver ventas sin código"}
              </button>
            </div>
          </div>
          {verSinCodigo ? (
            data.sin_codigo.detalle.length === 0 ? (
              <div className="mt-3 text-sm text-slate-500">No hay ventas sin código en este período.</div>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left uppercase text-[10px] text-slate-500">
                      <th className="py-1 pr-3">Orden</th>
                      <th className="py-1 pr-3">Fecha</th>
                      <th className="py-1 pr-3">Comprador</th>
                      <th className="py-1 pr-3">Promo</th>
                      <th className="py-1 pr-3 text-right">Boletos</th>
                      <th className="py-1 text-right">Monto</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.sin_codigo.detalle.map((v) => (
                      <tr key={v.id} className="border-t border-amber-200">
                        <td className="py-1 pr-3 tabular-nums">#{v.numero_orden}</td>
                        <td className="py-1 pr-3">
                          {new Date(v.fecha).toLocaleString("es-PY", { timeZone: "America/Asuncion" })}
                        </td>
                        <td className="py-1 pr-3">{v.comprador || "—"}</td>
                        <td className="py-1 pr-3">{v.promo || "—"}</td>
                        <td className="py-1 pr-3 text-right tabular-nums">{v.boletos}</td>
                        <td className="py-1 text-right tabular-nums font-medium">{fmtGs(v.monto)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : null}
        </div>
      ) : null}

      <p className="mt-4 text-[12px] text-slate-400">
        <strong className="font-medium text-slate-500">Enlace de compra</strong>: es el que el revendedor comparte con los compradores (redirige a WhatsApp con su código). El{" "}
        <strong className="font-medium text-slate-500">link de reporte</strong> es público y muestra solo las ventas de ese vendedor (sin datos de los compradores).
      </p>

      {/* Modal QR del enlace de compra */}
      {qrRev ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          onClick={() => setQrRev(null)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-[#4FAEB2]">Enlace de compra</div>
                <h3 className="text-base font-bold text-slate-900">{qrRev.nombre || "(sin nombre)"}</h3>
                <div className="text-xs text-slate-500 font-mono">{qrRev.codigo_referido}</div>
              </div>
              <button
                type="button"
                onClick={() => setQrRev(null)}
                className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-sm text-slate-500 hover:bg-slate-50"
                aria-label="Cerrar"
              >
                ✕
              </button>
            </div>
            <div className="flex justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={qrImgUrl(buyUrl(qrRev.codigo_referido))}
                alt={`QR ${qrRev.codigo_referido}`}
                width={240}
                height={240}
                className="rounded-lg border border-slate-200 bg-white"
              />
            </div>
            <div className="mt-4 break-all rounded-lg bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
              {buyUrl(qrRev.codigo_referido)}
            </div>
            <button
              type="button"
              onClick={() => void copyBuyLink(qrRev)}
              className="mt-3 w-full rounded-lg bg-[#4FAEB2] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#3F8E91]"
            >
              {copiedBuy === qrRev.id ? "¡Copiado!" : "Copiar enlace de compra"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
