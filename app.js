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

// =====================================================================
// TEXTOS
// =====================================================================
function textoMenuPrincipal(cfg) {
  const lineas = cfg.sucursales.map((s, i) =>
    `${i + 1}️⃣ 📍 *${s.nombre}* – ${s.barrio}${s.nuevo ? " ¡NUEVO!" : ""}\n      ${estado(s).texto}`);
  const n = cfg.sucursales.length;
  return `👋 ¡Bienvenido/a a *Teque Onda*! 🇻🇪🧀

¿Desde qué local querés pedir?

${lineas.join("\n")}
${n + 1}️⃣ 🛵 Delivery: ¿cuál me queda más cerca?
${n + 2}️⃣ 🧾 Mayoristas y catering

_Escribí *0* en cualquier momento para volver a este menú._`;
}

function textoMenuSucursal(s) {
  return `📍 *Teque Onda ${s.nombre}*
${s.direccion}, ${s.barrio}
⏰ ${s.horario_texto}
${estado(s).texto}

1️⃣ 📋 Ver menú y pedir online
2️⃣ 🛵 Pedir por app de delivery
3️⃣ 🗺️ Cómo llegar
4️⃣ 💬 Hablar con el local
0️⃣ 🔙 Volver`;
}

function textoApps(s) {
  const st = estado(s);
  const aviso = st.abierto ? "" : `\n⚠️ ${st.texto}\n`;
  const apps = s.apps.map(a => `🛵 *${a.nombre}*: ${a.url}`).join("\n");
  return `✅ ¡Llegamos a tu barrio desde *${s.nombre}*!
${aviso}
${apps}
🛒 *Pedido online*: ${s.menu.url}

¡Gracias por elegirnos! 🇻🇪🧀
_Escribí *0* para volver al menú._`;
}

function textoSinCobertura(cfg, barrio) {
  const menus = cfg.sucursales.map(s => `🛒 *${s.nombre}* (${s.menu.detalle.toLowerCase()}): ${s.menu.url}`).join("\n");
  return `😕 Por ahora no llegamos a *${barrio}* con delivery.

Pero no te quedés sin tus tequeños 🧀 Podés pedir para retirar:
${menus}

O escribinos y vemos cómo ayudarte 💬
_Escribí *0* para volver al menú._`;
}

function textoMayorista(cfg) {
  return `🧾 *Mayoristas y catering*

Tequeños, pastelitos y empanadas congelados para bares, restaurantes, catering y eventos, con precios por volumen.

👉 Info y precios: ${cfg.mayorista.url}
💬 WhatsApp mayorista: https://wa.me/${cfg.mayorista.whatsapp}

_Escribí *0* para volver al menú._`;
}

// =====================================================================
// ESTADO DE CADA CONVERSACIÓN (en memoria; se reinicia a los 30 min)
// =====================================================================
const userState = {};
const VENCE_MS = 30 * 60 * 1000;

async function menuPrincipal(from, cfg) {
  await sendMessage(from, textoMenuPrincipal(cfg));
  userState[from] = { step: "menu_principal", t: Date.now() };
}

// =====================================================================
// LÓGICA DEL BOT
// =====================================================================
async function procesar(from, textoOriginal) {
  const cfg = await getConfig();
  const texto = normalizar(textoOriginal);
  const op = opcion(textoOriginal);
  let st = userState[from];

  if (!st || Date.now() - st.t > VENCE_MS || ["0", "hola", "menu", "inicio", "cancelar", "cancel"].includes(texto) || op === "0") {
    return menuPrincipal(from, cfg);
  }
  st.t = Date.now();
  const n = cfg.sucursales.length;

  switch (st.step) {
    case "menu_principal": {
      // Por número o escribiendo el nombre del local
      let idx = op ? Number(op) - 1 : cfg.sucursales.findIndex(s => texto.includes(normalizar(s.nombre).split(" ")[0]));
      if (idx >= 0 && idx < n) {
        st.step = "sucursal";
        st.suc = cfg.sucursales[idx].id;
        return sendMessage(from, textoMenuSucursal(cfg.sucursales[idx]));
      }
      if (op === String(n + 1) || texto.includes("delivery")) {
        st.step = "barrio";
        st.suc = null;
        return sendMessage(from, "¿En qué barrio estás? 📍\n\n_Ej: Palermo, Villa Crespo, Constitución, San Cristóbal..._");
      }
      if (op === String(n + 2) || texto.includes("mayor") || texto.includes("catering")) {
        st.step = "fin";
        return sendMessage(from, textoMayorista(cfg));
      }
      return sendMessage(from, `Respondé con un número del *1 al ${n + 2}* 😊`);
    }

    case "sucursal": {
      const s = cfg.sucursales.find(x => x.id === st.suc);
      if (!s) return menuPrincipal(from, cfg);
      if (op === "1") {
        const aviso = estado(s).abierto ? "" : `\n⚠️ ${estado(s).texto}\n`;
        return sendMessage(from, `📋 *Menú y pedido online – ${s.nombre}*\n(${s.menu.detalle})\n${aviso}\n👉 ${s.menu.url}\n\n_Escribí *0* para volver al menú._`);
      }
      if (op === "2") {
        st.step = "barrio";
        return sendMessage(from, `¿En qué barrio estás? 📍\n\n_Desde ${s.nombre} llegamos a: ${s.barrios_delivery.filter(b => !["Once", "Montserrat"].includes(b)).join(", ")}._`);
      }
      if (op === "3") {
        return sendMessage(from, `🗺️ *${s.direccion}, ${s.barrio}*\n⏰ ${s.horario_texto}\n\n👉 ${s.maps}\n\n_Escribí *0* para volver al menú._`);
      }
      if (op === "4") {
        return sendMessage(from, `💬 Escribile directo al local de *${s.nombre}*:\n\n👉 https://wa.me/${s.whatsapp}\n📞 ${s.telefono}\n\n¡Te atendemos enseguida! 🇻🇪🧀`);
      }
      return sendMessage(from, "Respondé con *1*, *2*, *3*, *4* o *0* para volver 😊");
    }

    case "barrio": {
      const elegida = cfg.sucursales.find(x => x.id === st.suc);
      const cubre = sucursalPorBarrio(cfg, textoOriginal);
      st.step = "fin";
      if (elegida && cubre && cubre.id !== elegida.id) {
        return sendMessage(from, `📍 A tu barrio llegamos desde nuestro local de *${cubre.nombre}* (${cubre.barrio}), que te queda más cerca 👇\n\n${textoApps(cubre)}`);
      }
      if (cubre) return sendMessage(from, textoApps(cubre));
      return sendMessage(from, textoSinCobertura(cfg, textoOriginal.trim()));
    }

    default:
      return menuPrincipal(from, cfg);
  }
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
    const texto = msg.text?.body || msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || "";
    console.log(`📩 ${from} → "${texto}"`);
    await procesar(from, texto);
  } catch (error) {
    console.error("❌ Error:", error.response?.data || error.message);
  }
});

app.get("/", (req, res) => res.send("Bot Teque Onda OK"));

// =====================================================================
// ENVIAR MENSAJE
// =====================================================================
async function sendMessage(to, text) {
  try {
    const response = await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`,
      { messaging_product: "whatsapp", to, text: { body: text, preview_url: false } },
      { headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" } }
    );
    console.log(`✅ Mensaje enviado a ${to}`);
    return response.data;
  } catch (error) {
    console.error(`❌ Error enviando a ${to}:`, error.response?.data || error.message);
  }
}

// Para pruebas locales
module.exports = { procesar, estado, opcion, sucursalPorBarrio, _setSender: fn => { sendMessage = fn; }, _state: userState };

if (require.main === module) {
  app.listen(PORT, () => console.log(`🚀 Bot Teque Onda corriendo en puerto ${PORT}`));
}
