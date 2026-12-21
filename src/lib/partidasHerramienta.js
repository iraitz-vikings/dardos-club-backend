// Lógica de la herramienta de marcador jugada desde la página pública
// (Slice 3+4 del plan "herramienta-marcador-torneos-ligas", guardado en el
// proyecto). Aquí vive todo lo que no es puramente HTTP: encontrar los
// partidos pendientes de un jugador, resolver quién es cada participante de
// un partido (para repartir bien las estadísticas de una pareja), crear o
// reanudar una PartidaHerramienta y registrar los legs que se van jugando
// hasta aplicar el resultado final al partido real — ver
// src/routes/partidasHerramienta.js para las rutas que llaman a esto.
//
// El resultado final se aplica reutilizando exactamente la misma lógica que
// el PUT de administración manual (avance de cuadro, avisos, gran final...):
// ver aplicarResultadoCuadroPartido en torneosClub.js y
// aplicarResultadoPartidoLiga en ligasClub.js.

import { configuracionParaRonda } from "./configuracionHerramienta.js";

// La clave de "ronda/jornada" con la que se busca en `porRonda` — ver el
// comentario de ConfiguracionHerramientaPanel.jsx sobre esta ambigüedad para
// los cuadros de torneo: de momento es String(ronda), con "final" como caso
// especial para la rama final (gran final o cuadrante a partido único).
export function claveRondaCuadroPartido(partido) {
  return partido.rama === "final" ? "final" : String(partido.ronda);
}

export function claveJornadaPartidoLiga(partido) {
  return String(partido.jornada);
}

// Dada una etiqueta de participante (el texto que aparece literalmente en
// jugador1/jugador2 o participante1/participante2 de un partido) busca su
// ParticipanteCuadrante/ParticipanteLiga para sacar los jugadorId reales de
// quien la forma (uno para individual, dos para pareja). Devuelve
// { jugadoresId: string[], nombres: string[] } — arrays vacíos si la
// etiqueta no está vinculada a ningún Jugador del club (partido con nombres
// sueltos, sin sorteo por participantes: no se puede jugar con la
// herramienta hasta que se vincule).
export async function resolverParticipante(prisma, { cuadranteId, ligaId, etiqueta }) {
  if (!etiqueta) return { jugadoresId: [], nombres: [] };
  const participante = cuadranteId
    ? await prisma.participanteCuadrante.findUnique({
        where: { cuadranteId_etiqueta: { cuadranteId, etiqueta } },
        include: { jugador1: true, jugador2: true },
      })
    : await prisma.participanteLiga.findUnique({
        where: { ligaId_etiqueta: { ligaId, etiqueta } },
        include: { jugador1: true, jugador2: true },
      });
  if (!participante) return { jugadoresId: [], nombres: [] };
  const miembros = [participante.jugador1, participante.jugador2].filter(Boolean);
  return { jugadoresId: miembros.map((j) => j.id), nombres: miembros.map((j) => j.apodo || j.nombre) };
}

// Busca todos los partidos de torneos/ligas (con la herramienta activa) en
// los que participa jugadorId y que todavía no tienen ganador ni faltan
// jugadores por decidir (nada de byes ni huecos vacíos). No filtra por
// torneo/liga concretos: eso lo hace la ruta si hace falta (query opcional).
// Lados de una partida de la herramienta, de 2 o más (ver el comentario de
// `lados` en schema.prisma): [{ etiqueta, jugadoresId, nombres }].
export function ladosDePartida(partida) {
  if (Array.isArray(partida.lados) && partida.lados.length >= 2) return partida.lados;
  return [
    { etiqueta: partida.etiqueta1, jugadoresId: partida.jugadoresId1, nombres: partida.nombres1 },
    { etiqueta: partida.etiqueta2, jugadoresId: partida.jugadoresId2, nombres: partida.nombres2 },
  ];
}

// Legs ganados por cada lado, en el mismo orden que ladosDePartida.
export function legsGanadosDePartida(partida) {
  const lados = ladosDePartida(partida);
  if (Array.isArray(partida.lados) && partida.lados.length >= 2) {
    return lados.map((_, i) => partida.legsGanadosLados?.[i] || 0);
  }
  return [partida.legsGanados1, partida.legsGanados2];
}

// Índice (0..N-1) del lado de un jugador en la partida, o -1 si no juega.
export function indiceLadoDe(partida, jugadorId) {
  return ladosDePartida(partida).findIndex((l) => l.jugadoresId.includes(jugadorId));
}

// Jugadores que juegan en el dispositivo de otro (ver `anfitriones` en
// schema.prisma): { [jugadorIdInvitado]: jugadorIdAnfitrion }.
export function anfitrionesDePartida(partida) {
  const a = partida.anfitriones;
  return a && typeof a === "object" && !Array.isArray(a) ? a : {};
}

// Índices de los lados que lleva el dispositivo de jugadorId en una partida
// remota: el suyo y los de los jugadores que ha añadido a su dispositivo.
export function ladosDelDispositivo(partida, jugadorId) {
  const anfitriones = anfitrionesDePartida(partida);
  const lados = [];
  ladosDePartida(partida).forEach((l, i) => {
    if (l.jugadoresId.some((id) => id === jugadorId || anfitriones[id] === jugadorId)) lados.push(i);
  });
  return lados;
}

// Jugadores que cuentan como "listos" en la sala de espera: los que han
// pulsado Inicio y los que juegan en el dispositivo de alguno de ellos.
export function listosEfectivos(partida, listos) {
  const anfitriones = anfitrionesDePartida(partida);
  const set = new Set(listos);
  for (const [invitado, anfitrion] of Object.entries(anfitriones)) {
    if (set.has(anfitrion)) set.add(invitado);
  }
  return set;
}

export async function partidosPendientesDeJugador(prisma, jugadorId) {
  const pendientes = [];

  // --- Cuadros de torneos y cuadrantes finales de ligas (misma tabla) -----
  const participacionesCuadrante = await prisma.participanteCuadrante.findMany({
    where: { OR: [{ jugador1Id: jugadorId }, { jugador2Id: jugadorId }] },
    include: {
      cuadrante: {
        include: {
          torneoClub: true,
          liga: true,
          partidos: true,
        },
      },
    },
  });
  for (const participacion of participacionesCuadrante) {
    const cuadrante = participacion.cuadrante;
    const entidad = cuadrante.torneoClub || cuadrante.liga;
    if (!entidad || entidad.borradoEn || !entidad.configuracionHerramienta?.activa) continue;
    const partidos = cuadrante.partidos.filter(
      (p) =>
        !p.ganador &&
        p.jugador1 &&
        p.jugador2 &&
        (p.jugador1 === participacion.etiqueta || p.jugador2 === participacion.etiqueta)
    );
    for (const partido of partidos) {
      const config = configuracionParaRonda(entidad.configuracionHerramienta, claveRondaCuadroPartido(partido));
      if (!config) continue;
      pendientes.push({
        tipo: "cuadrante",
        partidoId: partido.id,
        cuadranteId: cuadrante.id,
        entidadTipo: cuadrante.torneoClub ? "torneo" : "liga",
        entidadId: entidad.id,
        entidadNombre: entidad.nombre,
        cuadranteNombre: cuadrante.nombre,
        rama: partido.rama,
        ronda: partido.ronda,
        etiquetaPropia: participacion.etiqueta,
        etiquetaRival: partido.jugador1 === participacion.etiqueta ? partido.jugador2 : partido.jugador1,
        juegoConfigurado: config.juego,
        alMejorDe: config.alMejorDe,
      });
    }
  }

  // --- Jornadas de liga (todos contra todos) ------------------------------
  const participacionesLiga = await prisma.participanteLiga.findMany({
    where: { OR: [{ jugador1Id: jugadorId }, { jugador2Id: jugadorId }] },
    include: { liga: { include: { partidos: true } } },
  });
  for (const participacion of participacionesLiga) {
    const liga = participacion.liga;
    if (liga.borradoEn || !liga.configuracionHerramienta?.activa) continue;
    const partidos = liga.partidos.filter(
      (p) =>
        !p.ganador &&
        p.participante1 &&
        p.participante2 &&
        (p.participante1 === participacion.etiqueta || p.participante2 === participacion.etiqueta)
    );
    for (const partido of partidos) {
      const config = configuracionParaRonda(liga.configuracionHerramienta, claveJornadaPartidoLiga(partido));
      if (!config) continue;
      pendientes.push({
        tipo: "jornada",
        partidoId: partido.id,
        entidadTipo: "liga",
        entidadId: liga.id,
        entidadNombre: liga.nombre,
        jornada: partido.jornada,
        etiquetaPropia: participacion.etiqueta,
        etiquetaRival: partido.participante1 === participacion.etiqueta ? partido.participante2 : partido.participante1,
        juegoConfigurado: config.juego,
        alMejorDe: config.alMejorDe,
      });
    }
  }

  // --- Amistosos (plan "partido-amistoso-remoto", guardado en el proyecto) -
  // No cuelgan de ningún torneo/liga: la propia fila de PartidaHerramienta ya
  // es el partido en sí (se crea entera en POST /amistosa), así que aquí no
  // hace falta resolver participantes ni configuración por ronda — solo
  // listar las que están a medias y en las que participa este jugador.
  const amistosos = await prisma.partidaHerramienta.findMany({
    where: { amistosa: true, finalizada: false },
  });
  for (const partida of amistosos) {
    const lados = ladosDePartida(partida);
    const miLado = indiceLadoDe(partida, jugadorId);
    if (miLado === -1) continue;
    pendientes.push({
      tipo: "amistosa",
      partidaHerramientaId: partida.id,
      entidadTipo: "amistosa",
      entidadId: null,
      entidadNombre: "Amistoso",
      etiquetaPropia: lados[miLado].etiqueta,
      etiquetaRival: lados.filter((_, i) => i !== miLado).map((l) => l.etiqueta).join(", "),
      juegoConfigurado: partida.juego,
      alMejorDe: partida.alMejorDe,
    });
  }

  return pendientes;
}

// Igual que partidosPendientesDeJugador, pero de TODO el club: los partidos
// pendientes de cualquier torneo/liga con la herramienta activa (y los
// amistosos a medias), para la cuenta del club (la tablet del local, rol
// "club" — ver POST /club-sesion en src/routes/partidasHerramienta.js), que
// elige el partido directamente sin que nadie meta su PIN. Mismo formato,
// con etiquetaPropia/etiquetaRival = lado 1/lado 2 del partido.
export async function partidosPendientesDelClub(prisma) {
  const pendientes = [];

  const cuadrantes = await prisma.cuadrante.findMany({
    include: { torneoClub: true, liga: true, partidos: true },
  });
  for (const cuadrante of cuadrantes) {
    const entidad = cuadrante.torneoClub || cuadrante.liga;
    if (!entidad || entidad.borradoEn || !entidad.configuracionHerramienta?.activa) continue;
    const partidos = cuadrante.partidos
      .filter((p) => !p.ganador && p.jugador1 && p.jugador2)
      .sort((a, b) => String(a.rama).localeCompare(String(b.rama)) || a.ronda - b.ronda);
    for (const partido of partidos) {
      const config = configuracionParaRonda(entidad.configuracionHerramienta, claveRondaCuadroPartido(partido));
      if (!config) continue;
      pendientes.push({
        tipo: "cuadrante",
        partidoId: partido.id,
        cuadranteId: cuadrante.id,
        entidadTipo: cuadrante.torneoClub ? "torneo" : "liga",
        entidadId: entidad.id,
        entidadNombre: entidad.nombre,
        cuadranteNombre: cuadrante.nombre,
        rama: partido.rama,
        ronda: partido.ronda,
        etiquetaPropia: partido.jugador1,
        etiquetaRival: partido.jugador2,
        juegoConfigurado: config.juego,
        alMejorDe: config.alMejorDe,
      });
    }
  }

  const ligas = await prisma.ligaClub.findMany({
    where: { borradoEn: null },
    include: { partidos: true },
  });
  for (const liga of ligas) {
    if (!liga.configuracionHerramienta?.activa) continue;
    const partidos = liga.partidos
      .filter((p) => !p.ganador && p.participante1 && p.participante2)
      .sort((a, b) => a.jornada - b.jornada);
    for (const partido of partidos) {
      const config = configuracionParaRonda(liga.configuracionHerramienta, claveJornadaPartidoLiga(partido));
      if (!config) continue;
      pendientes.push({
        tipo: "jornada",
        partidoId: partido.id,
        entidadTipo: "liga",
        entidadId: liga.id,
        entidadNombre: liga.nombre,
        jornada: partido.jornada,
        etiquetaPropia: partido.participante1,
        etiquetaRival: partido.participante2,
        juegoConfigurado: config.juego,
        alMejorDe: config.alMejorDe,
      });
    }
  }

  const amistosos = await prisma.partidaHerramienta.findMany({
    where: { amistosa: true, finalizada: false },
    orderBy: { creadoEn: "asc" },
  });
  for (const partida of amistosos) {
    const lados = ladosDePartida(partida);
    pendientes.push({
      tipo: "amistosa",
      partidaHerramientaId: partida.id,
      entidadTipo: "amistosa",
      entidadId: null,
      entidadNombre: "Amistoso",
      etiquetaPropia: lados[0].etiqueta,
      etiquetaRival: lados.slice(1).map((l) => l.etiqueta).join(", "),
      juegoConfigurado: partida.juego,
      alMejorDe: partida.alMejorDe,
    });
  }

  return pendientes;
}

// Localiza un partido pendiente concreto (para /iniciar) y su configuración
// resuelta. `tipo` + `partidoId` identifican el partido tal como los devuelve
// partidosPendientesDeJugador. Devuelve null si no se encuentra, ya tiene
// ganador, o la herramienta no está activa para él.
export async function localizarPartidoConConfig(prisma, { tipo, partidoId }) {
  if (tipo === "cuadrante") {
    const partido = await prisma.cuadroPartido.findUnique({
      where: { id: partidoId },
      include: { cuadrante: { include: { torneoClub: true, liga: true } } },
    });
    if (!partido || partido.ganador || !partido.jugador1 || !partido.jugador2) return null;
    const entidad = partido.cuadrante.torneoClub || partido.cuadrante.liga;
    if (!entidad || entidad.borradoEn) return null;
    const config = configuracionParaRonda(entidad.configuracionHerramienta, claveRondaCuadroPartido(partido));
    if (!config) return null;
    return { partido, cuadranteId: partido.cuadranteId, ligaId: null, config, entidad };
  }
  if (tipo === "jornada") {
    const partido = await prisma.partidoLiga.findUnique({ where: { id: partidoId }, include: { liga: true } });
    if (!partido || partido.ganador || !partido.participante1 || !partido.participante2) return null;
    const liga = partido.liga;
    if (!liga || liga.borradoEn) return null;
    const config = configuracionParaRonda(liga.configuracionHerramienta, claveJornadaPartidoLiga(partido));
    if (!config) return null;
    return { partido, cuadranteId: null, ligaId: liga.id, config, entidad: liga };
  }
  return null;
}
