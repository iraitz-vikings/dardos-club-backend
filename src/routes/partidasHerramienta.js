import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import rateLimit from "express-rate-limit";
import { pinLimiter } from "../middleware/loginLimiter.js";
import {
  partidosPendientesDeJugador,
  partidosPendientesDelClub,
  localizarPartidoConConfig,
  resolverParticipante,
  ladosDePartida,
  legsGanadosDePartida,
  indiceLadoDe,
  anfitrionesDePartida,
  ladosDelDispositivo,
  listosEfectivos,
} from "../lib/partidasHerramienta.js";
import { limpiarConfigJuego } from "../lib/configuracionHerramienta.js";
import { urlPublicaAmistoso } from "../lib/enlacesPublicos.js";
import { aplicarResultadoCuadroPartido } from "./torneosClub.js";
import { aplicarResultadoPartidoLiga } from "./ligasClub.js";
import { pinValido } from "./jugadores.js";
import { requireAuth, requireRole } from "./auth.js";
import { notificarJugador } from "./notificar.js";
import { leerIdsFabricantes, guardarIdsFabricantes } from "../lib/fabricanteMedias.js";
import { IDIOMAS_AVISOS_VALIDOS } from "./perfil.js";
import { generarEnlaceCheckIn } from "./telegram.js";
import { JUGADOR_PUBLICO } from "../lib/selectsJugador.js";

// Flujo público de juego con la herramienta de marcador (Slice 3+4 del plan
// "herramienta-marcador-torneos-ligas", guardado en el proyecto): un jugador
// se identifica con su PIN de partidas (ver Slice 1, src/routes/jugadores.js
// PUT /:id/pin) desde un dispositivo junto a la diana — normalmente
// compartido entre los dos rivales, ver decisión de fases en el plan —,
// elige el partido de torneo/liga que va a jugar de entre los suyos
// pendientes, y juega con el marcador de la app en vez de que el admin meta
// el resultado a mano. Al terminar (alcanzado "al mejor de N"), el resultado
// se aplica solo al partido real reutilizando exactamente la misma lógica
// que el PUT de administración manual.
//
// Token de esta ruta: JWT con { tipo: "partida", jugadorId }, totalmente
// aparte del JWT de socio (auth.js, que lleva { sub, rol }) — un PIN de 4
// dígitos no es una contraseña de socio y no debe poder hacer nada que un
// login de socio pueda hacer. Vida corta pensada para una sesión de juego en
// un dispositivo compartido, no para dejar sesión abierta días.

const router = Router();

function firmarTokenPartida(jugador) {
  return jwt.sign({ tipo: "partida", jugadorId: jugador.id }, process.env.JWT_SECRET, { expiresIn: "12h" });
}

// jugadorId del token de PIN de la petición, o null si no trae uno válido
// (para rutas públicas que dan algo más a los jugadores identificados).
function jugadorPartidaDeLaPeticion(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return null;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    return payload.tipo === "partida" && payload.jugadorId ? payload.jugadorId : null;
  } catch {
    return null;
  }
}

// --- Sesión de la cuenta del club (tablet del local) -----------------------
// Token { tipo: "partida", club: true, usuarioId } — sin jugadorId, así que
// requireJugadorPartida (y todo lo que es "de un jugador": perfil, cámaras,
// sus competiciones…) lo sigue rechazando. Solo lo aceptan las rutas de jugar
// un partido, con requireJugadorOClub, y ahí la cuenta del club puede llevar
// cualquier partido: es un dispositivo de confianza que está en el local,
// como cuando el admin metía el resultado a mano.
function firmarTokenClub(usuarioId) {
  return jwt.sign({ tipo: "partida", club: true, usuarioId }, process.env.JWT_SECRET, { expiresIn: "12h" });
}

function requireJugadorOClub(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "No has iniciado sesión con tu PIN." });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.tipo !== "partida") throw new Error("token no es de partida");
    if (payload.club && payload.usuarioId) {
      req.modoClub = true;
      req.jugadorPartidaId = null;
      return next();
    }
    if (!payload.jugadorId) throw new Error("token sin jugador");
    req.jugadorPartidaId = payload.jugadorId;
    next();
  } catch {
    return res.status(401).json({ error: "Tu sesión ha caducado, vuelve a identificarte con tu PIN." });
  }
}

// Quién ha hecho algo, para registradoPor/enviadoPor.
function autorDe(req) {
  return req.modoClub ? "club" : req.jugadorPartidaId;
}

// ¿Puede esta petición tocar esta partida? La cuenta del club, siempre; un
// jugador, solo si juega en ella.
function puedeLlevarPartida(req, partida) {
  return !!req.modoClub || indiceLadoDe(partida, req.jugadorPartidaId) !== -1;
}

function requireJugadorPartida(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "No has iniciado sesión con tu PIN." });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.tipo !== "partida" || !payload.jugadorId) throw new Error("token no es de partida");
    req.jugadorPartidaId = payload.jugadorId;
    next();
  } catch {
    return res.status(401).json({ error: "Tu sesión ha caducado, vuelve a identificarte con tu PIN." });
  }
}

// GET /api/partidas-herramienta/jugadores - lista pública (sin datos
// sensibles) de TODOS los jugadores del club, para el selector de "¿quién
// eres?" al iniciar sesión — incluye `tienePinPartidas` para que el
// frontend sepa si tiene que pedir el PIN existente o dejarle elegir uno
// nuevo (ver POST /pin más abajo). Antes solo salían los que ya tenían PIN
// puesto, así que la primera vez alguien no aparecía en la lista y no había
// forma de arrancar sin pasar antes por el admin o el perfil — bug
// reportado por Iraitz el 2026-09-09.
router.get("/jugadores", async (_req, res) => {
  const jugadores = await prisma.jugador.findMany({
    select: { id: true, nombre: true, apodo: true, pinPartidasHash: true },
    orderBy: { nombre: "asc" },
  });
  res.json(jugadores.map(({ pinPartidasHash, ...j }) => ({ ...j, tienePinPartidas: !!pinPartidasHash })));
});

// POST /api/partidas-herramienta/pin - un jugador que todavía no tiene PIN
// de partidas se pone uno él mismo, la primera vez que intenta entrar a la
// herramienta (sin esto había que pedirle a un admin que se lo pusiera
// antes desde AdminJugadores.jsx, o que el propio socio fuera a su perfil).
// Si ya tiene uno puesto, no se puede cambiar por aquí (para eso está el
// admin o el perfil, que si requieren sesión de socio) — solo sirve para la
// puesta en marcha inicial. pinLimiter por IP + jugador, igual que /login.
router.post("/pin", pinLimiter, async (req, res) => {
  const { jugadorId, pin } = req.body;
  if (!jugadorId || !pinValido(pin)) {
    return res.status(400).json({ error: "Elige quién eres y un PIN de 4 dígitos." });
  }
  const jugador = await prisma.jugador.findUnique({ where: { id: jugadorId } });
  if (!jugador) return res.status(404).json({ error: "Jugador no encontrado" });
  if (jugador.pinPartidasHash) {
    return res.status(409).json({
      error: "Ese jugador ya tiene un PIN puesto. Si no os acordáis, un admin puede cambiarlo, o el propio socio desde su perfil.",
    });
  }
  const pinPartidasHash = await bcrypt.hash(pin, 10);
  const actualizado = await prisma.jugador.update({ where: { id: jugador.id }, data: { pinPartidasHash } });
  res.status(201).json({ token: firmarTokenPartida(actualizado), jugador: { id: actualizado.id, nombre: actualizado.apodo || actualizado.nombre } });
});

// POST /api/partidas-herramienta/login - identificación con PIN (no es un
// login de socio: ver el comentario de arriba). pinLimiter por IP + jugador,
// para que probar PINs de 4 dígitos uno detrás de otro no sea viable (ver
// middleware/loginLimiter.js).
router.post("/login", pinLimiter, async (req, res) => {
  const { jugadorId, pin } = req.body;
  if (!jugadorId || !pin) return res.status(400).json({ error: "Faltan datos" });
  const jugador = await prisma.jugador.findUnique({ where: { id: jugadorId } });
  if (!jugador || !jugador.pinPartidasHash) {
    return res.status(401).json({ error: "PIN incorrecto" });
  }
  const ok = await bcrypt.compare(pin, jugador.pinPartidasHash);
  if (!ok) return res.status(401).json({ error: "PIN incorrecto" });
  res.json({ token: firmarTokenPartida(jugador), jugador: { id: jugador.id, nombre: jugador.apodo || jugador.nombre } });
});

// POST /api/partidas-herramienta/club-sesion - la cuenta del club (socio con
// rol "club") logueada en la zona de miembros pide un token
// de la herramienta sin PIN, para la tablet del local: así en un torneo nadie
// tiene que identificarse, solo elegir el partido. Ver firmarTokenClub.
router.post("/club-sesion", requireAuth, requireRole("club"), async (req, res) => {
  res.json({
    token: firmarTokenClub(req.usuario.sub),
    jugador: { id: null, nombre: "Cuenta del club", club: true },
  });
});

// GET /api/partidas-herramienta/pendientes - partidos del jugador logueado
// que tienen la herramienta activa y todavía no tienen ganador. Query
// opcional entidadTipo=torneo|liga & entidadId=... para acotar a una sola
// página pública (si no se pasa, devuelve de todos los torneos/ligas).
router.get("/pendientes", requireJugadorOClub, async (req, res) => {
  const { entidadTipo, entidadId } = req.query;
  let pendientes = req.modoClub
    ? await partidosPendientesDelClub(prisma)
    : await partidosPendientesDeJugador(prisma, req.jugadorPartidaId);
  if (entidadTipo) pendientes = pendientes.filter((p) => p.entidadTipo === entidadTipo);
  if (entidadId) pendientes = pendientes.filter((p) => p.entidadId === entidadId);
  res.json(pendientes);
});

// GET /api/partidas-herramienta/mi-perfil - perfil del jugador identificado
// con PIN (pestaña pública "Invitados"). Pensado para amigos/invitados sin
// cuenta de socio: pueden editar su ficha (foto, nombre, apodo) y sus alias
// de fabricante para las medias, igual que un socio en su perfil. Los
// miembros (con usuarioId) tienen su perfil completo en la zona de socios, así
// que aquí solo se les indica que lo gestionen allí (esMiembro: true).
router.get("/mi-perfil", requireJugadorPartida, async (req, res) => {
  const jugador = await prisma.jugador.findUnique({ where: { id: req.jugadorPartidaId } });
  if (!jugador) return res.status(404).json({ error: "No se ha encontrado tu ficha de jugador." });
  res.json({
    id: jugador.id,
    nombre: jugador.nombre,
    apodo: jugador.apodo,
    avatarUrl: jugador.avatarUrl,
    esMiembro: !!jugador.usuarioId,
    idiomaAvisos: jugador.idiomaAvisos,
    idsFabricantes: await leerIdsFabricantes(jugador.id),
  });
});

// GET /api/partidas-herramienta/mi-perfil/telegram - el invitado identificado
// con PIN consulta si tiene los avisos por Telegram vinculados y obtiene su
// deep-link al bot, para darse de alta él mismo desde su perfil sin esperar a
// que el admin le mande el enlace (/aviso/:token sigue funcionando igual: es
// el mismo token de check-in, ver generarEnlaceCheckIn en telegram.js).
router.get("/mi-perfil/telegram", requireJugadorPartida, async (req, res) => {
  const jugador = await prisma.jugador.findUnique({
    where: { id: req.jugadorPartidaId },
    include: { suscripcionTelegram: { select: { id: true } } },
  });
  if (!jugador) return res.status(404).json({ error: "No se ha encontrado tu ficha de jugador." });
  const enlace = await generarEnlaceCheckIn(jugador.id);
  res.json({ telegramVinculado: !!jugador.suscripcionTelegram, urlTelegram: enlace.urlTelegram });
});

// PUT /api/partidas-herramienta/mi-perfil - el jugador identificado con PIN
// edita su propia ficha. Solo para amigos/invitados: si es un miembro
// (usuarioId), se rechaza y se le remite a la zona de socios, donde su
// nombre/foto ya se gestionan con su cuenta.
router.put("/mi-perfil", requireJugadorPartida, async (req, res) => {
  const jugador = await prisma.jugador.findUnique({ where: { id: req.jugadorPartidaId } });
  if (!jugador) return res.status(404).json({ error: "No se ha encontrado tu ficha de jugador." });
  if (jugador.usuarioId) {
    return res.status(403).json({ error: "Tu perfil de miembro se gestiona desde la zona de socios." });
  }
  const { nombre, apodo, avatarUrl, idsFabricantes, idiomaAvisos } = req.body || {};
  if (nombre !== undefined && !String(nombre).trim()) {
    return res.status(400).json({ error: "El nombre no puede quedar vacío." });
  }
  if (idiomaAvisos !== undefined && !IDIOMAS_AVISOS_VALIDOS.includes(idiomaAvisos)) {
    return res.status(400).json({ error: "Idioma de avisos no válido." });
  }
  const actualizado = await prisma.jugador.update({
    where: { id: jugador.id },
    data: {
      nombre: nombre !== undefined ? String(nombre).trim() : undefined,
      apodo: apodo !== undefined ? String(apodo).trim() || null : undefined,
      avatarUrl: avatarUrl !== undefined ? avatarUrl || null : undefined,
      idiomaAvisos: idiomaAvisos !== undefined ? idiomaAvisos : undefined,
    },
  });
  await guardarIdsFabricantes(jugador.id, idsFabricantes);
  res.json({
    id: actualizado.id,
    nombre: actualizado.nombre,
    apodo: actualizado.apodo,
    avatarUrl: actualizado.avatarUrl,
    esMiembro: false,
    idiomaAvisos: actualizado.idiomaAvisos,
    idsFabricantes: await leerIdsFabricantes(jugador.id),
  });
});

// GET /api/partidas-herramienta/mis-competiciones - torneos y ligas en los
// que participa el jugador identificado con PIN y que el admin ha marcado
// "anclar a inicio" (pestaña pública /torneos). Cada jugador solo ve las
// suyas. Participar = estar en algún cuadrante del torneo (o cuadrante final
// de una liga) o en la lista de participantes de la liga.
router.get("/mis-competiciones", requireJugadorPartida, async (req, res) => {
  const jugadorId = req.jugadorPartidaId;
  const enJugador = { OR: [{ jugador1Id: jugadorId }, { jugador2Id: jugadorId }] };
  const [enCuadrantes, enLigas] = await Promise.all([
    prisma.participanteCuadrante.findMany({
      where: { ...enJugador, cuadrante: { OR: [{ torneoClub: { anclarInicio: true, borradoEn: null } }, { liga: { anclarInicio: true, borradoEn: null } }] } },
      include: { cuadrante: { include: { torneoClub: true, liga: true } } },
    }),
    prisma.participanteLiga.findMany({
      where: { ...enJugador, liga: { anclarInicio: true, borradoEn: null } },
      include: { liga: true },
    }),
  ]);
  const vistas = new Map();
  const anadir = (tipo, e, etiqueta) => {
    if (!e || !e.anclarInicio || e.borradoEn) return;
    const clave = `${tipo}:${e.id}`;
    if (vistas.has(clave)) return;
    vistas.set(clave, {
      tipo,
      id: e.id,
      nombre: e.nombre,
      insigniaUrl: e.insigniaUrl,
      fechaInicio: e.fechaInicio,
      fechaFin: e.fechaFin,
      finalizado: e.finalizado,
      etiquetaPropia: etiqueta,
    });
  };
  for (const p of enCuadrantes) {
    if (p.cuadrante.torneoClub) anadir("torneo", p.cuadrante.torneoClub, p.etiqueta);
    else anadir("liga", p.cuadrante.liga, p.etiqueta);
  }
  for (const p of enLigas) anadir("liga", p.liga, p.etiqueta);
  res.json([...vistas.values()].sort((a, b) => new Date(b.fechaInicio) - new Date(a.fechaInicio)));
});

// GET /api/partidas-herramienta/mis-competiciones-externas - equipos y
// competiciones externas (ligas/torneos de plataformas como Connection,
// Radikal o Phoenix) del jugador identificado con PIN, para la pestaña
// "Competiciones" de la página pública de invitados (pedido de Iraitz,
// 2026-10-09: hay invitados que juegan en equipos del club en competiciones
// externas y hasta ahora solo los socios las veían, en su zona). Solo
// lectura y solo las inscripciones en las que está el jugador: en la
// plantilla de la inscripción, en la plantilla del equipo del club o como
// capitán. Sin las notas del capitán (son internas del equipo) ni datos de
// los jugadores más allá de nombre/apodo.
router.get("/mis-competiciones-externas", requireJugadorPartida, async (req, res) => {
  const jugadorId = req.jugadorPartidaId;
  const inscripciones = await prisma.equipoTorneo.findMany({
    where: {
      OR: [
        { jugadores: { some: { jugadorId } } },
        { capitanId: jugadorId },
        { equipoClub: { OR: [{ capitanId: jugadorId }, { miembros: { some: { jugadorId } } }] } },
      ],
    },
    include: {
      torneo: {
        include: {
          plataforma: { select: { id: true, nombre: true } },
          // Tabla compartida por todo el torneo/liga (Radikal), ver
          // includeTorneo en competicionesExternas.js.
          clasificacion: { where: { equipoTorneoId: null }, orderBy: { posicion: "asc" } },
        },
      },
      equipoClub: {
        select: {
          id: true,
          nombre: true,
          tipo: true,
          escudoUrl: true,
          capitan: JUGADOR_PUBLICO,
          miembros: { include: { jugador: JUGADOR_PUBLICO }, orderBy: { creadoEn: "asc" } },
        },
      },
      capitan: JUGADOR_PUBLICO,
      jugadores: { include: { jugador: JUGADOR_PUBLICO } },
      partidos: { include: { maquina: { select: { id: true, nombre: true } } }, orderBy: { fecha: "asc" } },
      clasificacion: { orderBy: { posicion: "asc" } },
    },
  });

  const porTorneo = new Map();
  for (const ins of inscripciones) {
    const tx = ins.torneo;
    if (!porTorneo.has(tx.id)) {
      porTorneo.set(tx.id, {
        id: tx.id,
        nombre: tx.nombre,
        nivel: tx.nivel,
        temporada: tx.temporada,
        terminado: tx.terminado,
        plataforma: tx.plataforma,
        clasificacion: tx.clasificacion,
        equipos: [],
      });
    }
    const equipoClub = ins.equipoClub;
    const capitan = equipoClub?.capitan || ins.capitan || null;
    // Plantilla: la de la inscripción si la hay; si no, la del equipo del club.
    const plantilla = ins.jugadores.length > 0
      ? ins.jugadores.map((j) => j.jugador)
      : (equipoClub?.miembros || []).map((m) => m.jugador);
    porTorneo.get(tx.id).equipos.push({
      id: ins.id,
      nombre: equipoClub?.nombre || ins.nombreEquipo || null,
      tipo: equipoClub?.tipo || null,
      escudoUrl: equipoClub?.escudoUrl || null,
      capitan,
      cocapitanes: (equipoClub?.miembros || []).filter((m) => m.cocapitan && m.jugadorId !== capitan?.id).map((m) => m.jugador),
      plantilla,
      clasificacion: ins.clasificacion,
      partidos: ins.partidos.map((p) => ({
        id: p.id,
        fecha: p.fecha,
        rival: p.rival,
        resultado: p.resultado,
        fijado: p.fijado,
        jornada: p.jornada,
        maquina: p.maquina,
      })),
    });
  }
  // En juego primero, luego por nombre.
  const lista = [...porTorneo.values()].sort((a, b) => (a.terminado - b.terminado) || a.nombre.localeCompare(b.nombre, "es"));
  res.json(lista);
});

function formatearPartida(fila) {
  return {
    id: fila.id,
    juego: fila.juego,
    alMejorDe: fila.alMejorDe,
    apertura: fila.apertura,
    cierre: fila.cierre,
    modoCricket: fila.modoCricket,
    etiqueta1: fila.etiqueta1,
    etiqueta2: fila.etiqueta2,
    jugadoresId1: fila.jugadoresId1,
    jugadoresId2: fila.jugadoresId2,
    nombres1: fila.nombres1,
    nombres2: fila.nombres2,
    legs: fila.legs,
    legsGanados1: fila.legsGanados1,
    legsGanados2: fila.legsGanados2,
    finalizada: fila.finalizada,
    amistosa: fila.amistosa,
    visitaEnCurso: fila.visitaEnCurso,
    listosInicio: fila.listosInicio || [],
    modoJuego: fila.modoJuego || null,
    // Siempre presentes, también en partidas de 2 lados (ver ladosDePartida):
    // el frontend trabaja solo con estos.
    lados: ladosDePartida(fila),
    legsGanadosLados: legsGanadosDePartida(fila),
    ordenLados: fila.ordenLados || [],
    anfitriones: anfitrionesDePartida(fila),
  };
}

// Partida jugada desde varios dispositivos (uno por lado), con turnos
// sincronizados por el backend: cuando en la sala de espera todos los lados
// pulsan "Inicio" cada uno desde el suyo (modoJuego "remoto", ver POST
// /:id/listo). Cualquier partida (torneo, liga o amistoso) se puede jugar
// también en local, con todos en un dispositivo. Amistosos de antes de
// existir modoJuego: remotos, como entonces.
function esPartidaRemota(partida) {
  return partida.modoJuego ? partida.modoJuego === "remoto" : partida.amistosa;
}

// La sala de espera se da por completada cuando cada lado tiene al menos un
// jugador que ha pulsado "Inicio" (en parejas basta con uno de los dos: lo
// normal es que cada pareja comparta dispositivo). Los que juegan en el
// dispositivo de otro (ver `anfitriones` en schema.prisma) cuentan como
// listos en cuanto lo está su anfitrión.
function ladosListos(partida, listos) {
  const efectivos = listosEfectivos(partida, listos);
  return ladosDePartida(partida).every((l) => l.jugadoresId.some((id) => efectivos.has(id)));
}

const MAX_JUGADORES_AMISTOSO = 8;

// POST /api/partidas-herramienta/amistosa - un socio logueado (sesión normal,
// no PIN: hace falta para poder elegir rivales del listado del club con
// garantías) reta a otros jugadores del club a un amistoso fuera de
// torneo/liga (plan "partido-amistoso-remoto", guardado en el proyecto). A
// diferencia de /iniciar, aquí no hay ronda/jornada de la que heredar
// juego/reglas: las elige directamente el creador, así que "ambos" (501 o
// Cricket a elegir) no tiene sentido y se rechaza.
//
// body: { participantes: [...] } en orden de tiro, cada uno { yo: true } (el
// propio creador), { jugadorId } o { nombreNuevo } (alta de amigo nueva sobre
// la marcha, igual que ya se hace al apuntar invitados a un torneo) — de 2 a
// MAX_JUGADORES_AMISTOSO, cada uno su propio lado (2026-10-30: antes solo 1
// contra 1). Se sigue aceptando el formato antiguo { rivalJugadorId } o
// { rivalNombreNuevo } (el creador primero). Más { juego, alMejorDe,
// apertura?, cierre?, modoCricket? }.
//
// Cuenta del club (rol "club", la tablet del local): crea un amistoso LOCAL
// entre jugadores que están delante de la tablet. No juega ella ({ yo } no
// vale), no se avisa a nadie (están ahí), y la partida nace ya en modo local
// con todos listos, en el orden de tiro de la lista: se abre y se juega.
router.post("/amistosa", requireAuth, async (req, res) => {
  const esClub = req.usuario.rol === "club";
  const creador = esClub ? null : await prisma.jugador.findUnique({ where: { usuarioId: req.usuario.sub } });
  if (!esClub && !creador) {
    return res.status(400).json({ error: "Tu cuenta de socio no tiene una ficha de jugador vinculada." });
  }

  let entrada = Array.isArray(req.body.participantes) ? req.body.participantes : null;
  if (esClub && !entrada) return res.status(400).json({ error: "Elige los jugadores del amistoso." });
  if (esClub && entrada.some((p) => p && p.yo)) {
    return res.status(400).json({ error: "La cuenta del club no juega: elige los jugadores." });
  }
  if (!entrada) {
    const { rivalJugadorId, rivalNombreNuevo } = req.body;
    if (rivalNombreNuevo && String(rivalNombreNuevo).trim()) entrada = [{ yo: true }, { nombreNuevo: rivalNombreNuevo }];
    else if (rivalJugadorId) entrada = [{ yo: true }, { jugadorId: rivalJugadorId }];
    else return res.status(400).json({ error: "Falta elegir un rival, o el nombre de un amigo nuevo." });
  }
  if (!esClub && !entrada.some((p) => p && p.yo)) entrada = [{ yo: true }, ...entrada];
  if (entrada.length < 2) {
    return res.status(400).json({ error: esClub ? "Elige al menos dos jugadores." : "Elige al menos un rival." });
  }
  if (entrada.length > MAX_JUGADORES_AMISTOSO) {
    return res.status(400).json({ error: `Como mucho ${MAX_JUGADORES_AMISTOSO} jugadores por amistoso.` });
  }

  const config = limpiarConfigJuego(req.body, { requerida: true });
  if (!config.ok) return res.status(400).json({ error: config.error });
  if (config.valor.juego === "ambos") {
    return res.status(400).json({ error: 'Elige 501 o Cricket para el amistoso (no vale "ambos").' });
  }

  // Se comprueba todo antes de dar de alta a ningún amigo nuevo, para no
  // dejar fichas sueltas si la petición acaba rechazada.
  const ids = new Set();
  const existentes = {};
  for (const p of entrada) {
    if (!p || typeof p !== "object") return res.status(400).json({ error: "Participante no válido." });
    if (p.yo) {
      if (ids.has(creador.id)) return res.status(400).json({ error: "Estás repetido en la lista." });
      ids.add(creador.id);
    } else if (p.jugadorId) {
      if (creador && p.jugadorId === creador.id) return res.status(400).json({ error: "No puedes retarte a ti mismo." });
      if (ids.has(p.jugadorId)) return res.status(400).json({ error: "Hay un jugador repetido en la lista." });
      const jugador = await prisma.jugador.findUnique({ where: { id: p.jugadorId } });
      if (!jugador) return res.status(404).json({ error: "Rival no encontrado." });
      existentes[jugador.id] = jugador;
      ids.add(jugador.id);
    } else if (!(typeof p.nombreNuevo === "string" && p.nombreNuevo.trim())) {
      return res.status(400).json({ error: "Falta el nombre de algún amigo nuevo." });
    }
  }
  const jugadores = [];
  for (const p of entrada) {
    if (p.yo) jugadores.push(creador);
    else if (p.jugadorId) jugadores.push(existentes[p.jugadorId]);
    else jugadores.push(await prisma.jugador.create({ data: { nombre: p.nombreNuevo.trim() } }));
  }

  const nombre = (j) => j.apodo || j.nombre;
  const lados = jugadores.map((j) => ({ etiqueta: nombre(j), jugadoresId: [j.id], nombres: [nombre(j)] }));
  const resto = jugadores.slice(1);
  const creada = await prisma.partidaHerramienta.create({
    data: {
      amistosa: true,
      juego: config.valor.juego,
      alMejorDe: config.valor.alMejorDe,
      apertura: config.valor.apertura || null,
      cierre: config.valor.cierre || null,
      modoCricket: config.valor.modoCricket || null,
      etiqueta1: nombre(jugadores[0]),
      etiqueta2: resto.map(nombre).join(", "),
      jugadoresId1: [jugadores[0].id],
      jugadoresId2: resto.map((j) => j.id),
      nombres1: [nombre(jugadores[0])],
      nombres2: resto.map(nombre),
      ...(jugadores.length > 2 ? { lados, legsGanadosLados: lados.map(() => 0) } : {}),
      ...(esClub ? { creadaPorClub: true, modoJuego: "local", listosInicio: jugadores.map((j) => j.id) } : {}),
    },
  });
  if (esClub) return res.status(201).json(formatearPartida(creada));

  // Aviso a los rivales (Web Push y/o Telegram, según lo que tenga activado
  // cada uno — si no tiene nada, notificarJugador no manda nada y no falla,
  // ver notificar.js). El enlace lleva directo a /partidas con esta partida
  // ya identificada, para que tras meter el PIN se abra sola sin tener que
  // elegirla de la lista de pendientes.
  const juegoEtiqueta = creada.juego === "cricket" ? "Cricket" : "501";
  const otros = jugadores.filter((j) => j.id !== creador.id);
  const conQuien = otros.length > 1 ? ` (${otros.length + 1} jugadores)` : "";
  for (const rival of otros) {
    await notificarJugador(rival.id, {
      titulo: "🎯 Te han retado a un amistoso",
      cuerpo: `${nombre(creador)} te reta a un amistoso${conQuien} (${juegoEtiqueta}, al mejor de ${creada.alMejorDe}).`,
      url: urlPublicaAmistoso(creada.id),
    });
  }

  res.status(201).json(formatearPartida(creada));
});

// GET /api/partidas-herramienta/mis-amistosos - amistosos (pendientes o ya
// jugados) en los que participa el socio logueado, para poder gestionarlos
// desde la Zona de miembros (ver DELETE /:id más abajo). Sesión de socio, no
// PIN: un amigo sin cuenta no tiene esta pantalla, solo puede jugar. Va
// ANTES de GET /:id a propósito (si no, Express lo confundiría con un id).
// La cuenta del club ve los amistosos que ha creado ella (creadaPorClub).
router.get("/mis-amistosos", requireAuth, async (req, res) => {
  const esClub = req.usuario.rol === "club";
  const jugador = esClub ? null : await prisma.jugador.findUnique({ where: { usuarioId: req.usuario.sub } });
  if (!esClub && !jugador) return res.json([]);
  const todas = await prisma.partidaHerramienta.findMany({
    where: { amistosa: true, ...(esClub ? { creadaPorClub: true } : {}) },
    orderBy: { creadoEn: "desc" },
  });
  const mias = esClub
    ? todas
    : todas.filter((p) => p.jugadoresId1.includes(jugador.id) || p.jugadoresId2.includes(jugador.id));
  res.json(
    mias.map((p) => ({
      id: p.id,
      juego: p.juego,
      alMejorDe: p.alMejorDe,
      etiqueta1: p.etiqueta1,
      etiqueta2: p.etiqueta2,
      legsGanados1: p.legsGanados1,
      legsGanados2: p.legsGanados2,
      lados: ladosDePartida(p).map((l) => l.etiqueta),
      legsGanadosLados: legsGanadosDePartida(p),
      finalizada: p.finalizada,
      creadoEn: p.creadoEn,
    }))
  );
});

// DELETE /api/partidas-herramienta/:id - borra un amistoso (pedido de
// Iraitz, 2026-09-17). Solo amistosos: un partido real de torneo/liga sigue
// el flujo normal del cuadro/jornada, nunca se borra por aquí. Sesión de
// socio y ser uno de los dos participantes. Borrado directo, sin papelera —
// a diferencia de un torneo/liga, un amistoso no tiene nada colgando (ni
// cuadros, ni historial de terceros), así que ese resguardo no hace falta
// aquí. Si estaba finalizado, sus estadísticas dejan de contar en "Acero"
// (se recalcula al vuelo a partir de las `PartidaHerramienta` que queden).
// La cuenta del club puede borrar los amistosos que ha creado ella.
router.delete("/:id", requireAuth, async (req, res) => {
  const esClub = req.usuario.rol === "club";
  const jugador = esClub ? null : await prisma.jugador.findUnique({ where: { usuarioId: req.usuario.sub } });
  if (!esClub && !jugador) return res.status(403).json({ error: "Tu cuenta de socio no tiene una ficha de jugador vinculada." });
  const partida = await prisma.partidaHerramienta.findUnique({ where: { id: req.params.id } });
  if (!partida) return res.status(204).end();
  if (!partida.amistosa) {
    return res.status(400).json({ error: "Esto no es un amistoso: los partidos de torneo/liga no se borran desde aquí." });
  }
  const puede = esClub
    ? partida.creadaPorClub
    : partida.jugadoresId1.includes(jugador.id) || partida.jugadoresId2.includes(jugador.id);
  if (!puede) return res.status(403).json({ error: "No eres parte de este amistoso." });
  await prisma.partidaHerramienta.delete({ where: { id: partida.id } });
  res.status(204).end();
});

// POST /api/partidas-herramienta/iniciar - crea (o recupera, si ya existía)
// la PartidaHerramienta de un partido pendiente concreto. body: { tipo:
// "cuadrante"|"jornada", partidoId, juegoElegido? } — juegoElegido solo hace
// falta si la configuración de esa ronda/jornada es "ambos" (501 y Cricket a
// elegir), ver configuracionHerramienta.js.
router.post("/iniciar", requireJugadorOClub, async (req, res) => {
  const { tipo, partidoId, juegoElegido } = req.body;
  const localizado = await localizarPartidoConConfig(prisma, { tipo, partidoId });
  if (!localizado) {
    return res.status(404).json({ error: "Este partido no está disponible para jugar con la herramienta." });
  }
  const { partido, cuadranteId, ligaId, config } = localizado;

  const yaExiste = await prisma.partidaHerramienta.findUnique({
    where: tipo === "cuadrante" ? { cuadroPartidoId: partidoId } : { partidoLigaId: partidoId },
  });
  if (yaExiste) {
    if (yaExiste.finalizada) {
      return res.status(409).json({ error: "Este partido ya se ha jugado con la herramienta." });
    }
    if (!puedeLlevarPartida(req, yaExiste)) return res.status(403).json({ error: "No eres parte de este partido." });
    return res.json(formatearPartida(yaExiste));
  }

  const etiqueta1 = tipo === "cuadrante" ? partido.jugador1 : partido.participante1;
  const etiqueta2 = tipo === "cuadrante" ? partido.jugador2 : partido.participante2;
  const [lado1, lado2] = await Promise.all([
    resolverParticipante(prisma, { cuadranteId, ligaId, etiqueta: etiqueta1 }),
    resolverParticipante(prisma, { cuadranteId, ligaId, etiqueta: etiqueta2 }),
  ]);
  if (lado1.jugadoresId.length === 0 || lado2.jugadoresId.length === 0) {
    return res.status(400).json({
      error: "Este partido tiene jugadores sin vincular a una ficha del club: no se puede jugar con la herramienta.",
    });
  }
  const esParticipante = lado1.jugadoresId.includes(req.jugadorPartidaId) || lado2.jugadoresId.includes(req.jugadorPartidaId);
  if (!req.modoClub && !esParticipante) return res.status(403).json({ error: "No eres parte de este partido." });

  let juego = config.juego;
  if (juego === "ambos") {
    if (!["501", "cricket"].includes(juegoElegido)) {
      return res.status(400).json({ error: "Elige a qué vais a jugar: 501 o Cricket." });
    }
    juego = juegoElegido;
  }

  const creada = await prisma.partidaHerramienta.create({
    data: {
      cuadroPartidoId: tipo === "cuadrante" ? partidoId : undefined,
      partidoLigaId: tipo === "jornada" ? partidoId : undefined,
      juego,
      alMejorDe: config.alMejorDe,
      apertura: config.apertura || null,
      cierre: config.cierre || null,
      modoCricket: config.modoCricket || null,
      etiqueta1,
      etiqueta2,
      jugadoresId1: lado1.jugadoresId,
      jugadoresId2: lado2.jugadoresId,
      nombres1: lado1.nombres,
      nombres2: lado2.nombres,
    },
  });
  res.status(201).json(formatearPartida(creada));
});

// GET /api/partidas-herramienta/:id - estado actual, para reanudar tras
// recargar la página (o, en el futuro, desde el otro dispositivo).
// GET /ice - servidores ICE (STUN + TURN) para las cámaras WebRTC. Sin TURN,
// dos móviles en redes distintas (4G/CGNAT, NAT simétrico) a menudo no logran
// conectar. Se configura por variables de entorno en Railway:
//  - Cloudflare Realtime TURN (credenciales temporales): CF_TURN_KEY_ID y
//    CF_TURN_API_TOKEN.
//  - o un TURN estático cualquiera: TURN_URLS (separadas por comas),
//    TURN_USERNAME y TURN_CREDENTIAL.
// Sin ninguna de ellas devuelve solo STUN (como hasta ahora). Es público a
// propósito (los espectadores de cámara no llevan token) y se cachea, así que
// no genera credenciales nuevas por petición.
const ICE_STUN = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];
let iceCache = { hasta: 0, servidores: ICE_STUN };
// Auditoría 2026-09-26: antes esto daba las credenciales del TURN (de pago
// por uso en Cloudflare) a cualquiera que lo pidiera. Ahora solo se dan a
// quien las necesita de verdad: un jugador identificado con su PIN (emisor
// o rival de un amistoso) o un espectador de una partida con las cámaras
// encendidas en este momento (?partida=<id>). Al resto, solo STUN (gratis).
// Con límite de peticiones por IP, y credenciales de vida corta.
const iceLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Demasiadas peticiones. Espera unos minutos." },
});
async function puedeUsarTurn(req) {
  if (jugadorPartidaDeLaPeticion(req) || camaraAuxiliarDeLaPeticion(req)) return true;
  const partidaId = typeof req.query.partida === "string" ? req.query.partida : null;
  if (!partidaId) return false;
  const partida = await prisma.partidaHerramienta.findUnique({
    where: { id: partidaId },
    select: { camarasActivas: true, finalizada: true },
  });
  return !!(partida && partida.camarasActivas && !partida.finalizada);
}
router.get("/ice", iceLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!(await puedeUsarTurn(req).catch(() => false))) return res.json({ iceServers: ICE_STUN });
  if (Date.now() < iceCache.hasta) return res.json({ iceServers: iceCache.servidores });
  try {
    let servidores = ICE_STUN;
    let vigenciaMs = 5 * 60 * 1000;
    const { CF_TURN_KEY_ID, CF_TURN_API_TOKEN, TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL } = process.env;
    if (CF_TURN_KEY_ID && CF_TURN_API_TOKEN) {
      const resp = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${CF_TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${CF_TURN_API_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ttl: 4 * 60 * 60 }),
        }
      );
      if (!resp.ok) throw new Error(`Cloudflare TURN respondió ${resp.status}`);
      const data = await resp.json();
      const lista = Array.isArray(data.iceServers) ? data.iceServers : data.iceServers ? [data.iceServers] : [];
      if (lista.length > 0) {
        // Se conservan los STUN propios y se añade el TURN de Cloudflare
        // (sus entradas stun: se descartan por duplicadas).
        servidores = [...ICE_STUN, ...lista.filter((s) => [].concat(s.urls).some((u) => !String(u).startsWith("stun:")))];
        vigenciaMs = 60 * 60 * 1000; // se renuevan cada hora (duran 4 h)
      }
    } else if (TURN_URLS && TURN_USERNAME && TURN_CREDENTIAL) {
      servidores = [
        ...ICE_STUN,
        { urls: TURN_URLS.split(",").map((u) => u.trim()).filter(Boolean), username: TURN_USERNAME, credential: TURN_CREDENTIAL },
      ];
      vigenciaMs = 60 * 60 * 1000;
    }
    iceCache = { hasta: Date.now() + vigenciaMs, servidores };
    res.json({ iceServers: servidores });
  } catch (err) {
    console.error("Error obteniendo servidores ICE:", err.message);
    res.json({ iceServers: ICE_STUN });
  }
});

router.get("/:id", requireJugadorOClub, async (req, res) => {
  const partida = await prisma.partidaHerramienta.findUnique({ where: { id: req.params.id } });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  if (!puedeLlevarPartida(req, partida)) return res.status(403).json({ error: "No eres parte de este partido." });
  res.json(formatearPartida(partida));
});

// POST /api/partidas-herramienta/:id/listo - sala de espera previa al
// partido (amistosos, torneo y liga): el jugador pulsa (o cancela, body
// { listo: false }) "Inicio". El marcador aparece cuando cada lado tiene a
// alguien listo, y entonces la partida queda en modo "remoto" (cada lado en
// su dispositivo). Body { local: true } empieza ya el partido con todos los
// lados en ESTE dispositivo (modo "local"). Una vez empezado ya no
// se puede cancelar. Se bloquea la fila para que dos pulsaciones
// simultáneas no se pisen.
// La cuenta del club siempre juega en local (todos en la tablet).
router.post("/:id/listo", requireJugadorOClub, async (req, res) => {
  const listo = !(req.body && req.body.listo === false);
  const local = !!req.modoClub || !!(req.body && req.body.local === true);
  const resultado = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "PartidaHerramienta" WHERE id = ${req.params.id} FOR UPDATE`;
    const partida = await tx.partidaHerramienta.findUnique({ where: { id: req.params.id } });
    if (!partida) return { fallo: [404, "Partida no encontrada"] };
    const ids = [...new Set([...partida.jugadoresId1, ...partida.jugadoresId2])];
    if (!req.modoClub && !ids.includes(req.jugadorPartidaId)) return { fallo: [403, "No eres parte de este partido."] };
    const actuales = new Set(partida.listosInicio || []);
    const empezada = !!partida.modoJuego || partida.legs.length > 0 || ladosListos(partida, actuales);
    if (empezada) {
      if (!listo || local) return { fallo: [409, "El partido ya ha empezado."] };
      return { partida };
    }
    if (local) {
      const actualizada = await tx.partidaHerramienta.update({
        where: { id: partida.id },
        data: { listosInicio: ids, modoJuego: "local" },
      });
      return { partida: actualizada };
    }
    if (listo) actuales.add(req.jugadorPartidaId);
    else actuales.delete(req.jugadorPartidaId);
    // Quien estaba apuntado en el dispositivo de otro y pulsa Inicio desde el
    // suyo pasa a jugar en el suyo.
    const anfitriones = { ...anfitrionesDePartida(partida) };
    const cambiaAnfitriones = listo && req.jugadorPartidaId in anfitriones;
    if (cambiaAnfitriones) delete anfitriones[req.jugadorPartidaId];
    const conAnfitriones = { ...partida, anfitriones };
    const actualizada = await tx.partidaHerramienta.update({
      where: { id: partida.id },
      data: {
        listosInicio: [...actuales],
        ...(cambiaAnfitriones ? { anfitriones } : {}),
        ...(ladosListos(conAnfitriones, actuales) ? { modoJuego: "remoto" } : {}),
      },
    });
    return { partida: actualizada };
  });
  if (resultado.fallo) return res.status(resultado.fallo[0]).json({ error: resultado.fallo[1] });
  res.json(formatearPartida(resultado.partida));
});

// POST /api/partidas-herramienta/:id/dispositivo - varios jugadores en un
// mismo dispositivo dentro de una partida remota (p.ej. dos juntos en un
// dispositivo y un tercero desde el suyo). En la sala de espera, el jugador
// con la sesión de PIN abierta en ese dispositivo (el anfitrión) añade a otro
// participante que juega a su lado: body { jugadorId, pin } con el PIN de
// ese otro jugador (así nadie se puede quedar con los turnos de un rival sin
// que esté delante), o { jugadorId, pin, crearPin: true } si todavía no
// tiene PIN de partidas (amigo dado de alta sobre la marcha: se le pone ese
// PIN, igual que en POST /pin). Desde ese momento el invitado cuenta como
// listo en cuanto lo esté su anfitrión, y en la partida el dispositivo del
// anfitrión lleva también los turnos del lado del invitado (ver PUT
// /:id/visita). body { jugadorId, quitar: true } lo quita (el anfitrión o el
// propio invitado), sin PIN. Solo antes de empezar.
router.post("/:id/dispositivo", requireJugadorPartida, pinLimiter, async (req, res) => {
  const { jugadorId, pin, crearPin, quitar } = req.body || {};
  if (!jugadorId) return res.status(400).json({ error: "Elige qué jugador juega en este dispositivo." });
  const yo = req.jugadorPartidaId;

  if (!quitar) {
    // El PIN se comprueba antes de bloquear la fila (bcrypt tarda).
    if (jugadorId === yo) return res.status(400).json({ error: "Tú ya juegas en este dispositivo." });
    const jugador = await prisma.jugador.findUnique({ where: { id: jugadorId } });
    if (!jugador) return res.status(404).json({ error: "Jugador no encontrado" });
    if (crearPin) {
      if (!pinValido(pin)) return res.status(400).json({ error: "Elige un PIN de 4 dígitos para ese jugador." });
      if (jugador.pinPartidasHash) return res.status(409).json({ error: "Ese jugador ya tiene un PIN puesto: escribe el suyo." });
      const creado = await prisma.jugador.updateMany({
        where: { id: jugador.id, pinPartidasHash: null },
        data: { pinPartidasHash: await bcrypt.hash(pin, 10) },
      });
      if (creado.count === 0) return res.status(409).json({ error: "Ese jugador ya tiene un PIN puesto: escribe el suyo." });
    } else {
      if (!jugador.pinPartidasHash) return res.status(409).json({ error: "Ese jugador todavía no tiene PIN.", sinPin: true });
      if (!pin || !(await bcrypt.compare(String(pin), jugador.pinPartidasHash))) {
        return res.status(401).json({ error: "PIN incorrecto" });
      }
    }
  }

  const resultado = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "PartidaHerramienta" WHERE id = ${req.params.id} FOR UPDATE`;
    const partida = await tx.partidaHerramienta.findUnique({ where: { id: req.params.id } });
    if (!partida) return { fallo: [404, "Partida no encontrada"] };
    if (indiceLadoDe(partida, yo) === -1) return { fallo: [403, "No eres parte de este partido."] };
    if (indiceLadoDe(partida, jugadorId) === -1) return { fallo: [400, "Ese jugador no juega este partido."] };
    const empezada = !!partida.modoJuego || partida.legs.length > 0 || ladosListos(partida, new Set(partida.listosInicio || []));
    if (empezada) return { fallo: [409, "El partido ya ha empezado."] };
    const anfitriones = { ...anfitrionesDePartida(partida) };
    let listos = partida.listosInicio || [];
    if (quitar) {
      if (anfitriones[jugadorId] !== yo && jugadorId !== yo) return { fallo: [403, "Ese jugador no está en tu dispositivo."] };
      delete anfitriones[jugadorId];
    } else {
      if (anfitriones[yo]) return { fallo: [409, "Estás apuntado en el dispositivo de otro jugador: quítate de allí primero."] };
      if (Object.values(anfitriones).includes(jugadorId)) {
        return { fallo: [409, "Ese jugador ya tiene a otros en su dispositivo."] };
      }
      anfitriones[jugadorId] = yo;
      // Juega aquí: su propio Inicio (si lo había pulsado en otro sitio) ya
      // no cuenta, cuenta el del anfitrión.
      listos = listos.filter((id) => id !== jugadorId);
    }
    const actuales = new Set(listos);
    const actualizada = await tx.partidaHerramienta.update({
      where: { id: partida.id },
      data: {
        anfitriones,
        listosInicio: listos,
        ...(ladosListos({ ...partida, anfitriones }, actuales) ? { modoJuego: "remoto" } : {}),
      },
    });
    return { partida: actualizada };
  });
  if (resultado.fallo) return res.status(resultado.fallo[0]).json({ error: resultado.fallo[1] });
  res.json(formatearPartida(resultado.partida));
});

// POST /api/partidas-herramienta/:id/orden - orden de tiro (body: { orden:
// [índices de lado] }), solo antes de empezar y por cualquier participante.
// El leg 1 lo empieza el primero del orden, el 2 el segundo, y así.
router.post("/:id/orden", requireJugadorOClub, async (req, res) => {
  const orden = req.body && req.body.orden;
  const partida = await prisma.partidaHerramienta.findUnique({ where: { id: req.params.id } });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  if (!puedeLlevarPartida(req, partida)) return res.status(403).json({ error: "No eres parte de este partido." });
  if (partida.modoJuego || partida.legs.length > 0) return res.status(409).json({ error: "El partido ya ha empezado." });
  const n = ladosDePartida(partida).length;
  const valido =
    Array.isArray(orden) &&
    orden.length === n &&
    orden.every((i) => Number.isInteger(i) && i >= 0 && i < n) &&
    new Set(orden).size === n;
  if (!valido) return res.status(400).json({ error: "Orden de tiro no válido." });
  const actualizada = await prisma.partidaHerramienta.update({ where: { id: partida.id }, data: { ordenLados: orden } });
  res.json(formatearPartida(actualizada));
});

// POST /api/partidas-herramienta/:id/legs - registra un leg terminado. body:
// { ladoGanador: 1..N, estadisticas: { [jugadorId]: {...} } }. En cuanto se
// alcanza "al mejor de N" (mayoría de legs), se aplica el resultado final al
// partido real (CuadroPartido o PartidoLiga) con la misma lógica que usa el
// PUT de administración manual, y esta partida queda marcada `finalizada`.
router.post("/:id/legs", requireJugadorOClub, async (req, res) => {
  const { ladoGanador, estadisticas } = req.body;
  const partida = await prisma.partidaHerramienta.findUnique({ where: { id: req.params.id } });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  const numLados = ladosDePartida(partida).length;
  if (!Number.isInteger(ladoGanador) || ladoGanador < 1 || ladoGanador > numLados) {
    return res.status(400).json({ error: "Falta indicar qué lado ha ganado el leg." });
  }
  if (partida.finalizada) return res.status(409).json({ error: "Esta partida ya ha terminado." });
  if (!puedeLlevarPartida(req, partida)) return res.status(403).json({ error: "No eres parte de este partido." });

  // registradoPor/registradoEn: quién metió este leg (sesión de PIN) y
  // cuándo. En torneos/ligas se juega en un dispositivo compartido con la
  // sesión de uno de los dos, así que no se exige confirmación del rival,
  // pero queda constancia por si hay una reclamación (auditoría 2026-09-26).
  const legs = [
    ...partida.legs,
    {
      numero: partida.legs.length + 1,
      ladoGanador,
      estadisticas: estadisticas || {},
      registradoPor: autorDe(req),
      registradoEn: new Date().toISOString(),
    },
  ];
  // Con más de 2 lados, legsGanados2 cuenta los de todos menos el lado 1
  // (compatibilidad, ver `lados` en schema.prisma); el reparto real va en
  // legsGanadosLados.
  const legsGanados1 = partida.legsGanados1 + (ladoGanador === 1 ? 1 : 0);
  const legsGanados2 = partida.legsGanados2 + (ladoGanador !== 1 ? 1 : 0);
  const legsGanadosLados = legsGanadosDePartida(partida).map((n, i) => n + (i === ladoGanador - 1 ? 1 : 0));
  // Mayoría de "al mejor de N" (p.ej. al mejor de 5 -> hacen falta 3). Con
  // más de 2 jugadores: gana el primero que llega a ese número de legs.
  const legsParaGanar = Math.floor(partida.alMejorDe / 2) + 1;
  const finalizada = legsGanadosLados.some((n) => n >= legsParaGanar);

  const actualizada = await prisma.partidaHerramienta.update({
    where: { id: partida.id },
    // visitaEnCurso a null: el leg ha terminado, no hay ninguna visita a
    // medias (ni la del siguiente leg, que todavía no ha empezado ningún
    // dardo) — así el otro dispositivo, al hacer polling, no se queda
    // mirando dardos de un leg que ya no existe.
    data: {
      legs,
      legsGanados1,
      legsGanados2,
      ...(numLados > 2 ? { legsGanadosLados } : {}),
      finalizada,
      visitaEnCurso: null,
    },
  });

  if (finalizada) {
    const ganadorEtiqueta = ladosDePartida(partida)[legsGanadosLados.findIndex((n) => n >= legsParaGanar)].etiqueta;
    const resultado = legsGanadosLados.join("-");
    console.log(
      `[herramienta] partida ${partida.id} terminada ${resultado} (${partida.etiqueta1} vs ${partida.etiqueta2}), ` +
        `gana ${ganadorEtiqueta}; último leg registrado por ${req.modoClub ? "la cuenta del club" : `jugador ${req.jugadorPartidaId}`}`
    );
    if (partida.cuadroPartidoId) {
      await aplicarResultadoCuadroPartido(partida.cuadroPartidoId, { resultado, ganador: ganadorEtiqueta });
    } else if (partida.partidoLigaId) {
      await aplicarResultadoPartidoLiga(partida.partidoLigaId, { resultado, ganador: ganadorEtiqueta });
    }
  }

  res.json(formatearPartida(actualizada));
});

// PUT /api/partidas-herramienta/:id/visita - guarda el estado de la visita en
// curso (partido remoto entre dos dispositivos — amistosos y torneo/liga en
// modo "remoto" — o marcador en directo de torneo/liga, ver GET /directo). body libre (forma
// depende del juego, ver comentario de `visitaEnCurso` en schema.prisma) pero
// siempre con `turnoJugadorId`: de quién es el turno DESPUÉS de este envío
// (el mismo jugador que envía, si sigue tirando dardos de su visita; el
// rival, si acaba de terminar su turno de 3 dardos).
//
// Control de turno en el servidor (partidas remotas): solo puede escribir
// aquí el dispositivo que lleva el lado que ya tenía el turno asignado (el de
// partida.visitaEnCurso.turnoJugadorId) — así el dispositivo del rival no
// puede pisar el marcador del otro mientras no le toca. Un dispositivo puede
// llevar varios lados si su anfitrión ha añadido a otros jugadores (ver POST
// /:id/dispositivo). Si todavía no hay ninguna visita guardada (partida recién creada o
// entre leg y leg) se acepta el primer envío de cualquiera de los dos
// participantes para arrancarla: no hay hoy una regla de "quién empieza"
// explícita en el backend para amistosos, la fija el frontend.
router.put("/:id/visita", requireJugadorOClub, async (req, res) => {
  const partida = await prisma.partidaHerramienta.findUnique({ where: { id: req.params.id } });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  if (partida.finalizada) return res.status(409).json({ error: "Esta partida ya ha terminado." });
  if (!puedeLlevarPartida(req, partida)) return res.status(403).json({ error: "No eres parte de este partido." });

  if (!req.body || !req.body.turnoJugadorId) {
    return res.status(400).json({ error: "Falta indicar de quién es el turno." });
  }
  const guardada = partida.visitaEnCurso;
  if (esPartidaRemota(partida) && !req.modoClub) {
    const turnoActual = guardada?.turnoJugadorId;
    if (turnoActual && !ladosDelDispositivo(partida, req.jugadorPartidaId).includes(indiceLadoDe(partida, turnoActual))) {
      return res.status(403).json({ error: "No es tu turno." });
    }
  }
  // Se manda dardo a dardo, y dos envíos seguidos del mismo dispositivo
  // pueden llegar desordenados: se descarta uno de un leg que ya ha
  // terminado, o uno más antiguo (por `secuencia`) que el último guardado
  // por ese mismo jugador. Solo se compara con envíos del mismo jugador: en
  // remoto la secuencia la pone el reloj de cada dispositivo, y no tienen
  // por qué ir en hora entre sí.
  if (typeof req.body.leg === "number" && req.body.leg !== partida.legs.length + 1) {
    return res.json(formatearPartida(partida));
  }
  const mismoEmisor = !guardada?.enviadoPor || guardada.enviadoPor === autorDe(req);
  if (mismoEmisor && guardada && typeof guardada.secuencia === "number" && !(req.body.secuencia > guardada.secuencia)) {
    return res.json(formatearPartida(partida));
  }

  const actualizada = await prisma.partidaHerramienta.update({
    where: { id: partida.id },
    data: { visitaEnCurso: { ...req.body, enviadoPor: autorDe(req) } },
  });
  res.json(formatearPartida(actualizada));
});

// GET /api/partidas-herramienta/:id/directo - público, solo lectura: estado
// de una partida de torneo/liga para el marcador en directo de la página
// pública (ventanita "En directo" del cuadro/jornada). Sin PIN — no incluye
// nada que no se vea ya en la página pública más allá del marcador. Los
// amistosos no se exponen (no cuelgan de ninguna página pública).
router.get("/:id/directo", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const partida = await prisma.partidaHerramienta.findUnique({ where: { id: req.params.id } });
  if (!partida || partida.amistosa) return res.status(404).json({ error: "Partida no encontrada" });
  const p = formatearPartida(partida);
  delete p.listosInicio;
  res.json({ ...p, camarasActivas: !!partida.camarasActivas });
});

// --- Cámaras en directo (plan "camaras-partidas", guardado en el proyecto) -
//
// Un dispositivo con dos cámaras (diana + lanzador) se puede activar al
// jugar y retransmitir por WebRTC — sin servidor de medios ni TURN de pago,
// solo STUN público (lo elige el frontend) — a quien esté viendo el
// partido: el rival en un amistoso remoto, o espectadores de la página
// pública de un torneo/liga. La señalización (oferta/respuesta SDP,
// candidatos ICE) va por polling, igual que visitaEnCurso, guardada en
// senalCamara.viewers, una entrada por espectador conectado.
//
// Dos roles con permisos distintos:
// - Emisor: quien tiene las cámaras encendidas, siempre uno de los dos
//   participantes del partido (requireJugadorPartida). Ve el mapa entero de
//   espectadores (para poder mandarles oferta a los nuevos) y solo puede
//   escribir su propia mitad (offer/iceEmisor) de cada entrada.
// - Espectador: público, sin PIN — puede ser el rival remoto o cualquiera
//   viendo la página pública. Solo ve y escribe su PROPIA entrada (por
//   viewerId), nunca el mapa completo, para no filtrar la señalización de
//   otros espectadores ni dejar que nadie la pise.
function esParticipanteDe(partida, jugadorId) {
  return partida.jugadoresId1.includes(jugadorId) || partida.jugadoresId2.includes(jugadorId);
}

// Emisión en los DOS sentidos a la vez (pedido de Iraitz, 2026-09-19: solo se
// veían las cámaras del rival si apagabas las tuyas). Cada participante es un
// emisor independiente: senalCamara = { emisores: { [jugadorId]: { activas,
// viewers: { [viewerId]: {...} } } } }. El rival (o quien sea) que quiere ver
// las cámaras de un emisor se registra como espectador de ESE emisor.
// camarasActivas (columna) queda como "hay algún emisor activo".
//
// auxiliares: { [jugadorId]: {...} } — cámara auxiliar de ese emisor (otro
// dispositivo, típicamente un móvil en un trípode mirando a la diana), ver
// "Cámara auxiliar" más abajo.
function normalizarSenal(senalCamara) {
  return {
    emisores: (senalCamara && senalCamara.emisores) || {},
    auxiliares: (senalCamara && senalCamara.auxiliares) || {},
  };
}

function hayEmisorActivo(senal) {
  return Object.values(senal.emisores).some((e) => e.activas);
}

// Ahora escriben en el mismo JSON dos emisores y dos espectadores cada 2.5s,
// así que el leer-modificar-escribir se hace bloqueando la fila (FOR UPDATE)
// dentro de una transacción: sin esto se pisarían candidatos ICE/ofertas.
// `mutador(senal, partida)` modifica `senal` en sitio y devuelve un valor
// (o { fallo: [status, mensaje] } para abortar sin guardar).
async function modificarSenal(partidaId, mutador) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "PartidaHerramienta" WHERE id = ${partidaId} FOR UPDATE`;
    const partida = await tx.partidaHerramienta.findUnique({ where: { id: partidaId } });
    if (!partida) return { fallo: [404, "Partida no encontrada"] };
    const senal = normalizarSenal(partida.senalCamara);
    const resultado = (await mutador(senal, partida)) || {};
    if (resultado.fallo) return resultado;
    await tx.partidaHerramienta.update({
      where: { id: partidaId },
      data: { senalCamara: senal, camarasActivas: hayEmisorActivo(senal) },
    });
    return resultado;
  });
}

function responderFallo(res, r) {
  return res.status(r.fallo[0]).json({ error: r.fallo[1] });
}

// Espectadores del público (ventanita "En directo" de la página del
// torneo/liga, ver DirectoPartida.jsx en el frontend): como cada uno es una
// conexión aparte desde el dispositivo de la diana (más subida y más
// codificación de vídeo por cada uno), se limitan a unos pocos a la vez. Van
// mandando un latido cada ~15s mientras miran (PUT /senal/:viewerId sin
// datos) y se dan de baja al cerrar (DELETE); si dejan de latir (pestaña
// cerrada de golpe), a los 45s dejan libre su plaza y el emisor corta su
// conexión (ya no le aparecen en GET /senal).
const MAX_ESPECTADORES_PUBLICOS = 3;
const VIDA_ESPECTADOR_PUBLICO_MS = 45 * 1000;

function viewerVivo(v, ahora = Date.now()) {
  const vida = v.publico ? VIDA_ESPECTADOR_PUBLICO_MS : 10 * 60 * 1000;
  return new Date(v.actualizadoEn || 0).getTime() >= ahora - vida;
}

// Descarta espectadores sin actividad (10 minutos, o 45s los del público —
// ver arriba), para que la señalización no crezca sin límite.
function podarViewers(emisor) {
  const vivos = {};
  for (const [id, v] of Object.entries(emisor.viewers || {})) {
    if (viewerVivo(v)) vivos[id] = v;
  }
  emisor.viewers = vivos;
}

// Busca en qué emisor está registrado un viewerId (los ids son UUID únicos).
function buscarViewer(senal, viewerId) {
  for (const emisor of Object.values(senal.emisores)) {
    if (emisor.viewers && emisor.viewers[viewerId]) return { emisor, viewerId };
  }
  return null;
}

// GET /api/partidas-herramienta/:id/camara/estado - público: qué emisores
// (jugadorId) tienen las cámaras encendidas ahora mismo.
router.get("/:id/camara/estado", async (req, res) => {
  const partida = await prisma.partidaHerramienta.findUnique({
    where: { id: req.params.id },
    select: { senalCamara: true },
  });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  const senal = normalizarSenal(partida.senalCamara);
  const activos = Object.entries(senal.emisores).filter(([, e]) => e.activas);
  const emisores = activos.map(([id]) => id);
  // revisada: el emisor ha pulsado "Todo correcto" tras orientar sus cámaras
  // (el rival lo ve en su pantalla).
  const estados = {};
  for (const [id, e] of activos) estados[id] = { revisada: !!e.revisada };
  res.json({ camarasActivas: emisores.length > 0, emisores, estados });
});

// POST /api/partidas-herramienta/:id/camara/activar - un participante
// enciende SUS cámaras (no afecta a las del rival). Resetea solo sus
// espectadores: tienen que volver a registrarse (ver POST /ver).
router.post("/:id/camara/activar", requireJugadorPartida, async (req, res) => {
  const r = await modificarSenal(req.params.id, (senal, partida) => {
    if (!esParticipanteDe(partida, req.jugadorPartidaId)) return { fallo: [403, "No eres parte de este partido."] };
    senal.emisores[req.jugadorPartidaId] = { activas: true, revisada: false, viewers: {} };
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.json({ camarasActivas: true });
});

// POST /api/partidas-herramienta/:id/camara/desactivar - apaga SUS cámaras y
// limpia su señalización.
router.post("/:id/camara/desactivar", requireJugadorPartida, async (req, res) => {
  const r = await modificarSenal(req.params.id, (senal, partida) => {
    if (!esParticipanteDe(partida, req.jugadorPartidaId)) return { fallo: [403, "No eres parte de este partido."] };
    delete senal.emisores[req.jugadorPartidaId];
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.json({ camarasActivas: false });
});

// POST /api/partidas-herramienta/:id/camara/revisada - el emisor marca (o
// desmarca) que ya ha comprobado la orientación de SUS cámaras (body:
// { revisada: boolean }); lo ve el rival en GET /estado.
router.post("/:id/camara/revisada", requireJugadorPartida, async (req, res) => {
  const revisada = !!(req.body && req.body.revisada);
  const r = await modificarSenal(req.params.id, (senal, partida) => {
    if (!esParticipanteDe(partida, req.jugadorPartidaId)) return { fallo: [403, "No eres parte de este partido."] };
    const emisor = senal.emisores[req.jugadorPartidaId];
    if (!emisor || !emisor.activas) return { fallo: [409, "Tus cámaras no están activas."] };
    emisor.revisada = revisada;
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.json({ revisada });
});

// POST /api/partidas-herramienta/:id/camara/ver - público: un espectador se
// registra para ver las cámaras de UN emisor (body: { emisorId }) y recibe su
// viewerId (a partir de aquí, solo puede leer/escribir su propia entrada).
//
// body.publico = true: espectador de la página pública (no el rival de un
// amistoso). Solo recibe la cámara de la diana, y hay un máximo de
// MAX_ESPECTADORES_PUBLICOS a la vez por emisor (409 con completo: true).
//
// Sin publico (el rival de un amistoso, que recibe las dos cámaras a más
// calidad y sin límite de cupo) hace falta el token de PIN de un
// participante de la partida que no sea el propio emisor. Antes cualquiera
// podía registrarse así sin límite, y el dispositivo emisor abría una
// conexión con las dos cámaras por cada registro (auditoría 2026-09-26).
router.post("/:id/camara/ver", async (req, res) => {
  const { emisorId } = req.body || {};
  const publico = !!(req.body && req.body.publico);
  const jugadorId = publico ? null : jugadorPartidaDeLaPeticion(req);
  if (!publico && !jugadorId) {
    return res.status(401).json({ error: "Identifícate con tu PIN para ver las cámaras de tu rival." });
  }
  const viewerId = crypto.randomUUID();
  const r = await modificarSenal(req.params.id, (senal, partida) => {
    if (!publico && (!esParticipanteDe(partida, jugadorId) || jugadorId === emisorId)) {
      return { fallo: [403, "No eres el rival en este partido."] };
    }
    const emisor = emisorId && senal.emisores[emisorId];
    if (!emisor || !emisor.activas) return { fallo: [409, "Las cámaras no están activas ahora mismo."] };
    podarViewers(emisor);
    if (publico) {
      const publicos = Object.values(emisor.viewers).filter((v) => v.publico).length;
      if (publicos >= MAX_ESPECTADORES_PUBLICOS) return { completo: true };
    }
    emisor.viewers[viewerId] = {
      publico,
      estado: "esperando",
      offer: null,
      answer: null,
      iceEmisor: [],
      iceReceptor: [],
      actualizadoEn: new Date().toISOString(),
    };
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  if (r.completo) {
    return res.status(409).json({
      error: `Ya hay ${MAX_ESPECTADORES_PUBLICOS} personas viendo la cámara. Prueba otra vez en un rato.`,
      completo: true,
    });
  }
  res.status(201).json({ viewerId });
});

// GET /api/partidas-herramienta/:id/camara/senal - el EMISOR (participante)
// consulta el mapa de SUS espectadores, para mandar oferta a los nuevos
// ("esperando") y aplicar la respuesta de los que ya contestaron.
router.get("/:id/camara/senal", requireJugadorPartida, async (req, res) => {
  const partida = await prisma.partidaHerramienta.findUnique({
    where: { id: req.params.id },
    select: { jugadoresId1: true, jugadoresId2: true, senalCamara: true },
  });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  if (!esParticipanteDe(partida, req.jugadorPartidaId)) {
    return res.status(403).json({ error: "No eres parte de este partido." });
  }
  const emisor = normalizarSenal(partida.senalCamara).emisores[req.jugadorPartidaId];
  // Sin los espectadores del público que ya se han ido (sin latido, ver
  // viewerVivo): el emisor cierra su conexión al dejar de verlos aquí. Los
  // demás (rival de un amistoso) se devuelven siempre, como hasta ahora: no
  // mandan latido y su conexión no debe cortarse por inactividad.
  const ahora = Date.now();
  const viewers = Object.fromEntries(
    Object.entries((emisor && emisor.viewers) || {}).filter(([, v]) => !v.publico || viewerVivo(v, ahora))
  );
  res.json({ viewers });
});

// PUT /api/partidas-herramienta/:id/camara/senal - el EMISOR manda su oferta
// y/o candidatos ICE nuevos para un espectador suyo (body: { viewerId,
// offer?, pistas?, iceEmisor?: [...] }). Los candidatos se ACUMULAN.
// `pistas` va con la oferta: qué cámara es cada vídeo, en el orden en que se
// añaden ("diana", "lanzador") — desde que se puede jugar con una sola
// cámara (2026-10-30) el espectador ya no puede dar por hecho que el primero
// es la diana.
router.put("/:id/camara/senal", requireJugadorPartida, async (req, res) => {
  const { viewerId, offer, iceEmisor } = req.body || {};
  const pistas = Array.isArray(req.body?.pistas)
    ? req.body.pistas.filter((p) => p === "diana" || p === "lanzador").slice(0, 2)
    : null;
  if (!viewerId) return res.status(400).json({ error: "Falta el id del espectador." });
  const r = await modificarSenal(req.params.id, (senal, partida) => {
    if (!esParticipanteDe(partida, req.jugadorPartidaId)) return { fallo: [403, "No eres parte de este partido."] };
    const emisor = senal.emisores[req.jugadorPartidaId];
    const actual = emisor && emisor.viewers[viewerId];
    if (!actual) return { fallo: [404, "Ese espectador ya no está conectado."] };
    emisor.viewers[viewerId] = {
      ...actual,
      ...(offer ? { offer, estado: "esperando-respuesta", ...(pistas ? { pistas } : {}) } : {}),
      iceEmisor: [...(actual.iceEmisor || []), ...(iceEmisor || [])],
      actualizadoEn: new Date().toISOString(),
    };
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.status(204).end();
});

// GET /api/partidas-herramienta/:id/camara/senal/:viewerId - público: el
// espectador lee SOLO su propia entrada.
router.get("/:id/camara/senal/:viewerId", async (req, res) => {
  const partida = await prisma.partidaHerramienta.findUnique({
    where: { id: req.params.id },
    select: { senalCamara: true },
  });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  const encontrado = buscarViewer(normalizarSenal(partida.senalCamara), req.params.viewerId);
  if (!encontrado) {
    return res.status(404).json({ error: "Tu sesión de vídeo ha caducado, vuelve a intentarlo." });
  }
  const entrada = encontrado.emisor.viewers[req.params.viewerId];
  res.json({
    camarasActivas: !!encontrado.emisor.activas,
    offer: entrada.offer,
    pistas: entrada.pistas || null,
    iceEmisor: entrada.iceEmisor || [],
  });
});

// PUT /api/partidas-herramienta/:id/camara/senal/:viewerId - público: el
// espectador manda su respuesta y/o candidatos ICE nuevos (body: { answer?,
// iceReceptor?: [...] }).
router.put("/:id/camara/senal/:viewerId", async (req, res) => {
  const { answer, iceReceptor } = req.body || {};
  const r = await modificarSenal(req.params.id, (senal) => {
    const encontrado = buscarViewer(senal, req.params.viewerId);
    if (!encontrado) return { fallo: [404, "Tu sesión de vídeo ha caducado, vuelve a intentarlo."] };
    const actual = encontrado.emisor.viewers[req.params.viewerId];
    encontrado.emisor.viewers[req.params.viewerId] = {
      ...actual,
      ...(answer ? { answer, estado: "conectado" } : {}),
      iceReceptor: [...(actual.iceReceptor || []), ...(iceReceptor || [])],
      actualizadoEn: new Date().toISOString(),
    };
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.status(204).end();
});

// DELETE /api/partidas-herramienta/:id/camara/senal/:viewerId - público: el
// espectador se da de baja al cerrar (deja libre su plaza, ver
// MAX_ESPECTADORES_PUBLICOS). Idempotente.
router.delete("/:id/camara/senal/:viewerId", async (req, res) => {
  const r = await modificarSenal(req.params.id, (senal) => {
    for (const emisor of Object.values(senal.emisores)) {
      if (emisor.viewers) delete emisor.viewers[req.params.viewerId];
    }
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.status(204).end();
});

// --- Cámara auxiliar --------------------------------------------------------
//
// Pedido de Iraitz (2026-10-09): poder usar DOS dispositivos para las
// cámaras. El principal (p. ej. una tablet bajo la diana, con el marcador)
// usa su propia cámara para el lanzador, y otro dispositivo (p. ej. un móvil
// en un trípode) solo pone la cámara de la diana. El auxiliar NO habla con
// el rival ni con el público: manda su vídeo al principal por WebRTC, y el
// principal lo reenvía como si fuera su propia cámara de la diana — así el
// resto (espectadores, rival, directo público) no cambia.
//
// El principal genera un enlace (QR) con un token propio, de un solo
// emparejamiento: vale solo para esta partida, este emisor y esta "sesión"
// (generar un QR nuevo invalida el anterior), y solo para la señalización de
// la cámara auxiliar — nunca lleva el PIN ni el token de partida del jugador.
//
// Señalización (por polling, como el resto) en senalCamara.auxiliares
// [jugadorId] = { sesion, intento, offer, answer, iceAux, iceTablet,
// reinicio, actualizadoEn }. Ofrece el auxiliar (es quien tiene la pista);
// cada oferta nueva sube `intento` y vacía lo demás, y los candidatos o
// respuestas de un intento anterior se descartan. `reinicio` lo sube el
// principal para pedir al auxiliar una oferta nueva (p. ej. si ha recargado
// la página y ha perdido la conexión).
function firmarTokenAuxiliar(partidaId, jugadorId, sesion) {
  return jwt.sign({ tipo: "camaraAux", partidaId, jugadorId, sesion }, process.env.JWT_SECRET, { expiresIn: "12h" });
}

function camaraAuxiliarDeLaPeticion(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return null;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    return payload.tipo === "camaraAux" && payload.partidaId && payload.jugadorId && payload.sesion ? payload : null;
  } catch {
    return null;
  }
}

function requireCamaraAuxiliar(req, res, next) {
  const aux = camaraAuxiliarDeLaPeticion(req);
  if (!aux || aux.partidaId !== req.params.id) {
    return res.status(401).json({ error: "Este enlace de cámara no es válido. Escanea el QR otra vez." });
  }
  req.camaraAux = aux;
  next();
}

// La entrada del auxiliar de la petición, o null si ese QR ya no es el vigente.
function entradaAuxiliar(senal, aux) {
  const entrada = senal.auxiliares[aux.jugadorId];
  return entrada && entrada.sesion === aux.sesion ? entrada : null;
}

const ENLACE_AUX_CADUCADO = [401, "Este enlace de cámara ya no es válido (se ha generado otro). Escanea el QR nuevo."];

// POST /api/partidas-herramienta/:id/camara/auxiliar - el PRINCIPAL genera un
// enlace nuevo para su cámara auxiliar (invalida el anterior). Devuelve el
// token que va en el QR.
router.post("/:id/camara/auxiliar", requireJugadorPartida, async (req, res) => {
  const sesion = crypto.randomUUID();
  const r = await modificarSenal(req.params.id, (senal, partida) => {
    if (!esParticipanteDe(partida, req.jugadorPartidaId)) return { fallo: [403, "No eres parte de este partido."] };
    if (partida.finalizada) return { fallo: [409, "El partido ya ha terminado."] };
    senal.auxiliares[req.jugadorPartidaId] = {
      sesion,
      intento: 0,
      offer: null,
      answer: null,
      iceAux: [],
      iceTablet: [],
      reinicio: 0,
      actualizadoEn: new Date().toISOString(),
    };
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.status(201).json({ token: firmarTokenAuxiliar(req.params.id, req.jugadorPartidaId, sesion) });
});

// GET /api/partidas-herramienta/:id/camara/auxiliar - el PRINCIPAL lee la
// oferta y los candidatos de su auxiliar.
router.get("/:id/camara/auxiliar", requireJugadorPartida, async (req, res) => {
  const partida = await prisma.partidaHerramienta.findUnique({
    where: { id: req.params.id },
    select: { jugadoresId1: true, jugadoresId2: true, senalCamara: true },
  });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  if (!esParticipanteDe(partida, req.jugadorPartidaId)) {
    return res.status(403).json({ error: "No eres parte de este partido." });
  }
  const entrada = normalizarSenal(partida.senalCamara).auxiliares[req.jugadorPartidaId];
  if (!entrada) return res.status(404).json({ error: "No hay cámara auxiliar." });
  res.json({
    sesion: entrada.sesion,
    intento: entrada.intento,
    offer: entrada.offer,
    iceAux: entrada.iceAux || [],
    actualizadoEn: entrada.actualizadoEn,
  });
});

// PUT /api/partidas-herramienta/:id/camara/auxiliar - el PRINCIPAL manda su
// respuesta y/o candidatos (body: { intento, answer?, iceTablet?: [...] }),
// o pide al auxiliar que vuelva a ofrecer (body: { reinicio: true }).
router.put("/:id/camara/auxiliar", requireJugadorPartida, async (req, res) => {
  const { intento, answer, iceTablet, reinicio } = req.body || {};
  const r = await modificarSenal(req.params.id, (senal, partida) => {
    if (!esParticipanteDe(partida, req.jugadorPartidaId)) return { fallo: [403, "No eres parte de este partido."] };
    const entrada = senal.auxiliares[req.jugadorPartidaId];
    if (!entrada) return { fallo: [404, "No hay cámara auxiliar."] };
    if (reinicio) {
      entrada.reinicio = (entrada.reinicio || 0) + 1;
    } else {
      if (intento !== entrada.intento) return { fallo: [409, "La cámara auxiliar ha vuelto a conectar."] };
      if (answer) entrada.answer = answer;
      if (Array.isArray(iceTablet)) entrada.iceTablet = [...(entrada.iceTablet || []), ...iceTablet];
    }
    entrada.actualizadoEn = new Date().toISOString();
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.status(204).end();
});

// DELETE /api/partidas-herramienta/:id/camara/auxiliar - el PRINCIPAL deja de
// usar la cámara auxiliar (su enlace deja de valer). Idempotente.
router.delete("/:id/camara/auxiliar", requireJugadorPartida, async (req, res) => {
  const r = await modificarSenal(req.params.id, (senal, partida) => {
    if (!esParticipanteDe(partida, req.jugadorPartidaId)) return { fallo: [403, "No eres parte de este partido."] };
    delete senal.auxiliares[req.jugadorPartidaId];
    return {};
  });
  if (r.fallo) return responderFallo(res, r);
  res.status(204).end();
});

// GET /api/partidas-herramienta/:id/camara/auxiliar/movil - el AUXILIAR (con
// el token del QR) lee la respuesta y los candidatos del principal.
router.get("/:id/camara/auxiliar/movil", requireCamaraAuxiliar, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const partida = await prisma.partidaHerramienta.findUnique({
    where: { id: req.params.id },
    select: { senalCamara: true, finalizada: true },
  });
  if (!partida) return res.status(404).json({ error: "Partida no encontrada" });
  const entrada = entradaAuxiliar(normalizarSenal(partida.senalCamara), req.camaraAux);
  if (!entrada) return res.status(ENLACE_AUX_CADUCADO[0]).json({ error: ENLACE_AUX_CADUCADO[1] });
  res.json({
    intento: entrada.intento,
    answer: entrada.answer,
    iceTablet: entrada.iceTablet || [],
    reinicio: entrada.reinicio || 0,
    finalizada: !!partida.finalizada,
  });
});

// PUT /api/partidas-herramienta/:id/camara/auxiliar/movil - el AUXILIAR manda
// una oferta nueva (body: { offer }, responde { intento }) o candidatos de
// la oferta en curso (body: { intento, iceAux: [...] }).
router.put("/:id/camara/auxiliar/movil", requireCamaraAuxiliar, async (req, res) => {
  const { offer, intento, iceAux } = req.body || {};
  const r = await modificarSenal(req.params.id, (senal) => {
    const entrada = entradaAuxiliar(senal, req.camaraAux);
    if (!entrada) return { fallo: ENLACE_AUX_CADUCADO };
    if (offer) {
      entrada.intento = (entrada.intento || 0) + 1;
      entrada.offer = offer;
      entrada.answer = null;
      entrada.iceAux = [];
      entrada.iceTablet = [];
    } else {
      if (intento !== entrada.intento) return { fallo: [409, "Conexión antigua."] };
      if (Array.isArray(iceAux)) entrada.iceAux = [...(entrada.iceAux || []), ...iceAux];
    }
    entrada.actualizadoEn = new Date().toISOString();
    return { intento: entrada.intento };
  });
  if (r.fallo) return responderFallo(res, r);
  res.json({ intento: r.intento });
});

export default router;
