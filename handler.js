const fs = require('fs');
const { MessageMedia } = require('whatsapp-web.js');
const { obtenerRespuestaMrX } = require('./ai.js');
const control = require('./control.js');

// ⚙️ CONFIGURACIÓN GLOBAL
const NUMERO_MONITOR = '51968027911@c.us'; // <-- TU NÚMERO DE ALERTAS AQUÍ
const tiempoInicio = Date.now() / 1000;
const buffersMensajes = {};
const procesandoChat = new Set();
const memoriaChats = {};
const ultimaActividad = {};
const ultimoAgradecimiento = {};
const bannersEnviados = {};
const idsEnviadosPorBot = new Map(); // id de mensaje -> ms (lo que envía el bot no cuenta como "humano")
const ESPERA_ECO_MS = 2500;          // el eco del envío puede llegar antes de que sendMessage termine

const soloNumero = (id) => String(id || '').split('@')[0].split(':')[0].replace(/\D/g, '');
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

const enviosEnCurso = new Map();      // chatID -> envíos del bot que todavía no terminaron (ej. subiendo una imagen)

// 📤 Todo envío del bot queda anotado por su ID: así su eco no se confunde con un agente escribiendo
async function enviarMensajeBot(client, chatID, contenido, opciones = {}) {
    enviosEnCurso.set(chatID, (enviosEnCurso.get(chatID) || 0) + 1);
    try {
        const enviado = await client.sendMessage(chatID, contenido, opciones);
        const id = enviado?.id?._serialized;
        if (id) idsEnviadosPorBot.set(id, Date.now());
        return enviado;
    } finally {
        const n = (enviosEnCurso.get(chatID) || 1) - 1;
        if (n > 0) enviosEnCurso.set(chatID, n); else enviosEnCurso.delete(chatID);
    }
}

// ¿Este mensaje propio lo mandó el bot? Se espera a que terminen sus envíos a ese chat (máx. 60 s)
async function loEnvioElBot(message) {
    const id = message.id?._serialized;
    if (idsEnviadosPorBot.has(id)) return true;
    await esperar(ESPERA_ECO_MS);
    for (let i = 0; i < 120 && enviosEnCurso.has(message.to) && !idsEnviadosPorBot.has(id); i++) await esperar(500);
    return idsEnviadosPorBot.has(id);
}

const avisarMonitor = (client, texto) =>
    enviarMensajeBot(client, NUMERO_MONITOR, texto).catch((e) => console.error('⚠️ No se pudo avisar al monitor:', e.message));

// 📱 Número real de un chat aunque WhatsApp use un @lid. Se cachea: lid -> número.
const cacheLid = new Map();
async function resolverNumero(chatID, client, message = null) {
    if (!chatID.includes('@lid')) {
        const n = soloNumero(chatID);
        if (n.length <= 13) return n;
    }
    const lid = soloNumero(chatID);
    if (cacheLid.has(lid)) return cacheLid.get(lid);

    let numero = null;
    try {
        if (typeof client.getContactLidAndPhone === 'function') {
            const [datos] = await client.getContactLidAndPhone([chatID]);
            if (datos?.pn) numero = soloNumero(datos.pn);
        }
    } catch (e) {}

    if (!numero && message) {
        try {
            const contact = await message.getContact();
            if (contact?.number && String(contact.number).length <= 13) numero = soloNumero(contact.number);
        } catch (e) {}
        const posibles = [message._data?.sender?.id?.user, message._data?.author?.user, message._data?.id?.participant?.user];
        if (!numero) numero = posibles.find((p) => p && !String(p).includes('lid') && String(p).length <= 13) || null;
    }

    if (numero) { cacheLid.set(lid, numero); return numero; }
    return lid; // sin número real: se usa el LID como identificador
}

async function obtenerDatosCliente(message, client) {
    const numero = await resolverNumero(message.from, client, message);
    let nombre = message._data?.notifyName || 'Cliente';
    try {
        if (message.from.includes('@lid')) {
            const contact = await message.getContact();
            if (contact?.pushname || contact?.name) nombre = contact.pushname || contact.name;
        }
    } catch (e) {}
    return { numero, nombre };
}

// Las pausas se guardan por número; también se revisa el LID por si no se pudo resolver
const pausado = (chatID, numero) => control.estaPausado(numero, soloNumero(chatID));

// ==============================================================
// 🤖 FUNCIÓN 1: MANEJO DE MENSAJES DE CLIENTES
// ==============================================================
async function manejarMensaje(message, client) {
    if (message.from === 'status@broadcast' || message.from.endsWith('@g.us')) return;
    if (message.timestamp < tiempoInicio || message.fromMe || message.isGroupMsg) return;

    const tiposValidos = ['chat', 'image', 'document', 'audio', 'ptt'];
    if (!tiposValidos.includes(message.type) || (!message.body && !message.hasMedia)) return;

    const chatID = message.from;
    if (!control.botActivo()) return; // 🔴 apagado desde el sistema o con !pausa todo

    const datosCliente = await obtenerDatosCliente(message, client);
    const numeroTel = datosCliente.numero;
    const nombreCliente = datosCliente.nombre;

    if (pausado(chatID, numeroTel)) {
        console.log(`⏸️ +${numeroTel} en pausa (lo atiende un humano). No respondo.`);
        return;
    }

    if (!buffersMensajes[chatID]) {
        buffersMensajes[chatID] = { colaMensajes: [], timer: null, datosCliente };
    } else {
        buffersMensajes[chatID].datosCliente = datosCliente;
    }
    ultimaActividad[chatID] = Date.now();

    console.log(`📩 Recibiendo mensaje de: +${numeroTel} (${nombreCliente})... agrupando.`);

    const abierto = true;
    buffersMensajes[chatID].colaMensajes.push(message);

    if (buffersMensajes[chatID].timer) clearTimeout(buffersMensajes[chatID].timer);

    const ejecutarBuffer = async () => {
        if (procesandoChat.has(chatID)) {
            buffersMensajes[chatID].timer = setTimeout(ejecutarBuffer, 3000);
            return;
        }
        procesandoChat.add(chatID);

        try {
            const mensajesAgrupados = buffersMensajes[chatID].colaMensajes.splice(0);
            if (mensajesAgrupados.length === 0) return;

            const infoCliente = buffersMensajes[chatID].datosCliente || { numero: numeroTel, nombre: nombreCliente };

            // ✋ Mientras se juntaban los mensajes entró un agente o se apagó el bot
            if (!control.botActivo() || pausado(chatID, infoCliente.numero)) {
                console.log(`✋ +${infoCliente.numero}: un humano tomó el chat (o el bot se apagó). No respondo.`);
                return;
            }

            let textoFinal = "";
            let textoPuro = ""; // Solo lo que el usuario escribió (sin etiquetas del bot)
            let partesMultimedia = [];

            for (const msg of mensajesAgrupados) {
                if (msg.hasMedia && (msg.type === 'image' || msg.type === 'audio' || msg.type === 'ptt')) {
                    try {
                        const media = await msg.downloadMedia();
                        if (media) {
                            partesMultimedia.push({ inlineData: { data: media.data, mimeType: media.mimetype } });
                            textoFinal += msg.type === 'image'
                                ? ` [FOTO ENVIADA]`
                                : ` [AUDIO DE VOZ ENVIADO - ESCÚCHALO Y RESPONDE]`;
                        }
                    } catch (e) {
                        console.error("Error al descargar multimedia:", e);
                    }
                } else if (msg.type === 'document') {
                    textoFinal += ` [DOCUMENTO ENVIADO: ${msg.body || 'Archivo'}]`;
                }
                if (msg.body) {
                    textoFinal += ` ${msg.body}`;
                    textoPuro += ` ${msg.body}`;
                }
            }

            const textoLimpio = textoFinal.trim();
            const textoReglas = textoPuro.trim();

            if (!textoLimpio && partesMultimedia.length === 0) return;

            if (!memoriaChats[chatID]) memoriaChats[chatID] = [];
            memoriaChats[chatID].push(`Cliente: ${textoLimpio}`);
            if (memoriaChats[chatID].length > 10) memoriaChats[chatID].shift();

            if (!bannersEnviados[chatID]) bannersEnviados[chatID] = new Set();

            // 💬 RESPUESTAS AUTOMÁTICAS (editables en el sistema → Bot WhatsApp). Cada una sale una vez por chat.
            const regla = textoReglas ? control.buscarRespuesta(textoReglas) : null;
            if (regla && !bannersEnviados[chatID].has(regla.id)) {
                bannersEnviados[chatID].add(regla.id);
                try {
                    const media = mediaDeRespuesta(regla);
                    if (media) await enviarMensajeBot(client, chatID, media, { caption: regla.respuesta || undefined });
                    else await enviarMensajeBot(client, chatID, regla.respuesta);
                } catch (error) {
                    console.error(`⚠️ No se pudo enviar la imagen de "${regla.nombre}", va solo el texto:`, error.message);
                    await enviarMensajeBot(client, chatID, regla.respuesta);
                }
                console.log(`💬 +${infoCliente.numero}: respuesta automática "${regla.nombre}".`);
                memoriaChats[chatID].push(`Mr X: ${regla.respuesta}`);
                return;
            }

            // 🛑 CORTAFUEGOS DE CORTESÍA
            const cortesiaRegex = /^(?:(?:ok|dale|sisi|si|listo|pronto|buenisimo|genial|perfecto|joya|impecable|excelente|oka|chau|hasta ma[ñn]ana|hasta luego|buenas noches|buenas tardes|buen dia|gracias a ti|de nada|muchas gracias|mil gracias|gracias|graciass+)\s*)+$/i;
            const textoCortesia = textoReglas.replace(/[.,!¡¿?]/g, '');
            const ultimoMensajeBot = memoriaChats[chatID].slice().reverse().find(m => m.startsWith('Mr X:'));
            const botHizoPregunta = ultimoMensajeBot && ultimoMensajeBot.includes('?');

            if (textoCortesia && cortesiaRegex.test(textoCortesia) && partesMultimedia.length === 0 && !botHizoPregunta) {
                if (ultimoAgradecimiento[infoCliente.numero] && (Date.now() - ultimoAgradecimiento[infoCliente.numero] < 14400000)) return;
                ultimoAgradecimiento[infoCliente.numero] = Date.now();
                await enviarMensajeBot(client, chatID, "¡A ti! 🙌 Cualquier cosita estamos en Elias Aguirre 331, piso 3. ¡Que tengas buen día!");
                memoriaChats[chatID].push(`Mr X: ¡A ti! 🙌...`);
                return;
            }

            try {
                if (!chatID.includes('@lid')) {
                    const chat = await client.getChatById(chatID);
                    await chat.sendStateTyping();
                }
            } catch (errTyping) {}

            const historialParaIA = memoriaChats[chatID].slice(-6).join("\n");

            let rIA = await obtenerRespuestaMrX(
                textoLimpio,
                historialParaIA,
                abierto,
                partesMultimedia.length > 0 ? partesMultimedia : null
            );
            rIA = rIA.trim();

            // ✋ Mientras la IA pensaba entró un agente: su respuesta ya no corresponde
            if (!control.botActivo() || pausado(chatID, infoCliente.numero)) {
                console.log(`✋ +${infoCliente.numero}: un humano intervino mientras la IA pensaba. Se descarta la respuesta.`);
                return;
            }

            const requiereHumano = /ALERTA:\s*(HUMANO|HARDWARE)/i.test(rIA);
            rIA = rIA.replace(/\[?ALERTA:.*?(\]|$)/gi, "").trim();

            if (rIA.length > 2) {
                await enviarMensajeBot(client, chatID, rIA);
                memoriaChats[chatID].push(`Mr X: ${rIA}`);
            }

            if (requiereHumano) {
                const numeroReal = infoCliente.numero;
                await control.pausarChat(numeroReal, { motivo: 'derivacion', nombre: infoCliente.nombre, horas: control.horasPausaHumano() });

                const esNumeroReal = !String(numeroReal).includes('lid') && String(numeroReal).length <= 13;
                const linkDirecto = esNumeroReal ? `\n🔗 https://wa.me/${numeroReal}` : '';
                console.log(`🚨 Derivación a Humano en chat +${numeroReal} (${infoCliente.nombre}). Bot silenciado.`);
                await avisarMonitor(client, `🚨 *REQ. HUMANO:* +${numeroReal} (${infoCliente.nombre})${linkDirecto}\n⏸️ Bot pausado ${control.horasPausaHumano()} h. Para reactivarlo: *!bot* en ese chat o desde el sistema.`);
            }

        } catch (error) {
            console.error('❌ Error en ejecución de IA:', error);
            try { await enviarMensajeBot(client, chatID, "Un momento por favor, el técnico de *Mr. X* 💻 ya te atiende."); } catch (e) {}
        } finally {
            procesandoChat.delete(chatID);
            if (buffersMensajes[chatID] && buffersMensajes[chatID].colaMensajes.length > 0) {
                buffersMensajes[chatID].timer = setTimeout(ejecutarBuffer, 2000);
            }
        }
    };

    buffersMensajes[chatID].timer = setTimeout(ejecutarBuffer, 8000);
}

// Imagen de una respuesta: la del sistema (dataURL en Firestore) o la del archivo local (reglas.js)
function mediaDeRespuesta(regla) {
    const m = /^data:([^;]+);base64,(.+)$/.exec(regla.imagen || '');
    if (m) return new MessageMedia(m[1], m[2], `${regla.id}.${m[1].split('/')[1] || 'jpg'}`);
    if (regla.rutaImagen && fs.existsSync(regla.rutaImagen)) return MessageMedia.fromFilePath(regla.rutaImagen);
    return null;
}

// ==============================================================
// 🛠️ FUNCIÓN 2: MENSAJES ENVIADOS DESDE EL NÚMERO DEL NEGOCIO
//   Comandos (se escriben en el chat del cliente; el mensaje se borra solo):
//     !pausa        → el bot deja de responder en ESTE chat hasta !bot
//     !bot          → el bot vuelve a responder en ESTE chat
//     !pausa todo   → apaga el bot para TODOS los chats   (también: !apagar)
//     !bot todo     → enciende el bot para todos          (también: !encender)
//     !limpiar      → borra la memoria del chat
//   Cualquier otro mensaje escrito por una persona = un agente atiende: el bot se silencia en ese chat.
// ==============================================================
async function manejarMensajePropio(message, client) {
    try {
        if (!message || !message.fromMe) return;
        if (message.timestamp < tiempoInicio) return;

        const chatID = message.to;
        if (!chatID || chatID === 'status@broadcast' || chatID.endsWith('@g.us') || chatID.endsWith('@newsletter')) return;
        const t = (typeof message.body === 'string' ? message.body : '').toLowerCase().trim().replace(/\s+/g, ' ');
        const esComando = t.startsWith('!');

        // Los comandos funcionan en cualquier chat; en el del monitor no se pausa nada
        if (chatID === NUMERO_MONITOR && !esComando) return;

        // Lo envió el bot (respuesta, banner, aviso): no es un humano
        if (!esComando && await loEnvioElBot(message)) return;

        const numero = await resolverNumero(chatID, client);
        const borrar = async () => { try { await message.delete(true); } catch (e) {} };

        if (t === '!pausa todo' || t === '!apagar') {
            await borrar();
            await control.cambiarEstadoGlobal(false);
            console.log('🔴 Bot APAGADO para todos los chats (comando de WhatsApp).');
            await avisarMonitor(client, '🔴 *Bot apagado* para todos los chats. Para encenderlo: *!bot todo* o desde el sistema.');
            return;
        }
        if (t === '!bot todo' || t === '!encender') {
            await borrar();
            await control.cambiarEstadoGlobal(true);
            console.log('🟢 Bot ENCENDIDO para todos los chats (comando de WhatsApp).');
            await avisarMonitor(client, '🟢 *Bot encendido* para todos los chats.');
            return;
        }
        if (t === '!pausa') {
            await borrar();
            await control.pausarChat(numero, { motivo: 'manual', horas: null });
            console.log(`⏸️ Bot pausado manualmente con !pausa en +${numero}`);
            await avisarMonitor(client, `⏸️ *Bot en pausa* en +${numero} hasta que escribas *!bot* en ese chat.`);
            return;
        }
        if (t === '!bot') {
            await borrar();
            await control.reanudarChat(numero);
            if (numero !== soloNumero(chatID)) await control.reanudarChat(soloNumero(chatID));
            console.log(`🤖 Bot reactivado con !bot en +${numero}`);
            await avisarMonitor(client, `🤖 *Bot reactivado* en +${numero}.`);
            return;
        }
        if (t === '!limpiar') {
            await borrar();
            delete memoriaChats[chatID];
            delete bannersEnviados[chatID];
            console.log(`🧹 Memoria borrada en +${numero}`);
            await avisarMonitor(client, `🧹 *Memoria y banners reiniciados* para el chat +${numero}.`);
            return;
        }
        if (esComando) return;

        // 👤 Escribió un agente: el bot se silencia en este chat
        if (!memoriaChats[chatID]) memoriaChats[chatID] = [];
        if (t) {
            memoriaChats[chatID].push(`Mr X (Humano): ${message.body}`);
            if (memoriaChats[chatID].length > 10) memoriaChats[chatID].shift();
        }
        ultimaActividad[chatID] = Date.now();

        const horas = control.horasPausaHumano();
        const yaPausado = control.estaPausado(numero);
        await control.pausarChat(numero, { motivo: 'humano', horas });
        if (!yaPausado) console.log(`👤 Un agente escribió a +${numero}: bot silenciado ${horas} h en ese chat.`);

    } catch (errorGeneral) {
        console.error("❌ Error atrapado en manejarMensajePropio:", errorGeneral.message);
    }
}

// 🧹 Limpieza de memoria (las pausas viven en Firestore y vencen solas)
setInterval(() => {
    const ahora = Date.now();
    for (const [id, ms] of idsEnviadosPorBot) if (ahora - ms > 10 * 60 * 1000) idsEnviadosPorBot.delete(id);
    for (const chat in ultimaActividad) {
        if (ahora - ultimaActividad[chat] > 43200000) {
            delete ultimaActividad[chat];
            delete memoriaChats[chat];
            delete bannersEnviados[chat];
        }
    }
}, 3600000);

module.exports = { manejarMensaje, manejarMensajePropio };
