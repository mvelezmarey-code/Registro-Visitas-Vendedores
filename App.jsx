import { useState, useEffect, useMemo } from "react";
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY,
  { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }
);

/* ---- Sesion ----
   Supabase guarda la sesion y renueva el token solo, asi que el vendedor
   abre el app y ya esta dentro. Encima de eso se le exige entrar de nuevo
   cada 15 dias, y se recuerda su nombre para que solo tenga que poner el
   codigo. */
const DIAS_SESION = 15;

/* El codigo que teclea el usuario son 4 digitos. Supabase Auth exige un
   minimo de 6 caracteres, asi que se le pega este sufijo antes de mandarlo.
   El usuario nunca lo ve ni lo escribe. */
const LARGO_CODIGO = 4;
const SUFIJO = "::rv-marey";
const aPassword = (codigo) => codigo + SUFIJO;
const K_USUARIO = "rv.usuario";
const K_DESDE = "rv.desde";

const guardar = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const leer = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const borrar = (k) => { try { localStorage.removeItem(k); } catch {} };

/* ---- Version y boton "Actualizar" ----
   Los celulares a veces se quedan con una version vieja guardada en cache.
   Este boton borra el service worker y las caches del navegador y vuelve a
   cargar el app con un parametro nuevo en la URL para forzar la version fresca.
   La sesion NO se pierde (vive en localStorage y no se toca). */
const APP_VERSION = "v3.17";
const K_TAB_VOLVER = "rv.tab_volver";
let TAB_ACTUAL = null; // la pantalla principal lo mantiene al dia
async function actualizarApp() {
  if (TAB_ACTUAL) guardar(K_TAB_VOLVER, TAB_ACTUAL); // para volver a la misma pestana
  try {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {}
  const u = new URL(window.location.href);
  u.searchParams.set("v", String(Date.now()));
  window.location.replace(u.toString());
}

/* ---- Datos nuevos de la visita ----
   canal: como entro la venta. "visita" es la visita normal al negocio.
   La orden se parte en dos: orden_entregado (lo que el vendedor dejo de su
   camioneta) y orden_pedido (lo que tiene que salir de Marey, con su motivo).
   orden_monto sigue siendo el total. Las visitas viejas no tienen el desglose. */
const K_BORRADOR = "rv.borrador";
const MOTIVOS = { sin_mercancia: "No tenía la mercancía completa", orden_grande: "La orden es muy grande" };
const CANALES = { telefono: "Teléfono", whatsapp: "WhatsApp", email: "Email" };
const TIPOS_ACT = { oficina: "Marey oficina", restock: "Restock de camioneta", entrega: "Entrega", otro: "Otro" };
const esVisita = (v) => !v.canal || v.canal === "visita";
const entregado = (v) => Number(v.orden_entregado || 0);
const pedido = (v) => Number(v.orden_pedido || 0);
const conDesglose = (v) => !!v.hubo_orden && (v.orden_entregado != null || v.orden_pedido != null);

/* ---- Fotos del borrador ----
   Si el vendedor cierra la app a mitad de una visita, el formulario se guarda
   en localStorage y las fotos (que son muy pesadas para eso) en IndexedDB.
   Si el telefono no deja, la visita se recupera igual pero sin las fotos. */
function abrirDBFotos() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("rv-borrador", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("fotos");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function opFotos(modo, fn) {
  const db = await abrirDBFotos();
  try {
    return await new Promise((res, rej) => {
      const tx = db.transaction("fotos", modo);
      const rq = fn(tx.objectStore("fotos"));
      tx.oncomplete = () => res(rq?.result);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } finally { db.close(); }
}
async function guardarFotosBorrador(uid, fotos) {
  try {
    const limpias = fotos.map(({ blob, antes, ahora, tomada_at }) => ({ blob, antes, ahora, tomada_at }));
    await opFotos("readwrite", (s) => s.put(limpias, uid));
  } catch {}
}
async function leerFotosBorrador(uid) {
  try {
    const v = await opFotos("readonly", (s) => s.get(uid));
    return (v || []).map((f) => ({ ...f, url: URL.createObjectURL(f.blob) }));
  } catch { return []; }
}
async function borrarFotosBorrador(uid) {
  try { await opFotos("readwrite", (s) => s.delete(uid)); } catch {}
}

function sesionVencida() {
  const desde = Number(leer(K_DESDE) || 0);
  if (!desde) return false;
  return Date.now() - desde > DIAS_SESION * 86400000;
}

async function salir({ olvidarNombre = false } = {}) {
  borrar(K_DESDE);
  if (olvidarNombre) borrar(K_USUARIO);
  // Cerrar sesion no puede depender de la red: si el servidor no contesta,
  // igual se limpia la sesion local y el usuario sale.
  try { await supabase.auth.signOut({ scope: "local" }); } catch {}
  try { await supabase.auth.signOut(); } catch {}
}

const DOW = ["Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado", "Domingo"];
const sumar = (vs) => ({
  ordenado: vs.reduce((a, v) => a + Number(v.orden_monto || 0), 0),
  cobrado: vs.reduce((a, v) => a + Number(v.cobro_monto || 0), 0),
});

const money = (n) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2 });
const hoy = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Puerto_Rico" });

// "hace 14 min", "hace 2 h"; pasado un dia devuelve la hora
function haceCuanto(ts) {
  const m = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60000));
  if (m < 1) return "ahora mismo";
  if (m < 60) return `hace ${m} min`;
  if (m < 24 * 60) return `hace ${Math.floor(m / 60)} h`;
  return new Date(ts).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Puerto_Rico" });
}
const horaCorta = (ts) =>
  new Date(ts).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Puerto_Rico" }).toLowerCase();

function rango(preset) {
  const t = new Date(hoy() + "T12:00:00");
  const iso = (d) => d.toLocaleDateString("en-CA");
  if (preset === "hoy") return [iso(t), iso(t)];
  if (preset === "semana") {
    const l = new Date(t); l.setDate(t.getDate() - ((t.getDay() + 6) % 7));
    return [iso(l), iso(t)];
  }
  if (preset === "mes") return [iso(new Date(t.getFullYear(), t.getMonth(), 1)), iso(t)];
  return [iso(t), iso(t)];
}

const fold = (s) =>
  [...(s || "")].map((c) => c.normalize("NFD")[0].toLowerCase()).join("");

/* -------- Compresion de fotos antes de subir --------
   Un iPhone tira 3-5 MB por foto. Esto la baja a ~200-400 KB,
   que es lo que hace la diferencia subiendo desde un pueblo con mala senal. */
const MAX_LADO = 1280;
const CALIDAD = 0.7;

function comprimir(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const escala = Math.min(1, MAX_LADO / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * escala);
      c.height = Math.round(img.height * escala);
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, c.width, c.height);
      // Sello de fecha y hora quemado en la foto (hora de Puerto Rico)
      const sello = new Date().toLocaleString("es-PR", {
        timeZone: "America/Puerto_Rico", day: "2-digit", month: "2-digit",
        year: "numeric", hour: "2-digit", minute: "2-digit",
      });
      const fs = Math.max(16, Math.round(c.width * 0.035));
      const pad = Math.round(fs * 0.5);
      ctx.font = `600 ${fs}px -apple-system, BlinkMacSystemFont, Arial, sans-serif`;
      ctx.textBaseline = "alphabetic";
      const tw = ctx.measureText(sello).width;
      ctx.fillStyle = "rgba(0,0,0,0.55)";
      ctx.fillRect(0, c.height - fs - pad * 2, tw + pad * 2, fs + pad * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(sello, pad, c.height - pad - Math.round(fs * 0.15));
      c.toBlob((b) => (b ? resolve(b) : reject(new Error("no se pudo comprimir"))),
        "image/jpeg", CALIDAD);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("imagen invalida")); };
    img.src = url;
  });
}

const kb = (n) => (n < 1024 * 1024 ? Math.round(n / 1024) + " KB"
                                   : (n / 1048576).toFixed(1) + " MB");

const MAX_FOTOS = 3;

function IconCamara({ className }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M3 8.5A1.5 1.5 0 014.5 7h2.2l1.2-2h8.2l1.2 2h2.2A1.5 1.5 0 0121 8.5v9A1.5 1.5 0 0119.5 19h-15A1.5 1.5 0 013 17.5v-9z" />
      <circle cx="12" cy="13" r="3.4" />
    </svg>
  );
}

// Encabezado numerado de cada paso del formulario
function Paso({ n, titulo }) {
  return (
    <div className="flex items-center gap-2 mt-5 mb-1">
      <span className="w-7 h-7 shrink-0 rounded-full bg-slate-900 text-white text-sm font-bold grid place-items-center">
        {n}
      </span>
      <span className="text-sm font-bold uppercase tracking-wide text-slate-500">{titulo}</span>
    </div>
  );
}

function Fotos({ fotos, setFotos }) {
  const [msg, setMsg] = useState("");

  async function anadir(e) {
    const files = [...e.target.files].slice(0, MAX_FOTOS - fotos.length);
    e.target.value = "";
    if (!files.length) return;
    setMsg("Procesando...");
    const nuevas = [];
    for (const f of files) {
      try {
        const blob = await comprimir(f);
        nuevas.push({
          blob, url: URL.createObjectURL(blob),
          antes: f.size, ahora: blob.size,
          tomada_at: new Date().toISOString(),
        });
      } catch (err) { setMsg("Una foto no se pudo procesar."); }
    }
    setFotos([...fotos, ...nuevas]);
    setMsg("");
  }

  function quitar(i) {
    URL.revokeObjectURL(fotos[i].url);
    setFotos(fotos.filter((_, k) => k !== i));
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex items-center justify-between mb-3">
        <span className="font-semibold text-lg text-slate-800">Fotos</span>
        <span className="text-xs text-slate-400">obligatoria · al menos 1 · hasta {MAX_FOTOS}</span>
      </div>

      <p className="text-xs text-slate-500 mb-3">
        Toma al menos una foto de la tienda. Cada foto queda con la fecha y hora marcadas.
      </p>

      {fotos.length > 0 && (
        <div className="grid grid-cols-3 gap-2 mb-3">
          {fotos.map((f, i) => (
            <div key={i} className="relative">
              <img src={f.url} alt={`Foto ${i + 1}`}
                className="w-full h-24 object-cover rounded-lg border border-slate-200" />
              <button onClick={() => quitar(i)} aria-label="Quitar foto"
                className="absolute -top-2 -right-2 bg-slate-900 text-white rounded-full w-6 h-6 grid place-items-center">
                <IconX className="w-3 h-3" />
              </button>
              <div className="text-[10px] text-slate-400 mt-1 text-center">
                {kb(f.antes)} a {kb(f.ahora)}
              </div>
            </div>
          ))}
        </div>
      )}

      {fotos.length < MAX_FOTOS && (
        <label className="flex items-center justify-center gap-2 border border-dashed border-slate-300
          rounded-lg py-3 text-slate-600 font-medium cursor-pointer hover:bg-slate-50">
          <IconCamara className="w-5 h-5" />
          {fotos.length ? `Tomar otra (${fotos.length + 1} de ${MAX_FOTOS})` : "Tomar foto"}
          <input type="file" accept="image/*" capture="environment"
            onChange={anadir} className="hidden" />
        </label>
      )}

      {msg && <p className="text-xs text-slate-500 mt-2">{msg}</p>}
      <p className="text-xs text-slate-400 mt-2">
        Se guarda la ubicación de cada foto. Se borran solas a los 120 días.
      </p>
    </div>
  );
}

function Combo({ label, valor, onChange, opciones, placeholder, disabled, vacio }) {
  const [q, setQ] = useState("");
  const [abierto, setAbierto] = useState(false);
  const sel = opciones.find((o) => String(o.id) === String(valor));

  const res = useMemo(() => {
    const toks = fold(q).split(/\s+/).filter(Boolean);
    if (!toks.length) return opciones;
    const out = [];
    for (const o of opciones) {
      const f = fold(o.nombre);
      let peor = 0, ok = true;
      for (const t of toks) {
        const i = f.indexOf(t);
        if (i < 0) { ok = false; break; }
        // 0 = empieza igual, 1 = empieza una palabra, 2 = va por el medio
        const r = i === 0 ? 0 : f[i - 1] === " " ? 1 : 2;
        if (r > peor) peor = r;
      }
      if (ok) out.push({ o, r: peor, i: f.indexOf(toks[0]) });
    }
    out.sort((a, b) => a.r - b.r || a.i - b.i || a.o.nombre.localeCompare(b.o.nombre));
    return out.map((x) => x.o);
  }, [q, opciones]);

  const marcar = (texto) => {
    const t = fold(q).split(/\s+/).filter(Boolean)[0];
    if (!t) return texto;
    const i = fold(texto).indexOf(t);
    if (i < 0) return texto;
    return (
      <>
        {texto.slice(0, i)}
        <mark className="bg-amber-200 text-slate-900 rounded px-0.5">{texto.slice(i, i + t.length)}</mark>
        {texto.slice(i + t.length)}
      </>
    );
  };

  function escoger(o) { onChange(o.id); setQ(""); setAbierto(false); }

  return (
    <div>
      <label className="block text-sm font-semibold text-slate-700 mb-2">{label}</label>
      <div className="relative">
        <input
          disabled={disabled}
          value={abierto ? q : sel ? sel.nombre : ""}
          placeholder={disabled ? vacio : placeholder}
          onChange={(e) => { setQ(e.target.value); setAbierto(true); }}
          onFocus={() => { setQ(""); setAbierto(true); }}
          onBlur={() => setTimeout(() => setAbierto(false), 120)}
          className="w-full border border-slate-300 rounded-lg px-4 py-3 bg-white text-lg
            disabled:bg-slate-100 disabled:text-slate-400 disabled:placeholder-slate-400" />

        {sel && !abierto && !disabled && (
          <button onMouseDown={(e) => { e.preventDefault(); onChange(""); setQ(""); }}
            aria-label="Borrar seleccion"
            className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 p-1">
            <IconX className="w-4 h-4" />
          </button>
        )}

        {abierto && !disabled && (
          <div className="absolute z-30 w-full mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-72 overflow-y-auto">
            {res.length === 0 && (
              <div className="px-4 py-3 text-slate-500 text-sm">
                Nada con "{q.trim()}". Prueba con menos letras.
              </div>
            )}
            {res.slice(0, 60).map((o) => (
              <button key={o.id} onMouseDown={(e) => { e.preventDefault(); escoger(o); }}
                className="w-full text-left px-4 py-3 hover:bg-slate-50 border-b border-slate-100 last:border-0">
                <div className="text-slate-900">{marcar(o.nombre)}</div>
                {o.sub && <div className="text-xs text-slate-500 mt-0.5">{o.sub}</div>}
              </button>
            ))}
            {res.length > 60 && (
              <div className="px-4 py-2 text-xs text-slate-400 bg-slate-50">
                {res.length - 60} mas. Sigue escribiendo para filtrar.
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function IconCheck({ className }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.5"
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4 10.5l4 4 8-9" />
    </svg>
  );
}

function IconX({ className }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.5"
      strokeLinecap="round" className={className} aria-hidden="true">
      <path d="M5 5l10 10M15 5L5 15" />
    </svg>
  );
}

function IconChevron({ className }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.5"
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M7 4l7 6-7 6" />
    </svg>
  );
}

/* ---------------------------------------------------------- LOGIN */
function Login({ motivo }) {
  const [gente, setGente] = useState([]);
  const [quien, setQuien] = useState(leer(K_USUARIO) || "");
  const [cambiando, setCambiando] = useState(false);
  const [codigo, setCodigo] = useState("");
  const [err, setErr] = useState("");
  const [aviso, setAviso] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    supabase.rpc("usuarios_activos").then(({ data }) => setGente(data || []));
  }, []);

  async function entrar() {
    if (!quien) return setErr("Escoge tu nombre.");
    if (codigo.length !== LARGO_CODIGO) return setErr(`El código tiene ${LARGO_CODIGO} dígitos.`);
    setBusy(true); setErr(""); setAviso("");

    const { data: email } = await supabase.rpc("email_de", { p_nombre: quien });
    if (!email) { setBusy(false); return setErr("Usuario no encontrado."); }

    const { error } = await supabase.auth.signInWithPassword({ email, password: aPassword(codigo) });
    setBusy(false);
    if (error) { setCodigo(""); return setErr("Código incorrecto."); }
    guardar(K_USUARIO, quien);
    guardar(K_DESDE, String(Date.now()));
  }

  async function restablecer() {
    if (!quien) return setErr("Escoge tu nombre primero.");
    setBusy(true); setErr("");
    const { data: email } = await supabase.rpc("email_de", { p_nombre: quien });
    if (!email) { setBusy(false); return setErr("Usuario no encontrado."); }

    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin,
    });
    setBusy(false);
    if (error) return setErr("No se pudo enviar el correo.");
    const [u, dom] = email.split("@");
    setAviso(`Te mandamos un enlace a ${u.slice(0, 2)}***@${dom}. Ábrelo y pon tu código nuevo.`);
  }

  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-sm p-7">

        {/* PANTALLA 1: escoger el nombre */}
        {(!quien || cambiando) && (
          <>
            <h1 className="text-xl font-bold text-slate-900">Registro de visitas</h1>
            <p className="text-slate-500 mt-1 mb-5 text-sm">¿Quién eres?</p>

            {motivo && (
              <div className="bg-amber-50 border border-amber-300 rounded-lg px-3 py-2 text-sm text-amber-900 mb-4">
                {motivo}
              </div>
            )}

            <div className="space-y-2">
              {gente.map((g) => (
                <button key={g.nombre}
                  onClick={() => { setQuien(g.nombre); setCambiando(false); setCodigo(""); setErr(""); setAviso(""); }}
                  className="w-full text-left rounded-lg border border-slate-300 bg-white text-slate-800 px-4 py-3.5 font-semibold active:bg-slate-100">
                  {g.nombre}
                </button>
              ))}
              {gente.length === 0 && <p className="text-sm text-slate-400">Cargando usuarios...</p>}
            </div>
            <button type="button" onClick={actualizarApp}
              className="block mx-auto mt-5 text-[11px] text-slate-400 underline underline-offset-2 px-3 py-2">
              Actualizar app · {APP_VERSION}
            </button>
          </>
        )}

        {/* PANTALLA 2: poner el código */}
        {quien && !cambiando && (
          <>
            <button onClick={() => { setCambiando(true); setQuien(""); setCodigo(""); setErr(""); setAviso(""); }}
              className="text-sm text-slate-500 mb-5 flex items-center gap-1">
              <span className="text-lg leading-none">&#8249;</span> Volver
            </button>

            <h1 className="text-2xl font-bold text-slate-900">Hola, {quien}</h1>
            <p className="text-slate-500 mt-1 mb-6 text-sm">Pon tu código para entrar.</p>

            {motivo && (
              <div className="bg-amber-50 border border-amber-300 rounded-lg px-3 py-2 text-sm text-amber-900 mb-4">
                {motivo}
              </div>
            )}

            <input type="password" inputMode="numeric" autoComplete="current-password"
              autoFocus maxLength={LARGO_CODIGO} placeholder="Código"
              className="w-full border border-slate-300 rounded-lg px-4 py-4 text-2xl tracking-[0.5em] text-center mb-4"
              value={codigo}
              onChange={(e) => setCodigo(e.target.value.replace(/\D/g, ""))}
              onKeyDown={(e) => e.key === "Enter" && entrar()} />

            <button onClick={entrar} disabled={busy}
              className="w-full bg-slate-900 text-white rounded-lg py-3.5 font-semibold disabled:opacity-50">
              {busy ? "Entrando..." : "Entrar"}
            </button>

            <button onClick={restablecer} disabled={busy}
              className="w-full text-sm text-slate-500 underline mt-4">
              Olvidé mi código
            </button>
          </>
        )}

        {err && <p className="text-red-600 text-sm mt-3">{err}</p>}
        {aviso && <p className="text-emerald-700 text-sm mt-3">{aviso}</p>}
      </div>
    </div>
  );
}

/* ------------------------------------------------- CODIGO NUEVO */
// Se muestra cuando el usuario abre el enlace del correo de restablecer.
function CodigoNuevo({ onListo }) {
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function guardar() {
    if (a.length !== LARGO_CODIGO) return setErr(`El código debe tener ${LARGO_CODIGO} dígitos.`);
    if (a !== b) return setErr("Los dos códigos no son iguales.");
    setBusy(true); setErr("");
    const { error } = await supabase.auth.updateUser({ password: aPassword(a) });
    setBusy(false);
    if (error) return setErr("No se pudo guardar: " + error.message);
    onListo();
  }

  const campo = "w-full border border-slate-300 rounded-lg px-4 py-3 text-lg tracking-widest text-center mb-3";

  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-sm p-7">
        <h1 className="text-xl font-bold text-slate-900">Pon tu código nuevo</h1>
        <p className="text-slate-500 mt-1 mb-5 text-sm">Cuatro dígitos. Es el que vas a usar para entrar.</p>
        <input type="password" inputMode="numeric" maxLength={LARGO_CODIGO} placeholder="Código nuevo"
          className={campo} value={a} onChange={(e) => setA(e.target.value.replace(/\D/g, ""))} />
        <input type="password" inputMode="numeric" maxLength={LARGO_CODIGO} placeholder="Repítelo"
          className={campo} value={b} onChange={(e) => setB(e.target.value.replace(/\D/g, ""))}
          onKeyDown={(e) => e.key === "Enter" && guardar()} />
        {err && <p className="text-red-600 text-sm mb-3">{err}</p>}
        <button onClick={guardar} disabled={busy}
          className="w-full bg-slate-900 text-white rounded-lg py-3 font-semibold disabled:opacity-50">
          {busy ? "Guardando..." : "Guardar código"}
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------- NUEVA VISITA */
const VACIO = { canal: "telefono", pueblo_id: "", cliente_id: "", estado_cuenta_ok: false, creditos_ok: false,
  gondola_ok: false, hubo_orden: null, orden_entregado: "", orden_pedido: "", pedido_motivo: "",
  hubo_cobro: null, cobro_monto: "", notas: "" };

function Reloj({ desde }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, [desde]);
  const s = desde ? Math.floor((Date.now() - desde) / 1000) : 0;
  return <span className="tabular-nums">{String(Math.floor(s / 60)).padStart(2, "0")}:{String(s % 60).padStart(2, "0")}</span>;
}

// Check y SiNo viven FUERA de NuevaVisita a proposito: si se definen adentro,
// React los recrea con cada tecla y el input pierde el foco (el teclado del
// celular se cierra al escribir el monto).
function Check({ titulo, ok, onToggle }) {
  return (
    <button onClick={onToggle}
      className={`w-full flex items-center gap-3 rounded-xl border p-4 text-left transition-colors
        ${ok ? "border-emerald-400 bg-emerald-50" : "border-slate-200 bg-white"}`}>
      <span className={`w-8 h-8 shrink-0 rounded-lg grid place-items-center
        ${ok ? "bg-emerald-600 text-white" : "bg-slate-100 border border-slate-300"}`}>
        {ok && <IconCheck className="w-5 h-5" />}
      </span>
      <span className={`font-semibold text-lg ${ok ? "text-emerald-900" : "text-slate-700"}`}>{titulo}</span>
      <span className="ml-auto text-xs text-slate-400 font-medium">requerido</span>
    </button>
  );
}

// El monto vive en estado LOCAL del campo: teclear no repinta el formulario
// completo, asi el teclado del celular jamas pierde el foco. El valor sube
// al formulario en cada cambio, pero el input se controla a si mismo.
function CampoMonto({ inicial, onCambio, ph }) {
  const [v, setV] = useState(inicial ?? "");
  return (
    <input type="text" inputMode="decimal" autoComplete="off"
      className="w-full mt-3 border border-slate-300 rounded-lg px-3 py-3 text-lg bg-white"
      placeholder={ph} value={v}
      onChange={(e) => {
        const limpio = e.target.value.replace(/[^0-9.]/g, "");
        setV(limpio);
        onCambio(limpio);
      }} />
  );
}

function SiNo({ titulo, valor, montoValor, onSi, onNo, onMonto, on, btn, ph }) {
  const v = valor;
  return (
    <div className={`rounded-xl border p-4 ${v === true ? on : v === false ? "border-slate-300 bg-slate-50" : "border-slate-200 bg-white"}`}>
      <div className="flex items-center justify-between gap-3">
        <span className="font-semibold text-lg text-slate-800">{titulo}</span>
        <div className="flex gap-2 shrink-0">
          <button onClick={onSi}
            className={`px-5 py-2 rounded-lg font-bold ${v === true ? btn : "bg-slate-100 text-slate-500"}`}>Sí</button>
          <button onClick={onNo}
            className={`px-5 py-2 rounded-lg font-bold ${v === false ? "bg-slate-700 text-white" : "bg-slate-100 text-slate-500"}`}>No</button>
        </div>
      </div>
      {v === true && (
        <CampoMonto inicial={montoValor} onCambio={onMonto} ph={ph} />
      )}
    </div>
  );
}

/* ---------------------------------------------- RESUMEN DE HOY (Inicio) */
function HoyResumen({ user, tick }) {
  const [vs, setVs] = useState(null);
  const [acts, setActs] = useState([]);
  useEffect(() => {
    supabase.from("v_visitas")
      .select("id,cliente,pueblo,segundos,hubo_orden,orden_monto,hubo_cobro,cobro_monto,created_at,canal,orden_entregado,orden_pedido,pedido_motivo")
      .eq("fecha", hoy()).eq("vendedor_id", user.id)
      .order("created_at", { ascending: false })
      .then(({ data }) => setVs(data || []));
    supabase.from("v_actividades").select("id,tipo,notas,created_at")
      .eq("fecha", hoy()).eq("vendedor_id", user.id)
      .order("created_at", { ascending: false })
      .then(({ data }) => setActs(data || []));
  }, [user.id, tick]);

  if (vs === null) return <p className="text-sm text-slate-400 text-center">Cargando el día…</p>;
  const t = sumar(vs);
  const vis = vs.filter(esVisita);
  const nOrden = vis.filter((v) => v.hubo_orden).length;
  const nCobro = vis.filter((v) => !v.hubo_orden && v.hubo_cobro).length;
  const nSolo = vis.length - nOrden - nCobro;
  const hora = (iso) => new Date(iso).toLocaleTimeString("es-PR",
    { hour: "numeric", minute: "2-digit", timeZone: "America/Puerto_Rico" });
  const lbl = "text-xs font-semibold text-slate-600 uppercase tracking-wider";

  return (
    <>
      <div className={lbl}>Hoy</div>
      <div className="grid grid-cols-3 gap-2">
        {[[vis.length, "Visitas"], [money(t.ordenado), "Ordenado"], [money(t.cobrado), "Cobrado"]].map(([v, l]) => (
          <div key={l} className="bg-white rounded-xl border border-slate-200 p-3 min-w-0">
            <div className="text-lg font-bold text-slate-900 truncate" style={{ fontFamily: "var(--font-display)" }}>{v}</div>
            <div className="text-xs text-slate-500">{l}</div>
          </div>
        ))}
      </div>

      {vis.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 p-4">
          <div className="font-bold text-slate-900">
            {vis.length} {vis.length === 1 ? "visita" : "visitas"}: {nOrden + nCobro} con resultado, {nSolo} solo visita
          </div>
          <Barra partes={[[nOrden, "#7c3aed"], [nCobro, "#2563eb"], [nSolo, "#cbd5e1"]]} />
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-600">
            <span>{nOrden} con orden</span><span>{nCobro} solo cobro</span><span>{nSolo} solo visita</span>
          </div>
        </div>
      )}

      <div className={lbl}>Registrado hoy</div>
      {vs.length === 0 && acts.length === 0 ? (
        <p className="text-sm text-slate-500 bg-white rounded-xl border border-slate-200 p-4 text-center">
          Todavía no hay nada registrado hoy.
        </p>
      ) : (
        <div className="bg-white rounded-xl border border-slate-200 divide-y divide-slate-100">
          {vs.map((v) => (
            <div key={v.id} className="px-4 py-3 flex justify-between items-center gap-3">
              <div className="min-w-0">
                <div className="font-semibold text-slate-900 truncate">{v.cliente}</div>
                <div className="text-sm text-slate-500">
                  {v.pueblo} · {hora(v.created_at)}
                  {esVisita(v)
                    ? (v.segundos != null && ` · ${Math.max(1, Math.round(v.segundos / 60))} min`)
                    : ` · venta por ${(CANALES[v.canal] || v.canal).toLowerCase()}`}
                </div>
                {conDesglose(v) && (
                  <div className="text-xs text-slate-500 mt-0.5">
                    {entregado(v) > 0 && `${money(entregado(v))} entregado`}
                    {entregado(v) > 0 && pedido(v) > 0 && " · "}
                    {pedido(v) > 0 && `${money(pedido(v))} pedido a Marey`}
                  </div>
                )}
              </div>
              <div className="shrink-0 flex flex-col items-end gap-1">
                {v.hubo_orden && <span className="bg-violet-100 text-violet-800 text-xs font-bold px-2 py-0.5 rounded-full">Orden</span>}
                {v.hubo_cobro && <span className="bg-blue-100 text-blue-800 text-xs font-bold px-2 py-0.5 rounded-full">Cobro</span>}
                {!v.hubo_orden && !v.hubo_cobro && <span className="bg-slate-100 text-slate-600 text-xs font-bold px-2 py-0.5 rounded-full">Solo visita</span>}
              </div>
            </div>
          ))}
          {acts.map((a) => (
            <div key={a.id} className="px-4 py-3 flex justify-between items-center gap-3">
              <div className="min-w-0">
                <div className="font-semibold text-slate-900 truncate">{TIPOS_ACT[a.tipo] || a.tipo}</div>
                <div className="text-sm text-slate-500 truncate">{hora(a.created_at)}{a.notas ? ` · ${a.notas}` : ""}</div>
              </div>
              <span className="shrink-0 bg-slate-100 text-slate-600 text-xs font-bold px-2 py-0.5 rounded-full">Actividad</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/* ---------------------------------------------- ICONOS DE LAS TABS */
function IconTab({ k }) {
  const p = { width: 22, height: 22, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" };
  if (k === "nueva") return <svg {...p}><path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" /></svg>;
  if (k === "visitas") return <svg {...p}><path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z" /><circle cx="12" cy="10" r="2.5" /></svg>;
  if (k === "stats") return <svg {...p}><path d="M4 20V10" /><path d="M10 20V4" /><path d="M16 20v-7" /><path d="M22 20H2" /></svg>;
  if (k === "gastos") return <svg {...p}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M3 10h18" /></svg>;
  return <svg {...p}><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg>;
}

// La orden partida en dos: lo que el vendedor entrego de su camioneta (factura)
// y el pedido que tiene que salir de Marey. Vive FUERA del formulario por la
// misma razon que Check y SiNo: para que el teclado no pierda el foco.
function OrdenBloque({ f, setF, simple }) {
  const v = f.hubo_orden;
  const total = (Number(f.orden_entregado) || 0) + (Number(f.orden_pedido) || 0);
  const set = (k, val) => setF((p) => ({ ...p, [k]: val }));
  return (
    <div className={`rounded-xl border p-4 ${v === true ? "border-violet-300 bg-violet-50" : v === false ? "border-slate-300 bg-slate-50" : "border-slate-200 bg-white"}`}>
      <div className="flex items-center justify-between gap-3">
        <span className="font-semibold text-lg text-slate-800">Generó orden</span>
        <div className="flex gap-2 shrink-0">
          <button onClick={() => set("hubo_orden", true)}
            className={`px-5 py-2 rounded-lg font-bold ${v === true ? "bg-violet-600 text-white" : "bg-slate-100 text-slate-500"}`}>Sí</button>
          <button onClick={() => setF((p) => ({ ...p, hubo_orden: false, orden_entregado: "", orden_pedido: "", pedido_motivo: "" }))}
            className={`px-5 py-2 rounded-lg font-bold ${v === false ? "bg-slate-700 text-white" : "bg-slate-100 text-slate-500"}`}>No</button>
        </div>
      </div>
      {v === true && simple && (
        <div className="mt-4">
          <div className="font-semibold text-slate-800">Monto de la orden</div>
          <p className="text-sm text-slate-500">Lo que ordenó el cliente.</p>
          <CampoMonto inicial={f.orden_entregado} onCambio={(x) => set("orden_entregado", x)} ph="Monto de la orden" />
        </div>
      )}
      {v === true && !simple && (
        <div className="mt-4 space-y-4">
          <div>
            <div className="font-semibold text-slate-800">Entregué de mi camioneta</div>
            <p className="text-sm text-slate-500">Lo que facturaste y dejaste hoy. Déjalo vacío si no entregaste nada.</p>
            <CampoMonto inicial={f.orden_entregado} onCambio={(x) => set("orden_entregado", x)} ph="Monto entregado" />
          </div>
          <div>
            <div className="font-semibold text-slate-800">Pedido para que salga de Marey</div>
            <p className="text-sm text-slate-500">Lo que no tenías. Marey decide cómo lo envía. Déjalo vacío si no hubo.</p>
            <CampoMonto inicial={f.orden_pedido} onCambio={(x) => setF((p) => ({ ...p, orden_pedido: x, pedido_motivo: Number(x) ? p.pedido_motivo : "" }))} ph="Monto del pedido" />
          </div>
          {Number(f.orden_pedido) > 0 && (
            <div>
              <div className="font-semibold text-slate-800 mb-2">¿Por qué va por Marey?</div>
              <div className="space-y-2">
                {Object.entries(MOTIVOS).map(([k, l]) => (
                  <button key={k} onClick={() => set("pedido_motivo", k)}
                    className={`w-full rounded-lg py-3 px-3 font-semibold border ${f.pedido_motivo === k ? "bg-violet-600 border-violet-600 text-white" : "bg-white border-slate-300 text-slate-700"}`}>
                    {l}
                  </button>
                ))}
              </div>
            </div>
          )}
          {total > 0 && <div className="font-semibold text-slate-900">Total de la orden: {money(total)}</div>}
        </div>
      )}
    </div>
  );
}

// Las mismas reglas de orden y cobro para la visita y para la venta sin visita
function faltaOrdenCobro(f, simple) {
  if (f.hubo_orden === null) return "Contesta si generó orden.";
  if (simple) {
    if (f.hubo_orden && !Number(f.orden_entregado)) return "Pon el monto de la orden.";
  } else {
    if (f.hubo_orden && !Number(f.orden_entregado) && !Number(f.orden_pedido)) return "Pon el monto de la orden.";
    if (f.hubo_orden && Number(f.orden_pedido) > 0 && !f.pedido_motivo) return "Di por qué va por Marey.";
  }
  if (f.hubo_cobro === null) return "Contesta si hizo cobro.";
  if (f.hubo_cobro && !Number(f.cobro_monto)) return "Pon el monto cobrado.";
  return null;
}

function NuevaVisita({ user, clientes, pueblos, onGuardado, onActiva, tick }) {
  const kBorrador = `${K_BORRADOR}.${user.id}`;
  const [f, setF] = useState(VACIO);
  // modo: null (inicio) | "visita" | "venta" (sin visita) | "actividad"
  const [modo, setModo] = useState(null);
  const activa = modo !== null;
  // Avisa al App si hay algo en curso para esconder las tabs de abajo
  useEffect(() => { onActiva?.(activa); }, [activa]);
  const [inicio, setInicio] = useState(null);
  const [fotos, setFotosRaw] = useState([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [act, setAct] = useState({ tipo: "", notas: "" });
  // Borrador: lo que el vendedor llevaba si cerro la app a mitad
  const [borrador, setBorrador] = useState(() => {
    try { const b = JSON.parse(leer(kBorrador) || "null"); return b && b.modo && b.f ? b : null; } catch { return null; }
  });
  const set = (k, v) => setF((p) => ({ ...p, [k]: v }));
  const setFotos = (lista) => { setFotosRaw(lista); guardarFotosBorrador(user.id, lista); };

  // Cada cambio del formulario se guarda en el telefono
  useEffect(() => {
    if (modo === "visita" || modo === "venta") guardar(kBorrador, JSON.stringify({ modo, f, inicio }));
  }, [modo, f, inicio]);

  const limpiarBorrador = () => { borrar(kBorrador); borrarFotosBorrador(user.id); setBorrador(null); };
  const comenzar = (m) => {
    limpiarBorrador();
    setF(VACIO); setFotosRaw([]); setAct({ tipo: "", notas: "" });
    setInicio(m === "visita" ? Date.now() : null); setModo(m); setMsg("");
  };
  const continuar = async () => {
    const b = borrador;
    const fs = b.modo === "visita" ? await leerFotosBorrador(user.id) : [];
    setF({ ...VACIO, ...b.f }); setInicio(b.inicio || Date.now()); setFotosRaw(fs);
    setBorrador(null); setModo(b.modo); setMsg("");
  };
  const cancelar = () => { limpiarBorrador(); setModo(null); setInicio(null); setF(VACIO); setFotosRaw([]); };

  const cliSel = clientes.find((c) => c.id === f.cliente_id);

  const negocios = useMemo(
    () => clientes.map((c) => ({ id: c.id, nombre: c.nombre, sub: c.pueblos?.nombre })),
    [clientes]);

  const falta = modo === "venta"
    ? (!f.cliente_id ? "Escoge el negocio."
      : faltaOrdenCobro(f, true) || (!f.hubo_orden && !f.hubo_cobro ? "Tiene que haber orden o cobro." : null))
    : (!f.cliente_id ? "Escoge el negocio."
      : !f.pueblo_id ? "Escoge el pueblo."
      : !f.estado_cuenta_ok ? "Marca que verificaste el estado de cuenta."
      : !f.creditos_ok ? "Marca que verificaste los créditos."
      : !f.gondola_ok ? "Marca que verificaste la góndola."
      : faltaOrdenCobro(f) || (fotos.length === 0 ? "Toma al menos una foto de la tienda." : null));

  async function guardarRegistro() {
    if (busy) return; // guarda extra: ignora un segundo click mientras ya esta guardando
    if (falta) return setMsg(falta);
    setBusy(true); setMsg("");
    const esVenta = modo === "venta";
    const segs = esVenta ? null : Math.round((Date.now() - inicio) / 1000);
    // En una venta remota (teléfono/WhatsApp/email) no hay despacho de camioneta:
    // solo se guarda el monto de la orden, sin entregado/pedido/motivo.
    const ent = f.hubo_orden && !esVenta ? Number(f.orden_entregado) || 0 : null;
    const ped = f.hubo_orden && !esVenta ? Number(f.orden_pedido) || 0 : null;
    const montoOrden = f.hubo_orden
      ? (esVenta ? Number(f.orden_entregado) || 0 : ent + ped)
      : null;
    // La politica de seguridad del storage exige que la foto se suba a la
    // carpeta de una visita que YA existe y es del vendedor. Por eso creamos
    // la visita PRIMERO y luego subimos la foto a su carpeta, con reintentos
    // por si la senal falla. La foto ya es obligatoria desde el formulario.
    const fotosLocal = fotos;

    const { data, error } = await supabase.from("visitas").insert({
      vendedor_id: user.id,
      cliente_id: f.cliente_id,
      pueblo_id: Number(esVenta ? cliSel.pueblo_id : f.pueblo_id),
      canal: esVenta ? f.canal : "visita",
      estado_cuenta_ok: !esVenta, creditos_ok: !esVenta, gondola_ok: !esVenta,
      hubo_orden: f.hubo_orden,
      orden_monto: montoOrden,
      orden_entregado: ent,
      orden_pedido: ped,
      pedido_motivo: !esVenta && f.hubo_orden && ped > 0 ? f.pedido_motivo : null,
      hubo_cobro: f.hubo_cobro,
      cobro_monto: f.hubo_cobro ? Number(f.cobro_monto) : null,
      segundos: segs,
      notas: f.notas || null,
    }).select("id").single();

    if (error) {
      setBusy(false);
      // El candado de la base de datos bloquea visitas repetidas (mismo
      // cliente, mismos datos, menos de 5 min) - le mostramos al vendedor
      // un mensaje corto y claro en vez del texto tecnico de Postgres.
      if (error.message?.includes("parece igual a una que ya registraste")) {
        return setMsg("Ya registraste esto hace un momento. No se guardó de nuevo.");
      }
      return setMsg("No se guardó: " + error.message);
    }

    const idVisita = data.id;

    // Subir cada foto a la carpeta de la visita, con 3 reintentos por senal.
    let subidas = 0;
    if (fotosLocal.length) setMsg("Subiendo foto...");
    for (let i = 0; i < fotosLocal.length; i++) {
      const path = `${idVisita}/${Date.now()}-${i}.jpg`;
      let ok = false;
      for (let intento = 0; intento < 3 && !ok; intento++) {
        const { error: eUp } = await supabase.storage
          .from("visitas").upload(path, fotosLocal[i].blob, { contentType: "image/jpeg" });
        if (!eUp) ok = true;
        else { console.warn("foto reintento", intento, eUp.message); await new Promise((r) => setTimeout(r, 1200)); }
      }
      if (ok) {
        await supabase.from("visita_fotos").insert({ visita_id: idVisita, path, tomada_at: fotosLocal[i].tomada_at });
        subidas++;
      }
    }

    const hecho = esVenta ? "Venta guardada." : `Visita guardada en ${Math.floor(segs / 60)}m ${segs % 60}s.`;
    limpiarBorrador();
    setF(VACIO); setFotosRaw([]); setModo(null); setInicio(null); setBusy(false);
    onGuardado();

    supabase.functions.invoke("visita-email", { body: { visita_id: idVisita } })
      .catch((e) => console.warn("email no salió", e));

    setMsg(fotosLocal.length && subidas < fotosLocal.length
      ? `${hecho} Ojo: una foto no subió por señal, revísalo.`
      : `${hecho} Te llegó la confirmación por email.`);
    setTimeout(() => setMsg(""), 4500);
  }

  async function guardarActividad() {
    if (busy || !act.tipo) return;
    setBusy(true); setMsg("");
    const { error } = await supabase.from("actividades").insert({
      vendedor_id: user.id, tipo: act.tipo, notas: act.notas || null,
    });
    setBusy(false);
    if (error) return setMsg("No se guardó: " + error.message);
    setModo(null); setAct({ tipo: "", notas: "" });
    setMsg("Actividad guardada.");
    onGuardado();
    setTimeout(() => setMsg(""), 4000);
  }

  const botonGrande = "w-full text-left rounded-2xl border-2 border-accent px-5 py-4";

  if (!activa)
    return (
      <div className="space-y-4">
        {borrador && (
          <div className="bg-amber-50 border border-amber-300 rounded-2xl p-4">
            <div className="font-bold text-slate-900">
              {borrador.modo === "venta" ? "Tenías una venta sin terminar" : "Tenías una visita sin terminar"}
            </div>
            <p className="text-sm text-slate-700">
              {clientes.find((c) => c.id === borrador.f.cliente_id)?.nombre || "Sin negocio escogido"}. Se guardó lo que llevabas.
            </p>
            <div className="grid grid-cols-2 gap-2 mt-3">
              <button onClick={continuar} className="bg-accent text-white rounded-xl py-3 font-bold">Continuar</button>
              <button onClick={limpiarBorrador} className="bg-white border border-slate-300 text-slate-700 rounded-xl py-3 font-semibold">Descartar</button>
            </div>
          </div>
        )}

        <div className="text-xs font-semibold text-slate-600 uppercase tracking-wider">¿Qué vas a registrar?</div>
        <div className="space-y-3">
          <button onClick={() => comenzar("visita")} className={`${botonGrande} bg-accent text-white`}>
            <span className="block text-xl font-bold leading-tight">Comenzar visita</span>
            <span className="block text-sm opacity-90">Estoy en el negocio. Empieza a contar el tiempo.</span>
          </button>
          <button onClick={() => comenzar("venta")} className={`${botonGrande} bg-white text-accent`}>
            <span className="block text-xl font-bold leading-tight">Venta por teléfono o WhatsApp</span>
            <span className="block text-sm text-slate-500">El cliente ordenó o pagó sin que lo visitara.</span>
          </button>
          <button onClick={() => comenzar("actividad")} className={`${botonGrande} bg-white text-accent`}>
            <span className="block text-xl font-bold leading-tight">Otra actividad</span>
            <span className="block text-sm text-slate-500">Oficina, restock de camioneta, entrega.</span>
          </button>
        </div>
        {msg && <p className={`text-sm font-medium text-center ${msg.includes("guardada") ? "text-emerald-700" : "text-red-600"}`}>{msg}</p>}
        <HoyResumen user={user} tick={tick} />
      </div>
    );

  const barraGuardar = (texto, onClick, apagado) => (
    <div className="fixed bottom-0 left-0 right-0 p-4 bg-white border-t border-slate-200">
      <div className="max-w-2xl mx-auto">
        <button onClick={onClick} disabled={busy || apagado}
          className="w-full rounded-xl py-4 font-bold text-lg bg-accent text-white disabled:bg-slate-300 disabled:text-slate-500">
          {busy ? "Guardando…" : texto}
        </button>
      </div>
    </div>
  );
  const opcion = (activo) => `rounded-lg py-3 px-2 font-semibold border ${activo ? "bg-accent border-accent text-white" : "bg-white border-slate-300 text-slate-700"}`;
  const error = msg && <p className="text-sm font-medium text-red-600">{msg}</p>;

  if (modo === "actividad")
    return (
      <div className="space-y-3 pb-28">
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-bold text-slate-900">Otra actividad</h2>
          <button onClick={() => { setModo(null); setMsg(""); }} className="text-xs text-slate-400 underline">cancelar</button>
        </div>
        <p className="text-sm text-slate-500">Para lo que no es una visita ni una venta.</p>
        <Paso n={1} titulo="Qué fue" />
        <div className="grid grid-cols-2 gap-2">
          {Object.entries(TIPOS_ACT).map(([k, l]) => (
            <button key={k} onClick={() => setAct((p) => ({ ...p, tipo: k }))} className={opcion(act.tipo === k)}>{l}</button>
          ))}
        </div>
        <textarea rows={3} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"
          placeholder="Qué se hizo (opcional)" value={act.notas} onChange={(e) => setAct((p) => ({ ...p, notas: e.target.value }))} />
        {error}
        {barraGuardar(act.tipo ? "Guardar actividad" : "Escoge qué fue", guardarActividad, !act.tipo)}
      </div>
    );

  if (modo === "venta")
    return (
      <div className="space-y-3 pb-28">
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-bold text-slate-900">Venta sin visita</h2>
          <button onClick={cancelar} className="text-xs text-slate-400 underline">cancelar</button>
        </div>

        <Paso n={1} titulo="Cómo fue" />
        <div className="grid grid-cols-3 gap-2">
          {Object.entries(CANALES).map(([k, l]) => (
            <button key={k} onClick={() => set("canal", k)} className={opcion(f.canal === k)}>{l}</button>
          ))}
        </div>

        <Paso n={2} titulo="Negocio" />
        <Combo label="Negocio" valor={f.cliente_id}
          placeholder={`Escribe el nombre — ${negocios.length} negocios`}
          opciones={negocios}
          onChange={(v) => set("cliente_id", v)} />

        <Paso n={3} titulo="Orden" />
        <OrdenBloque f={f} setF={setF} simple />

        <Paso n={4} titulo="Cobro" />
        <SiNo titulo="Hizo cobro" valor={f.hubo_cobro} montoValor={f.cobro_monto}
          onSi={() => set("hubo_cobro", true)} onNo={() => set("hubo_cobro", false)}
          onMonto={(v) => set("cobro_monto", v)} ph="Monto cobrado"
          on="border-blue-300 bg-blue-50" btn="bg-blue-600 text-white" />

        <textarea rows={2} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"
          placeholder="Notas (opcional)" value={f.notas} onChange={(e) => set("notas", e.target.value)} />

        {error}
        {barraGuardar(falta || "Guardar venta", guardarRegistro, !!falta)}
      </div>
    );

  return (
    <div className="space-y-3 pb-28">
      <div className="flex items-center justify-between bg-white rounded-xl border border-slate-200 px-4 py-2.5">
        <span className="text-sm text-slate-500">Tiempo en esta visita</span>
        <div className="flex items-center gap-3">
          <span className="text-lg font-bold text-slate-900"><Reloj desde={inicio} /></span>
          <button onClick={cancelar} className="text-xs text-slate-400 underline">cancelar</button>
        </div>
      </div>

      <Paso n={1} titulo="Negocio" />
      <Combo label="Negocio" valor={f.cliente_id}
        placeholder={`Escribe el nombre — ${negocios.length} negocios`}
        opciones={negocios}
        onChange={(v) => {
          const c = clientes.find((x) => x.id === v);
          setF((p) => ({ ...p, cliente_id: v, pueblo_id: c ? String(c.pueblo_id) : p.pueblo_id }));
        }} />

      <Paso n={2} titulo="Pueblo de la visita" />
      <Combo label="Pueblo de la visita" valor={f.pueblo_id}
        placeholder="Escribe o escoge el pueblo"
        opciones={pueblos}
        onChange={(v) => set("pueblo_id", v)} />

      {cliSel && f.pueblo_id && String(f.pueblo_id) !== String(cliSel.pueblo_id) && (
        <div className="bg-amber-50 border border-amber-300 rounded-lg px-4 py-3 text-sm text-amber-900">
          En el sistema {cliSel.nombre} está en <b>{cliSel.pueblos?.nombre}</b>. Se va a guardar
          como <b>{pueblos.find((p) => String(p.id) === String(f.pueblo_id))?.nombre}</b> y
          se le avisa a Alejandro para corregirlo.
        </div>
      )}

      <Paso n={3} titulo="Verificaciones" />
      <Check titulo="Se Verifico Estado De Cuenta" ok={f.estado_cuenta_ok} onToggle={() => set("estado_cuenta_ok", !f.estado_cuenta_ok)} />
      <Check titulo="Se Verifico Creditos" ok={f.creditos_ok} onToggle={() => set("creditos_ok", !f.creditos_ok)} />
      <Check titulo="Se Verifico Gondola" ok={f.gondola_ok} onToggle={() => set("gondola_ok", !f.gondola_ok)} />

      <Paso n={4} titulo="Orden" />
      <OrdenBloque f={f} setF={setF} />

      <Paso n={5} titulo="Cobro" />
      <SiNo titulo="Hizo cobro" valor={f.hubo_cobro} montoValor={f.cobro_monto}
        onSi={() => set("hubo_cobro", true)} onNo={() => set("hubo_cobro", false)}
        onMonto={(v) => set("cobro_monto", v)} ph="Monto cobrado"
        on="border-blue-300 bg-blue-50" btn="bg-blue-600 text-white" />

      <Paso n={6} titulo="Fotos" />
      <Fotos fotos={fotos} setFotos={setFotos} />

      <textarea rows={2} className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
        placeholder="Notas (opcional)" value={f.notas} onChange={(e) => set("notas", e.target.value)} />

      {error}
      {barraGuardar(falta || "Guardar visita", guardarRegistro, !!falta)}
    </div>
  );
}

/* --------------------------------------------------- FILTROS */
function Filtros({ preset, setPreset, desde, hasta, setDesde, setHasta, oscuro }) {
  function aplicar(p) {
    setPreset(p);
    if (p !== "custom") { const [d, h] = rango(p); setDesde(d); setHasta(h); }
  }
  // Control segmentado. En el header va "oscuro" (sobre azul marino);
  // en cualquier otro sitio, claro.
  return (
    <div className={oscuro ? "" : "mb-4"}>
      <div className={`rounded-xl p-[3px] flex ${oscuro ? "bg-white/10" : "bg-white border border-slate-200"}`}>
        {[["hoy", "Hoy"], ["semana", "Semana"], ["mes", "Mes"], ["custom", "Rango"]].map(([k, l]) => (
          <button key={k} onClick={() => aplicar(k)}
            className={`flex-1 py-2 rounded-lg text-[13px] font-semibold transition-colors duration-150 press ${
              preset === k
                ? (oscuro ? "bg-white text-slate-900" : "bg-slate-900 text-white")
                : (oscuro ? "text-slate-400" : "text-slate-600")}`}>
            {l}
          </button>
        ))}
      </div>
      {preset === "custom" && (
        <div className="flex gap-2 mt-3 anim-in">
          <input type="date" value={desde} onChange={(e) => setDesde(e.target.value)}
            className={`flex-1 rounded-lg px-3 py-2 text-sm ${oscuro ? "bg-white/10 text-white border border-white/10" : "border border-slate-300 bg-white"}`} />
          <input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)}
            className={`flex-1 rounded-lg px-3 py-2 text-sm ${oscuro ? "bg-white/10 text-white border border-white/10" : "border border-slate-300 bg-white"}`} />
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------- ESTADÍSTICAS */
function Barra({ partes }) {
  const vivas = partes.filter(([n]) => n > 0);
  if (!vivas.length) return null;
  return (
    <div className="flex h-2.5 rounded-md overflow-hidden gap-0.5 my-3 bg-slate-100">
      {vivas.map(([n, color], i) => <span key={i} style={{ flex: n, background: color }} />)}
    </div>
  );
}

// Tarjeta de una seccion del resumen: titulo + una oracion que explica que es
function Seccion({ titulo, explica, resumen, abre, children }) {
  const [on, setOn] = useState(!!abre);
  return (
    <div className="bg-white rounded-2xl px-4 py-3.5">
      <button onClick={() => setOn((o) => !o)} className="w-full text-left flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[14px] font-bold text-slate-900 leading-tight">{titulo}</h3>
          <p className="text-xs text-slate-400 mt-0.5 leading-snug">{on ? explica : (resumen || explica)}</p>
        </div>
        <span className="text-slate-300 text-[11px] mt-1 shrink-0">{on ? "\u25B4" : "\u25BE"}</span>
      </button>
      {on && <div className="anim-in">{children}</div>}
    </div>
  );
}

// Fila que se abre y ensena los negocios que hay detras del numero
function FilaStat({ color, titulo, sub, num, numSub, lista, monto, abierta, onToggle }) {
  return (
    <div className="border-t border-slate-100 first:border-0">
      <button onClick={onToggle} className="w-full flex items-center gap-3 py-2.5 text-left text-sm">
        {color && <span className="w-2 h-2 rounded-full shrink-0" style={{ background: color }} />}
        <span className="flex-1 min-w-0">
          <span className="block font-medium text-slate-900">{titulo}</span>
          {sub && <span className="block text-xs text-slate-500">{sub}</span>}
        </span>
        <span className="text-right shrink-0">
          <span className="block font-bold text-slate-900 tabular-nums">{num}</span>
          {numSub && <span className="block text-xs text-slate-500">{numSub}</span>}
        </span>
        <IconChevron className={`w-3 h-3 shrink-0 text-slate-400 transition-transform ${abierta ? "rotate-90" : ""}`} />
      </button>
      {abierta && (
        <div className="bg-slate-50 rounded-lg px-3 mb-2">
          {lista.length === 0
            ? <p className="py-2 text-xs text-slate-500">No hay ninguna en este período.</p>
            : lista.slice(0, 30).map((v) => (
              <div key={v.id} className="py-2 border-t border-slate-200 first:border-0 flex justify-between gap-3 text-sm">
                <div className="min-w-0">
                  <div className="font-medium text-slate-900 truncate">{v.cliente}</div>
                  <div className="text-xs text-slate-500">
                    {v.pueblo} · {v.vendedor} · {v.fecha}
                    {v.pedido_motivo ? ` · ${(MOTIVOS[v.pedido_motivo] || "").toLowerCase()}` : ""}
                    {!esVisita(v) ? ` · ${CANALES[v.canal] || v.canal}` : ""}
                  </div>
                </div>
                <div className="shrink-0 font-semibold text-slate-900 tabular-nums">{monto(v)}</div>
              </div>
            ))}
          {lista.length > 30 && <p className="py-2 text-xs text-slate-500 border-t border-slate-200">y {lista.length - 30} más. Están todas en la pestaña de visitas.</p>}
        </div>
      )}
    </div>
  );
}

const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0) + "%";
const dolares = (n) => "$" + Math.round(Number(n || 0)).toLocaleString("en-US");

function Stats({ visitas, desde, hasta, vendedorId, verVendedores, onVendedor }) {
  const [prev, setPrev] = useState(null);
  const [acts, setActs] = useState([]);
  const [ab, setAb] = useState({});
  const [abierto, setAbierto] = useState(null);
  const tog = (k) => setAb((p) => ({ ...p, [k]: !p[k] }));

  // Periodo anterior del mismo largo (para comparar) y otras actividades del periodo
  useEffect(() => {
    let vivo = true;
    const iso = (d) => d.toLocaleDateString("en-CA");
    const d0 = new Date(desde + "T12:00:00"), d1 = new Date(hasta + "T12:00:00");
    const dias = Math.round((d1 - d0) / 86400000) + 1;
    const pFin = new Date(d0); pFin.setDate(d0.getDate() - 1);
    const pIni = new Date(pFin); pIni.setDate(pFin.getDate() - dias + 1);
    let q = supabase.from("v_visitas").select("cliente_id,canal,orden_monto,cobro_monto")
      .gte("fecha", iso(pIni)).lte("fecha", iso(pFin));
    if (vendedorId) q = q.eq("vendedor_id", vendedorId);
    q.then(({ data }) => {
      if (!vivo) return;
      const r = data || [], vis = r.filter(esVisita);
      setPrev({
        visitas: vis.length, clientes: new Set(vis.map((v) => v.cliente_id)).size,
        ordenado: r.reduce((a, v) => a + Number(v.orden_monto || 0), 0),
        cobrado: r.reduce((a, v) => a + Number(v.cobro_monto || 0), 0),
      });
    });
    let qa = supabase.from("v_actividades").select("id,tipo,vendedor_id").gte("fecha", desde).lte("fecha", hasta);
    if (vendedorId) qa = qa.eq("vendedor_id", vendedorId);
    qa.then(({ data }) => { if (vivo) setActs(data || []); });
    return () => { vivo = false; };
  }, [desde, hasta, vendedorId]);

  const s = useMemo(() => {
    const vis = visitas.filter(esVisita), ven = visitas.filter((v) => !esVisita(v));
    const conOrden = vis.filter((v) => v.hubo_orden);
    const soloCobro = vis.filter((v) => !v.hubo_orden && v.hubo_cobro);
    const soloVisita = vis.filter((v) => !v.hubo_orden && !v.hubo_cobro);
    const ordDes = conOrden.filter(conDesglose);
    const completas = ordDes.filter((v) => pedido(v) === 0);
    const parcial = ordDes.filter((v) => pedido(v) > 0 && entregado(v) > 0);
    const nada = ordDes.filter((v) => pedido(v) > 0 && entregado(v) === 0);
    const noComp = [...parcial, ...nada];
    const suma = (l, f) => l.reduce((a, v) => a + f(v), 0);
    const conTiempo = vis.filter((v) => v.segundos != null);
    return {
      vis, ven, conOrden, soloCobro, soloVisita, ordDes, completas, parcial, nada, noComp, suma,
      sinDato: conOrden.length - ordDes.length,
      sinMerc: noComp.filter((v) => v.pedido_motivo === "sin_mercancia"),
      grande: noComp.filter((v) => v.pedido_motivo === "orden_grande"),
      clientes: new Set(vis.map((v) => v.cliente_id)).size,
      pueblos: new Set(vis.map((v) => v.pueblo)).size,
      ordenado: suma(visitas, (v) => Number(v.orden_monto || 0)),
      cobrado: suma(visitas, (v) => Number(v.cobro_monto || 0)),
      completas3: vis.filter((v) => v.estado_cuenta_ok && v.creditos_ok && v.gondola_ok).length,
      revisadas: visitas.filter((v) => v.revisada).length,
      tiempo: Math.round(suma(conTiempo, (v) => v.segundos) / (conTiempo.length || 1)),
    };
  }, [visitas]);

  const porVendedor = useMemo(() => {
    const m = {};
    visitas.forEach((v) => { (m[v.vendedor_id] = m[v.vendedor_id] || { id: v.vendedor_id, nombre: v.vendedor, lista: [] }).lista.push(v); });
    return Object.values(m).sort((a, b) => (a.nombre || "").localeCompare(b.nombre || "")).map((x) => {
      const vis = x.lista.filter(esVisita), ord = vis.filter(conDesglose);
      return {
        ...x, visitas: vis.length,
        conResultado: vis.filter((v) => v.hubo_orden || v.hubo_cobro).length,
        ordenado: x.lista.reduce((a, v) => a + Number(v.orden_monto || 0), 0),
        cobrado: x.lista.reduce((a, v) => a + Number(v.cobro_monto || 0), 0),
        ordenes: ord.length, noComp: ord.filter((v) => pedido(v) > 0).length,
        ventas: x.lista.length - vis.length,
      };
    });
  }, [visitas]);

  const porDia = useMemo(() => {
    const m = {};
    // Incluye TODO: visitas y ventas sin visita (telefono/WhatsApp/email),
    // para que los pedidos y ventas remotas tambien salgan en el resumen.
    visitas.forEach((v) => {
      const k = v.dow;
      m[k] = m[k] || { visitas: 0, ventas: 0, pueblos: new Set(), ordenado: 0, cobrado: 0, items: [] };
      if (esVisita(v)) m[k].visitas++; else m[k].ventas++;
      if (v.pueblo) m[k].pueblos.add(v.pueblo);
      m[k].ordenado += Number(v.orden_monto || 0);
      m[k].cobrado += Number(v.cobro_monto || 0);
      m[k].items.push(v);
    });
    // agrupar cada día por fecha real (útil cuando el rango es mes o más)
    Object.values(m).forEach((x) => {
      const f = {};
      x.items.forEach((v) => { (f[v.fecha] = f[v.fecha] || []).push(v); });
      x.fechas = Object.entries(f).sort((a, b) => b[0].localeCompare(a[0]));
    });
    return Object.entries(m).sort((a, b) => a[0] - b[0]);
  }, [visitas]);

  const nVis = s.vis.length, nOrd = s.ordDes.length, nNo = s.noComp.length;
  const vacio = (t) => <p className="text-sm text-slate-500 mt-3">{t}</p>;

  return (
    <div className="space-y-3">
      {/* Una cifra grande; lo demas, debajo */}
      <div className="px-1 pt-2 pb-1 anim-in">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Visitas en el período</div>
        <div className="text-[40px] font-extrabold tracking-tight leading-none mt-1 tabular-nums text-slate-900">{nVis}</div>
        <div className="text-[13px] text-slate-500 mt-2 leading-snug">
          {prev && <><b className={nVis >= prev.visitas ? "text-emerald-700" : "text-amber-700"}>{nVis >= prev.visitas ? "+" : ""}{nVis - prev.visitas}</b> vs el período anterior · </>}
          <b className="text-slate-900">{dolares(s.ordenado)}</b> en {s.conOrden.length + s.ven.filter((v) => v.hubo_orden).length} órdenes
          {s.cobrado > 0 && <> · <b className="text-slate-900">{dolares(s.cobrado)}</b> cobrado</>}
        </div>
        <div className="text-xs text-slate-400 mt-1.5">
          {s.clientes} clientes · {s.pueblos} pueblos · {Math.floor(s.tiempo / 60)} min por visita · {s.revisadas}/{visitas.length} revisadas
        </div>
      </div>

      <Seccion titulo="Lo importante" explica="Las tres cosas que hay que saber si no miras nada más."
        resumen={nVis ? `${nVis - s.soloVisita.length} de ${nVis} terminaron en orden o cobro` : "Sin visitas en este período"}>
        <ul className="mt-2 divide-y divide-slate-100 text-slate-900 text-sm font-medium">
          <li className="py-2">{nVis
            ? `De ${nVis} visitas, ${nVis - s.soloVisita.length} terminaron en orden o cobro y ${s.soloVisita.length} fueron solo visita.`
            : "No hubo visitas en este período."}</li>
          <li className="py-2">{nOrd
            ? `De ${nOrd} órdenes en visita, ${nNo} no se pudieron despachar completas de la camioneta.`
            : "Todavía no hay órdenes con el dato de despacho en este período."}</li>
          <li className="py-2">{nNo
            ? `${s.sinMerc.length} de esas ${nNo} fue porque la camioneta no tenía la mercancía (${dolares(s.suma(s.sinMerc, pedido))}).`
            : nOrd ? "Todo lo ordenado se entregó en el momento." : "Las visitas de antes del cambio no tienen ese dato."}</li>
        </ul>
      </Seccion>

      <Seccion titulo="Despacho desde la camioneta"
        resumen={nOrd ? `${nNo} de ${nOrd} órdenes no salieron completas (${pct(nNo, nOrd)})` : "Sin órdenes con este dato"}
        explica="De las órdenes que se hicieron en una visita, cuántas pudo dejar el vendedor completas y cuántas tuvieron que salir de Marey. No cuenta las ventas por teléfono.">
        {!nOrd ? vacio("No hay órdenes con este dato en el período.") : (
          <>
            <div className="mt-3 text-3xl font-bold text-slate-900 leading-tight tabular-nums">
              {nNo} de {nOrd} <span className="text-sm font-medium text-slate-500">órdenes no se despacharon completas ({pct(nNo, nOrd)})</span>
            </div>
            <Barra partes={[[s.completas.length, "#0E1116"], [s.parcial.length, "#9AA1AB"], [s.nada.length, "#F59E0B"]]} />
            <div>
              <FilaStat color="#0E1116" titulo="Despachada completa" sub="Todo salió de la camioneta"
                num={s.completas.length} numSub={dolares(s.suma(s.completas, entregado))}
                lista={s.completas} monto={(v) => dolares(entregado(v))} abierta={ab.d1} onToggle={() => tog("d1")} />
              <FilaStat color="#9AA1AB" titulo="Despachó una parte" sub="El resto fue pedido a Marey"
                num={s.parcial.length} numSub={`${dolares(s.suma(s.parcial, pedido))} a Marey`}
                lista={s.parcial} monto={(v) => dolares(pedido(v))} abierta={ab.d2} onToggle={() => tog("d2")} />
              <FilaStat color="#F59E0B" titulo="No despachó nada" sub="Toda la orden fue pedido a Marey"
                num={s.nada.length} numSub={`${dolares(s.suma(s.nada, pedido))} a Marey`}
                lista={s.nada} monto={(v) => dolares(pedido(v))} abierta={ab.d3} onToggle={() => tog("d3")} />
            </div>
          </>
        )}
        {s.sinDato > 0 && (
          <p className="text-xs text-slate-400 mt-2">
            {s.sinDato} {s.sinDato === 1 ? "orden es" : "órdenes son"} de antes de este cambio y no {s.sinDato === 1 ? "tiene" : "tienen"} el dato. No se {s.sinDato === 1 ? "cuenta" : "cuentan"} aquí.
          </p>
        )}
      </Seccion>

      <Seccion titulo="Por qué no se despachó"
        resumen={nNo ? `${s.sinMerc.length} sin mercancía · ${s.grande.length} orden grande` : "Sin pedidos a Marey"}
        explica={'La razón que puso el vendedor cada vez que una orden tuvo que salir de Marey. Si sube "no tenía la mercancía", hay que revisar el restock de las camionetas.'}>
        {!nNo ? vacio("No hubo pedidos a Marey en este período.") : (
          <>
            <Barra partes={[[s.sinMerc.length, "#F59E0B"], [s.grande.length, "#DDDBD4"]]} />
            <div>
              <FilaStat color="#F59E0B" titulo={MOTIVOS.sin_mercancia} sub={`${pct(s.sinMerc.length, nNo)} de los pedidos`}
                num={s.sinMerc.length} numSub={dolares(s.suma(s.sinMerc, pedido))}
                lista={s.sinMerc} monto={(v) => dolares(pedido(v))} abierta={ab.m1} onToggle={() => tog("m1")} />
              <FilaStat color="#DDDBD4" titulo={MOTIVOS.orden_grande} sub={`${pct(s.grande.length, nNo)} de los pedidos`}
                num={s.grande.length} numSub={dolares(s.suma(s.grande, pedido))}
                lista={s.grande} monto={(v) => dolares(pedido(v))} abierta={ab.m2} onToggle={() => tog("m2")} />
            </div>
          </>
        )}
      </Seccion>

      <Seccion titulo="En qué terminaron las visitas"
        resumen={nVis ? `${pct(s.conOrden.length, nVis)} con orden · ${pct(s.soloCobro.length, nVis)} solo cobro · ${pct(s.soloVisita.length, nVis)} solo visita` : "Sin visitas"}
        explica="De cada visita, si salió con una orden, con un cobro, o si fue solo pasar por el negocio.">
        {!nVis ? vacio("No hubo visitas en este período.") : (
          <>
            <Barra partes={[[s.conOrden.length, "#0E1116"], [s.soloCobro.length, "#9AA1AB"], [s.soloVisita.length, "#DDDBD4"]]} />
            <div>
              <FilaStat color="#0E1116" titulo="Con orden" sub={`${pct(s.conOrden.length, nVis)} de las visitas`}
                num={s.conOrden.length} numSub={dolares(s.suma(s.conOrden, (v) => Number(v.orden_monto || 0)))}
                lista={s.conOrden} monto={(v) => dolares(v.orden_monto)} abierta={ab.r1} onToggle={() => tog("r1")} />
              <FilaStat color="#9AA1AB" titulo="Solo cobro" sub={`${pct(s.soloCobro.length, nVis)} de las visitas`}
                num={s.soloCobro.length} numSub={dolares(s.suma(s.soloCobro, (v) => Number(v.cobro_monto || 0)))}
                lista={s.soloCobro} monto={(v) => dolares(v.cobro_monto)} abierta={ab.r2} onToggle={() => tog("r2")} />
              <FilaStat color="#DDDBD4" titulo="Solo visita" sub={`${pct(s.soloVisita.length, nVis)} de las visitas, sin orden ni cobro`}
                num={s.soloVisita.length} lista={s.soloVisita} monto={() => ""} abierta={ab.r3} onToggle={() => tog("r3")} />
            </div>
          </>
        )}
      </Seccion>

      {verVendedores && porVendedor.length > 0 && (
        <Seccion titulo="Por vendedor" abre
          explica="Visitas de cada uno. Toca un vendedor para ver todo el resumen solo de él.">
          <div className="mt-2">
            {porVendedor.map((x) => {
              const max = Math.max(...porVendedor.map((y) => y.visitas), 1);
              return (
                <button key={x.id} onClick={() => onVendedor(x.id)} className="w-full flex items-center gap-3 py-2 text-left press">
                  <span className="w-[76px] text-[13px] font-semibold text-slate-900 truncate">{x.nombre?.split(" ")[0]}</span>
                  <span className="flex-1 h-2.5 rounded-md bg-slate-100 overflow-hidden"><span className="block h-full bg-slate-900 rounded-md" style={{ width: `${(x.visitas / max) * 100}%` }} /></span>
                  <span className="w-8 text-right text-[13px] font-bold tabular-nums">{x.visitas}</span>
                  <span className="w-[62px] text-right text-xs text-slate-500 tabular-nums">{dolares(x.ordenado)}</span>
                </button>
              );
            })}
          </div>
        </Seccion>
      )}

      <Seccion titulo="Ventas sin visita"
        resumen={s.ven.length ? `${s.ven.length} · ${dolares(s.suma(s.ven, (v) => Number(v.orden_monto || 0) + Number(v.cobro_monto || 0)))}` : "Ninguna en este período"}
        explica="Órdenes y cobros que entraron por teléfono, WhatsApp o email, sin que el vendedor fuera al negocio.">
        {!s.ven.length ? vacio("No hubo ventas sin visita en este período.") : (
          <div className="mt-1">
            {Object.entries(CANALES).map(([k, l]) => {
              const x = s.ven.filter((v) => v.canal === k);
              return <FilaStat key={k} titulo={l} num={x.length}
                numSub={dolares(s.suma(x, (v) => Number(v.orden_monto || 0) + Number(v.cobro_monto || 0)))}
                lista={x} monto={(v) => dolares(Number(v.orden_monto || 0) + Number(v.cobro_monto || 0))}
                abierta={ab["c" + k]} onToggle={() => tog("c" + k)} />;
            })}
          </div>
        )}
      </Seccion>

      <Seccion titulo="Otras actividades" resumen={acts.length ? `${acts.length} registradas` : "Ninguna en este período"} explica="Las veces que el vendedor registró algo que no fue visitar ni vender.">
        {!acts.length ? vacio("No se registró ninguna en este período.") : (
          <div className="mt-2 divide-y divide-slate-100">
            {Object.entries(TIPOS_ACT).map(([k, l]) => (
              <div key={k} className="flex justify-between py-2.5">
                <span className="font-medium text-slate-900">{l}</span>
                <span className="font-bold text-slate-900 tabular-nums">{acts.filter((a) => a.tipo === k).length}</span>
              </div>
            ))}
          </div>
        )}
      </Seccion>

      {porDia.length > 0 && (
        <Seccion titulo="Por día de la semana" resumen="Toca un día para ver sus visitas" explica="Cuánto se visita cada día de la semana en este período.">
        <div className="-mx-4 mt-2 border-t border-slate-100">
          {porDia.map(([d, x]) => (
            <div key={d} className="border-b border-slate-100 last:border-0">
              <button onClick={() => setAbierto(abierto === d ? null : d)}
                className="w-full px-4 py-3 flex justify-between gap-4 text-left hover:bg-slate-50">
                <div className="min-w-0 flex items-center gap-2">
                  <IconChevron className={`w-3 h-3 shrink-0 text-slate-400 transition-transform ${abierto === d ? "rotate-90" : ""}`} />
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900">{DOW[d - 1]}</div>
                    <div className="text-xs text-slate-500 truncate">{[...x.pueblos].join(", ")}</div>
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="font-semibold text-slate-900">{x.visitas} visitas{x.ventas ? ` · ${x.ventas} sin visita` : ""}</div>
                  <div className="text-xs text-slate-500">{money(x.ordenado)} en órdenes</div>
                </div>
              </button>

              {abierto === d && (
                <div className="bg-slate-50 border-t border-slate-200">
                  {x.fechas.map(([fecha, vs]) => (
                    <div key={fecha}>
                      <div className="px-4 py-1.5 bg-slate-100 text-xs font-semibold text-slate-600 flex justify-between">
                        <span>{fecha}</span>
                        <span>
                        {vs.length} visitas · {money(sumar(vs).ordenado)} órdenes · {money(sumar(vs).cobrado)} cobrado
                      </span>
                      </div>
                      {vs.map((v) => (
                        <div key={v.id} className="px-4 py-2.5 border-b border-slate-200 last:border-0 flex justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-slate-900 truncate">{v.cliente}</div>
                            <div className="text-xs text-slate-500">
                              {v.pueblo}
                              {v.vendedor && ` · ${v.vendedor}`}
                              {" · "}
                              {new Date(v.created_at).toLocaleTimeString("en-US",
                                { timeZone: "America/Puerto_Rico", hour: "numeric", minute: "2-digit" })}
                              {v.segundos != null && ` · ${Math.floor(v.segundos / 60)}m ${v.segundos % 60}s`}
                            </div>
                          </div>
                          <div className="shrink-0 flex items-center gap-2">
                            {esVisita(v)
                              ? <span className="text-xs text-slate-400">
                                  {[v.estado_cuenta_ok, v.creditos_ok, v.gondola_ok].filter(Boolean).length}/3
                                </span>
                              : <span className="text-xs text-accent font-semibold">{CANALES[v.canal] || v.canal}</span>}
                            {v.hubo_orden && <span className="text-xs font-bold text-slate-900 tabular-nums">{dolares(v.orden_monto)}</span>}
                            {v.hubo_cobro && <span className="text-xs font-semibold text-slate-500 tabular-nums">cobró {dolares(v.cobro_monto)}</span>}
                          </div>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
        </Seccion>
      )}
    </div>
  );
}

/* ------------------------------------------------- LISTA VISITAS */
/* Movimiento de toda la app. Reglas: corto (150-260 ms), solo opacidad y
   desplazamiento, sin rebote. Si el telefono tiene "reducir movimiento",
   todo es instantaneo. */
const MOTION_CSS = `
@keyframes rv-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
@keyframes rv-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes rv-sheet { from { transform: translateY(24px); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes rv-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
.anim-in { animation: rv-in 220ms cubic-bezier(.2,.7,.2,1) both; }
.anim-fade { animation: rv-fade 160ms ease-out both; }
.anim-sheet { animation: rv-sheet 260ms cubic-bezier(.2,.7,.2,1) both; }
.press { transition: transform 80ms ease-out, opacity 80ms ease-out; }
.press:active { transform: scale(.98); }
.skel { background: linear-gradient(90deg, #EEEDE8 25%, #F6F5F1 50%, #EEEDE8 75%); background-size: 200% 100%; animation: rv-shimmer 1.4s linear infinite; }
@media (prefers-reduced-motion: reduce) {
  .anim-in, .anim-fade, .anim-sheet, .skel { animation: none !important; }
  .press { transition: none !important; }
}`;

function IconMini({ k, className = "w-3.5 h-3.5" }) {
  const p = { className, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" };
  if (k === "foto") return <svg {...p}><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="9" cy="10" r="1.5" /><path d="m21 15-5-4-8 8" /></svg>;
  if (k === "check") return <svg {...p}><path d="m5 12 5 5L20 7" /></svg>;
  if (k === "buscar") return <svg {...p}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>;
  if (k === "chevron") return <svg {...p}><path d="m6 9 6 6 6-6" /></svg>;
  if (k === "refresh") return <svg {...p}><path d="M21 12a9 9 0 1 1-3-6.7" /><path d="M21 3v6h-6" /></svg>;
  if (k === "salir") return <svg {...p}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="m16 17 5-5-5-5" /><path d="M21 12H9" /></svg>;
  return null;
}

// Puntos de los 4 checks (cuenta, creditos, gondola, orden): negro = si, gris = no
function Puntos({ v }) {
  const ok = [v.estado_cuenta_ok, v.creditos_ok, v.gondola_ok, v.hubo_orden];
  const n = ok.filter(Boolean).length;
  return (
    <span className="inline-flex items-center gap-[3px]" title="Cuenta · Créditos · Góndola · Orden">
      {ok.map((o, i) => <b key={i} className={`w-[7px] h-[7px] rounded-full ${o ? "bg-slate-900" : "bg-slate-200"}`} />)}
      <small className="text-[11px] text-slate-400 ml-1">{n} de 4</small>
    </span>
  );
}

function Tarjeta({ v, esAdmin, verFecha, onCambio, ultima, abierta, onToggle }) {
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  const [confirmando, setConfirmando] = useState(false);
  const [errorEliminar, setErrorEliminar] = useState("");
  // Las fotos no cargan en la tarjeta: se abren en un visor al tocar "N fotos".
  const [visor, setVisor] = useState(false);

  async function marcar(valor) {
    setBusy(true);
    const { error } = await supabase.rpc("marcar_revisada", { p_visita: v.id, p_valor: valor });
    setBusy(false);
    setMenu(false);
    if (!error) onCambio();
  }

  async function eliminarVisita() {
    setBusy(true);
    setErrorEliminar("");
    const { error } = await supabase.from("visitas").delete().eq("id", v.id);
    setBusy(false);
    if (error) { setErrorEliminar("No se pudo eliminar: " + error.message); return; }
    onCambio();
  }

  const nFotos = v.fotos?.length || 0;
  const soloPedido = v.hubo_orden && entregado(v) === 0 && pedido(v) > 0;
  const pendiente = esVisita(v) && !v.revisada;

  return (
    <div className={`bg-white rounded-2xl px-4 pt-3.5 pb-3 grid gap-x-2.5 ${esAdmin ? "grid-cols-[14px_1fr_auto_14px]" : "grid-cols-[1fr_auto_14px]"} ${
      abierta ? "ring-[1.5px] ring-slate-900" : ""}`} onClick={onToggle} role="button">

      {ultima && (
        <div className="col-span-full flex justify-between items-center mb-2">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-900">Última registrada</span>
          <span className="text-xs text-slate-400">{haceCuanto(v.created_at)}</span>
        </div>
      )}

      {esAdmin && (
        <div className="pt-[5px]">
          <i className={`block w-[9px] h-[9px] rounded-full ${pendiente ? "bg-amber-500" : "bg-slate-300"}`} />
        </div>
      )}

      <div className="min-w-0">
        <div className="font-bold text-[15.5px] leading-tight tracking-tight text-slate-900">{v.cliente}</div>
        <div className="text-xs text-slate-500 mt-1 leading-snug">
          {verFecha && `${v.fecha} · `}
          {v.created_at && `${horaCorta(v.created_at)} · `}
          {v.pueblo}
          {esAdmin && ` · ${v.vendedor}`}
          {esVisita(v)
            ? (abierta && v.segundos != null && ` · ${Math.floor(v.segundos / 60)} min`)
            : ` · por ${(CANALES[v.canal] || v.canal).toLowerCase()}`}
        </div>
      </div>

      <div className="text-right">
        {v.hubo_orden ? (
          <>
            <div className={`text-[17px] font-extrabold tracking-tight leading-tight tabular-nums ${soloPedido ? "text-amber-700" : "text-slate-900"}`}>
              {dolares(v.orden_monto)}
            </div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mt-0.5">
              {soloPedido ? "Pedido" : "Orden"}
            </div>
          </>
        ) : (
          <>
            <div className="text-[17px] font-medium text-slate-300 leading-tight">—</div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mt-0.5">Sin orden</div>
          </>
        )}
      </div>

      <div className="self-center text-slate-300 text-[11px] pl-1">{abierta ? "\u25B4" : "\u25BE"}</div>

      {abierta && <div className="col-span-full anim-in" onClick={(e) => e.stopPropagation()}>
      {/* resultado: desglose, cobro, checks, fotos, revision (vendedor) */}
      <div className={`${esAdmin ? "pl-[24px]" : ""} mt-2.5 text-[12.5px] flex flex-wrap items-center gap-x-3 gap-y-1`}>
        {conDesglose(v) && entregado(v) > 0 && <span className="text-emerald-700 font-semibold">{dolares(entregado(v))} de la camioneta</span>}
        {conDesglose(v) && pedido(v) > 0 && <span className="text-amber-700 font-semibold">{dolares(pedido(v))} pedido a Marey</span>}
        {conDesglose(v) && pedido(v) > 0 && v.pedido_motivo && <span className="text-slate-400">{(MOTIVOS[v.pedido_motivo] || "").toLowerCase()}</span>}
        {v.hubo_cobro && <span className="text-slate-700 font-semibold">cobró {dolares(v.cobro_monto)}</span>}
        {esVisita(v) && <Puntos v={v} />}
        {nFotos > 0 && (
          <button onClick={() => setVisor(true)}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-slate-100 rounded-md px-2 py-1 press">
            <IconMini k="foto" />{nFotos}
          </button>
        )}
        {!esAdmin && esVisita(v) && (
          v.revisada
            ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700"><IconMini k="check" />Revisada</span>
            : <span className="text-xs font-semibold text-slate-400">Pendiente de revisión</span>
        )}
      </div>

      {v.pueblo_corregido && (
        <div className={`${esAdmin ? "pl-[24px]" : ""} mt-1.5 text-xs text-amber-700`}>
          Pueblo corregido · en el sistema está en {v.pueblo_registrado}
        </div>
      )}

      {v.notas && (
        <div className={`${esAdmin ? "pl-[24px]" : ""} mt-1.5 text-[12.5px] text-slate-500 italic leading-snug`}>{v.notas}</div>
      )}

      {esAdmin && esVisita(v) && (
        <div className="mt-3 pt-2.5 border-t border-slate-100 flex justify-between items-center">
          {v.revisada ? (
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-emerald-700 anim-fade">
              <IconMini k="check" />Revisada por {v.revisada_nombre}
            </span>
          ) : (
            <button onClick={() => marcar(true)} disabled={busy}
              className="text-[13px] font-bold text-slate-900 bg-slate-100 rounded-[10px] px-3.5 py-2 press disabled:opacity-50">
              {busy ? "Guardando…" : "Marcar revisada"}
            </button>
          )}
          <div className="relative">
            <button onClick={() => { setMenu((m) => !m); setConfirmando(false); }} aria-label="Más opciones"
              className="w-10 h-9 grid place-items-center text-slate-300 text-lg tracking-widest press">···</button>
            {menu && (
              <div className="absolute right-0 bottom-full mb-1 w-56 bg-white rounded-xl shadow-lg border border-slate-200 p-1 z-20 anim-in">
                {v.revisada && (
                  <button onClick={() => marcar(false)} disabled={busy}
                    className="w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium text-slate-700 hover:bg-slate-50">Deshacer revisión</button>
                )}
                {!confirmando ? (
                  <button onClick={() => setConfirmando(true)}
                    className="w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium text-red-600 hover:bg-red-50">Eliminar visita</button>
                ) : (
                  <div className="px-3 py-2.5 anim-fade">
                    <div className="text-xs text-red-700 mb-2">¿Eliminar? No se puede deshacer.</div>
                    <div className="flex gap-2">
                      <button onClick={eliminarVisita} disabled={busy}
                        className="flex-1 text-xs bg-red-600 text-white rounded-lg py-2 font-semibold disabled:opacity-50">
                        {busy ? "Eliminando…" : "Sí, eliminar"}
                      </button>
                      <button onClick={() => { setConfirmando(false); setMenu(false); }}
                        className="flex-1 text-xs text-slate-600 rounded-lg py-2 font-semibold bg-slate-100">Cancelar</button>
                    </div>
                    {errorEliminar && <p className="text-xs text-red-600 mt-2">{errorEliminar}</p>}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      </div>}

      {visor && (
        <div onClick={(e) => { e.stopPropagation(); setVisor(false); }}
          className="fixed inset-0 z-50 bg-black/90 overflow-y-auto p-4 anim-fade">
          <div className="max-w-md mx-auto space-y-3 py-10">
            {v.fotos.map((src, i) => (
              <img key={i} src={src} alt={`Foto ${i + 1} de la visita`}
                className="w-full rounded-xl anim-in" style={{ animationDelay: `${i * 40}ms` }} />
            ))}
          </div>
          <button onClick={() => setVisor(false)} aria-label="Cerrar"
            className="fixed top-4 right-4 w-10 h-10 rounded-full bg-white/15 text-white text-2xl leading-none grid place-items-center">
            &times;
          </button>
        </div>
      )}
    </div>
  );
}

function Esqueleto() {
  return (
    <div className="space-y-2.5">
      {[0, 1, 2].map((i) => (
        <div key={i} className="bg-white rounded-2xl p-4 anim-in" style={{ animationDelay: `${i * 30}ms` }}>
          <div className="flex justify-between gap-4">
            <div className="flex-1"><div className="skel h-3.5 rounded w-3/5" /><div className="skel h-3 rounded w-4/5 mt-2.5" /></div>
            <div className="skel h-5 rounded w-12" />
          </div>
          <div className="skel h-3 rounded w-2/5 mt-4" />
        </div>
      ))}
    </div>
  );
}

function EncabezadoDia({ titulo, fecha, nota, vs }) {
  const t = sumar(vs);
  const nVis = vs.filter(esVisita).length, nTel = vs.length - nVis, nOrd = vs.filter((v) => v.hubo_orden).length;
  return (
    <div className="flex justify-between items-end px-1.5 mb-2.5">
      <div>
        <span className="font-bold text-[16px] text-slate-900">{titulo}</span>
        {fecha && <span className="text-xs text-slate-400 ml-2 font-medium">{fecha}</span>}
        {nota && <span className="block text-[11px] text-slate-400 mt-0.5">{nota}</span>}
      </div>
      <div className="text-right text-xs text-slate-500">
        {vs.length === 0 ? <span className="text-slate-400">sin visitas</span> : (
          <>
            {t.ordenado > 0 && <div className="text-[14px] font-bold text-slate-900 tabular-nums">{dolares(t.ordenado)}</div>}
            <div>{nVis} visitas{nTel > 0 && ` · ${nTel} por teléfono`}{nOrd > 0 && ` · ${nOrd} ${nOrd === 1 ? "orden" : "órdenes"}`}</div>
          </>
        )}
      </div>
    </div>
  );
}

function ListaVisitas({ visitas, esAdmin, desde, hasta, agrupar, onCambio, cargando }) {
  // Una sola tarjeta abierta a la vez; la ultima registrada abre sola al entrar
  const [abiertaId, setAbiertaId] = useState(null);
  const [tocada, setTocada] = useState(false);
  const abiertaReal = tocada ? abiertaId : (visitas[0]?.id ?? null);
  const toggle = (id) => { setTocada(true); setAbiertaId(abiertaReal === id ? null : id); };
  const grupos = useMemo(() => {
    if (!agrupar) return null;
    const m = {};
    visitas.forEach((v) => { (m[v.fecha] = m[v.fecha] || []).push(v); });
    const d0 = new Date(desde + "T12:00:00"), d1 = new Date(hasta + "T12:00:00");
    const dias = Math.round((d1 - d0) / 86400000);
    if (dias >= 0 && dias <= 31) {
      for (let i = 0; i <= dias; i++) {
        const d = new Date(d0); d.setDate(d0.getDate() + i);
        const dow = ((d.getDay() + 6) % 7) + 1;
        if (dow <= 5) { const k = d.toLocaleDateString("en-CA"); m[k] = m[k] || []; }
      }
    }
    return Object.entries(m).sort((a, b) => b[0].localeCompare(a[0]));
  }, [visitas, desde, hasta, agrupar]);

  if (cargando) return <Esqueleto />;

  // La lista viene de mas reciente a mas vieja: la primera es la ultima registrada
  const ultimaId = visitas[0]?.id;
  const NOTA = "Más reciente arriba · toca una para abrirla";
  let idx = 0; // para el escalonado de entrada (solo las primeras 6)
  const delay = () => ({ animationDelay: `${Math.min(idx++, 6) * 30}ms` });

  if (!visitas.length && !agrupar)
    return <div className="bg-white rounded-2xl p-8 text-center text-slate-400 anim-in">No hay visitas en este período.</div>;

  if (!agrupar)
    return (
      <div>
        <EncabezadoDia titulo="Resultados" nota={NOTA} vs={visitas} />
        <div className="space-y-2.5">
          {visitas.map((v) => (
            <div key={v.id} className="anim-in" style={delay()}>
              <Tarjeta v={v} esAdmin={esAdmin} verFecha onCambio={onCambio} ultima={v.id === ultimaId}
                abierta={abiertaReal === v.id} onToggle={() => toggle(v.id)} />
            </div>
          ))}
        </div>
      </div>
    );

  return (
    <div className="space-y-5">
      {grupos.map(([fecha, vs], gi) => {
        const d = new Date(fecha + "T12:00:00");
        const esHoy = fecha === hoy();
        return (
          <div key={fecha}>
            <EncabezadoDia
              titulo={esHoy ? "Hoy" : DOW[((d.getDay() + 6) % 7)]}
              fecha={d.toLocaleDateString("es-PR", { weekday: esHoy ? "short" : undefined, day: "numeric", month: "short" })}
              nota={gi === 0 && vs.length > 1 ? NOTA : null}
              vs={vs} />
            {vs.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 p-4 text-center text-sm text-slate-400">
                No se registró ninguna visita
              </div>
            ) : (
              <div className="space-y-2.5">
                {vs.map((v) => (
                  <div key={v.id} className="anim-in" style={delay()}>
                    <Tarjeta v={v} esAdmin={esAdmin} onCambio={onCambio} ultima={v.id === ultimaId}
                      abierta={abiertaReal === v.id} onToggle={() => toggle(v.id)} />
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ---------------------------------------------------- CLIENTES */
function Clientes({ clientes, pueblos, recargar }) {
  const [nombre, setNombre] = useState("");
  const [pueblo, setPueblo] = useState("");
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");

  async function añadir() {
    if (!nombre.trim() || !pueblo) return setMsg("Falta nombre o pueblo.");
    const { error } = await supabase.from("clientes").insert({ nombre: nombre.trim(), pueblo_id: Number(pueblo) });
    if (error) return setMsg("No se añadió: " + error.message);
    setNombre(""); setMsg("Cliente añadido."); recargar();
    setTimeout(() => setMsg(""), 2000);
  }

  const lista = clientes.filter((c) => c.nombre.toLowerCase().includes(q.toLowerCase()));

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-xl border border-slate-200 p-4">
        <div className="font-semibold text-slate-900 mb-3">Añadir cliente</div>
        <input className="w-full border border-slate-300 rounded-lg px-3 py-2 mb-2"
          placeholder="Nombre del cliente" value={nombre} onChange={(e) => setNombre(e.target.value)} />
        <select className="w-full border border-slate-300 rounded-lg px-3 py-2 mb-3 bg-white"
          value={pueblo} onChange={(e) => setPueblo(e.target.value)}>
          <option value="">Pueblo…</option>
          {pueblos.map((p) => <option key={p.id} value={p.id}>{p.nombre}</option>)}
        </select>
        <button onClick={añadir} className="bg-slate-900 text-white rounded-lg px-5 py-2.5 font-semibold">Añadir</button>
        {msg && <p className="text-sm mt-2 text-slate-600">{msg}</p>}
      </div>

      <input className="w-full border border-slate-300 rounded-lg px-3 py-2"
        placeholder={`Buscar entre ${clientes.length} clientes…`} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        {lista.slice(0, 100).map((c) => (
          <div key={c.id} className="px-4 py-3 border-b border-slate-100 last:border-0 flex justify-between">
            <span className="text-slate-900">{c.nombre}</span>
            <span className="text-sm text-slate-500">{c.pueblos?.nombre}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* --------------------------------------------------- CORREOS */
/* ---------------------------------------------------- GASTOS */
const TIPOS_GASTO = [
  { id: "gasolina", nombre: "Gasolina" },
  { id: "peaje", nombre: "Peaje" },
  { id: "almuerzo", nombre: "Almuerzo / comida" },
  { id: "estacionamiento", nombre: "Estacionamiento" },
  { id: "materiales", nombre: "Materiales" },
  { id: "otro", nombre: "Otro" },
];

function comprimir_recibo(file) {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const MAX = 1200;
      let w = img.width, h = img.height;
      if (w > MAX || h > MAX) {
        const r = Math.min(MAX / w, MAX / h);
        w = Math.round(w * r); h = Math.round(h * r);
      }
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, w, h);
      // Timestamp en la esquina inferior derecha
      const now = new Date();
      const ts = `${now.getMonth()+1}/${now.getDate()}/${now.getFullYear()} ${now.getHours()}:${String(now.getMinutes()).padStart(2,"0")}`;
      const fontSize = Math.max(16, Math.round(w * 0.03));
      ctx.font = `bold ${fontSize}px Helvetica, Arial, sans-serif`;
      const pad = Math.round(fontSize * 0.5);
      const tw = ctx.measureText(ts).width;
      // Fondo semi-transparente
      ctx.fillStyle = "rgba(0,0,0,0.5)";
      ctx.fillRect(w - tw - pad * 2.5, h - fontSize - pad * 2.5, tw + pad * 2, fontSize + pad * 1.5);
      // Texto blanco
      ctx.fillStyle = "#ffffff";
      ctx.fillText(ts, w - tw - pad * 1.5, h - pad * 1.5);
      c.toBlob((b) => res(b), "image/jpeg", 0.7);
    };
    img.src = URL.createObjectURL(file);
  });
}

function NuevoGasto({ user, onGuardado }) {
  const [tipo, setTipo] = useState("gasolina");
  const [desc, setDesc] = useState("");
  const [monto, setMonto] = useState("");
  const [recibo, setRecibo] = useState(null);
  const [reciboUrl, setReciboUrl] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  function onRecibo(e) {
    const f = e.target.files?.[0];
    if (!f) return;
    e.target.value = "";
    setRecibo(f);
    setReciboUrl(URL.createObjectURL(f));
  }

  async function guardar() {
    const descripcion = tipo === "otro" ? desc.trim() : TIPOS_GASTO.find((t) => t.id === tipo)?.nombre;
    if (!descripcion) return setMsg("Escribe la descripción del gasto.");
    if (!monto || Number(monto) <= 0) return setMsg("Pon el monto del gasto.");
    if (!recibo) return setMsg("Toma la foto del recibo.");

    setBusy(true); setMsg("");
    const blob = await comprimir_recibo(recibo);
    const path = `${user.id}/${Date.now()}.jpg`;
    const { error: eUp } = await supabase.storage.from("gastos").upload(path, blob, { contentType: "image/jpeg" });
    if (eUp) { setBusy(false); return setMsg("No se subió el recibo: " + eUp.message); }

    const { error } = await supabase.from("gastos").insert({
      usuario_id: user.id,
      tipo,
      descripcion,
      monto: Number(monto),
      recibo_path: path,
    });
    setBusy(false);
    if (error) return setMsg("No se guardó: " + error.message);

    // El email de confirmacion lo manda el trigger de la base de datos (gasto-email).

    setTipo("gasolina"); setDesc(""); setMonto(""); setRecibo(null); setReciboUrl(null);
    setMsg("Gasto registrado.");
    onGuardado();
    setTimeout(() => setMsg(""), 4000);
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 mt-2 mb-1">
        <span className="w-7 h-7 shrink-0 rounded-full bg-slate-900 text-white text-sm font-bold grid place-items-center">1</span>
        <span className="text-sm font-bold uppercase tracking-wide text-slate-500">Tipo de gasto</span>
      </div>
      <select value={tipo} onChange={(e) => setTipo(e.target.value)}
        className="w-full border border-slate-300 rounded-lg px-3 py-3 text-lg bg-white">
        {TIPOS_GASTO.map((t) => <option key={t.id} value={t.id}>{t.nombre}</option>)}
      </select>

      {tipo === "otro" && (
        <>
          <div className="flex items-center gap-2 mt-2 mb-1">
            <span className="w-7 h-7 shrink-0 rounded-full bg-slate-900 text-white text-sm font-bold grid place-items-center">2</span>
            <span className="text-sm font-bold uppercase tracking-wide text-slate-500">Descripción</span>
          </div>
          <input type="text" placeholder="¿En qué fue el gasto?" value={desc}
            onChange={(e) => setDesc(e.target.value)}
            className="w-full border border-slate-300 rounded-lg px-3 py-3 text-lg bg-white" />
        </>
      )}

      <div className="flex items-center gap-2 mt-2 mb-1">
        <span className="w-7 h-7 shrink-0 rounded-full bg-slate-900 text-white text-sm font-bold grid place-items-center">{tipo === "otro" ? 3 : 2}</span>
        <span className="text-sm font-bold uppercase tracking-wide text-slate-500">Monto</span>
      </div>
      <div className="relative">
        <span className="absolute left-3 top-3 text-slate-400 text-lg">$</span>
        <input type="text" inputMode="decimal" autoComplete="off" placeholder="0.00" value={monto}
          onChange={(e) => setMonto(e.target.value.replace(/[^0-9.]/g, ""))}
          className="w-full border border-slate-300 rounded-lg pl-8 pr-3 py-3 text-lg bg-white" />
      </div>

      <div className="flex items-center gap-2 mt-2 mb-1">
        <span className="w-7 h-7 shrink-0 rounded-full bg-slate-900 text-white text-sm font-bold grid place-items-center">{tipo === "otro" ? 4 : 3}</span>
        <span className="text-sm font-bold uppercase tracking-wide text-slate-500">Foto del recibo</span>
      </div>
      {reciboUrl ? (
        <div className="relative">
          <img src={reciboUrl} alt="Recibo" className="w-full h-48 object-cover rounded-lg border border-slate-200" />
          <button onClick={() => { setRecibo(null); setReciboUrl(null); }}
            className="absolute top-2 right-2 bg-slate-900 text-white rounded-full w-7 h-7 grid place-items-center text-xs">X</button>
        </div>
      ) : (
        <label className="block w-full border-2 border-dashed border-slate-300 rounded-lg py-8 text-center cursor-pointer">
          <div className="text-3xl text-slate-300 mb-1">+</div>
          <div className="text-sm text-slate-500">Tomar foto del recibo</div>
          <div className="text-xs text-slate-400 mt-1">Requerido</div>
          <input type="file" accept="image/*" className="hidden" onChange={onRecibo} />
        </label>
      )}

      <button onClick={guardar} disabled={busy}
        className="w-full bg-slate-900 text-white rounded-lg py-3.5 font-semibold disabled:opacity-50 mt-2">
        {busy ? "Guardando..." : "Registrar gasto"}
      </button>
      {msg && <p className={`text-sm mt-2 ${msg.includes("registrado") ? "text-emerald-700" : "text-red-600"}`}>{msg}</p>}
    </div>
  );
}

function ListaGastos({ user, esAdmin, vendedores }) {
  const [gastos, setGastos] = useState([]);
  const [resumen, setResumen] = useState({ total: 0, count: 0, porTipo: {} });
  const [quien, setQuien] = useState("todos");
  const [mes, setMes] = useState(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; });
  const [registrando, setRegistrando] = useState(false);
  const [fotoAbierta, setFotoAbierta] = useState(null);

  async function cargar() {
    const [anio, m] = mes.split("-").map(Number);
    const desde = `${anio}-${String(m).padStart(2, "0")}-01`;
    // En diciembre el mes siguiente es enero del AÑO SIGUIENTE (antes dejaba el mismo año y la lista salía vacía)
    const hasta = m === 12 ? `${anio + 1}-01-01` : `${anio}-${String(m + 1).padStart(2, "0")}-01`;

    let q = supabase.from("v_gastos").select("*")
      .gte("fecha", desde).lt("fecha", hasta).order("created_at", { ascending: false });
    if (!esAdmin) q = q.eq("usuario_id", user.id);
    else if (quien !== "todos") q = q.eq("usuario_id", quien);

    const { data } = await q;
    const lista = data || [];
    setGastos(lista);

    const total = lista.reduce((s, g) => s + Number(g.monto), 0);
    const porTipo = {};
    lista.forEach((g) => { porTipo[g.tipo] = (porTipo[g.tipo] || 0) + Number(g.monto); });
    const porVendedor = {};
    if (esAdmin) lista.forEach((g) => {
      if (!porVendedor[g.vendedor]) porVendedor[g.vendedor] = { total: 0, count: 0 };
      porVendedor[g.vendedor].total += Number(g.monto);
      porVendedor[g.vendedor].count += 1;
    });
    setResumen({ total, count: lista.length, porTipo, porVendedor });
  }

  useEffect(() => { cargar(); }, [mes, quien]);

  async function verificar(gasto) {
    await supabase.from("gastos").update({
      verificada_at: new Date().toISOString(),
      verificada_por: user.id,
    }).eq("id", gasto.id);
    cargar();
  }

  async function verRecibo(path) {
    const { data } = await supabase.storage.from("gastos").createSignedUrl(path, 3600);
    if (data?.signedUrl) setFotoAbierta(data.signedUrl);
  }

  const money = (n) => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const tipoNombre = (t) => TIPOS_GASTO.find((x) => x.id === t)?.nombre || t;
  const fechaCorta = (f) => { const d = new Date(f + "T12:00:00"); return `${d.getDate()} ${["ene","feb","mar","abr","may","jun","jul","ago","sep","oct","nov","dic"][d.getMonth()]}`; };
  const timestamp = (t) => { if (!t) return ""; const d = new Date(t); return `${d.getMonth()+1}/${d.getDate()}/${d.getFullYear()} ${d.getHours()}:${String(d.getMinutes()).padStart(2,"0")}`; };
  const meses = () => {
    const arr = [];
    const hoy = new Date();
    for (let i = 0; i < 6; i++) {
      const d = new Date(hoy.getFullYear(), hoy.getMonth() - i, 1);
      arr.push({ val: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
        label: `${["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"][d.getMonth()]} ${d.getFullYear()}` });
    }
    return arr;
  };

  if (registrando) return (
    <div>
      <button onClick={() => setRegistrando(false)} className="text-sm text-slate-500 mb-4 flex items-center gap-1">
        <span className="text-lg leading-none">‹</span> Volver
      </button>
      <NuevoGasto user={user} onGuardado={() => { setRegistrando(false); cargar(); }} />
    </div>
  );

  const pendientes = gastos.filter((g) => !g.verificada_at);
  const verificados = gastos.filter((g) => g.verificada_at);

  function exportarCSV() {
    const header = "Fecha,Hora,Vendedor,Tipo,Descripcion,Monto,Estado\n";
    const filas = gastos.map((g) =>
      `${g.fecha},${timestamp(g.created_at)},"${g.vendedor}","${tipoNombre(g.tipo)}","${g.descripcion}",${g.monto},${g.verificada_at ? "Verificado" : "Pendiente"}`
    ).join("\n");
    const blob = new Blob([header + filas], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url;
    a.download = `gastos-${mes}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  function exportarPDF() {
    const w = window.open("", "_blank");
    w.document.write(`<html><head><title>Gastos ${mes}</title>
      <style>body{font-family:Helvetica,Arial,sans-serif;padding:24px;color:#1a2332}
      h1{font-size:18px;color:#1f3864;border-bottom:3px solid #1f3864;padding-bottom:8px}
      table{width:100%;border-collapse:collapse;font-size:13px;margin-top:16px}
      th{background:#1f3864;color:#fff;text-align:left;padding:8px 10px;font-size:11px;text-transform:uppercase}
      td{padding:8px 10px;border-bottom:1px solid #e2e8f0}
      .tot{font-weight:bold;border-top:2px solid #94a3b8}
      @media print{body{padding:0}}</style></head><body>
      <h1>Reporte de gastos — ${meses().find((m2) => m2.val === mes)?.label || mes}</h1>
      <table><tr><th>Fecha</th><th>Hora</th><th>Vendedor</th><th>Tipo</th><th>Descripcion</th><th style="text-align:right">Monto</th><th>Estado</th></tr>
      ${gastos.map((g) => `<tr><td>${fechaCorta(g.fecha)}</td><td>${timestamp(g.created_at)}</td><td>${g.vendedor}</td><td>${tipoNombre(g.tipo)}</td><td>${g.descripcion}</td><td style="text-align:right;font-weight:600">${money(g.monto)}</td><td>${g.verificada_at ? "✓" : "Pendiente"}</td></tr>`).join("")}
      <tr><td class="tot" colspan="5">Total</td><td class="tot" style="text-align:right">${money(resumen.total)}</td><td class="tot">${resumen.count} gastos</td></tr>
      </table></body></html>`);
    w.document.close();
    setTimeout(() => w.print(), 500);
  }

  const IconoGasto = ({ tipo, pend }) => {
    const p = { className: "w-[18px] h-[18px]", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" };
    const svg = tipo === "gasolina" ? <svg {...p}><path d="M3 20V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v14" /><path d="M15 10h2a2 2 0 0 1 2 2v5a1.5 1.5 0 0 0 3 0v-7l-3-3" /></svg>
      : tipo === "peaje" ? <svg {...p}><path d="M4 6h16v12H4z" /><path d="M8 6v12M16 6v12" /></svg>
      : tipo === "almuerzo" ? <svg {...p}><path d="M4 11h16" /><path d="M6 11a6 6 0 0 1 12 0" /><path d="M5 15h14l-1 4H6z" /></svg>
      : tipo === "estacionamiento" ? <svg {...p}><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M9 17v-9h4a2.5 2.5 0 0 1 0 5H9" /></svg>
      : tipo === "materiales" ? <svg {...p}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9h10M7 13h6" /></svg>
      : <svg {...p}><circle cx="12" cy="12" r="8" /><path d="M12 8v4l2.5 2" /></svg>;
    return <div className={`w-9 h-9 rounded-xl grid place-items-center shrink-0 ${pend ? "bg-amber-50 text-amber-700" : "bg-slate-100 text-slate-600"}`}>{svg}</div>;
  };

  const Fila = ({ g }) => {
    const pend = !g.verificada_at;
    return (
      <div className="flex items-center gap-3 px-4 py-3 border-t border-slate-100 first:border-0">
        <IconoGasto tipo={g.tipo} pend={pend} />
        <div className="flex-1 min-w-0">
          <div className="text-[13.5px] font-semibold text-slate-900 truncate">{g.descripcion || tipoNombre(g.tipo)}</div>
          <div className="text-xs text-slate-500 mt-0.5">
            {fechaCorta(g.fecha)}{esAdmin && g.vendedor ? ` · ${g.vendedor}` : ""}
            {g.recibo_path && <> · <button onClick={() => verRecibo(g.recibo_path)} className="underline underline-offset-2 text-slate-500">recibo</button></>}
          </div>
        </div>
        <div className="text-right shrink-0">
          <div className="text-[14.5px] font-extrabold tracking-tight tabular-nums text-slate-900">{dolares(g.monto)}</div>
          <div className={`text-[10px] font-semibold uppercase tracking-wider mt-0.5 ${pend ? "text-amber-700" : "text-slate-400"}`}>{pend ? "Pendiente" : "Verificado"}</div>
        </div>
        {esAdmin && pend && (
          <button onClick={() => verificar(g)} aria-label="Verificar"
            className="w-9 h-9 rounded-xl bg-slate-900 text-white grid place-items-center press shrink-0">
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m5 12 5 5L20 7" /></svg>
          </button>
        )}
      </div>
    );
  };

  const totPend = pendientes.reduce((a, g) => a + Number(g.monto || 0), 0);
  const nVend = Object.keys(resumen.porVendedor || {}).length;

  return (
    <div>
      {/* Mes + vendedor en una fila */}
      <div className="flex gap-2 mb-3">
        <div className="relative flex-1">
          <select value={mes} onChange={(e) => setMes(e.target.value)}
            className="w-full appearance-none bg-white rounded-xl pl-3 pr-9 py-2.5 text-[13px] font-semibold text-slate-700">
            {meses().map((m) => <option key={m.val} value={m.val}>{m.label}</option>)}
          </select>
          <IconMini k="chevron" className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        </div>
        {esAdmin && vendedores?.length > 0 && (
          <div className="relative flex-1">
            <select value={quien} onChange={(e) => setQuien(e.target.value)}
              className="w-full appearance-none bg-white rounded-xl pl-3 pr-9 py-2.5 text-[13px] font-semibold text-slate-700">
              <option value="todos">Todos</option>
              {vendedores.map((v) => <option key={v.id} value={v.id}>{v.nombre}</option>)}
            </select>
            <IconMini k="chevron" className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          </div>
        )}
      </div>

      {/* Total del mes + pendientes */}
      <div className="bg-white rounded-2xl p-4 flex justify-between items-end anim-in">
        <div>
          <div className="text-[28px] font-extrabold tracking-tight leading-none tabular-nums text-slate-900">{dolares(resumen.total)}</div>
          <div className="text-xs text-slate-500 mt-1.5">{resumen.count} {resumen.count === 1 ? "recibo" : "recibos"}{esAdmin && nVend > 0 ? ` · ${nVend} ${nVend === 1 ? "vendedor" : "vendedores"}` : ""}</div>
        </div>
        <div className="text-right">
          {pendientes.length > 0
            ? <><div className="text-[13px] font-bold text-amber-700">{pendientes.length} sin verificar</div><div className="text-xs text-slate-400 tabular-nums">{dolares(totPend)}</div></>
            : <div className="text-[13px] font-bold text-emerald-700">Todo verificado</div>}
        </div>
      </div>

      {esAdmin && (
        <div className="flex gap-3 justify-end mt-2 mb-1 px-1">
          <button onClick={exportarCSV} className="text-xs font-semibold text-slate-500 underline underline-offset-2">Excel</button>
          <button onClick={exportarPDF} className="text-xs font-semibold text-slate-500 underline underline-offset-2">PDF</button>
        </div>
      )}

      {/* Lista: pendientes primero */}
      {gastos.length === 0 ? (
        <p className="text-sm text-slate-400 text-center py-10">Sin gastos en este mes.</p>
      ) : (
        <div className="bg-white rounded-2xl mt-3 overflow-hidden anim-in">
          {[...pendientes, ...verificados].map((g) => <Fila key={g.id} g={g} />)}
        </div>
      )}

      {esAdmin && Object.keys(resumen.porTipo).length > 0 && (
        <div className="mt-3">
          <Seccion titulo="Desglose" resumen="Por vendedor y por categoría" explica="Cómo se reparte el total del mes.">
            {resumen.porVendedor && Object.keys(resumen.porVendedor).length > 0 && (
              <div className="mt-2">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Por vendedor</div>
                {Object.entries(resumen.porVendedor).sort((a, b) => b[1].total - a[1].total).map(([nom, d]) => (
                  <div key={nom} className="flex justify-between items-center py-2 border-t border-slate-100 text-sm">
                    <span className="font-medium text-slate-900">{nom} <span className="text-xs text-slate-400">· {d.count}</span></span>
                    <span className="font-bold tabular-nums">{dolares(d.total)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-3">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Por categoría</div>
              {Object.entries(resumen.porTipo).sort((a, b) => b[1] - a[1]).map(([t, m]) => (
                <div key={t} className="flex justify-between items-center py-2 border-t border-slate-100 text-sm">
                  <span className="text-slate-700">{tipoNombre(t)}</span>
                  <span className="font-bold tabular-nums">{dolares(m)}</span>
                </div>
              ))}
            </div>
          </Seccion>
        </div>
      )}

      {/* Nuevo gasto, flotante sobre las pestanas */}
      <button onClick={() => setRegistrando(true)}
        className="fixed right-4 z-20 bg-slate-900 text-white rounded-2xl px-4 py-3 text-[13px] font-bold shadow-lg press flex items-center gap-2"
        style={{ bottom: "calc(5.5rem + env(safe-area-inset-bottom))" }}>
        <span className="text-lg leading-none">+</span> Nuevo gasto
      </button>

      {/* Visor de recibo */}
      {fotoAbierta && (
        <div onClick={() => setFotoAbierta(null)}
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-4">
          <img src={fotoAbierta} alt="Recibo" className="max-w-full max-h-full object-contain rounded-lg" />
          <button onClick={() => setFotoAbierta(null)} aria-label="Cerrar"
            className="absolute top-4 right-4 w-10 h-10 rounded-full bg-white/15 text-white text-2xl leading-none grid place-items-center">
            ×
          </button>
        </div>
      )}
    </div>
  );
}

function QuienRecibe() {
  const [gente, setGente] = useState([]);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState("");

  const TIPOS = [
    ["visita", "Cada visita"],
    ["diario", "Diario"],
    ["semanal", "Semanal"],
  ];

  async function cargar() {
    const { data: admins } = await supabase.from("usuarios")
      .select("id, nombre").eq("activo", true).eq("rol", "admin").order("nombre");
    const { data: notis } = await supabase.from("notificaciones").select("usuario_id, tipo");
    setGente((admins || []).map((u) => ({
      ...u,
      tipos: new Set((notis || []).filter((n) => n.usuario_id === u.id).map((n) => n.tipo)),
    })));
  }
  useEffect(() => { cargar(); }, []);

  async function alternar(u, tipo) {
    const activo = u.tipos.has(tipo);
    setBusy(u.id + tipo); setErr("");

    const { error } = activo
      ? await supabase.from("notificaciones").delete()
          .eq("usuario_id", u.id).eq("tipo", tipo)
      : await supabase.from("notificaciones").insert({ usuario_id: u.id, tipo });

    setBusy(null);
    if (error) return setErr("No se pudo guardar: " + error.message);

    setGente((p) => p.map((x) => {
      if (x.id !== u.id) return x;
      const t = new Set(x.tipos);
      activo ? t.delete(tipo) : t.add(tipo);
      return { ...x, tipos: t };
    }));
  }

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4">
        <div className="font-semibold text-slate-900 mb-1">Quién recibe</div>
        <p className="text-xs text-slate-500 mb-3">
          Toca para prender o apagar. El cambio aplica de una, sin reinstalar nada.
        </p>
        {gente.map((u) => (
          <div key={u.id} className="flex items-center justify-between gap-2 py-2.5 border-t border-slate-100">
            <span className="font-medium text-slate-800 text-sm">{u.nombre}</span>
            <div className="flex gap-1.5 shrink-0">
              {TIPOS.map(([tipo, l]) => (
                <button key={tipo} onClick={() => alternar(u, tipo)} disabled={busy === u.id + tipo}
                  className={`text-xs px-2.5 py-1.5 rounded-md font-medium border ${
                    u.tipos.has(tipo)
                      ? "bg-slate-900 text-white border-slate-900"
                      : "bg-white text-slate-400 border-slate-300"}`}>
                  {l}
                </button>
              ))}
            </div>
          </div>
        ))}
        {gente.length === 0 && <p className="text-sm text-slate-400">Cargando...</p>}
        {err && <p className="text-sm text-red-600 mt-2">{err}</p>}
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 text-sm text-slate-600 space-y-2">
        <div className="font-semibold text-slate-900">Cuándo sale cada uno</div>
        <p><b>Cada visita:</b> al momento en que el vendedor la guarda.</p>
        <p><b>Diario:</b> de lunes a viernes a las 5:00 PM. Si no hubo visitas, no se manda.</p>
        <p><b>Semanal:</b> los viernes a las 5:15 PM, con la semana completa.</p>
        <p className="text-xs text-slate-400 pt-2 border-t border-slate-100">
          William y Josué siempre reciben su confirmación por visita y sus propios
          reportes con lo suyo. Eso no se apaga desde aquí.
        </p>
      </div>
    </div>
  );
}

/* -------------------------------------------------------- APP */
export default function App() {
  const [sesion, setSesion] = useState(undefined);
  const [user, setUser] = useState(null);
  const [clientes, setClientes] = useState([]);
  const [pueblos, setPueblos] = useState([]);
  const [visitas, setVisitas] = useState([]);
  const [tab, setTab] = useState("nueva");
  useEffect(() => { TAB_ACTUAL = tab; }, [tab]);
  const [preset, setPreset] = useState("hoy");
  const [desde, setDesde] = useState(rango("hoy")[0]);
  const [hasta, setHasta] = useState(rango("hoy")[1]);
  const [quien, setQuien] = useState("todos");
  const [buscar, setBuscar] = useState("");
  const [cargandoV, setCargandoV] = useState(true);
  const [soloPendientes, setSoloPendientes] = useState(false);
  const [vendedores, setVendedores] = useState([]);
  const [enVisita, setEnVisita] = useState(false);
  const [tick, setTick] = useState(0);
  const [masAbierto, setMasAbierto] = useState(false);

  const [recuperando, setRecuperando] = useState(false);
  const [motivo, setMotivo] = useState("");

  useEffect(() => {
    supabase.auth.getSession().then(async ({ data }) => {
      if (data.session && sesionVencida()) {
        await salir();
        setMotivo(`Pasaron ${DIAS_SESION} días desde la última vez. Entra otra vez con tu código.`);
        setSesion(null);
        return;
      }
      setSesion(data.session);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((evento, s) => {
      if (evento === "PASSWORD_RECOVERY") setRecuperando(true);
      setSesion(s);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!sesion) { setUser(null); return; }
    (async () => {
      const { data } = await supabase.from("usuarios").select("*").eq("id", sesion.user.id).single();
      setUser(data);
      // Todos arrancan en el inicio (formulario), salvo que vengan del boton
      // "Actualizar": en ese caso se vuelve a la pestana donde estaban.
      const volverA = leer(K_TAB_VOLVER);
      if (volverA) { borrar(K_TAB_VOLVER); setTab(volverA); } else setTab("nueva");
      if (data?.rol === "admin") {
        // vendedores + cualquier admin que tambien corra ruta (como Alejandro)
        const { data: v } = await supabase.from("usuarios")
          .select("id,nombre,rol").eq("activo", true).order("nombre");
        setVendedores((v || []).filter((u) => u.rol === "vendedor" || u.id === sesion.user.id));
      }
    })();
  }, [sesion]);

  const cargarClientes = async () => {
    const { data } = await supabase.from("clientes")
      .select("id,nombre,pueblo_id,pueblos(nombre)").eq("activo", true).order("nombre");
    setClientes(data || []);
  };

  useEffect(() => {
    if (!user) return;
    cargarClientes();
    supabase.from("pueblos").select("*").order("nombre").then(({ data }) => setPueblos(data || []));
  }, [user]);

  const cargarVisitas = async () => {
    if (!user) return;
    setCargandoV(true);
    let q = supabase.from("v_visitas").select("*").gte("fecha", desde).lte("fecha", hasta)
      .order("fecha", { ascending: false }).order("created_at", { ascending: false });
    if (user.rol === "vendedor") q = q.eq("vendedor_id", user.id);
    else if (quien !== "todos") q = q.eq("vendedor_id", quien);
    if (soloPendientes) q = q.is("revisada_at", null);
    const { data } = await q;
    const lista = data || [];

    // fotos de las visitas cargadas, con URL firmada de 1 hora
    if (lista.length) {
      const { data: fs } = await supabase
        .from("visita_fotos").select("visita_id, path")
        .in("visita_id", lista.map((v) => v.id));

      if (fs?.length) {
        const { data: urls } = await supabase.storage
          .from("visitas").createSignedUrls(fs.map((f) => f.path), 3600);
        const porVisita = {};
        (urls || []).forEach((u, i) => {
          if (u.error) return;
          const vid = fs[i].visita_id;
          (porVisita[vid] = porVisita[vid] || []).push(u.signedUrl);
        });
        lista.forEach((v) => { v.fotos = porVisita[v.id] || []; });
      }
    }
    setVisitas(lista);
    setCargandoV(false);
  };

  useEffect(() => { cargarVisitas(); }, [user, desde, hasta, quien, soloPendientes]);

  if (sesion === undefined) return <div className="min-h-screen grid place-items-center text-slate-400">Cargando…</div>;
  if (recuperando) return <CodigoNuevo onListo={() => setRecuperando(false)} />;
  if (!sesion) return <Login motivo={motivo} />;
  if (!user) return <div className="min-h-screen grid place-items-center text-slate-400">Cargando perfil…</div>;

  const esAdmin = user.rol === "admin";
  const tabs = esAdmin
    ? [["nueva", "Inicio"], ["visitas", "Visitas"], ["stats", "Resumen"], ["gastos", "Gastos"], ["mas", "Más"]]
    : [["nueva", "Inicio"], ["visitas", "Mis visitas"], ["stats", "Mis números"], ["gastos", "Gastos"]];
  const extras = [["clientes", "Clientes"], ["correos", "Correos"]];
  const tabActiva = (k) => k === "mas" ? extras.some(([e]) => e === tab) : tab === k;
  const verTabs = !(tab === "nueva" && enVisita);

  const enLista = tab === "visitas" || tab === "stats";
  // Pendientes de revisar dentro de lo cargado (antes este contador nunca se llenaba)
  const pendientes = visitas.filter((v) => esVisita(v) && !v.revisada).length;
  const tituloTab = { visitas: esAdmin ? "Visitas" : "Mis visitas", stats: esAdmin ? "Resumen" : "Mis números",
    gastos: "Gastos", clientes: "Clientes", correos: "Correos" }[tab];
  const visitasFiltradas = buscar.trim()
    ? visitas.filter((v) => fold(v.cliente + " " + v.pueblo).includes(fold(buscar.trim())))
    : visitas;

  return (
    <div className="min-h-screen bg-slate-100">
      <style>{MOTION_CSS}</style>
      <header className="bg-slate-900 text-white sticky top-0 z-30">
        <div className="max-w-2xl mx-auto px-4 pt-3.5 pb-3.5">
          <div className="flex justify-between items-center">
            <div>
              <div className="font-bold text-[17px] tracking-tight">{tituloTab || `Hola, ${user.nombre?.split(" ")[0]}`}</div>
              <div className="text-[11px] text-slate-400">
                {tituloTab ? `${user.nombre?.split(" ")[0]} · ${esAdmin ? "Admin" : "Vendedor"}` : (esAdmin ? "Admin" : "Vendedor")}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={actualizarApp} title={`Actualizar · ${APP_VERSION}`} aria-label="Actualizar"
                className="w-9 h-9 rounded-[10px] bg-white/10 grid place-items-center text-slate-300 press">
                <IconMini k="refresh" className="w-[18px] h-[18px]" />
              </button>
              <button onClick={async () => { await salir(); setSesion(null); setUser(null); }} aria-label="Salir"
                className="w-9 h-9 rounded-[10px] bg-white/10 grid place-items-center text-slate-300 press">
                <IconMini k="salir" className="w-[18px] h-[18px]" />
              </button>
            </div>
          </div>
          {enLista && (
            <div className="mt-3.5">
              <Filtros oscuro preset={preset} setPreset={setPreset} desde={desde} hasta={hasta}
                setDesde={setDesde} setHasta={setHasta} />
            </div>
          )}
        </div>
      </header>

      <main key={tab} className={`max-w-2xl mx-auto p-4 anim-fade ${verTabs ? "pb-28" : ""}`}>
        {tab === "nueva" && (
          <NuevaVisita user={user} clientes={clientes} pueblos={pueblos} tick={tick} onActiva={setEnVisita}
            onGuardado={() => { cargarVisitas(); setTick((t) => t + 1); }} />
        )}

        {enLista && (
          <>
            {tab === "visitas" && (
              <div className="flex gap-2 mb-1">
                <label className="flex-1 min-w-0 flex items-center gap-2 bg-white rounded-xl px-3 py-2.5 text-[13px]">
                  <IconMini k="buscar" className="w-4 h-4 text-slate-400 shrink-0" />
                  <input type="search" value={buscar} onChange={(e) => setBuscar(e.target.value)}
                    placeholder="Buscar" className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-slate-400" />
                </label>
                {esAdmin && (
                  <button onClick={() => setSoloPendientes((p) => !p)}
                    className={`rounded-xl px-3 py-2.5 text-[13px] font-semibold whitespace-nowrap press ${
                      soloPendientes ? "bg-amber-50 text-amber-900" : "bg-white text-slate-700"}`}>
                    Por revisar {(soloPendientes ? visitas.length : pendientes) > 0 && (
                      <b className="text-amber-700">{soloPendientes ? visitas.length : pendientes}</b>)}
                  </button>
                )}
              </div>
            )}
            {esAdmin && (
              <div className={`relative ${tab === "visitas" ? "mb-4" : "mb-4"}`}>
                <select value={quien} onChange={(e) => setQuien(e.target.value)}
                  className="w-full appearance-none bg-white rounded-xl pl-3 pr-9 py-2.5 text-[13px] font-semibold text-slate-700">
                  <option value="todos">Todos los vendedores</option>
                  {vendedores.map((v) => <option key={v.id} value={v.id}>{v.nombre}</option>)}
                </select>
                <IconMini k="chevron" className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            )}
            {tab === "visitas" ? (
              <div key={`${desde}|${hasta}|${quien}|${soloPendientes}|${buscar.trim() ? 1 : 0}`} className="anim-fade">
                <ListaVisitas esAdmin={esAdmin} desde={desde} hasta={hasta} visitas={visitasFiltradas}
                  agrupar={preset !== "mes" && !buscar.trim()} onCambio={cargarVisitas} cargando={cargandoV && !visitas.length} />
              </div>
            ) : (
              <div key={`${desde}|${hasta}|${quien}`} className="anim-fade">
                <Stats visitas={visitas} desde={desde} hasta={hasta}
                  vendedorId={esAdmin ? (quien !== "todos" ? quien : null) : user.id}
                  verVendedores={esAdmin && quien === "todos"}
                  onVendedor={(id) => { setQuien(id); window.scrollTo(0, 0); }} />
              </div>
            )}
          </>
        )}

        {tab === "gastos" && (
          <ListaGastos user={user} esAdmin={esAdmin} vendedores={vendedores} />
        )}

        {tab === "clientes" && (
          <Clientes clientes={clientes} pueblos={pueblos} recargar={cargarClientes} />
        )}

        {tab === "correos" && esAdmin && <QuienRecibe />}
      </main>

      {verTabs && (
        <nav className="fixed bottom-0 left-0 right-0 z-30 bg-white border-t border-slate-200"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
          <div className={`max-w-2xl mx-auto grid ${tabs.length === 5 ? "grid-cols-5" : "grid-cols-4"}`}>
            {tabs.map(([k, l]) => (
              <button key={k}
                onClick={() => k === "mas" ? setMasAbierto(true) : setTab(k)}
                className={`h-16 flex flex-col items-center justify-center gap-1 text-xs ${
                  tabActiva(k) ? "text-slate-900 font-bold" : "text-slate-500 font-semibold"}`}>
                <IconTab k={k} />
                {l}
              </button>
            ))}
          </div>
        </nav>
      )}

      {masAbierto && (
        <div className="fixed inset-0 z-40 bg-black/40 flex items-end anim-fade" onClick={() => setMasAbierto(false)}>
          <div className="w-full max-w-2xl mx-auto bg-white rounded-t-2xl p-4 space-y-2 anim-sheet"
            style={{ paddingBottom: "calc(1rem + env(safe-area-inset-bottom))" }}
            onClick={(e) => e.stopPropagation()}>
            <div className="text-xs font-semibold text-slate-600 uppercase tracking-wider px-1 pb-1">Más</div>
            {extras.map(([k, l]) => (
              <button key={k} onClick={() => { setTab(k); setMasAbierto(false); }}
                className={`w-full text-left px-4 py-3.5 rounded-xl font-semibold ${
                  tab === k ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-900"}`}>
                {l}
              </button>
            ))}
            <button onClick={() => setMasAbierto(false)}
              className="w-full py-3 text-slate-500 font-semibold">Cerrar</button>
          </div>
        </div>
      )}
    </div>
  );
}
