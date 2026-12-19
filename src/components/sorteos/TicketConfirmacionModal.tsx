"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { fetchWithSupabaseSession } from "@/lib/api/fetch-with-supabase-session";
import type { PhysicalCouponPrintRow } from "@/lib/sorteos/physical-coupons-print";
import { buildPhysicalCouponsPrintDocument } from "@/app/sorteos/[id]/imprimir-cupones/PhysicalCouponsPrintClient";

type Envio = { estado: "idle" | "compartiendo" | "ok" | "error"; mensaje?: string };

type Props = {
  open: boolean;
  onClose: () => void;
  deliveryId: string | null;
  numeroOrden: number | null;
  telefonoCliente: string;
  nombreCliente: string;
  cupones: string[];
  montoTotal: number;
  /** Para el cupón físico (una página por número, formato ticketera 80mm). */
  documentoCliente?: string;
  sorteoNombre?: string;
  /** Sorteo + datos para imprimir el cupón físico con formato OLI (logo, QR, ciudad, valor). */
  sorteoId?: string;
  ciudad?: string;
  precioBoleto?: number | null;
};

/**
 * Normaliza a dígitos E.164 sin `+`, que es lo que espera `wa.me`.
 * Paraguay: `0981…` → `595981…`. Si ya viene con 595, se respeta.
 */
function normalizeWaDigits(raw: string): string {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("0")) digits = "595" + digits.slice(1);
  else if (!digits.startsWith("595") && digits.length >= 7 && digits.length <= 10) {
    digits = "595" + digits;
  }
  return digits;
}

/**
 * Modal post-venta manual: previsualiza el ticket PNG recién generado y ofrece
 * compartirlo por WhatsApp o imprimirlo.
 *
 * El envío sale del WhatsApp del propio vendedor, no del bot: se descarga el PNG y se
 * abre `wa.me/<numero>` con el teléfono cargado en la compra y el mensaje armado; el
 * operador adjunta la imagen desde la galería.
 *
 * Es el camino largo a propósito. WhatsApp no deja adjuntar un archivo desde un link
 * `wa.me`, y las alternativas fallan de maneras distintas según el teléfono: Web Share
 * no permite preseleccionar el contacto, y mandar el link del ticket depende de que el
 * crawler de Meta pueda leer la página para armar el preview. Esto funciona siempre.
 */
export default function TicketConfirmacionModal({
  open,
  onClose,
  deliveryId,
  numeroOrden,
  telefonoCliente,
  nombreCliente,
  cupones,
  montoTotal,
  documentoCliente = "",
  sorteoNombre = "",
  sorteoId = "",
  ciudad = "",
  precioBoleto = null,
}: Props) {
  const [signedUrl, setSignedUrl] = useState<string | null>(null);
  /** Una imagen por boleta (multi-cupón). En ventas de 1 boleta, trae esa sola. */
  const [ticketImages, setTicketImages] = useState<{ cupon: string | null; url: string; path?: string }[]>([]);
  const [loadingUrl, setLoadingUrl] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [envio, setEnvio] = useState<Envio>({ estado: "idle" });

  /** Logo + QR del sorteo, para imprimir el cupón físico con formato OLI (mismo que "Imprimir cupones"). */
  const [logoDataUrl, setLogoDataUrl] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  const waDigits = useMemo(() => normalizeWaDigits(telefonoCliente), [telefonoCliente]);
  const nombreArchivo = useMemo(
    () => (numeroOrden ? `ticket-orden-${numeroOrden}.png` : "ticket.png"),
    [numeroOrden]
  );
  const nombrePdf = useMemo(
    () => (numeroOrden ? `ticket-orden-${numeroOrden}.pdf` : "ticket.pdf"),
    [numeroOrden]
  );
  const nombrePdfBoletas = useMemo(
    () => (numeroOrden ? `boletas-orden-${numeroOrden}.pdf` : "boletas.pdf"),
    [numeroOrden]
  );
  const [pdfBusy, setPdfBusy] = useState(false);

  /** Fecha de la venta: se fija al abrir el modal (que se abre al confirmar la venta). */
  const [fechaVenta, setFechaVenta] = useState("");
  useEffect(() => {
    if (!open) return;
    try {
      setFechaVenta(
        new Date().toLocaleString("es-PY", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      );
    } catch {
      setFechaVenta(new Date().toISOString().slice(0, 16));
    }
  }, [open]);

  /** Branding (logo incrustado + QR) para la impresión térmica con formato OLI. */
  useEffect(() => {
    if (!open || !sorteoId) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchWithSupabaseSession(
          `/api/sorteos/print-branding?sorteo_id=${encodeURIComponent(sorteoId)}`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          success?: boolean;
          data?: { logoDataUrl?: string | null; qrUrl?: string | null };
        };
        if (cancelled || !res.ok || !json.success) return;
        setLogoDataUrl(json.data?.logoDataUrl ?? null);
        const qrUrl = (json.data?.qrUrl ?? "").trim();
        if (qrUrl) {
          const dataUrl = await QRCode.toDataURL(qrUrl, {
            margin: 1,
            width: 320,
            errorCorrectionLevel: "M",
          });
          if (!cancelled) setQrDataUrl(dataUrl);
        } else if (!cancelled) {
          setQrDataUrl(null);
        }
      } catch {
        /* sin branding: el cupón físico igual imprime (sin logo/QR) */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, sorteoId]);

  /** Un cupón físico por número, con los mismos campos que "Imprimir cupones". */
  const cuponesFisicos = useMemo<PhysicalCouponPrintRow[]>(
    () =>
      cupones.map((c) => ({
        cupon_id: c,
        numero_cupon: c,
        sorteo_nombre: sorteoNombre,
        numero_orden: numeroOrden ?? 0,
        nombre_participante: nombreCliente || null,
        documento: documentoCliente || null,
        whatsapp: telefonoCliente || null,
        ciudad: ciudad || null,
        precio_boleto: precioBoleto ?? null,
        fecha_display: fechaVenta,
      })),
    [
      cupones,
      sorteoNombre,
      numeroOrden,
      nombreCliente,
      documentoCliente,
      telefonoCliente,
      ciudad,
      precioBoleto,
      fechaVenta,
    ]
  );

  const mensaje = useMemo(() => {
    const totalGs = new Intl.NumberFormat("es-PY").format(Math.round(montoTotal || 0));
    const cuponesTxt = cupones.length ? cupones.join(" · ") : "";
    return [
      `Hola${nombreCliente ? " " + nombreCliente : ""}!`,
      "Tu compra quedó registrada.",
      numeroOrden ? `Orden Nº ${numeroOrden}` : null,
      cuponesTxt ? `Cupones: ${cuponesTxt}` : null,
      `Total: Gs. ${totalGs}`,
    ]
      .filter(Boolean)
      .join("\n");
  }, [montoTotal, cupones, numeroOrden, nombreCliente]);

  useEffect(() => {
    if (!open) {
      setSignedUrl(null);
      setTicketImages([]);
      setLoadErr(null);
      setEnvio({ estado: "idle" });
      return;
    }
    if (!deliveryId) return;
    let cancelled = false;
    (async () => {
      setLoadingUrl(true);
      setLoadErr(null);
      try {
        const res = await fetchWithSupabaseSession(
          `/api/sorteos/tickets/${deliveryId}/signed-url`,
          { cache: "no-store" }
        );
        const json = (await res.json()) as {
          success?: boolean;
          data?: { url?: string; images?: { cupon: string | null; url: string; path?: string }[] };
          error?: string;
        };
        if (cancelled) return;
        const url = json.data?.url;
        if (!res.ok || !json.success || !url) {
          setLoadErr(json.error ?? "No se pudo cargar el ticket.");
          return;
        }
        setSignedUrl(url);
        setTicketImages(
          Array.isArray(json.data?.images) && json.data!.images!.length > 0
            ? json.data!.images!
            : [{ cupon: null, url }]
        );
      } catch {
        if (!cancelled) setLoadErr("Error de red al cargar el ticket.");
      } finally {
        if (!cancelled) setLoadingUrl(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, deliveryId]);

  /** Escape cierra el modal, como cualquier diálogo del ERP. */
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const dispararDescarga = useCallback((href: string, nombre: string) => {
    const a = document.createElement("a");
    a.href = href;
    a.download = nombre;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    // Se quita después: si se saca en el mismo instante, algunos navegadores no arrancan la descarga.
    window.setTimeout(() => a.remove(), 1000);
  }, []);

  /** Baja una imagen como Blob. Primero por el servidor del ERP (mismo origen, sin CORS). */
  const bajarImagen = useCallback(
    async (img: { url: string; path?: string }): Promise<Blob> => {
      if (deliveryId && img.path) {
        try {
          const r = await fetchWithSupabaseSession(
            `/api/sorteos/tickets/${deliveryId}/image?stream=1&p=${encodeURIComponent(img.path)}`,
            { cache: "no-store" }
          );
          if (r.ok) return await r.blob();
        } catch {
          /* cae a la URL firmada */
        }
      }
      const resp = await fetch(img.url);
      if (!resp.ok) throw new Error("fetch");
      return await resp.blob();
    },
    [deliveryId]
  );

  /**
   * PDF con TODAS las boletas (una página por boleta, con la misma imagen: diseño y logo).
   * Un solo archivo, listo para mandar por WhatsApp sin bajar imágenes de a una.
   */
  const armarPdfBoletas = useCallback(async (): Promise<Blob> => {
    const { PDFDocument } = await import("pdf-lib");
    const pdf = await PDFDocument.create();
    for (const img of ticketImages) {
      const blob = await bajarImagen(img);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let emb;
      try {
        emb = await pdf.embedPng(bytes);
      } catch {
        emb = await pdf.embedJpg(bytes);
      }
      const page = pdf.addPage([emb.width, emb.height]);
      page.drawImage(emb, { x: 0, y: 0, width: emb.width, height: emb.height });
    }
    const salida = await pdf.save();
    return new Blob([new Uint8Array(salida)], { type: "application/pdf" });
  }, [ticketImages, bajarImagen]);

  /** Celular: el PDF único de las boletas, listo para `navigator.share({ files })`. */
  const [archivosShare, setArchivosShare] = useState<File[]>([]);
  useEffect(() => {
    setArchivosShare([]);
    if (!open || ticketImages.length < 2) return;
    if (typeof navigator === "undefined" || typeof navigator.canShare !== "function" || typeof navigator.share !== "function") {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const blob = await armarPdfBoletas();
        const files = [new File([blob], nombrePdfBoletas, { type: "application/pdf" })];
        if (cancelled) return;
        if (navigator.canShare({ files })) setArchivosShare(files);
      } catch {
        /* sin share: queda la descarga del PDF */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, ticketImages, armarPdfBoletas, nombrePdfBoletas]);

  /** Baja el PDF único con todas las boletas. */
  const descargarPdfBoletas = useCallback(async (): Promise<boolean> => {
    try {
      const blob = archivosShare[0] ?? (await armarPdfBoletas());
      const href = URL.createObjectURL(blob);
      dispararDescarga(href, nombrePdfBoletas);
      window.setTimeout(() => URL.revokeObjectURL(href), 60000);
      return true;
    } catch {
      setEnvio({ estado: "error", mensaje: "No se pudo armar el PDF de las boletas. Probá de nuevo." });
      return false;
    }
  }, [archivosShare, armarPdfBoletas, dispararDescarga, nombrePdfBoletas]);

  /**
   * PNG(s). Es lo que consume el envío por WhatsApp: baja a la galería del teléfono, que es de
   * donde el operador lo adjunta. Un PDF ahí caería en Documentos y rompería ese flujo.
   *
   * Con varias boletas baja UNA imagen por boleta (cada cupón tiene su PNG), con un nombre que
   * incluye el número de cupón para distinguirlas. La descarga es escalonada: algunos
   * navegadores cancelan descargas múltiples disparadas en el mismo instante.
   */
  const descargarTicket = useCallback((separado: boolean = false) => {
    const lista =
      ticketImages.length > 0
        ? ticketImages
        : signedUrl
          ? [{ cupon: null as string | null, url: signedUrl }]
          : [];
    if (lista.length === 0) return;
    const multi = lista.length > 1;
    const nombreDe = (img: { cupon: string | null }) =>
      multi && img.cupon
        ? `ticket-orden-${numeroOrden ?? ""}-${img.cupon}.png`
        : nombreArchivo;

    /** Plan B: una descarga por imagen, escalonada (puede ser cortada por el navegador si son muchas). */
    const porSeparado = () => {
      lista.forEach((img, i) => {
        const nombre = nombreDe(img);
        const dlUrl = `${img.url}${img.url.includes("?") ? "&" : "?"}download=${encodeURIComponent(
          nombre
        )}`;
        window.setTimeout(() => dispararDescarga(dlUrl, nombre), i * 1000);
      });
    };

    if (!multi || separado === true) {
      porSeparado();
      return;
    }

    /** Varias boletas: un solo ZIP con todas las imágenes (una única descarga, no la corta el navegador). */
    void (async () => {
      try {
        const [{ default: JSZip }, blobs] = await Promise.all([
          import("jszip"),
          Promise.all(lista.map((img) => bajarImagen(img))),
        ]);
        const zip = new JSZip();
        lista.forEach((img, idx) => zip.file(nombreDe(img), blobs[idx]));
        const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
        const href = URL.createObjectURL(blob);
        dispararDescarga(href, `boletas-orden-${numeroOrden ?? ""}.zip`);
        window.setTimeout(() => URL.revokeObjectURL(href), 60000);
      } catch {
        setEnvio({
          estado: "error",
          mensaje: "No se pudo armar el ZIP. Probá de nuevo en unos segundos.",
        });
      }
    })();
  }, [ticketImages, signedUrl, nombreArchivo, numeroOrden, dispararDescarga, bajarImagen]);

  /**
   * Celular: las imágenes ya bajadas (File) se comparten con la hoja nativa. Se precargan al
   * abrir el modal para que `navigator.share` salga dentro del mismo toque del usuario.
   */
  const abrirWaMe = useCallback(() => {
    const base = waDigits ? `https://wa.me/${waDigits}` : "https://wa.me/";
    window.open(`${base}?text=${encodeURIComponent(mensaje)}`, "_blank", "noopener,noreferrer");
  }, [waDigits, mensaje]);

  const compartirArchivos = useCallback(async () => {
    if (archivosShare.length === 0) return;
    /**
     * Con teléfono en la compra NO se usa la hoja nativa (obliga a elegir el contacto, que
     * tiene que estar agendado): se baja el PDF único y se abre el chat directo al número.
     */
    if (waDigits) {
      const ok = await descargarPdfBoletas();
      if (!ok) return;
      abrirWaMe();
      setEnvio({
        estado: "ok",
        mensaje: `Se abrió el chat de ${telefonoCliente || "WhatsApp"} y se bajó un PDF con las ${ticketImages.length} boletas. Adjuntalo con 📎 → Documento.`,
      });
      return;
    }
    try {
      await navigator.share({
        files: archivosShare,
        text: mensaje,
      });
      setEnvio({ estado: "ok", mensaje: `Se abrió la hoja de compartir con el PDF de las ${ticketImages.length} boletas.` });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setEnvio({ estado: "error", mensaje: "No se pudo abrir la hoja de compartir." });
    }
  }, [archivosShare, mensaje, waDigits, descargarPdfBoletas, abrirWaMe, telefonoCliente, ticketImages.length]);

  /**
   * PDF de verdad, para archivar o mandar a imprimir. Se arma en el navegador con pdf-lib,
   * que ya es dependencia del proyecto; el import es dinámico para no cargar la librería en
   * quienes nunca tocan el botón.
   *
   * Con PNG: una página del tamaño exacto de la imagen. Sin PNG: el comprobante en texto.
   */
  const descargarPdf = useCallback(async () => {
    if (pdfBusy) return;
    setPdfBusy(true);
    try {
      if (ticketImages.length > 0) {
        await descargarPdfBoletas();
        return;
      }
      const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
      const pdf = await PDFDocument.create();

      if (cuponesFisicos.length > 0) {
        /**
         * Una página por cupón, formato ticketera 80mm (mismos datos que "Imprimir cupones"):
         * sorteo, número grande, orden, nombre, documento, teléfono y fecha.
         */
        const font = await pdf.embedFont(StandardFonts.Helvetica);
        const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
        const negro = rgb(0, 0, 0);
        const W = 226.77; // 80mm
        const H = 176;
        /** Helvetica estándar solo codifica Latin-1: se quitan emojis u otros símbolos. */
        const limpio = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, "").trim();
        for (const cup of cuponesFisicos) {
          const page = pdf.addPage([W, H]);
          page.drawRectangle({
            x: 6,
            y: 6,
            width: W - 12,
            height: H - 12,
            borderColor: negro,
            borderWidth: 1,
            borderDashArray: [3, 3],
          });
          const centrado = (texto: string, y: number, size: number, f = font) => {
            const t = limpio(texto);
            if (!t) return;
            let s = size;
            while (s > 7 && f.widthOfTextAtSize(t, s) > W - 28) s -= 0.5;
            page.drawText(t, { x: (W - f.widthOfTextAtSize(t, s)) / 2, y, size: s, font: f, color: negro });
          };
          let y = H - 28;
          if (cup.sorteo_nombre) centrado(cup.sorteo_nombre.toUpperCase(), y, 11, bold);
          y -= 32;
          centrado(cup.numero_cupon, y, 28, bold);
          y -= 18;
          if (cup.numero_orden) centrado(`Orden ${cup.numero_orden}`, y, 12);
          y -= 10;
          page.drawLine({ start: { x: 16, y }, end: { x: W - 16, y }, thickness: 0.8, color: negro });
          y -= 16;
          centrado(cup.nombre_participante || "-", y, 12, bold);
          if (cup.documento) {
            y -= 15;
            centrado(`Doc. ${cup.documento}`, y, 11);
          }
          if (cup.whatsapp) {
            y -= 15;
            centrado(`Tel. ${cup.whatsapp}`, y, 11);
          }
          y -= 15;
          centrado(cup.fecha_display, y, 10);
        }
      } else if (signedUrl) {
        const res = await fetch(signedUrl, { cache: "no-store" });
        if (!res.ok) throw new Error("No se pudo leer la imagen del ticket");
        const bytes = await res.arrayBuffer();
        const png = await pdf.embedPng(bytes);
        const page = pdf.addPage([png.width, png.height]);
        page.drawImage(png, { x: 0, y: 0, width: png.width, height: png.height });
      } else {
        /** Ticket A6, que es el tamaño típico de un comprobante de mostrador. */
        const page = pdf.addPage([298, 420]);
        const font = await pdf.embedFont(StandardFonts.Helvetica);
        const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
        const tinta = rgb(0.06, 0.09, 0.16);
        let y = 370;
        const linea = (texto: string, size: number, f = font) => {
          const ancho = f.widthOfTextAtSize(texto, size);
          page.drawText(texto, { x: (298 - ancho) / 2, y, size, font: f, color: tinta });
          y -= size + 10;
        };
        linea("Comprobante de compra", 14, bold);
        if (numeroOrden) linea(`Orden N ${numeroOrden}`, 12);
        if (nombreCliente) linea(nombreCliente, 11);
        if (cupones.length > 0) {
          y -= 8;
          linea(cupones.length === 1 ? "NUMERO" : "NUMEROS", 9);
          for (const c of cupones) linea(c, 16, bold);
        }
        y -= 8;
        linea(
          `Total: Gs. ${new Intl.NumberFormat("es-PY").format(Math.round(montoTotal || 0))}`,
          12,
          bold
        );
      }

      const salida = await pdf.save();
      /** Copia a un ArrayBuffer propio: el Uint8Array de pdf-lib no siempre sirve como BlobPart. */
      const copia = new Uint8Array(salida);
      const url = URL.createObjectURL(new Blob([copia], { type: "application/pdf" }));
      dispararDescarga(url, nombrePdf);
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (e) {
      setEnvio({
        estado: "error",
        mensaje: e instanceof Error ? e.message : "No se pudo generar el PDF.",
      });
    } finally {
      setPdfBusy(false);
    }
  }, [
    pdfBusy,
    ticketImages.length,
    descargarPdfBoletas,
    cuponesFisicos,
    signedUrl,
    numeroOrden,
    nombreCliente,
    cupones,
    montoTotal,
    nombrePdf,
    dispararDescarga,
  ]);

  /**
   * Flujo de envío, deliberadamente simple porque es el único que funciona igual en todos
   * los teléfonos: descarga el PNG y abre el chat del comprador con el mensaje armado.
   * El operador adjunta desde la galería.
   *
   * No usa Web Share (no deja preseleccionar el contacto) ni manda el link del ticket en el
   * texto (depende de que el crawler de WhatsApp pueda leer la página para armar el preview).
   */
  const enviarPorWhatsApp = useCallback(() => {
    if (envio.estado === "compartiendo") return;
    setEnvio({ estado: "compartiendo" });

    const cantImgs = ticketImages.length > 0 ? ticketImages.length : signedUrl ? 1 : 0;

    /** Primero la descarga: si se abre wa.me antes, el navegador manda esta pestaña al fondo. */
    if (cantImgs > 1) void descargarPdfBoletas();
    else if (cantImgs > 0) descargarTicket();
    abrirWaMe();

    setEnvio({
      estado: "ok",
      mensaje:
        cantImgs > 1
          ? `Se descargó un PDF con las ${cantImgs} boletas y se abrió el chat. Adjuntalo desde tus archivos con 📎 → Documento.`
          : cantImgs === 1
            ? "Ticket descargado y chat abierto. Adjuntalo con 📎 → Galería."
            : `Chat de ${telefonoCliente || "WhatsApp"} abierto con el mensaje y los números.`,
    });
  }, [envio.estado, ticketImages.length, signedUrl, descargarTicket, descargarPdfBoletas, abrirWaMe, telefonoCliente]);

  const imprimir = useCallback(() => {
    /**
     * Imprime con un iframe oculto, no con `window.open`: en el celular el popup lo bloquea
     * el navegador la mitad de las veces, y ahí el botón no hacía nada. Con el iframe el
     * diálogo nativo abre siempre, y desde ahí el operador elige su impresora o
     * "Guardar como PDF" — que es como se manda a una impresora por el sistema.
     *
     * Con PNG se imprime la imagen; sin PNG (sorteo en modo solo texto, o generación
     * fallida) se imprime un comprobante con orden, números y total, que es lo que el
     * cliente se lleva del mostrador.
     */
    const totalTxt = new Intl.NumberFormat("es-PY").format(Math.round(montoTotal || 0));
    const cuerpo = signedUrl
      ? `<img src="${signedUrl}" alt="Ticket" />`
      : `<div class="tk">
           <h1>Comprobante de compra</h1>
           ${numeroOrden ? `<p class="orden">Orden Nº ${numeroOrden}</p>` : ""}
           ${nombreCliente ? `<p>${nombreCliente}</p>` : ""}
           ${
             cupones.length
               ? `<p class="lbl">${cupones.length === 1 ? "Número" : "Números"}</p>
                  <p class="nums">${cupones.join(" · ")}</p>`
               : ""
           }
           <p class="total">Total: Gs. ${totalTxt}</p>
         </div>`;

    /**
     * Con números: un cupón por página, formato ticketera 80mm con corte entre cupones.
     * Usa el MISMO formato OLI de "Imprimir cupones" (logo, QR, ciudad, número, valor, gracias).
     */
    const docCupones = buildPhysicalCouponsPrintDocument(
      cuponesFisicos,
      `Cupones orden ${numeroOrden ?? ""}`,
      "thermal_80",
      true,
      { logoDataUrl, qrDataUrl }
    );

    const docImagen = `<!doctype html>
<html><head><meta charset="utf-8"><title>Ticket ${numeroOrden ?? ""}</title>
<style>
  @page { margin: 8mm; }
  html, body { margin: 0; padding: 0; background: #fff; font-family: system-ui, sans-serif; }
  img { display: block; max-width: 100%; margin: 0 auto; }
  .tk { padding: 16px; text-align: center; color: #0f172a; }
  .tk h1 { font-size: 16px; margin: 0 0 12px; }
  .orden { font-size: 14px; margin: 0 0 4px; }
  .lbl { font-size: 11px; text-transform: uppercase; letter-spacing: .1em; color: #64748b; margin: 16px 0 4px; }
  .nums { font-family: ui-monospace, monospace; font-size: 18px; font-weight: 700; margin: 0; }
  .total { margin-top: 16px; font-size: 15px; font-weight: 700; }
</style>
</head><body>${cuerpo}</body></html>`;
    const doc = cuponesFisicos.length > 0 ? docCupones : docImagen;

    const iframe = document.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.position = "fixed";
    iframe.style.right = "0";
    iframe.style.bottom = "0";
    /** Ancho de ticket (80 mm) para que el contenido se mida con el ancho real del papel. */
    iframe.style.width = cuponesFisicos.length > 0 ? "80mm" : "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";
    iframe.srcdoc = doc;

    iframe.onload = () => {
      const win = iframe.contentWindow;
      if (!win) return;
      /**
       * Con impresoras de hoja grande, `@page { size: 80mm auto }` no alcanza: el navegador
       * vuelve a A4. Se fija un tamaño explícito 80 mm de ancho x alto de cada boleta
       * (cada boleta sale en su propia página, con corte entre una y otra).
       */
      if (cuponesFisicos.length > 0) {
        try {
          const unit = iframe.contentDocument?.querySelector(".thermal-unit") as HTMLElement | null;
          if (unit) {
            const hMm = (unit.getBoundingClientRect().height * 25.4) / 96;
            const pageH = Math.ceil(hMm + 4 + 2);
            const st = iframe.contentDocument!.createElement("style");
            st.textContent = `@page { size: 80mm ${pageH}mm; margin: 2mm; }`;
            iframe.contentDocument!.head.appendChild(st);
          }
        } catch {
          /* si no se puede medir, queda el tamaño automático */
        }
      }
      const lanzar = () => {
        win.focus();
        win.print();
        /** Se quita después del diálogo; si se saca antes, algunos navegadores cancelan. */
        window.setTimeout(() => iframe.remove(), 60_000);
      };
      const img = iframe.contentDocument?.images?.[0];
      /** Con imagen hay que esperar a que cargue, o se imprime la hoja en blanco. */
      if (img && !img.complete) {
        img.onload = lanzar;
        img.onerror = lanzar;
      } else {
        lanzar();
      }
    };

    document.body.appendChild(iframe);
  }, [signedUrl, numeroOrden, nombreCliente, cupones, montoTotal, cuponesFisicos, logoDataUrl, qrDataUrl]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Ticket generado"
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/50 p-3 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <div>
            <h2 className="text-base font-semibold text-slate-800">✅ Venta registrada</h2>
            {numeroOrden ? <p className="text-xs text-slate-500">Orden Nº {numeroOrden}</p> : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="rounded-full p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        {cupones.length > 0 ? (
          <div className="max-h-20 shrink-0 overflow-y-auto border-b border-slate-100 px-4 py-2 text-xs text-slate-600">
            <span className="font-semibold">{cupones.length === 1 ? "Número" : "Números"}:</span>{" "}
            <span className="font-mono tracking-wide text-slate-800">{cupones.join("  ·  ")}</span>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-auto bg-slate-50 p-3 sm:p-4">
          {!deliveryId ? (
            <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              Esta venta no generó imagen de ticket (el sorteo está en modo solo texto o no tiene
              imagen configurada). Igual podés imprimir el comprobante y mandar los números por
              WhatsApp.
            </div>
          ) : loadingUrl ? (
            <div className="flex h-64 items-center justify-center text-sm text-slate-500">
              Cargando ticket…
            </div>
          ) : loadErr ? (
            <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
              {loadErr}
            </div>
          ) : signedUrl ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={signedUrl}
              alt="Ticket generado"
              className="mx-auto max-h-[40dvh] sm:max-h-[62vh] w-auto rounded-lg border border-slate-200 bg-white shadow-sm"
            />
          ) : null}
        </div>

        <div className="max-h-[50dvh] shrink-0 overflow-y-auto border-t border-slate-100 p-3 sm:p-4">
          {envio.estado === "ok" ? (
            <div className="mb-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
              {envio.mensaje}
            </div>
          ) : envio.estado === "error" ? (
            <div className="mb-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {envio.mensaje}
            </div>
          ) : null}
          {!waDigits ? (
            <div className="mb-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              La compra no tiene teléfono cargado: WhatsApp va a abrir sin el chat elegido y vas
              a tener que buscar el contacto.
            </div>
          ) : null}
          {ticketImages.length > 1 ? (
            <div className="mb-2 rounded-md border border-[#4FAEB2]/30 bg-[#4FAEB2]/10 px-3 py-2 text-xs text-[#3F8E91]">
              Esta venta tiene <b>{ticketImages.length} boletas</b>.{" "}
              {archivosShare.length > 0
                ? waDigits
                  ? "Tocá “Enviar las boletas por WhatsApp”: se abre el chat del número de la compra (sin agendarlo) y se baja un PDF con todas las boletas para adjuntarlo."
                  : "Tocá “Enviar las boletas por WhatsApp”, elegí WhatsApp y el PDF con todas las boletas sale ya adjunto."
                : "Tocá “Descargar PDF”: se baja un solo PDF con todas las boletas para adjuntarlo desde tus archivos."}
            </div>
          ) : null}
          <p className="mb-2 text-[11px] leading-snug text-slate-500">
            {archivosShare.length > 0
              ? "En el celular, “Enviar las boletas por WhatsApp” abre la hoja de compartir con un PDF con todas las boletas. "
              : ticketImages.length > 1
                ? "“Descargar PDF” baja todas las boletas juntas en un solo archivo. "
                : ""}
            “Enviar por WhatsApp” descarga el ticket y abre el chat del número de la compra con
            el mensaje listo: adjuntá la imagen con 📎 → Galería (por eso esa descarga es PNG).
            “Descargar PDF” guarda un solo PDF con todas las boletas, e “Imprimir / PDF” abre
            el diálogo del sistema con tu impresora.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
            {archivosShare.length > 0 ? (
              <button
                type="button"
                onClick={() => void compartirArchivos()}
                className="w-full rounded-lg bg-[#25D366] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#1FB955] sm:w-auto"
              >
                {`📲 Enviar las ${ticketImages.length} boletas por WhatsApp`}
              </button>
            ) : null}
            {ticketImages.length > 1 ? (
              <button
                type="button"
                onClick={() => descargarTicket()}
                className="w-full rounded-lg border border-[#4FAEB2] bg-[#4FAEB2]/10 px-4 py-2.5 text-sm font-semibold text-[#3F8E91] hover:bg-[#4FAEB2]/20 sm:w-auto"
              >
                {`⬇ Descargar ${ticketImages.length} imágenes (ZIP)`}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void descargarPdf()}
              disabled={pdfBusy}
              className="w-full rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 sm:w-auto"
            >
              {pdfBusy
                ? "Generando…"
                : ticketImages.length > 1
                  ? `⬇ Descargar PDF (${ticketImages.length} boletas)`
                  : "⬇ Descargar PDF"}
            </button>
            <button
              type="button"
              onClick={imprimir}
              className="w-full rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 sm:w-auto"
            >
              🖨 Imprimir / PDF
            </button>
            <button
              type="button"
              onClick={enviarPorWhatsApp}
              disabled={envio.estado === "compartiendo"}
              className="w-full rounded-lg bg-[#25D366] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#1FB955] disabled:opacity-50 sm:w-auto"
            >
              {envio.estado === "compartiendo" ? "Abriendo…" : "📲 Enviar por WhatsApp"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
