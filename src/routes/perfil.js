import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import bcrypt from "bcryptjs";
import { requireAuth } from "./auth.js";
import { pinValido } from "./jugadores.js";
import { leerIdsFabricantes, guardarIdsFabricantes } from "../lib/fabricanteMedias.js";

const router = Router();

async function obtenerOCrearJugador(usuarioId) {
  let jugador = await prisma.jugador.findUnique({ where: { usuarioId } });
  if (!jugador) {
    const usuario = await prisma.usuario.findUnique({ where: { id: usuarioId } });
    jugador = await prisma.jugador.create({
      data: { nombre: usuario?.nombre || "Miembro", usuarioId },
    });
  }
  return jugador;
}

// La cuenta del club (rol "club", la tablet del local) no es un jugador: no
// tiene perfil, ni PIN, ni se le crea ficha (si no, saldría en "Jugadores del
// club" en cuanto alguien abriera "Mi perfil" en la tablet).
function sinCuentaClub(req, res, next) {
  if (req.usuario?.rol === "club") {
    return res.status(403).json({ error: "La cuenta del club no tiene perfil de jugador." });
  }
  next();
}

// GET /api/perfil - el perfil del socio logueado (se crea solo la primera vez)
router.get("/", requireAuth, sinCuentaClub, async (req, res) => {
  const jugador = await obtenerOCrearJugador(req.usuario.sub);
  const usuario = await prisma.usuario.findUnique({ where: { id: req.usuario.sub } });
  res.json({
    id: jugador.id,
    nombre: jugador.nombre,
    apodo: jugador.apodo,
    avatarUrl: jugador.avatarUrl,
    bio: jugador.bio,
    email: usuario.email,
    rol: usuario.rol,
    tienePinPartidas: !!jugador.pinPartidasHash,
    idiomaAvisos: jugador.idiomaAvisos,
    idsFabricantes: await leerIdsFabricantes(jugador.id),
  });
});

// GET /api/perfil/historial - los torneos y ligas del club en los que ha
// participado el socio logueado, con sus enfrentamientos y resultados
router.get("/historial", requireAuth, async (req, res) => {
  const jugador = await prisma.jugador.findUnique({ where: { usuarioId: req.usuario.sub } });
  if (!jugador) return res.json({ torneos: [], ligas: [] });

  // borradoEn: null filtra los torneos/ligas en la papelera (ver
  // src/lib/papelera.js): mientras no se purguen de verdad o se restauren,
  // no deben aparecer en el historial del socio. Un cuadrante de torneo no
  // tiene liga (y viceversa), así que basta con exigir que la que exista
  // esté activa.
  const participacionesTorneosRaw = await prisma.participanteCuadrante.findMany({
    where: { OR: [{ jugador1Id: jugador.id }, { jugador2Id: jugador.id }] },
    include: { cuadrante: { include: { torneoClub: true, liga: true } } },
  });
  const participacionesTorneos = participacionesTorneosRaw.filter(
    (p) => !p.cuadrante.torneoClub?.borradoEn && !p.cuadrante.liga?.borradoEn
  );

  // Una sola consulta con todos los cuadranteId/etiquetas implicados, en vez
  // de una consulta por cada torneo en el que ha participado el socio (podía
  // ser un round-trip a la base de datos por cada fila de historial). El
  // filtrado por (cuadranteId, etiqueta) exacto se hace después en memoria,
  // ya que una misma etiqueta ("Juan Pérez", por ejemplo) puede repetirse en
  // cuadrantes distintos y no identifica por sí sola a la participación.
  const cuadranteIds = [...new Set(participacionesTorneos.map((p) => p.cuadranteId))];
  const etiquetasTorneos = [...new Set(participacionesTorneos.map((p) => p.etiqueta))];
  const todosPartidosTorneos = cuadranteIds.length
    ? await prisma.cuadroPartido.findMany({
        where: {
          cuadranteId: { in: cuadranteIds },
          OR: [{ jugador1: { in: etiquetasTorneos } }, { jugador2: { in: etiquetasTorneos } }],
        },
        orderBy: [{ rama: "asc" }, { ronda: "asc" }],
      })
    : [];

  const historialTorneos = participacionesTorneos.map((p) => {
    const partidos = todosPartidosTorneos.filter(
      (partido) => partido.cuadranteId === p.cuadranteId && (partido.jugador1 === p.etiqueta || partido.jugador2 === p.etiqueta)
    );
    return {
      nombre: p.cuadrante.torneoClub?.nombre || (p.cuadrante.liga ? `${p.cuadrante.liga.nombre} (cuadrante final)` : "Torneo"),
      cuadrante: p.cuadrante.nombre,
      etiqueta: p.etiqueta,
      partidos: partidos.map((partido) => ({
        rama: partido.rama,
        ronda: partido.ronda,
        rival: partido.jugador1 === p.etiqueta ? partido.jugador2 : partido.jugador1,
        resultado: partido.resultado,
        ganado: partido.ganador ? partido.ganador === p.etiqueta : null,
      })),
    };
  });

  const participacionesLigasRaw = await prisma.participanteLiga.findMany({
    where: { OR: [{ jugador1Id: jugador.id }, { jugador2Id: jugador.id }] },
    include: { liga: true },
  });
  const participacionesLigas = participacionesLigasRaw.filter((p) => !p.liga?.borradoEn);

  // Mismo tratamiento que arriba: una sola consulta agrupando por ligaId en
  // vez de una por cada liga en la que ha participado el socio.
  const ligaIds = [...new Set(participacionesLigas.map((p) => p.ligaId))];
  const etiquetasLigas = [...new Set(participacionesLigas.map((p) => p.etiqueta))];
  const todosPartidosLigas = ligaIds.length
    ? await prisma.partidoLiga.findMany({
        where: {
          ligaId: { in: ligaIds },
          OR: [{ participante1: { in: etiquetasLigas } }, { participante2: { in: etiquetasLigas } }],
        },
        orderBy: { jornada: "asc" },
      })
    : [];

  const historialLigas = participacionesLigas.map((p) => {
    const partidos = todosPartidosLigas.filter(
      (partido) => partido.ligaId === p.ligaId && (partido.participante1 === p.etiqueta || partido.participante2 === p.etiqueta)
    );
    return {
      nombre: p.liga.nombre,
      etiqueta: p.etiqueta,
      partidos: partidos.map((partido) => ({
        jornada: partido.jornada,
        rival: partido.participante1 === p.etiqueta ? partido.participante2 : partido.participante1,
        resultado: partido.resultado,
        ganado: partido.ganador ? partido.ganador === p.etiqueta : null,
      })),
    };
  });

  res.json({ torneos: historialTorneos, ligas: historialLigas });
});

// Idiomas admitidos para los avisos (Web Push/Telegram) — igual que el
// selector de idioma de la web (Nav.jsx), pero es un dato aparte: uno es de
// navegación (localStorage) y el otro de a quién avisar en qué idioma (base
// de datos). Ver comentario de Jugador.idiomaAvisos en schema.prisma.
export const IDIOMAS_AVISOS_VALIDOS = ["es", "eu", "fr"];

// PUT /api/perfil - el socio edita su propio perfil
router.put("/", requireAuth, sinCuentaClub, async (req, res) => {
  const { nombre, apodo, avatarUrl, bio, idiomaAvisos, idsFabricantes } = req.body;
  if (idiomaAvisos !== undefined && !IDIOMAS_AVISOS_VALIDOS.includes(idiomaAvisos)) {
    return res.status(400).json({ error: "Idioma de avisos no válido." });
  }
  if (nombre !== undefined && !String(nombre).trim()) {
    return res.status(400).json({ error: "El nombre no puede quedar vacío." });
  }

  const jugador = await obtenerOCrearJugador(req.usuario.sub);

  // El nombre vive en la cuenta (Usuario.nombre) y además se copia al Jugador,
  // que es el que se muestra en toda la web (cuadrantes, ranking…), para que
  // no queden desincronizados. El correo (login) no se edita desde aquí.
  if (nombre !== undefined) {
    await prisma.usuario.update({
      where: { id: req.usuario.sub },
      data: { nombre: String(nombre).trim() },
    });
  }

  const actualizado = await prisma.jugador.update({
    where: { id: jugador.id },
    data: {
      nombre: nombre !== undefined ? String(nombre).trim() : undefined,
      apodo: apodo !== undefined ? apodo || null : undefined,
      avatarUrl: avatarUrl !== undefined ? avatarUrl || null : undefined,
      bio: bio !== undefined ? bio || null : undefined,
      idiomaAvisos: idiomaAvisos !== undefined ? idiomaAvisos : undefined,
    },
  });

  // idsFabricantes: alias/medias de fabricante del socio (ver
  // guardarIdsFabricantes en src/lib/fabricanteMedias.js).
  await guardarIdsFabricantes(jugador.id, idsFabricantes);

  // No se devuelve el jugador en crudo: llevaría pinPartidasHash (el hash del
  // PIN) y usuarioId. Solo lo que la pantalla de perfil necesita (auditoría
  // 2026-09-26).
  res.json({
    id: actualizado.id,
    nombre: actualizado.nombre,
    apodo: actualizado.apodo,
    avatarUrl: actualizado.avatarUrl,
    bio: actualizado.bio,
    idiomaAvisos: actualizado.idiomaAvisos,
    tienePinPartidas: !!actualizado.pinPartidasHash,
  });
});

// PUT /api/perfil/pin - el socio logueado se pone o cambia su propio PIN de
// partidas (4 dígitos), el que usará luego para identificarse en la página
// pública al jugar un partido de torneo/liga con la herramienta de marcador.
// No hace falta repetir la contraseña: ya ha demostrado quién es con el JWT
// de su sesión, igual que para el resto de cambios de "Mi perfil".
router.put("/pin", requireAuth, sinCuentaClub, async (req, res) => {
  const { pin } = req.body;
  if (!pinValido(pin)) {
    return res.status(400).json({ error: "El PIN tiene que ser de 4 dígitos." });
  }
  const jugador = await obtenerOCrearJugador(req.usuario.sub);
  const pinPartidasHash = await bcrypt.hash(pin, 10);
  await prisma.jugador.update({ where: { id: jugador.id }, data: { pinPartidasHash } });
  res.json({ ok: true });
});

export default router;
