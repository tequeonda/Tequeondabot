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
  return { dia: f.getDay(), min: f.getHours() * 60 + f.getMinutes() };
}
const aMin = hhmm => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const horaTxt = hhmm => {
  if (hhmm === "24:00" || hhmm === "00:00") return "00";
  const [h, m] = hhmm.split(":");
  return m === "00" ? String(Number(h)) : `${Number(h)}:${m}`;
};

// Devuelve { abierto, texto } para mostrar al cliente
function estado(suc, ahora = ahoraBA()) {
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
const esCostoEnvio = t => /gratis|cuanto|costo|sale|precio|cobran/.test(t);
// Solo si pide mayorista de verdad (no si la palabra aparece dentro de otra pregunta)
const esMayorista = t => (t.length <= 25 && /mayor|catering/.test(t)) ||
  /\b(al por mayor|por mayor|catering|para revender|reventa|precio mayorista|soy mayorista|venta mayorista|compra mayorista)\b/.test(t);

// =====================================================================
// BOTONES (ids fijos: funcionan aunque la conversación haya vencido)
// =====================================================================
const B = {
  app: { id: "app", title: "🛍️ Pedir en la app" },
  delivery: { id: "delivery", title: "🛵 Delivery" },
  local: { id: "local", title: "💬 Hablar con local" },
  menu: { id: "menu", title: "🔙 Volver al inicio" },
};
const botonLocal = s => ({ id: `local_${s.id}`, title: `📍 ${s.barrio}`.slice(0, 20) });
const botonZona = s => ({ id: `zona_${s.id}`, title: `🛵 Por ${s.barrio}`.slice(0, 20) });
// En el saludo del anuncio el botón de la app nombra la promo
const botonPromo = cfg => (/cena pa/i.test(datosApp(cfg).promo) ? { id: "app", title: "🛍️ Pedir Cena pa' 2" } : B.app);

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
    ? `🛍️ Pedila en la app y la retirás en *${nombreLargo(s)}* sin esperar.${lineaDobles(cfg)}\n${estado(s).texto}`
    : `🛍️ Lo más rápido: *pedilo en la app*, retirás en el local y sumás TequePuntos.${lineaDobles(cfg)}\n\n${lineasLocales(cfg)}`;
  return `👋 ¡Hola! Gracias por escribirnos desde el anuncio 🙌
${promo ? `\n🔥 ${promo}\n` : ""}
${donde}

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

// Lista de locales con su WhatsApp, para coordinar envíos a cualquier dirección
const localesWsp = cfg => cfg.sucursales.map(s => `📍 *${nombreLargo(s)}*\n      💬 wa.me/${s.whatsapp}`).join("\n");

function textoApps(s, cfg) {
  const st = estado(s);
  const aviso = st.abierto ? "" : `\n⚠️ ${st.texto}\n`;
  const apps = s.apps.map(a => `🛵 *${a.nombre}*: ${ver(a.corto || a.url)}`).join("\n");
  return `🛵 Te lo enviamos desde *${nombreLargo(s)}*:
${aviso}
${apps}

📦 ¿Tu dirección no aparece en las apps? Escribile al local con tu dirección y te dice cuánto sale el envío: wa.me/${s.whatsapp}

🛍️ ¿Preferís retirar? Pedí en la app y sumás TequePuntos: ${ver(datosApp(cfg).url)}`;
}

function textoEnvioConsulta(cfg, barrio) {
  return `🛵 ¡Te lo podemos enviar${barrio ? ` a *${barrio}*` : ""}!

Escribile al local con tu dirección y te dice cuál te queda más cerca y cuánto sale el envío:

${localesWsp(cfg)}

🛍️ ¿Preferís retirar? Pedí en la app y sumás TequePuntos: ${ver(datosApp(cfg).url)}`;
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
  userState[from] = { step, t: Date.now(), local: prev.local, ...extra };
};

async function bienvenida(from, cfg, deAnuncio = false, s = null) {
  guardar(from, "inicio", s ? { local: s.id } : {});
  return deAnuncio
    ? sendButtons(from, textoAnuncio(cfg, s), [botonPromo(cfg), B.delivery, B.local])
    : sendButtons(from, textoBienvenida(cfg), [B.app, B.delivery, B.local]);
}

async function mandarPrecios(from, cfg) {
  guardar(from, "fin");
  console.log(`💲 Precios → ${from}`);
  return sendLink(from, textoPrecios(cfg), "📋 Menú y precios", datosApp(cfg).url);
}

// Le pasa al cliente un botón que abre el WhatsApp del local con su mensaje ya escrito
async function pasarAlLocal(from, cfg, s, mensaje, intro) {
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

async function preguntarBarrio(from, cfg) {
  guardar(from, "barrio");
  return sendButtons(from,
    `🛵 *Delivery*\nTe lo enviamos por Rappi, PedidosYa o Mercado Delivery, o el local coordina el envío.\n\n¿A qué dirección o barrio? Escribila o tocá la zona más cercana 👇`,
    cfg.sucursales.slice(0, 3).map(botonZona));
}

async function elegirLocal(from, cfg) {
  guardar(from, "local");
  return sendButtons(from, `¿Con qué local querés hablar? 👇\n\n${cfg.sucursales.map(s => `📍 *${nombreLargo(s)}*\n      ${s.direccion}`).join("\n")}`, cfg.sucursales.slice(0, 3).map(botonLocal));
}

async function mostrarLocal(from, cfg, s) {
  guardar(from, "fin", { local: s.id });
  return sendButtons(from, textoLocal(s), [B.app, B.menu]);
}

async function mostrarApps(from, cfg, s, aviso = "") {
  // Paso "apps": si después escribe una dirección, se la pasamos a este local
  guardar(from, "apps", { local: s.id });
  return sendButtons(from, aviso + textoApps(s, cfg), [B.app, B.menu]);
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
    if (botonId === "delivery") return preguntarBarrio(from, cfg);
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
    if (botonId.startsWith("zona_") && sucPorId(botonId.slice(5))) return mostrarApps(from, cfg, sucPorId(botonId.slice(5)));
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

  // 3) Palabras clave, en cualquier momento
  if (esSaludo(textoOriginal) || op === "0") return bienvenida(from, cfg);
  if (esGracias(textoOriginal)) { guardar(from, "fin"); return sendMessage(from, "¡De nada! 🙌 Si necesitás algo más, escribime."); }
  if (esMayorista(texto)) { guardar(from, "fin"); return sendMessage(from, textoMayorista(cfg)); }
  if (esDelivery(texto)) {
    // "¿Delibery gratis?", "¿cuánto sale el envío?": lo responde el local
    if (esCostoEnvio(texto)) return consultaAlLocal(from, cfg, st, textoOriginal);
    return preguntarBarrio(from, cfg);
  }
  if (esPrecio(texto)) return mandarPrecios(from, cfg);
  if (/\bapp\b|aplicacion|puntos/.test(texto)) return mandarApp(from, cfg);

  // 4) Según el paso en que está
  if (!vencida && st.step === "barrio") {
    const cubre = sucursalPorBarrio(cfg, textoOriginal);
    if (cubre) return mostrarApps(from, cfg, cubre);
    // Una dirección o un barrio que no está en la lista: el local coordina el envío
    return consultaAlLocal(from, cfg, st, textoOriginal, "envio");
  }
  if (!vencida && st.step === "apps") {
    // Ya vio las apps de un local y escribe su dirección
    if (pareceDireccion(textoOriginal)) return consultaAlLocal(from, cfg, st, textoOriginal, "envio");
  }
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
    if (op === "2") return preguntarBarrio(from, cfg);
    if (op === "3") return elegirLocal(from, cfg);
  }
  // Nombre de un local o de un barrio que atendemos
  const porNombre = cfg.sucursales.find(x => texto.includes(normalizar(x.nombre).split(" ")[0]));
  if (porNombre) return mostrarLocal(from, cfg, porNombre);
  const porBarrio = sucursalPorBarrio(cfg, textoOriginal);
  if (porBarrio && texto.length < 40) return mostrarApps(from, cfg, porBarrio);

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
  procesar, estado, opcion, sucursalPorBarrio, vieneDeAnuncio,
  _setEnviar: fn => { enviar = fn; }, _state: userState,
};

if (require.main === module) {
  app.listen(PORT, () => console.log(`🚀 Bot Teque Onda corriendo en puerto ${PORT}`));
}
