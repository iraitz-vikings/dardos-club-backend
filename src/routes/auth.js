import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { requireAdmin } from "../middleware/requireAdmin.js";
import { loginLimiter, registroLimiter } from "../middleware/loginLimiter.js";

const router = Router();

// Verifica que `token` sea un token de SESIÓN DE SOCIO (el de firmarToken:
// { sub, rol }) y devuelve su payload; lanza si no. Con la misma
// JWT_SECRET se firman también el token de la herramienta de marcador
// ({ tipo: "partida" }, partidasHerramienta.js) y el de re-suscripción de
// avisos ({ tipo: "push-resub" }, webPush.js). Antes bastaba con que la
// firma fuera válida, así que un token de PIN — que cualquiera puede
// conseguir poniéndole PIN a un jugador que aún no lo tenga — abría toda la
// zona de socios y la subida de archivos (auditoría 2026-09-26). Usar esto
// en cualquier sitio que acepte un token de socio.
export function verificarTokenSocio(token) {
  const payload = jwt.verify(token, process.env.JWT_SECRET);
  if (!payload || payload.tipo || !payload.sub || !payload.rol) {
    throw new Error("El token no es de sesión de socio");
  }
  return payload;
}

// Payload de la sesión de socio si la petición trae un token de socio
// válido, o null si no trae ninguno o no vale (no es un error: sirve para
// rutas públicas que muestran algo más a los socios, como los torneos y
// ligas privados o el buscador).
export function socioDeLaPeticion(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return null;
  try {
    return verificarTokenSocio(token);
  } catch {
    return null;
  }
}

// Middleware para rutas que requieren socio logueado. Además de verificar
// el token, comprueba en la base de datos que la cuenta sigue existiendo y
// aprobada, y toma el rol ACTUAL de ahí: el token dura 30 días y lleva el
// rol del momento del login, así que antes quitarle a alguien el rol de
// admin/capitán, o borrar su cuenta, no tenía efecto hasta que caducara
// (auditoría 2026-09-26).
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "No autenticado" });
  let payload;
  try {
    payload = verificarTokenSocio(token);
  } catch {
    return res.status(401).json({ error: "Token inválido o caducado" });
  }
  try {
    const usuario = await prisma.usuario.findUnique({ where: { id: payload.sub }, select: { rol: true, aprobado: true } });
    if (!usuario || !usuario.aprobado) return res.status(401).json({ error: "Tu cuenta ya no está activa" });
    req.usuario = { ...payload, rol: usuario.rol };
    next();
  } catch (err) {
    next(err);
  }
}

// Middleware para restringir por rol, ej. requireRole("capitan", "admin")
export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.usuario || !roles.includes(req.usuario.rol)) {
      return res.status(403).json({ error: "No tienes permiso para esto" });
    }
    next();
  };
}

// "club": cuenta compartida del club (la tablet del local). Entra en la zona
// de miembros como cualquier socio, pero no es una persona: no tiene ficha
// de jugador (no sale en "Jugadores del club" ni en ningún cuadro) y en la
// herramienta de marcador puede abrir y llevar CUALQUIER partido pendiente
// sin que cada jugador meta su PIN (ver POST /api/partidas-herramienta/club-sesion).
// No da permisos de admin.
export const ROLES_VALIDOS = ["jugador", "capitan", "admin", "club"];
const LONGITUD_MINIMA_PASSWORD = 6;

function firmarToken(usuario) {
  return jwt.sign({ sub: usuario.id, rol: usuario.rol }, process.env.JWT_SECRET, {
    expiresIn: "30d",
  });
}

// POST /api/auth/registro - alta pública con código de invitación, queda pendiente de aprobación
// registroLimiter: el código de invitación es otro secreto fijo que
// se podría intentar adivinar a base de intentos, igual que una contraseña.
router.post("/registro", registroLimiter, async (req, res) => {
  const { nombre, email, password, codigoInvitacion } = req.body;
  if (!nombre || !email || !password || !codigoInvitacion ||
      typeof email !== "string" || typeof password !== "string" || typeof nombre !== "string") {
    return res.status(400).json({ error: "Faltan datos" });
  }
  if (typeof password !== "string" || password.length < LONGITUD_MINIMA_PASSWORD) {
    return res.status(400).json({ error: `La contraseña debe tener al menos ${LONGITUD_MINIMA_PASSWORD} caracteres` });
  }
  if (codigoInvitacion !== process.env.CODIGO_INVITACION) {
    return res.status(403).json({ error: "Código de invitación incorrecto" });
  }
  const emailNormalizado = email.trim().toLowerCase();
  const existente = await prisma.usuario.findUnique({ where: { email: emailNormalizado } });
  if (existente) {
    return res.status(409).json({ error: "Ya existe una cuenta con ese email" });
  }
  const passwordHash = await bcrypt.hash(password, 10);
  const usuario = await prisma.usuario.create({
    data: { nombre, email: emailNormalizado, passwordHash, aprobado: false },
  });
  res.status(201).json({
    mensaje: "Cuenta creada. Un admin del club debe aprobarla antes de que puedas entrar.",
    id: usuario.id,
  });
});

// POST /api/auth/login
router.post("/login", loginLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password || typeof email !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "Faltan datos" });
  }
  const usuario = await prisma.usuario.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!usuario) {
    return res.status(401).json({ error: "Email o contraseña incorrectos" });
  }
  const passwordOk = await bcrypt.compare(password, usuario.passwordHash);
  if (!passwordOk) {
    return res.status(401).json({ error: "Email o contraseña incorrectos" });
  }
  if (!usuario.aprobado) {
    return res.status(403).json({ error: "Tu cuenta todavía no ha sido aprobada por el club" });
  }
  const token = firmarToken(usuario);
  res.json({
    token,
    usuario: {
      id: usuario.id,
      nombre: usuario.nombre,
      email: usuario.email,
      rol: usuario.rol,
      debeCambiarPassword: usuario.debeCambiarPassword,
    },
  });
});

// GET /api/auth/me - datos actuales del socio logueado, tal cual están en la
// base de datos. El frontend los usa para refrescar el usuario al cargar la
// página: si se queda solo con el usuario cacheado en localStorage desde el
// login, un reset de contraseña hecho por un admin mientras el socio ya
// tenía sesión abierta (token de 30 días) nunca le llegaría a pedir el
// cambio, porque debeCambiarPassword se quedaría con el valor viejo hasta
// que volviera a hacer login por su cuenta.
router.get("/me", requireAuth, async (req, res) => {
  const usuario = await prisma.usuario.findUnique({ where: { id: req.usuario.sub } });
  if (!usuario) return res.status(401).json({ error: "Cuenta no encontrada" });
  res.json({
    id: usuario.id,
    nombre: usuario.nombre,
    email: usuario.email,
    rol: usuario.rol,
    debeCambiarPassword: usuario.debeCambiarPassword,
  });
});

// GET /api/auth/pendientes - lista de cuentas por aprobar (admin)
router.get("/pendientes", requireAdmin, async (_req, res) => {
  const pendientes = await prisma.usuario.findMany({
    where: { aprobado: false },
    orderBy: { creadoEn: "asc" },
    select: { id: true, nombre: true, email: true, creadoEn: true },
  });
  res.json(pendientes);
});

// Ficha de Jugador de un miembro. Antes solo se creaba la primera vez que
// el miembro entraba en su perfil (obtenerOCrearJugador en perfil.js), así
// que hasta entonces no salía en "Jugadores del club", y si ya jugaba como
// amigo acababa con dos fichas. Ahora se resuelve al aprobar o dar de alta
// la cuenta: con `jugadorId` se le asigna esa ficha de amigo (sin cuenta);
// sin él se le crea una nueva con su nombre.
//
// comprobarFichaVinculable devuelve un mensaje de error (o null) para poder
// validarlo ANTES de aprobar/crear la cuenta y no dejarla a medias.
async function comprobarFichaVinculable(jugadorId) {
  if (typeof jugadorId !== "string" || !jugadorId) return "Ficha de jugador inválida.";
  const jugador = await prisma.jugador.findUnique({ where: { id: jugadorId } });
  if (!jugador) return "Jugador no encontrado";
  if (jugador.usuarioId) return "Esa ficha ya pertenece a otro miembro.";
  return null;
}

async function asignarFichaJugador(usuario, jugadorId) {
  // La cuenta del club no es un jugador: sin ficha.
  if (usuario.rol === "club") return null;
  const existente = await prisma.jugador.findUnique({ where: { usuarioId: usuario.id } });
  if (existente) return existente;
  if (jugadorId) {
    // oculto: false porque una ficha oculta (invitado puntual de Telegram)
    // que pasa a ser de un miembro debe salir ya en el directorio.
    return prisma.jugador.update({ where: { id: jugadorId }, data: { usuarioId: usuario.id, oculto: false } });
  }
  return prisma.jugador.create({ data: { nombre: usuario.nombre, usuarioId: usuario.id } });
}

// POST /api/auth/:id/aprobar - aprueba una cuenta y le asigna rol (admin)
router.post("/:id/aprobar", requireAdmin, async (req, res) => {
  const { rol, jugadorId } = req.body; // rol: "jugador" | "capitan" | "admin", opcional (por defecto jugador)
  if (rol !== undefined && !ROLES_VALIDOS.includes(rol)) {
    return res.status(400).json({ error: "Rol inválido" });
  }
  if (jugadorId) {
    const error = await comprobarFichaVinculable(jugadorId);
    if (error) return res.status(409).json({ error });
  }
  const usuario = await prisma.usuario.update({
    where: { id: req.params.id },
    data: { aprobado: true, ...(rol ? { rol } : {}) },
  });
  await asignarFichaJugador(usuario, jugadorId);
  res.json({ id: usuario.id, nombre: usuario.nombre, rol: usuario.rol, aprobado: usuario.aprobado });
});

// POST /api/auth/:id/resetear-password - el admin genera una contraseña
// provisional para un socio (por ejemplo, si la ha olvidado)
router.post("/:id/resetear-password", requireAdmin, async (req, res) => {
  // Generador criptográfico (antes Math.random, que no lo es): 8 caracteres
  // sin los que se confunden al dictarlos (0/O, 1/l/I).
  const alfabeto = "abcdefghjkmnpqrstuvwxyz23456789";
  const provisional = Array.from(crypto.randomBytes(8), (b) => alfabeto[b % alfabeto.length]).join("");
  const passwordHash = await bcrypt.hash(provisional, 10);
  const usuario = await prisma.usuario.update({
    where: { id: req.params.id },
    data: { passwordHash, debeCambiarPassword: true },
  });
  res.json({ email: usuario.email, passwordProvisional: provisional });
});

// PUT /api/auth/cambiar-password - el propio socio cambia su contraseña
// (obligatorio tras un reset del admin, o voluntario desde su perfil)
router.put("/cambiar-password", requireAuth, async (req, res) => {
  const { passwordActual, passwordNueva } = req.body;
  if (!passwordActual || !passwordNueva) {
    return res.status(400).json({ error: "Faltan datos" });
  }
  if (typeof passwordNueva !== "string" || passwordNueva.length < LONGITUD_MINIMA_PASSWORD) {
    return res.status(400).json({ error: `La contraseña nueva debe tener al menos ${LONGITUD_MINIMA_PASSWORD} caracteres` });
  }
  const usuario = await prisma.usuario.findUnique({ where: { id: req.usuario.sub } });
  if (!usuario) return res.status(404).json({ error: "Usuario no encontrado" });
  const passwordOk = await bcrypt.compare(passwordActual, usuario.passwordHash);
  if (!passwordOk) {
    return res.status(401).json({ error: "La contraseña actual no es correcta" });
  }
  const passwordHash = await bcrypt.hash(passwordNueva, 10);
  await prisma.usuario.update({
    where: { id: usuario.id },
    data: { passwordHash, debeCambiarPassword: false },
  });
  res.json({ mensaje: "Contraseña actualizada" });
});

// DELETE /api/auth/:id - rechaza/borra una cuenta pendiente, o elimina un socio (admin).
// Si el socio tenía una ficha de Jugador vinculada, se desvincula en vez de
// borrarla: el Jugador se queda, como si pasara a ser un invitado sin cuenta
// — conserva su historial de torneos/ligas, capitanías de equipo y autoría
// de contenido. Solo se borra el acceso (login/email). Si aun así el borrado
// falla porque la cuenta tiene anuncios/noticias/fotos publicadas (autoría
// obligatoria, sin desvincular posible), se avisa con un error claro en vez
// de reventar con un 500 sin explicación.
router.delete("/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const jugador = await prisma.jugador.findUnique({ where: { usuarioId: id } });
    if (jugador) {
      await prisma.jugador.update({ where: { id: jugador.id }, data: { usuarioId: null } });
    }
    await prisma.usuario.delete({ where: { id } });
    res.status(204).end();
  } catch (err) {
    if (err.code === "P2025") return res.status(204).end();
    if (err.code === "P2003") {
      return res.status(409).json({
        error: "No se puede borrar: esta cuenta tiene anuncios, noticias o fotos publicadas. Bórralos o reasígnalos primero.",
      });
    }
    console.error("Error borrando usuario:", err);
    res.status(500).json({ error: "No se pudo borrar la cuenta." });
  }
});

// GET /api/auth/socios - lista completa de socios aprobados, para gestionar roles
// (admin). Incluye los IDs de fabricante que cada socio tenga guardados en su
// perfil, visibles solo aquí (nunca en el directorio público de jugadores).
router.get("/socios", requireAdmin, async (_req, res) => {
  const socios = await prisma.usuario.findMany({
    where: { aprobado: true },
    orderBy: { nombre: "asc" },
    select: {
      id: true,
      nombre: true,
      email: true,
      rol: true,
      creadoEn: true,
      jugador: {
        select: {
          id: true,
          nombre: true,
          idsFabricantes: {
            select: {
              idExterno: true,
              notaBusqueda: true,
              mpr: true,
              ppd: true,
              mprVirtual: true,
              ppdVirtual: true,
              mprPresencial: true,
              ppdPresencial: true,
              statsActualizadoEn: true,
              statsError: true,
              fabricante: { select: { nombre: true, logoUrl: true } },
            },
          },
        },
      },
    },
  });
  const conIdsFabricantes = socios.map(({ jugador, ...s }) => ({
    ...s,
    // null = todavía sin ficha de jugador (no sale en "Jugadores del club").
    jugador: jugador ? { id: jugador.id, nombre: jugador.nombre } : null,
    idsFabricantes: (jugador?.idsFabricantes || []).map((i) => ({
      nombreFabricante: i.fabricante.nombre,
      logoUrl: i.fabricante.logoUrl,
      idExterno: i.idExterno,
      notaBusqueda: i.notaBusqueda,
      mpr: i.mpr,
      ppd: i.ppd,
      mprVirtual: i.mprVirtual,
      ppdVirtual: i.ppdVirtual,
      mprPresencial: i.mprPresencial,
      ppdPresencial: i.ppdPresencial,
      statsActualizadoEn: i.statsActualizadoEn,
      statsError: i.statsError,
    })),
  }));
  res.json(conIdsFabricantes);
});

// PATCH /api/auth/:id/rol - cambia el rol de un socio ya aprobado (admin)
router.patch("/:id/rol", requireAdmin, async (req, res) => {
  const { rol } = req.body;
  if (!ROLES_VALIDOS.includes(rol)) {
    return res.status(400).json({ error: "Rol inválido" });
  }
  const usuario = await prisma.usuario.update({ where: { id: req.params.id }, data: { rol } });
  res.json({ id: usuario.id, nombre: usuario.nombre, rol: usuario.rol });
});

// POST /api/auth/:id/vincular-jugador - vincula la cuenta :id a una ficha de
// Jugador ya existente sin cuenta (body: { jugadorId }), normalmente la de
// "amigo" que ya jugaba en el club antes de darse de alta como miembro. Así
// el miembro sale en "Jugadores del club" con todo su historial, en vez de
// esperar a que entre en su perfil y se le cree una ficha nueva vacía (ver
// obtenerOCrearJugador en perfil.js). Si la cuenta ya tiene ficha propia se
// rechaza: en ese caso lo que toca es fusionar la de amigo en ella
// (POST /api/jugadores/:id/fusionar).
router.post("/:id/vincular-jugador", requireAdmin, async (req, res) => {
  const { jugadorId } = req.body || {};
  if (!jugadorId || typeof jugadorId !== "string") {
    return res.status(400).json({ error: "Falta la ficha de jugador a vincular." });
  }
  const [usuario, fichaActual] = await Promise.all([
    prisma.usuario.findUnique({ where: { id: req.params.id } }),
    prisma.jugador.findUnique({ where: { usuarioId: req.params.id } }),
  ]);
  if (!usuario) return res.status(404).json({ error: "Cuenta no encontrada" });
  if (usuario.rol === "club") {
    return res.status(409).json({ error: "La cuenta del club no lleva ficha de jugador." });
  }
  if (fichaActual) {
    return res.status(409).json({
      error: "Esta cuenta ya tiene ficha de jugador: fusiona la otra ficha en ella desde Admin → Jugadores.",
    });
  }
  const error = await comprobarFichaVinculable(jugadorId);
  if (error) return res.status(409).json({ error });
  const actualizado = await asignarFichaJugador(usuario, jugadorId);
  res.json({ id: actualizado.id, nombre: actualizado.nombre, usuarioId: actualizado.usuarioId });
});

// POST /api/auth/crear-manual - el admin crea una cuenta directamente, ya aprobada (admin)
router.post("/crear-manual", requireAdmin, async (req, res) => {
  const { nombre, email, password, rol, jugadorId } = req.body;
  if (!nombre || !email || !password ||
      typeof email !== "string" || typeof password !== "string" || typeof nombre !== "string") {
    return res.status(400).json({ error: "Faltan datos" });
  }
  if (typeof password !== "string" || password.length < LONGITUD_MINIMA_PASSWORD) {
    return res.status(400).json({ error: `La contraseña debe tener al menos ${LONGITUD_MINIMA_PASSWORD} caracteres` });
  }
  if (rol !== undefined && rol !== "" && !ROLES_VALIDOS.includes(rol)) {
    return res.status(400).json({ error: "Rol inválido" });
  }
  const emailNormalizado = email.trim().toLowerCase();
  const existente = await prisma.usuario.findUnique({ where: { email: emailNormalizado } });
  if (existente) {
    return res.status(409).json({ error: "Ya existe una cuenta con ese email" });
  }
  if (jugadorId) {
    const error = await comprobarFichaVinculable(jugadorId);
    if (error) return res.status(409).json({ error });
  }
  const passwordHash = await bcrypt.hash(password, 10);
  const usuario = await prisma.usuario.create({
    data: {
      nombre,
      email: emailNormalizado,
      passwordHash,
      rol: rol || "jugador",
      aprobado: true,
    },
  });
  await asignarFichaJugador(usuario, jugadorId);
  res.status(201).json({ id: usuario.id, nombre: usuario.nombre, email: usuario.email, rol: usuario.rol });
});

export default router;
