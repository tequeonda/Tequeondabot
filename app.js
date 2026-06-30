const express = require("express");
const axios = require("axios");
require("dotenv").config();

const app = express();
app.use(express.json());

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;

// =====================
// HORARIOS DE ATENCIÓN
// Lun a Mié: 11:00 a 23:00
// Jue a Sáb: 11:00 a 24:00
// Dom: Cerrado
// =====================
function estaAbierto() {
  const ahora = new Date().toLocaleString("en-US", { timeZone: "America/Argentina/Buenos_Aires" });
  const fecha = new Date(ahora);
  const dia = fecha.getDay();
  const hora = fecha.getHours();
  const minutos = fecha.getMinutes();
  const horaDecimal = hora + minutos / 60;

  if (dia >= 1 && dia <= 3) return horaDecimal >= 11 && horaDecimal < 23;
  else if (dia >= 4 && dia <= 6) return horaDecimal >= 11 && horaDecimal < 24;
  else if (dia === 0) return horaDecimal >= 15 && horaDecimal < 23;
  return false;
}

function horarioTexto() {
  return `⏰ *Nuestros horarios:*
• Lunes a Miércoles: 11:00 a 23:00 hs
• Jueves a Sábado: 11:00 a 24:00 hs
• Domingo: Cerrado`;
}

// =====================
// BARRIOS CON COBERTURA
// =====================
const BARRIOS_CON_COBERTURA = [
  "palermo", "villa crespo", "chacarita", "colegiales", "villa del parque"
];

function tieneCobertura(barrio) {
  const b = barrio.toLowerCase().trim();
  return BARRIOS_CON_COBERTURA.some(zona => b.includes(zona));
}

// =====================
// FORMATEO DE NÚMEROS
// =====================
function formatearNumero(numero) {
  numero = numero.replace(/\D/g, "");
  if (numero.startsWith("549")) {
    numero = "54" + numero.slice(3);
  }
  return numero;
}

function formatearNumeroLocal(numero) {
  return numero.replace(/\D/g, "");
}

// Estado simple en memoria
let userState = {};

// Verificación webhook
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Recibir mensajes
app.post("/webhook", async (req, res) => {
  try {
    const msg = req.body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg) return res.sendStatus(200);

    const fromRaw = msg.from;
    const from = formatearNumero(msg.from);
    const text = msg.text?.body?.toLowerCase() || "";

    console.log(`RAW: ${fromRaw} | FORMATEADO: ${from} → "${text}"`);

    // Comando cancelar en cualquier momento
    if (text === "cancelar" || text === "cancel") {
      userState[from] = { step: "inicio" };
      await sendMessage(from,
        "✅ Listo. Escribí *hola* cuando quieras empezar de nuevo 😊");
      return res.sendStatus(200);
    }

    if (!userState[from]) {
      userState[from] = { step: "inicio" };
    }

    const state = userState[from];

    switch (state.step) {

      // ─────────────────────────────────────────
      // INICIO
      // ─────────────────────────────────────────
      case "inicio":
        if (!estaAbierto()) {
          await sendMessage(from,
`😔 En este momento estamos cerrados.

${horarioTexto()}

¡Te esperamos cuando abramos! Mientras tanto podés ver nuestro menú 👉 https://menu.fu.do/tequeonda 🇻🇪🧀`);
          state.step = "fin";
          return res.sendStatus(200);
        }

        // ── MENÚ PRINCIPAL ──────────────────
        await sendMessage(from,
`👋 ¡Bienvenido/a a *Teque Onda*! 🇻🇪🧀

¿Qué querés hacer?

1️⃣ 📋 Ver Menú & Precios
2️⃣ 🛵 Pedir por App Delivery
3️⃣ 📍 Horarios y ubicación
4️⃣ 💬 Hablar con nosotros

_En cualquier momento escribí *cancelar* para empezar de nuevo._`);
        state.step = "menu_principal";
        break;

      // ─────────────────────────────────────────
      // MENÚ PRINCIPAL
      // ─────────────────────────────────────────
      case "menu_principal":

        if (text.includes("1")) {
          // Ver Menú & Precios → enlace directo
          await sendMessage(from,
`📋 *Menú & Precios de Teque Onda*

Acá encontrás todo nuestro menú con precios actualizados 👇
👉 https://menu.fu.do/tequeonda

¿Necesitás algo más? Escribí *0* para volver al menú principal. 😊`);
          state.step = "fin";

        } else if (text.includes("2")) {
          // App Delivery → sub-menú
          await sendMessage(from,
`🛵 *Pedir por App Delivery*

¿Por cuál app preferís pedir?

1️⃣ 🟠 Rappi
2️⃣ 🔵 Mercado Pago Delivery
0️⃣ 🔙 Volver al menú principal`);
          state.step = "menu_delivery";

        } else if (text.includes("3")) {
          // Horarios y ubicación
          await sendMessage(from,
`📍 *Ubicación y Horarios*

🏠 Bonpland 1708, Palermo, CABA
${horarioTexto()}

📞 Teléfono: +54 11 7666-2770

👉 Ver en el mapa: https://maps.app.goo.gl/XcVG47yetwhecH3p9

Escribí *0* para volver al menú principal.`);
          state.step = "fin";

        } else if (text.includes("4")) {
          // Hablar con una persona
          await sendMessage(from,
`💬 ¡Por supuesto! 😊 Podés contactarnos directamente:

WhatsApp: https://wa.me/5491176662770
📞 Teléfono: +54 11 7666-2770

¡Un miembro de nuestro equipo te va a atender! 🇻🇪🧀`);
          state.step = "fin";

        } else {
          await sendMessage(from,
            "Por favor respondé con un número del *1 al 4* 😊");
        }
        break;

      // ─────────────────────────────────────────
      // SUB-MENÚ DELIVERY (Rappi / Mercado Pago)
      // ─────────────────────────────────────────
      case "menu_delivery":

        if (text.includes("1")) {
          // Rappi → preguntar barrio para verificar cobertura
          state.canal = "rappi";
          await sendMessage(from,
            "¿En qué barrio estás? 📍\n\nEscribilo así: *Ej: Palermo, Villa Crespo, Chacarita...*");
          state.step = "cobertura";

        } else if (text.includes("2")) {
          // Mercado Pago Delivery → preguntar barrio
          state.canal = "mercadopago";
          await sendMessage(from,
            "¿En qué barrio estás? 📍\n\nEscribilo así: *Ej: Palermo, Villa Crespo, Chacarita...*");
          state.step = "cobertura";

        } else if (text === "0") {
          // Volver al menú principal
          userState[from] = { step: "inicio" };
          await sendMessage(from,
`👋 ¡Bienvenido/a a *Teque Onda*! 🇻🇪🧀

¿Qué querés hacer?

1️⃣ 📋 Ver Menú & Precios
2️⃣ 🛵 Pedir por App Delivery
3️⃣ 📍 Horarios y ubicación
4️⃣ 💬 Hablar con nosotros

_En cualquier momento escribí *cancelar* para empezar de nuevo._`);
          userState[from].step = "menu_principal";

        } else {
          await sendMessage(from,
            "Por favor respondé con *1* (Rappi), *2* (Mercado Pago Delivery) o *0* para volver 😊");
        }
        break;

      // ─────────────────────────────────────────
      // COBERTURA DE ZONA
      // ─────────────────────────────────────────
      case "cobertura":
        const barrio = msg.text?.body || text;
        if (tieneCobertura(barrio)) {
          if (state.canal === "mercadopago") {
            await sendMessage(from,
`✅ ¡Genial, llegamos a tu barrio!

Hacé tu pedido por Mercado Pago Delivery aquí 👉 https://mpago.li/2Vcwjkc 🔵

¡Gracias por elegirnos! 🇻🇪🧀`);
          } else {
            await sendMessage(from,
`✅ ¡Genial, llegamos a tu barrio!

Hacé tu pedido por Rappi aquí 👉 https://rappi.onelink.me/y6GB/30kk2ddt 🟠

¡Gracias por elegirnos! 🇻🇪🧀`);
          }
          state.step = "fin";
        } else {
          await sendMessage(from,
`😕 Lo sentimos, por el momento no llegamos a *${msg.text?.body || barrio}*.

Pero no te quedés sin tus tequeños 🧀 Podés:

1️⃣ 📋 Ver el menú en nuestra web (con descuentos 💰✨)
   👉 https://menu.fu.do/tequeonda

2️⃣ 💬 Hablar con nosotros directamente

Respondé *1* o *2* para continuar.`);
          state.step = "menu_sin_cobertura";
        }
        break;

      case "menu_sin_cobertura":
        if (text.includes("1")) {
          await sendMessage(from,
`¡Genial! 🎁 Hacé tu pedido aquí 👉 https://menu.fu.do/tequeonda 🌐

¡Gracias por elegirnos! 🇻🇪🧀`);
          state.step = "fin";
        } else if (text.includes("2")) {
          await sendMessage(from,
`💬 ¡Por supuesto! 😊 Podés contactarnos directamente:

WhatsApp: https://wa.me/5491176662770
📞 Teléfono: +54 11 7666-2770

¡Un miembro de nuestro equipo te va a atender! 🇻🇪🧀`);
          state.step = "fin";
        } else {
          await sendMessage(from, "Por favor respondé con *1* o *2* 😊");
        }
        break;

      default:
        await sendMessage(from,
          "Si querés ver el menú nuevamente escribí *hola* 🙌");
        userState[from] = { step: "inicio" };
    }

    res.sendStatus(200);

  } catch (error) {
    console.error("❌ Error:", error.response?.data || error.message);
    res.sendStatus(500);
  }
});

// =====================
// ENVIAR MENSAJE DE TEXTO LIBRE
// =====================
async function sendMessage(to, text) {
  try {
    const response = await axios.post(
      `https://graph.facebook.com/v18.0/${PHONE_NUMBER_ID}/messages`,
      {
        messaging_product: "whatsapp",
        to,
        text: { body: text }
      },
      {
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json"
        }
      }
    );
    console.log(`✅ Mensaje enviado a ${to}`);
    return response.data;
  } catch (error) {
    console.error(`❌ Error enviando a ${to}:`, error.response?.data || error.message);
    throw error;
  }
}

app.listen(3000, () => console.log("🚀 Bot Teque Onda corriendo en puerto 3000"));
