// ==============================================================
// 🎛️ CONTROL DEL BOT DESDE FIRESTORE (lo edita el sistema Mr. X → "Bot WhatsApp")
//
//   botConfig/estado        { activo: bool, horasPausaHumano: number }
//   botPausas/{numero}      { numero, nombre, motivo: 'humano'|'manual'|'derivacion', desde, hasta (ms | null = hasta reactivar) }
//   botRespuestas/{id}      { nombre, palabras: [..], modo: 'contiene'|'exacto', respuesta, imagen (dataURL) | null,
//                             activo, orden }
//
// Todo se escucha en vivo: lo que se cambia en el sistema aplica al instante, y las pausas sobreviven a reinicios.
// Si Firestore no responde, el bot sigue con lo último que sabía (o con reglas.js si nunca cargó).
// ==============================================================
const { db, admin } = require('./firebase');
const reglasLocales = require('./reglas.js');

const HORAS_PAUSA_POR_DEFECTO = 12;

let config = { activo: true, horasPausaHumano: HORAS_PAUSA_POR_DEFECTO };
const pausas = new Map();     // numero -> { motivo, hasta, ... }
let respuestas = null;        // null = todavía no llegaron de Firestore (se usan las de reglas.js)

// ---------- 🔤 Coincidencia de palabras clave (MISMA lógica que el sistema: src/utils/botRespuestas.js) ----------
const normalizar = (t) => String(t || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')   // sin tildes
    .replace(/[^a-z0-9ñ\s]/g, ' ')                      // sin signos ni emojis
    .replace(/\s+/g, ' ')
    .trim();

// Una palabra clave encaja con una palabra del mensaje si es igual o es su plural ("impresora" ~ "impresoras").
// Las palabras clave cortas (menos de 4 letras) tienen que ser exactas, para no confundir "si" con "sistema".
const mismaPalabra = (clave, palabra) =>
    palabra === clave || (clave.length >= 4 && palabra.startsWith(clave) && palabra.length - clave.length <= 2);

// "contiene": todas las palabras de la frase clave aparecen en el mensaje (en cualquier orden)
// "exacto":   el mensaje completo es igual a la frase clave (ej. solo "hola")
function coincide(respuesta, mensaje) {
    const texto = normalizar(mensaje);
    if (!texto) return false;
    const palabrasMensaje = texto.split(' ');
    return (respuesta.palabras || []).some((frase) => {
        const f = normalizar(frase);
        if (!f) return false;
        if (respuesta.modo === 'exacto') return texto === f;
        return f.split(' ').every((clave) => palabrasMensaje.some((p) => mismaPalabra(clave, p)));
    });
}

// reglas.js (regex) como respaldo, con la misma forma que las de Firestore
const respaldoLocal = reglasLocales.map((r, i) => ({
    id: r.id || `local_${i}`,
    nombre: r.id,
    activo: true,
    orden: i,
    respuesta: r.respuesta,
    rutaImagen: r.media || null,
    _regex: r.regex
}));

function buscarRespuesta(mensaje) {
    if (respuestas === null) {
        const limpio = String(mensaje || '').replace(/[.,!¡¿?]/g, '').trim();
        return respaldoLocal.find((r) => r._regex.test(limpio)) || null;
    }
    return respuestas.find((r) => r.activo !== false && coincide(r, mensaje)) || null;
}

// ---------- ⏸️ Pausas ----------
const pausaVigente = (p) => !!p && (p.hasta === null || p.hasta === undefined || p.hasta > Date.now());

function estaPausado(...claves) {
    return claves.filter(Boolean).some((c) => pausaVigente(pausas.get(String(c))));
}

const botActivo = () => config.activo !== false;
const horasPausaHumano = () => {
    const h = Number(config.horasPausaHumano);
    return Number.isFinite(h) && h > 0 ? h : HORAS_PAUSA_POR_DEFECTO;
};

// horas: número = pausa con vencimiento · null = hasta que alguien lo reactive (!bot o el sistema)
async function pausarChat(numero, { motivo, nombre = '', horas = null } = {}) {
    const clave = String(numero);
    const hasta = horas === null ? null : Date.now() + horas * 3600000;
    const previa = pausas.get(clave);
    // Una pausa indefinida (manual) no se acorta porque después escriba un humano
    if (previa && pausaVigente(previa) && previa.hasta === null && hasta !== null) return;
    const datos = { numero: clave, nombre: nombre || previa?.nombre || '', motivo, desde: Date.now(), hasta };
    pausas.set(clave, datos);
    try {
        await db.collection('botPausas').doc(clave).set({ ...datos, actualizado: admin.firestore.FieldValue.serverTimestamp() });
    } catch (e) {
        console.error('⚠️ No se pudo guardar la pausa en Firestore (queda en memoria):', e.message);
    }
}

async function reanudarChat(numero) {
    const clave = String(numero);
    pausas.delete(clave);
    try { await db.collection('botPausas').doc(clave).delete(); }
    catch (e) { console.error('⚠️ No se pudo borrar la pausa en Firestore:', e.message); }
}

async function cambiarEstadoGlobal(activo) {
    config = { ...config, activo };
    try {
        await db.collection('botConfig').doc('estado').set({
            activo, actualizado: admin.firestore.FieldValue.serverTimestamp(), actualizadoPor: 'WhatsApp'
        }, { merge: true });
    } catch (e) {
        console.error('⚠️ No se pudo guardar el estado del bot en Firestore:', e.message);
    }
}

// ---------- 📡 Escuchas en vivo ----------
let iniciado = false;
function iniciarControl() {
    if (iniciado) return;
    iniciado = true;

    db.collection('botConfig').doc('estado').onSnapshot((snap) => {
        const d = snap.exists ? snap.data() : {};
        const antes = botActivo();
        config = { activo: d.activo !== false, horasPausaHumano: d.horasPausaHumano ?? HORAS_PAUSA_POR_DEFECTO };
        if (antes !== botActivo() || !snap.exists) {
            console.log(`🎛️ Bot ${botActivo() ? 'ENCENDIDO 🟢' : 'APAGADO 🔴 (no responde a nadie)'} · pausa al intervenir un humano: ${horasPausaHumano()} h`);
        }
    }, (e) => console.error('❌ [CONTROL] Error leyendo botConfig:', e.message));

    db.collection('botPausas').onSnapshot((snap) => {
        pausas.clear();
        snap.forEach((d) => pausas.set(d.id, d.data()));
    }, (e) => console.error('❌ [CONTROL] Error leyendo botPausas:', e.message));

    db.collection('botRespuestas').onSnapshot((snap) => {
        if (snap.empty) {
            respuestas = null;
            console.log('💬 [RESPUESTAS] No hay respuestas en el sistema: se usan las de reglas.js.');
            return;
        }
        respuestas = snap.docs
            .map((d) => ({ id: d.id, ...d.data() }))
            .sort((a, b) => (a.orden ?? 999) - (b.orden ?? 999));
        console.log(`💬 [RESPUESTAS] ${respuestas.filter((r) => r.activo !== false).length} respuestas activas desde el sistema.`);
    }, (e) => console.error('❌ [CONTROL] Error leyendo botRespuestas (se siguen usando las últimas):', e.message));

    // Limpieza de pausas vencidas en Firestore (para que el sistema no muestre chats ya reactivados)
    setInterval(() => {
        for (const [numero, p] of pausas) {
            if (!pausaVigente(p)) reanudarChat(numero);
        }
    }, 10 * 60 * 1000);
}

module.exports = {
    iniciarControl, buscarRespuesta, coincide, normalizar,
    botActivo, horasPausaHumano, estaPausado, pausarChat, reanudarChat, cambiarEstadoGlobal
};
