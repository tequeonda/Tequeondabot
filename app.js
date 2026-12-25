const express = require("express");
const axios = require("axios");
require("dotenv").config();

const app = express();
app.use(express.json());

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const GRAPH_VERSION = process.env.GRAPH_VERSION || "v23.0";
const PORT = process.env.PORT || 3000;

// =====================================================================
// DATOS DE LAS SUCURSALES
// Se leen de https://tequeonda.com.ar/sucursales.json (el mismo archivo
// que usa la página tequeonda.com.ar/pedir). Si cambia un link, un
// horario o un barrio, se edita SOLO ese archivo en la web: el bot lo
// vuelve a leer cada 10 minutos. Si la web no responde, usa la copia
// local sucursales.json que está en este repo.
// =====================================================================
const CONFIG_URL = process.env.CONFIG_URL || "https://tequeonda.com.ar/sucursales.json";
const CONFIG_TTL_MS = 10 * 60 * 1000;
let config = require("./sucursales.json");
let configLeida = 0;

async function getConfig() {
  if (Date.now() - configLeida < CONFIG_TTL_MS) return config;
  try {
    const { data } = await axios.get(CONFIG_URL, { timeout: 4000 });
    if (data && Array.isArray(data.sucursales) && data.sucursales.length) config = data;
  } catch (e) {
    console.error("⚠️ No pude leer sucursales.json de la web, uso la copia local:", e.message);
  }
  configLeida = Date.now();
  return config;
}

// =====================================================================
// HORARIOS (hora de Buenos Aires)
// =====================================================================
const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

function ahoraBA() {
  const f = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Argentina/Buenos_Aires" }));
  const dd = n => String(n).padStart(2, "0");
  return { dia: f.getDay(), min: f.getHours() * 60 + f.getMinutes(),
    fecha: `${f.getFullYear()}-${dd(f.getMonth() + 1)}-${dd(f.getDate())}` };
}

// =====================================================================
// HORARIOS ESPECIALES DE FIESTAS (Antonio, 24/12/2026)
// Esos días el horario de cada local se reemplaza por este. Pasado el cierre,
// el bot avisa que ese día se atendió hasta esa hora y ofrece el otro local
// si sigue abierto. Las fechas ya pasadas no hacen nada: se apaga solo.
// =====================================================================
const ESPECIALES = {
  "2026-12-24": { nombre: "Nochebuena", bonpland: ["11:00", "15:00"], "humberto-primo": ["18:00", "21:50"] },
  "2026-12-31": { nombre: "Fin de Año", bonpland: ["11:00", "15:00"], "humberto-primo": ["18:00", "21:50"] },
};
const especialHoy = (suc, ahora = ahoraBA()) => {
  const e = ESPECIALES[ahora.fecha];
  return e && e[suc.id] ? { nombre: e.nombre, h: e[suc.id] } : null;
};
// Ya cerró por el horario especial de hoy
const cerroEspecial = (suc, ahora = ahoraBA()) => {
  const e = especialHoy(suc, ahora);
  return !!e && ahora.min >= aMin(e.h[1]);
};
const aMin = hhmm => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const horaTxt = hhmm => {
  if (hhmm === "24:00" || hhmm === "00:00") return "00";
  const [h, m] = hhmm.split(":");
  return m === "00" ? String(Number(h)) : `${Number(h)}:${m}`;
};

// Devuelve { abierto, texto } para mostrar al cliente
function estado(suc, ahora = ahoraBA()) {
  const esp = especialHoy(suc, ahora);
  if (esp) {
    const [a, c] = esp.h;
    if (ahora.min >= aMin(c)) return { abierto: false, texto: `🔴 Hoy (${esp.nombre}) atendimos hasta las ${horaTxt(c)} hs` };
    if (ahora.min >= aMin(a)) return { abierto: true, texto: `🟢 Abierto ahora · hoy (${esp.nombre}) hasta las ${horaTxt(c)} hs` };
    return { abierto: false, texto: `🔴 Cerrado ahora · hoy (${esp.nombre}) abre de ${horaTxt(a)} a ${horaTxt(c)} hs` };
  }
  const hoy = suc.horarios[String(ahora.dia)];
  if (hoy && ahora.min >= aMin(hoy[0]) && ahora.min < aMin(hoy[1])) {
    return { abierto: true, texto: `🟢 Abierto ahora (hasta las ${horaTxt(hoy[1])} hs)` };
  }
  // Buscar la próxima apertura
  for (let i = 0; i < 7; i++) {
    const d = (ahora.dia + i) % 7;
    const h = suc.horarios[String(d)];
    if (!h) continue;
    if (i === 0 && ahora.min >= aMin(h[0])) continue; // hoy ya pasó
    const cuando = i === 0 ? "hoy" : i === 1 ? "mañana" : `el ${DIAS[d]}`;
    return { abierto: false, texto: `🔴 Cerrado ahora · abre ${cuando} a las ${horaTxt(h[0])} hs` };
  }
  return { abierto: false, texto: "🔴 Cerrado ahora" };
}

// =====================================================================
// UTILIDADES
// =====================================================================
const normalizar = t => (t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();

// Toma la opción numérica de respuestas como "1", "1️⃣", " 2 ", "opción 3"
function opcion(texto) {
  const t = normalizar(texto);
  const m = t.match(/^(?:opcion\s*)?(\d)(?:️?⃣)?$/);
  return m ? m[1] : null;
}

function formatearNumero(numero) {
  numero = numero.replace(/\D/g, "");
  if (numero.startsWith("549")) numero = "54" + numero.slice(3);
  return numero;
}

function sucursalPorBarrio(cfg, barrio) {
  const b = normalizar(barrio);
  return cfg.sucursales.find(s => s.barrios_delivery.some(z => b.includes(normalizar(z))));
}

// Nombre con barrio y referencia: "Humberto Primo (Constitución, a 50 m de Av. Entre Ríos)"
// Link para mostrar en el texto: sin "https://" ni "www." (WhatsApp igual lo hace tocable)
const ver = u => String(u || "").replace(/^https?:\/\//, "").replace(/^www\./, "");

const nombreLargo = s => `${s.nombre} (${s.barrio}${s.referencia ? `, ${s.referencia}` : ""})`;

// Datos de la app (vienen de sucursales.json; si faltan, estos valores)
function datosApp(cfg) {
  const a = cfg.app || {};
  return {
    url: a.url || "https://tequeonda.com.ar/app",
    dobles: Array.isArray(a.puntos_dobles) ? a.puntos_dobles.map(Number) : [],
    promo: a.promo_anuncio || "",
  };
}

function lineaDobles(cfg, ahora = ahoraBA()) {
  const { dobles } = datosApp(cfg);
  if (dobles.includes(ahora.dia)) return `\n🔥 Hoy ${DIAS[ahora.dia]}: *TequePuntos dobles* en la app.`;
  if (dobles.length) {
    const dias = dobles.map(d => DIAS[d]).join(" y ");
    return `\n⭐ ${dias[0].toUpperCase() + dias.slice(1)}: puntos dobles en la app.`;
  }
  return "";
}

// ¿El mensaje viene de un anuncio de Instagram o Facebook?
// Meta manda "referral" en el primer mensaje de un anuncio que abre WhatsApp.
function vieneDeAnuncio(msg, texto) {
  if (msg && msg.referral) return true;
  const t = normalizar(texto);
  return /\b(anuncio|publicidad|vi la promo|vi el aviso)\b/.test(t);
}

// Qué local corresponde a cada anuncio de Meta (id del anuncio → id del local).
// Si sucursales.json trae un objeto "anuncios" con el mismo formato, se suma a este.
const ANUNCIOS = {
  "120251914653130459": "humberto-primo",
  "120251914417250459": "bonpland",
};
function localDeAnuncio(cfg, msg, texto) {
  const mapa = { ...ANUNCIOS, ...(cfg.anuncios || {}) };
  const r = msg && msg.referral;
  let id = r && mapa[String(r.source_id || "")];
  if (!id) {
    // Si no conocemos el anuncio, por el texto del aviso o del mensaje ("...en Bonpland")
    const t = normalizar(`${r ? `${r.headline || ""} ${r.body || ""}` : ""} ${texto || ""}`);
    const s = cfg.sucursales.find(x => t.includes(normalizar(x.nombre).split(" ")[0]) || t.includes(normalizar(x.barrio)));
    id = s && s.id;
  }
  return cfg.sucursales.find(s => s.id === id) || null;
}

// Link al WhatsApp del local con el mensaje ya escrito
const waLocal = (s, texto) => `https://wa.me/${s.whatsapp}?text=${encodeURIComponent(texto)}`;

// Sin signos ni emojis, para comparar palabras
const palabras = t => normalizar(t).replace(/[^a-z0-9ñ ]+/g, " ").split(/\s+/).filter(Boolean);

// "hola", "buenas noches", "hola qué tal": saludo sin pregunta
const SALUDO = new Set(["hola", "holaa", "holaaa", "holis", "buenas", "buenos", "buen", "dia", "dias", "tardes", "noches",
  "que", "tal", "como", "estas", "estan", "hi", "hello", "menu", "inicio", "cancelar", "cancel", "0"]);
const esSaludo = t => { const p = palabras(t); return p.length > 0 && p.length <= 5 && p.every(w => SALUDO.has(w)); };

// "gracias", "ok", "dale": no hace falta pasarlo al local
const GRACIAS = new Set(["gracias", "muchas", "mil", "ok", "oka", "okey", "dale", "listo", "genial", "perfecto", "joya", "buenisimo", "bueno"]);
const esGracias = t => { const p = palabras(t); return p.length > 0 && p.length <= 4 && p.every(w => GRACIAS.has(w)); };

// ¿Es una pregunta? (con "?" o empieza como pregunta: "Tenes Seven Up")
const esPregunta = (original, t) => original.includes("?") ||
  /^(tenes|tienen|tiene|hay|cuant|cuando|donde|como|hacen|aceptan|puedo|se puede|venden|abren|quiero|quisiera|necesito|me (pueden|podes|das)|consulta|pregunta)/.test(t);

// "Juan B. Justo al 3000", "Av. Corrientes 1234"
const pareceDireccion = t => /\b(al|av|avenida|calle|esquina)\b.*\d{2,}|[a-z]{4,}\.?\s+\d{3,5}\b/.test(normalizar(t));

const esPrecio = t => /precio|\bcarta\b|cuanto (sale|salen|cuesta|cuestan|esta|estan)|\bvalor/.test(t);
const esDelivery = t => /deli[bv]e?r[iy]|delivey|\benvio|\benvian|\bllevan\b|\bmandan\b|\breparten\b/.test(t);
// Solo si pide mayorista de verdad (no si la palabra aparece dentro de otra pregunta)
const esMayorista = t => (t.length <= 25 && /mayor|catering/.test(t)) ||
  /\b(al por mayor|por mayor|catering|para revender|reventa|precio mayorista|soy mayorista|venta mayorista|compra mayorista)\b/.test(t);

// =====================================================================
// ENVÍO PROPIO: EL LOCAL COTIZA CON LA DIRECCIÓN EXACTA (Antonio, 22/12/2026)
// El bot NO dice precio de envío: en días de mucha demanda las apps de envío
// (Uber, Cabify) cobran mucho más y el cliente ya habría visto un número.
// El bot pide la dirección exacta y arma el mensaje para el WhatsApp del local,
// que cotiza el envío en el momento. No mandamos a Rappi ni PedidosYa.
// Esta tabla sirve solo para saber de qué local sale el envío si el cliente
// escribe su barrio. "alias": palabras (sin tildes, en minúscula) para reconocerlo.
// Si sucursales.json trae "envios" con el mismo formato, reemplaza esta tabla.
// =====================================================================
const ENVIOS = {
  bonpland: [
    { barrio: "Palermo Soho/Hollywood", alias: ["soho", "hollywood", "palermo viejo", "plaza serrano"] },
    { barrio: "Colegiales", alias: ["colegiales"] },
    { barrio: "Palermo Botánico", alias: ["botanico", "plaza italia"] },
    { barrio: "Las Cañitas", alias: ["canitas"] },
    { barrio: "Chacarita", alias: ["chacarita"] },
    { barrio: "Villa Crespo", alias: ["villa crespo"] },
    { barrio: "Belgrano", alias: ["belgrano"] },
    { barrio: "Almagro / Caballito", alias: ["almagro", "caballito"] },
    { barrio: "Palermo Chico", alias: ["palermo chico", "barrio parque"] },
  ],
  "humberto-primo": [
    { barrio: "Constitución", alias: ["constitucion"] },
    { barrio: "San Cristóbal", alias: ["san cristobal"] },
    { barrio: "Congreso", alias: ["congreso"] },
    { barrio: "San Telmo", alias: ["san telmo"] },
    { barrio: "Parque Patricios", alias: ["patricios"] },
    { barrio: "Once", alias: ["once", "miserere"] },
    { barrio: "Monserrat / Centro", alias: ["monserrat", "montserrat", "microcentro", "plaza de mayo"] },
    { barrio: "Barracas", alias: ["barracas"] },
    { barrio: "Boedo / Puerto Madero", alias: ["boedo", "puerto madero"] },
  ],
};
const enviosDe = (cfg, s) => ((cfg.envios && cfg.envios[s.id]) || ENVIOS[s.id] || []);
const pesos = n => "$" + Number(n).toLocaleString("es-AR");

// Busca el barrio escrito en la tabla de un local. Devuelve { s, i, z } o null.
function barrioEscrito(cfg, texto, s = null) {
  const t = ` ${normalizar(texto).replace(/[^a-z0-9ñ ]+/g, " ")} `;
  const hits = [];
  for (const suc of s ? [s] : cfg.sucursales) {
    enviosDe(cfg, suc).forEach((z, i) => {
      if ((z.alias || []).some(a => t.includes(` ${a} `))) hits.push({ s: suc, i, z });
    });
  }
  return hits.length === 1 ? hits[0] : null;
}

// Promo del anuncio: nombre y precio (de "Cena Pa´2: ... a $19.900, ...")
function promoAnuncio(cfg) {
  const p = datosApp(cfg).promo;
  const m = p.match(/\$\s?([\d.]+)/);
  const precio = m ? Number(m[1].replace(/\./g, "")) : 0;
  return { nombre: /cena pa/i.test(p) ? "Cena pa' 2" : (p.split(":")[0] || "Promo"), precio };
}

// =====================================================================
// BOTONES (ids fijos: funcionan aunque la conversación haya vencido)
// =====================================================================
const B = {
  app: { id: "app", title: "🛍️ Pedir en la app" },
  delivery: { id: "delivery", title: "🛵 Delivery" },
  local: { id: "local", title: "💬 Hablar con local" },
  menu: { id: "menu", title: "🔙 Volver al inicio" },
  envio: { id: "delivery", title: "🛵 Quiero envío" },
  retiro: { id: "app", title: "🏪 La retiro yo" },
  pedir: { id: "pedir", title: "✅ Hacer el pedido" },
  promos: { id: "promos", title: "🛍️ Promos en la app" },
};
const botonLocal = s => ({ id: `local_${s.id}`, title: `📍 ${s.barrio}`.slice(0, 20) });
const botonZona = s => ({ id: `zona_${s.id}`, title: `🛵 Por ${s.barrio}`.slice(0, 20) });

// =====================================================================
// TEXTOS
// =====================================================================
function lineasLocales(cfg) {
  return cfg.sucursales.map(s => `📍 *${nombreLargo(s)}*\n      ${estado(s).texto}`).join("\n");
}

function textoBienvenida(cfg) {
  return `👋 ¡Hola! Bienvenido/a a *Teque Onda* 🇻🇪🧀

🛍️ *Pedí en la app*: elegís, retirás en el local sin esperar y sumás TequePuntos (1 punto cada $100).${lineaDobles(cfg)}

${lineasLocales(cfg)}

Elegí una opción 👇
💬 ¿Tenés una pregunta? Escribila y te paso con el local.`;
}

// s: el local del anuncio (si lo sabemos)
function textoAnuncio(cfg, s) {
  const { promo } = datosApp(cfg);
  const donde = s
    ? `🛵 Te la mandamos a tu casa o la retirás en *${nombreLargo(s)}*.${lineaDobles(cfg)}\n${estado(s).texto}`
    : `🛵 Te la mandamos a tu casa o la retirás en el local.${lineaDobles(cfg)}\n\n${lineasLocales(cfg)}`;
  return `👋 ¡Hola! Gracias por escribirnos desde el anuncio 🙌
${promo ? `\n🔥 ${promo}\n` : ""}
${donde}

¿Cómo la querés? 👇
💬 ¿Tenés otra pregunta? Escribila y te paso con el local.`;
}

function textoPrecios(cfg) {
  const { promo } = datosApp(cfg);
  return `💲 Acá tenés el menú con todos los precios. Pedís ahí mismo y retirás en el local.${promo ? `\n\n🔥 ${promo}` : ""}${lineaDobles(cfg)}`;
}

function textoApp(cfg) {
  return `🛍️ *Pedí en la app de Teque Onda*

1️⃣ Elegí tu combo
2️⃣ Armalo a tu gusto
3️⃣ Elegí el local y la hora: pagás al retirar (efectivo, tarjeta o MercadoPago)
4️⃣ Sumá TequePuntos: con 100 te llevás una salsa gratis${lineaDobles(cfg)}

Se abre en el navegador, sin descargar nada 👇`;
}

function textoLocal(s) {
  return `📍 *Teque Onda ${s.nombre}*
${s.direccion}, ${s.barrio}${s.referencia ? ` (${s.referencia})` : ""}
⏰ ${s.horario_texto}
${estado(s).texto}

💬 WhatsApp del local: wa.me/${s.whatsapp}
📞 ${s.telefono}
🗺️ Cómo llegar: ${ver(s.maps_corto || s.maps)}`;
}

function textoMayorista(cfg) {
  return `🧾 *Mayoristas y catering*

Tequeños, pastelitos y empanadas congelados para bares, restaurantes, catering y eventos, con precios por volumen.

👉 Info y precios: ${ver(cfg.mayorista.url)}
💬 WhatsApp mayorista: wa.me/${cfg.mayorista.whatsapp}`;
}

// =====================================================================
// ESTADO DE CADA CONVERSACIÓN (en memoria; se reinicia a los 30 min)
// =====================================================================
const userState = {};
const VENCE_MS = 30 * 60 * 1000;
// Guarda el paso y se acuerda del local (del anuncio, la zona o el local elegido)
const guardar = (from, step, extra = {}) => {
  const prev = userState[from] || {};
  userState[from] = { step, t: Date.now(), local: prev.local, promo: prev.promo, d: prev.d, ...extra };
};

// Eligió un local que hoy ya cerró por el horario especial: se lo decimos claro
// y, si el otro local sigue abierto, se lo ofrecemos (con su consulta, si tenía).
async function avisoEspecial(from, cfg, s, consulta = null) {
  const ahora = ahoraBA();
  const esp = especialHoy(s, ahora);
  // El otro local sirve si está abierto ahora o si abre más tarde hoy
  const sirve = x => {
    const ex = especialHoy(x, ahora);
    return ex ? ahora.min < aMin(ex.h[1]) : estado(x, ahora).abierto;
  };
  const otro = cfg.sucursales.find(x => x.id !== s.id && sirve(x));
  console.log(`🎄 Aviso ${esp.nombre} ${s.id} → ${from}`);
  const arriba = `🎄 ¡Gracias por escribirnos! Hoy, por ${esp.nombre}, *${s.nombre}* atendió hasta las ${horaTxt(esp.h[1])} hs, así que ya no estamos tomando pedidos ahí.`;
  if (!otro) {
    guardar(from, "fin");
    return sendMessage(from, `${arriba}

Hoy ya cerramos los dos locales. ¡Felices fiestas! 🙌`);
  }
  const eo = especialHoy(otro, ahora);
  const cuando = !eo ? "está abierto"
    : estado(otro, ahora).abierto ? `está abierto hasta las ${horaTxt(eo.h[1])} hs`
    : `abre hoy de ${horaTxt(eo.h[0])} a ${horaTxt(eo.h[1])} hs`;
  guardar(from, consulta ? "elegir_para_consulta" : "fin", consulta ? { consulta } : {});
  return sendButtons(from,
    `${arriba}

📍 *${nombreLargo(otro)}* ${cuando}: podés retirar ahí o pedir envío.${consulta ? " Si tocás el botón del local, tu mensaje ya va escrito." : ""}

¡Felices fiestas! 🙌`,
    [botonZona(otro), botonLocal(otro), B.menu]);
}

async function bienvenida(from, cfg, deAnuncio = false, s = null) {
  guardar(from, "inicio", { ...(s ? { local: s.id } : {}), promo: deAnuncio || undefined, d: undefined });
  return deAnuncio
    ? sendButtons(from, textoAnuncio(cfg, s), [B.envio, B.retiro, B.local])
    : sendButtons(from, textoBienvenida(cfg), [B.app, B.delivery, B.local]);
}

async function mandarPrecios(from, cfg) {
  guardar(from, "fin");
  console.log(`💲 Precios → ${from}`);
  return sendLink(from, textoPrecios(cfg), "📋 Menú y precios", datosApp(cfg).url);
}

// Le pasa al cliente un botón que abre el WhatsApp del local con su mensaje ya escrito
async function pasarAlLocal(from, cfg, s, mensaje, intro) {
  if (cerroEspecial(s)) return avisoEspecial(from, cfg, s, mensaje);
  guardar(from, "fin", { local: s.id });
  console.log(`💬 Al local ${s.id} → ${from}`);
  const st = estado(s);
  const aviso = st.abierto ? "" : `\n\n${st.texto}: te contestan apenas abran.`;
  return sendLink(from, `${intro}${aviso}`, "Escribirle al local", waLocal(s, `Hola, vengo del bot de WhatsApp. ${mensaje}`));
}

// Pregunta o dirección que el bot no sabe responder: la pasa al local.
// tipo "envio": lo que escribió es una dirección.
async function consultaAlLocal(from, cfg, st, textoOriginal, tipo = "pregunta") {
  const s = st && st.local && cfg.sucursales.find(x => x.id === st.local);
  const t = textoOriginal.trim().replace(/\s+/g, " ").slice(0, 300);
  const corto = t.length > 60 ? `${t.slice(0, 57)}...` : t;
  const mensaje = tipo === "envio" ? `Quiero un envío a ${t}. ¿Cuánto sale?` : t;
  if (!s) {
    guardar(from, "elegir_para_consulta", { consulta: mensaje, tipo });
    const intro = tipo === "envio" ? `🛵 ¡Te lo podemos enviar a *${corto}*!` : "💬 Eso te lo responde el local.";
    return sendButtons(from,
      `${intro}\n\n¿Qué local te queda más cerca? Te paso con ese y tu mensaje ya va escrito 👇\n\n${cfg.sucursales.map(x => `📍 *${nombreLargo(x)}*\n      ${x.direccion}`).join("\n")}`,
      cfg.sucursales.slice(0, 3).map(botonLocal));
  }
  const intro = tipo === "envio"
    ? `🛵 ¡Te lo podemos enviar a *${corto}*!\nTe paso con el local de *${nombreLargo(s)}* para que te digan cuánto sale el envío. Tocá el botón: el mensaje ya va escrito.`
    : `💬 Eso te lo confirma el local de *${nombreLargo(s)}* 👇\nTocá el botón: tu pregunta ya va escrita.`;
  return pasarAlLocal(from, cfg, s, mensaje, intro);
}

// Botón "Hablar con local": si ya sabemos el local, directo a su WhatsApp
async function hablarConLocal(from, cfg, st) {
  const s = st && st.local && cfg.sucursales.find(x => x.id === st.local);
  if (!s) return elegirLocal(from, cfg);
  return pasarAlLocal(from, cfg, s, "Tengo una consulta.",
    `💬 Te paso con el local de *${nombreLargo(s)}*.\nTocá el botón y escribile tu consulta.`);
}

async function mandarApp(from, cfg) {
  guardar(from, "fin");
  return sendLink(from, textoApp(cfg), "Abrir la app", datosApp(cfg).url);
}

// Delivery: si sabemos el local, pedimos la dirección exacta; si no, primero el local
async function preguntarBarrio(from, cfg, st) {
  const s = st && st.local && cfg.sucursales.find(x => x.id === st.local);
  if (s) return preguntarDir(from, cfg, s);
  guardar(from, "zona");
  return sendButtons(from,
    `🛵 ¡Sí, hacemos envío!\n\n¿Qué local te queda más cerca? 👇\n\n${cfg.sucursales.map(x => `📍 *${nombreLargo(x)}*\n      ${x.direccion}`).join("\n")}`,
    cfg.sucursales.slice(0, 3).map(botonZona));
}

// Pide la dirección exacta. No decimos precio: el local lo cotiza en el momento.
async function preguntarDir(from, cfg, s, intro = "") {
  if (cerroEspecial(s)) return avisoEspecial(from, cfg, s);
  guardar(from, "dir", { local: s.id, d: {} });
  const st = userState[from];
  const p = promoAnuncio(cfg);
  const promo = st.promo && p.precio ? `\n\n🍽️ ${p.nombre}: ${pesos(p.precio)} (vienen 2 salsas).` : "";
  return sendButtons(from,
    `${intro || `🛵 ¡Sí, hacemos envío desde *${nombreLargo(s)}*!`}${promo}

📍 Pasanos tu *dirección exacta*: calle, número, piso y depto, y el barrio o una referencia.
Ejemplo: Gorriti 5200, piso 3, depto B, Palermo

💬 El envío te lo cotiza el local en el momento, según tu dirección 🛵`,
    [B.promos, B.menu]);
}

async function preguntarPedido(from) {
  guardar(from, "pedido");
  return sendMessage(from, "🍽️ ¿Qué te gustaría pedir? Escribilo (por ejemplo: Mix 12 Power).");
}

async function preguntarNombre(from) {
  guardar(from, "nombre");
  return sendMessage(from, "👤 ¿A nombre de quién?");
}

// Resumen y botón que abre el WhatsApp del local con el pedido completo ya escrito.
// El teléfono no lo pedimos: el local lo ve porque el cliente escribe desde su número.
async function resumenPedido(from, cfg, st) {
  const s = cfg.sucursales.find(x => x.id === st.local);
  const d = st.d || {};
  if (!s || !d.dir) return bienvenida(from, cfg);
  if (cerroEspecial(s)) return avisoEspecial(from, cfg, s);
  guardar(from, "resumen");
  const p = promoAnuncio(cfg);
  const conPromo = st.promo && p.precio && !d.pedido;
  const lineas = conPromo
    ? `🍽️ ${p.nombre}: ${pesos(p.precio)}`
    : `🍽️ ${d.pedido}`;
  const datos = `👤 Nombre: ${d.nombre}\n📍 Dirección: ${d.dir}`;
  const alLocal = `Hola, vengo ${st.promo ? "del anuncio" : "del bot de WhatsApp"} 🙌 Quiero hacer este pedido con envío:\n\n${lineas}\n\n${datos}\n\n¿Me confirman y me pasan cuánto sale el envío? Gracias.`;
  const est = estado(s);
  const aviso = est.abierto ? "" : `\n\n${est.texto}: te confirman apenas abran.`;
  console.log(`🛵 Pedido con envío listo → ${from} (${s.id})`);
  return sendLink(from,
    `¡Listo, ${d.nombre}! Revisá tu pedido 👇\n\n${lineas}\n${datos}\n\nTocá el botón y mandale el pedido al local: ya va escrito. El local te cotiza el envío en el momento y coordina la moto.${aviso}\n\n¿Algo está mal? Escribí *corregir*.`,
    "Enviar pedido", waLocal(s, alLocal));
}

async function mandarPromos(from, cfg, st) {
  const s = st && st.local && cfg.sucursales.find(x => x.id === st.local);
  guardar(from, st ? st.step : "fin");
  return sendLink(from,
    `🛍️ En la app tenés todos los combos y promos, y sumás TequePuntos.\n\nOjo: desde la app hoy se pide para retirar${s ? ` en ${s.nombre}` : " en el local"}. Si lo querés con envío, volvé acá y escribí *envío*.`,
    "Ver la app", datosApp(cfg).url);
}

async function elegirLocal(from, cfg) {
  guardar(from, "local");
  return sendButtons(from, `¿Con qué local querés hablar? 👇\n\n${cfg.sucursales.map(s => `📍 *${nombreLargo(s)}*\n      ${s.direccion}`).join("\n")}`, cfg.sucursales.slice(0, 3).map(botonLocal));
}

async function mostrarLocal(from, cfg, s) {
  if (cerroEspecial(s)) return avisoEspecial(from, cfg, s);
  guardar(from, "fin", { local: s.id });
  return sendButtons(from, textoLocal(s), [B.app, B.menu]);
}

// =====================================================================
// LÓGICA DEL BOT
// textoOriginal: lo que escribió o el título del botón
// botonId: id del botón tocado (si tocó uno)
// msg: el mensaje completo de Meta (para ver si vino de un anuncio)
// =====================================================================
async function procesar(from, textoOriginal, botonId = null, msg = null) {
  const cfg = await getConfig();
  const texto = normalizar(textoOriginal);
  const op = opcion(textoOriginal);
  let st = userState[from];
  let vencida = !st || Date.now() - st.t > VENCE_MS;
  const sucPorId = id => cfg.sucursales.find(s => s.id === id);

  // 1) Botones: funcionan siempre, aunque la conversación haya vencido
  if (botonId) {
    if (botonId === "app") return mandarApp(from, cfg);
    if (botonId === "delivery") return preguntarBarrio(from, cfg, st);
    // "cambiar_barrio" y "pedir": botones de mensajes viejos (antes del 22/12), van al envío
    if (botonId === "cambiar_barrio" || botonId === "pedir") return preguntarBarrio(from, cfg, st);
    if (botonId === "promos") return mandarPromos(from, cfg, st);
    // Lista de barrios de mensajes viejos: pedimos la dirección a ese local
    const mb = botonId.match(/^barrio_(.+)_(\d+|otro)$/);
    if (mb && sucPorId(mb[1])) return preguntarDir(from, cfg, sucPorId(mb[1]));
    if (botonId === "local") return hablarConLocal(from, cfg, st);
    if (botonId === "menu") return bienvenida(from, cfg);
    if (botonId.startsWith("local_") && sucPorId(botonId.slice(6))) {
      const s = sucPorId(botonId.slice(6));
      // Tenía una pregunta o dirección esperando: se la pasamos a ese local
      if (st && st.step === "elegir_para_consulta" && st.consulta) {
        return pasarAlLocal(from, cfg, s, st.consulta, `📍 *${nombreLargo(s)}*\nTocá el botón: tu mensaje ya va escrito.`);
      }
      return mostrarLocal(from, cfg, s);
    }
    if (botonId.startsWith("zona_") && sucPorId(botonId.slice(5))) return preguntarDir(from, cfg, sucPorId(botonId.slice(5)));
  }

  // 2) Viene de un anuncio: saludo con la promo, el local del anuncio y los tres botones
  //    Si en vez del mensaje del anuncio escribió algo propio ("¿tenés lista de precios?"),
  //    sigue abajo como cualquier mensaje, pero ya sabiendo de qué local es el anuncio.
  let sAnuncio = null;
  if (vieneDeAnuncio(msg, textoOriginal)) {
    if (msg && msg.referral) console.log(`📣 Anuncio → ${from}: ${msg.referral.source_id || ""} ${msg.referral.headline || ""}`);
    sAnuncio = localDeAnuncio(cfg, msg, textoOriginal);
    const prellenado = !texto || esSaludo(textoOriginal) || /anuncio|publicidad|promo|aviso|cena pa/.test(texto);
    if (prellenado) return bienvenida(from, cfg, true, sAnuncio);
    if (sAnuncio) { guardar(from, "inicio", { local: sAnuncio.id }); st = userState[from]; vencida = false; }
  }

  // 3a) Está dando los datos del pedido con envío (pedido, dirección, nombre)
  if (!vencida && st && st.d && ["pedido", "dir", "nombre", "resumen"].includes(st.step)) {
    const v = textoOriginal.trim().replace(/\s+/g, " ");
    const sLocal = sucPorId(st.local);
    if (/^corregir\b/.test(texto) && sLocal) return preguntarDir(from, cfg, sLocal, "✏️ Vamos de nuevo.");
    if (st.step === "dir" && v && !esSaludo(textoOriginal)) {
      if (/\d/.test(v)) {
        st.d.dir = v.slice(0, 150);
        return st.promo ? preguntarNombre(from) : preguntarPedido(from);
      }
      // Sin número y sin pregunta: le falta la altura. Si es una pregunta, sigue abajo.
      if (!esPregunta(textoOriginal, texto)) return sendMessage(from, "📍 Me falta la altura de la calle 🙏 Escribí calle y número, piso y depto si tiene, y el barrio o una referencia.");
    }
    if (st.step === "pedido" && v) { st.d.pedido = v.slice(0, 200); return preguntarNombre(from); }
    if (st.step === "nombre" && v) { st.d.nombre = v.slice(0, 40); return resumenPedido(from, cfg, st); }
  }

  // 3) Palabras clave, en cualquier momento
  if (esSaludo(textoOriginal) || op === "0") return bienvenida(from, cfg);
  if (esGracias(textoOriginal)) { guardar(from, "fin"); return sendMessage(from, "¡De nada! 🙌 Si necesitás algo más, escribime."); }
  if (esMayorista(texto)) { guardar(from, "fin"); return sendMessage(from, textoMayorista(cfg)); }
  if (esDelivery(texto)) {
    // "¿Hacen delivery?", "¿cuánto sale el envío?": sin precio, pedimos la dirección exacta
    const bz = barrioEscrito(cfg, textoOriginal, st && st.local && sucPorId(st.local));
    if (bz) return preguntarDir(from, cfg, bz.s);
    return preguntarBarrio(from, cfg, st);
  }
  if (esPrecio(texto)) return mandarPrecios(from, cfg);
  if (/\bapp\b|aplicacion|puntos/.test(texto)) return mandarApp(from, cfg);

  // 4) Según el paso en que está
  if (!vencida && st.step === "elegir_para_consulta") {
    const s = op ? cfg.sucursales[Number(op) - 1]
      : cfg.sucursales.find(x => texto.includes(normalizar(x.nombre).split(" ")[0]) || texto.includes(normalizar(x.barrio)));
    if (s) return pasarAlLocal(from, cfg, s, st.consulta, `📍 *${nombreLargo(s)}*\nTocá el botón: tu mensaje ya va escrito.`);
  }
  if (!vencida && st.step === "local") {
    const s = op ? cfg.sucursales[Number(op) - 1]
      : cfg.sucursales.find(x => texto.includes(normalizar(x.nombre).split(" ")[0]) || texto.includes(normalizar(x.barrio)));
    if (s) return mostrarLocal(from, cfg, s);
  }
  if (!vencida && st.step === "inicio") {
    // Por si alguien responde con número, como en el bot anterior
    if (op === "1") return mandarApp(from, cfg);
    if (op === "2") return preguntarBarrio(from, cfg, st);
    if (op === "3") return elegirLocal(from, cfg);
  }
  // Nombre de un local o de un barrio que atendemos
  const porNombre = cfg.sucursales.find(x => texto.includes(normalizar(x.nombre).split(" ")[0]));
  if (porNombre) return mostrarLocal(from, cfg, porNombre);
  const bzLibre = texto.length < 40 && barrioEscrito(cfg, textoOriginal, st && st.local && !vencida ? sucPorId(st.local) : null);
  if (bzLibre) return preguntarDir(from, cfg, bzLibre.s);
  const porBarrio = sucursalPorBarrio(cfg, textoOriginal);
  if (porBarrio && texto.length < 40) return preguntarDir(from, cfg, porBarrio);

  // 5) Cualquier otra cosa: si es una conversación nueva y no pregunta nada, el saludo.
  //    Si ya venía hablando o hizo una pregunta, se la pasamos al local (antes repetía el menú).
  if (!esPregunta(textoOriginal, texto)) {
    if (msg && msg.referral) return bienvenida(from, cfg, true, sAnuncio);
    if (vencida) return bienvenida(from, cfg);
  }
  return consultaAlLocal(from, cfg, st, textoOriginal);
}

// =====================================================================
// WEBHOOK DE WHATSAPP
// =====================================================================
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === VERIFY_TOKEN) return res.status(200).send(challenge);
  res.sendStatus(403);
});

app.post("/webhook", async (req, res) => {
  // Respondemos 200 enseguida para que Meta no reintente el mensaje
  res.sendStatus(200);
  try {
    const msg = req.body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg) return;
    const from = formatearNumero(msg.from);
    const boton = msg.interactive?.button_reply || msg.interactive?.list_reply || null;
    const texto = msg.text?.body || boton?.title || msg.button?.text || "";
    console.log(`📩 ${from} → "${texto}"${boton ? ` [${boton.id}]` : ""}${msg.referral ? " (anuncio)" : ""}`);
    await procesar(from, texto, boton?.id || null, msg);
  } catch (error) {
    console.error("❌ Error:", error.response?.data || error.message);
  }
});

app.get("/", (req, res) => res.send("Bot Teque Onda OK"));

// =====================================================================
// ENVIAR MENSAJES
// =====================================================================
async function enviar(to, payload) {
  const response = await axios.post(
    `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`,
    { messaging_product: "whatsapp", recipient_type: "individual", to, ...payload },
    { headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" } }
  );
  console.log(`✅ Mensaje enviado a ${to}`);
  return response.data;
}

async function sendMessage(to, text) {
  try {
    return await enviar(to, { type: "text", text: { body: text, preview_url: false } });
  } catch (error) {
    console.error(`❌ Error enviando a ${to}:`, error.response?.data || error.message);
  }
}

// Mensaje con hasta 3 botones. Si WhatsApp lo rechaza, manda el texto con las opciones numeradas.
async function sendButtons(to, text, botones) {
  try {
    return await enviar(to, {
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: text.slice(0, 1024) },
        action: { buttons: botones.slice(0, 3).map(b => ({ type: "reply", reply: { id: b.id, title: b.title.slice(0, 20) } })) },
      },
    });
  } catch (error) {
    console.error(`⚠️ Botones rechazados para ${to}, mando texto:`, error.response?.data || error.message);
    const opciones = botones.map((b, i) => `${i + 1}️⃣ ${b.title}`).join("\n");
    return sendMessage(to, `${text}\n\n${opciones}`);
  }
}

// Lista desplegable (hasta 10 filas). Si WhatsApp la rechaza, manda las opciones en el texto.
async function sendList(to, text, boton, filas) {
  try {
    return await enviar(to, {
      type: "interactive",
      interactive: {
        type: "list",
        body: { text: text.slice(0, 1024) },
        action: {
          button: boton.slice(0, 20),
          sections: [{ title: "Barrios", rows: filas.slice(0, 10).map(f => ({ id: f.id, title: f.title.slice(0, 24), description: (f.description || "").slice(0, 72) })) }],
        },
      },
    });
  } catch (error) {
    console.error(`⚠️ Lista rechazada para ${to}, mando texto:`, error.response?.data || error.message);
    const opciones = filas.map(f => `• ${f.title}: ${f.description}`).join("\n");
    return sendMessage(to, `${text}\n\n${opciones}\n\nEscribí el nombre de tu barrio 👇`);
  }
}

// Mensaje con un botón que abre un link. Si WhatsApp lo rechaza, manda el link en el texto.
async function sendLink(to, text, boton, url) {
  try {
    return await enviar(to, {
      type: "interactive",
      interactive: {
        type: "cta_url",
        body: { text: text.slice(0, 1024) },
        action: { name: "cta_url", parameters: { display_text: boton.slice(0, 20), url } },
      },
    });
  } catch (error) {
    console.error(`⚠️ Botón con link rechazado para ${to}, mando texto:`, error.response?.data || error.message);
    return sendMessage(to, `${text}\n\n👉 ${url}`);
  }
}

// Para pruebas locales
module.exports = {
  procesar, estado, opcion, sucursalPorBarrio, vieneDeAnuncio, barrioEscrito, ENVIOS,
  _setEnviar: fn => { enviar = fn; }, _state: userState,
};

if (require.main === module) {
  app.listen(PORT, () => console.log(`🚀 Bot Teque Onda corriendo en puerto ${PORT}`));
}
