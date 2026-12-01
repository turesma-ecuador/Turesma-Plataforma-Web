export {};

const crypto = require("crypto");

const anonymizeUser = async (client: any, userId: number) => {
  const result = await client.query(
    "SELECT id, email, rol FROM usuarios WHERE id = $1 FOR UPDATE",
    [userId]
  );
  if (!result.rowCount) return null;

  const user = result.rows[0];
  const role = String(user.rol || "").toLowerCase();
  const redactedEmail = `eliminado+${user.id}@anonimizado.invalid`;
  const unusablePassword = crypto.randomBytes(48).toString("hex");

  await client.query(
    `UPDATE usuarios
     SET nombre = 'Usuario eliminado',
         apellido = NULL,
         email = $2,
         pending_email = NULL,
         password_hash = $3,
         edad = NULL,
         telefono = NULL,
         whatsapp_laboral = NULL,
         imagen_url = NULL,
         cedula = NULL,
         usuario = NULL,
         cedula_url = NULL,
         selfie_cedula_url = NULL,
         estado_verificacion = 'no_verificado',
         fecha_verificacion = NULL,
         verificado_por = NULL,
         notas_verificacion = NULL,
         email_verified_at = NULL,
         email_verification_token_hash = NULL,
         email_verification_expires_at = NULL,
         preferred_language = NULL,
         activo = false,
         session_version = COALESCE(session_version, 0) + 1
     WHERE id = $1`,
    [userId, redactedEmail, unusablePassword]
  );
  await client.query("DELETE FROM auth_sessions WHERE user_id = $1", [userId]);
  await client.query("DELETE FROM password_resets WHERE usuario_id = $1", [userId]);
  await client.query(
    `DELETE FROM mensajes_comunicacion
     WHERE sender_user_id = $1 OR recipient_user_id = $1`,
    [userId]
  );
  await client.query(
    `UPDATE admin_email_change_audit
     SET email_anterior = '[anonimizado]',
         email_nuevo = '[anonimizado]',
         motivo = 'Cuenta anonimizada'
     WHERE user_id = $1`,
    [userId]
  );

  if (role === "cliente") {
    await client.query(
      `UPDATE operaciones
       SET cliente_nombre = 'Cliente eliminado',
           cliente_telefono = NULL,
           cliente_email = NULL
       WHERE reserva_id IN (SELECT id FROM reservas WHERE usuario_id = $1)`,
      [userId]
    );
    if (user.email) {
      await client.query(
        `UPDATE rutas_conductor_reportes
         SET cliente_nombre = 'Cliente eliminado',
             cliente_telefono = NULL,
             cliente_email = NULL
         WHERE LOWER(cliente_email) = LOWER($1)`,
        [user.email]
      );
    }
  }

  if (role === "vehiculo") {
    await client.query(
      `UPDATE conductores
       SET licencia = NULL,
           telefono = NULL,
           estado = 'inactivo',
           fecha_licencia_vencimiento = NULL,
           fecha_certificado_seguridad = NULL,
           cedula = NULL,
           apellido = NULL,
           correo = NULL,
           tipo_licencia = NULL,
           estado_documentos = 'pendientes'
       WHERE usuario_id = $1`,
      [userId]
    );
    await client.query("UPDATE vehiculos SET usuario_id = NULL WHERE usuario_id = $1", [userId]);
    await client.query(
      `UPDATE asignacion_vehiculos
       SET estado = 'finalizada',
           fecha_fin = COALESCE(fecha_fin, CURRENT_DATE),
           actualizado_en = CURRENT_TIMESTAMP
       WHERE estado = 'activa'
         AND conductor_id IN (SELECT id FROM conductores WHERE usuario_id = $1)`,
      [userId]
    );
    await client.query(
      `UPDATE rutas_conductor_reportes
       SET conductor_usuario_id = NULL
       WHERE conductor_usuario_id = $1`,
      [userId]
    );
    await client.query("DELETE FROM disponibilidad_externa WHERE conductor_usuario_id = $1", [userId]);
    await client.query("DELETE FROM vehiculo_ubicacion WHERE conductor_usuario_id = $1", [userId]);
    await client.query(
      "UPDATE mantenimiento_vehiculos SET conductor_usuario_id = NULL WHERE conductor_usuario_id = $1",
      [userId]
    );
  }

  return { id: Number(user.id), rol: role };
};

module.exports = { anonymizeUser };
