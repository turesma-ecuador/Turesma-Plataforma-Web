export {};

const pool = require("./db");

export type LinkType = "cotizacion" | "reserva" | "requerimiento" | "pago" | null;

// Inserta una notificación del sistema para la campanita del destinatario.
const crearNotificacion = async (
  senderId: number | null | undefined,
  recipientId: number | null | undefined,
  mensaje: string,
  reservaId: number | null = null,
  linkType: LinkType = null,
  linkId: number | null = null,
  englishMessage: string | null = null
): Promise<boolean> => {
  if (!senderId || !recipientId || Number(senderId) === Number(recipientId)) return false;
  try {
    await pool.query(
      `INSERT INTO mensajes_comunicacion (sender_user_id, recipient_user_id, mensaje, reserva_id, leido, link_type, link_id, tipo_registro)
       VALUES ($1, $2,
         CASE
           WHEN COALESCE((SELECT preferred_language FROM usuarios WHERE id = $2), 'es') = 'en'
             AND $7::text IS NOT NULL THEN $7
           ELSE $3
         END,
         $4, false, $5, $6, 'notificacion')`,
      [senderId, recipientId, mensaje, reservaId, linkType, linkId, englishMessage]
    );
    return true;
  } catch (e: any) {
    console.error("Error creando notificación:", e.message);
    return false;
  }
};

// Notifica a todos los administradores activos.
const notificarAdmins = async (
  senderId: number | null | undefined,
  mensaje: string,
  linkType: LinkType = null,
  linkId: number | null = null
) => {
  try {
    const admins = await pool.query(`SELECT id FROM usuarios WHERE rol = 'admin' AND activo = true`);
    for (const a of admins.rows) {
      await crearNotificacion(senderId, a.id, mensaje, null, linkType, linkId);
    }
  } catch (e: any) {
    console.error("Error notificando admins:", e.message);
  }
};

const notificarAdminsPorReserva = async (
  senderId: number | null | undefined,
  mensaje: string,
  linkType: LinkType = "reserva",
  linkId: number | null = null,
  reservaId: number | null = linkType === "reserva" ? linkId : null,
  englishMessage: string | null = null
) => {
  const parsedReservationId = Number(reservaId);
  if (!Number.isInteger(parsedReservationId) || parsedReservationId <= 0) {
    return notificarAdmins(senderId, mensaje, linkType, linkId);
  }
  try {
    const assigned = await pool.query(
      `SELECT r.responsable_admin_id, u.id AS active_responsable_admin_id
       FROM reservas r
       LEFT JOIN usuarios u
         ON u.id = r.responsable_admin_id
        AND u.activo = true
        AND u.rol IN ('admin', 'operativo')
       WHERE r.id = $1`,
      [parsedReservationId]
    );
    const recipientId = Number(assigned.rows[0]?.responsable_admin_id);
    const activeRecipientId = Number(assigned.rows[0]?.active_responsable_admin_id);
    if (Number.isInteger(recipientId) && recipientId > 0) {
      if (Number.isInteger(activeRecipientId) && activeRecipientId > 0) {
        return crearNotificacion(senderId, activeRecipientId, mensaje, parsedReservationId, linkType, linkId, englishMessage);
      }
    }
    return notificarAdmins(senderId, mensaje, linkType, linkId);
  } catch (error) {
    console.error("Error notificando al responsable de la reserva:", error);
    return false;
  }
};

// Dado un conductores.id, devuelve el usuario_id (para notificar al conductor).
const usuarioIdDeConductor = async (conductorId: number | null | undefined): Promise<number | null> => {
  if (!conductorId) return null;
  try {
    const r = await pool.query(`SELECT usuario_id FROM conductores WHERE id = $1 LIMIT 1`, [conductorId]);
    return r.rowCount ? Number(r.rows[0].usuario_id) : null;
  } catch {
    return null;
  }
};

module.exports = { crearNotificacion, notificarAdmins, notificarAdminsPorReserva, usuarioIdDeConductor };
