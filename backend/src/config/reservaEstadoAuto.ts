export {};

const pool = require("./db");

const hasReservasColumn = async (columnName) => {
  const result = await pool.query(
    `SELECT 1
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'reservas'
       AND column_name = $1
     LIMIT 1`,
    [columnName]
  );

  return result.rowCount > 0;
};

const syncReservaEstadosAutomaticos = async () => {
  const [hasConductorId, hasVehiculoId] = await Promise.all([
    hasReservasColumn("conductor_id"),
    hasReservasColumn("vehiculo_id"),
  ]);

  const assignmentChecks = [];
  if (hasConductorId) assignmentChecks.push("conductor_id IS NOT NULL");
  if (hasVehiculoId) assignmentChecks.push("vehiculo_id IS NOT NULL");

  if (assignmentChecks.length > 0) {
    await pool.query(
      `UPDATE reservas
       SET estado = 'confirmada'
       WHERE estado = 'pendiente'
         AND estado_pago = 'pagado'
         AND (${assignmentChecks.join(" OR ")})`
    );
  }

  await pool.query(
    `UPDATE reservas r
     SET estado_operativo = 'en_curso', recogido = false
     FROM (
       SELECT r2.id
       FROM reservas r2
       WHERE r2.estado = 'confirmada'
         AND COALESCE(r2.estado_pago, 'pendiente') = 'pagado'
         AND (
           (COALESCE(r2.ida_finalizada, false) = false
             AND r2.fecha_regreso IS NULL
             AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
               COALESCE(r2.fecha_salida, r2.fecha_servicio::timestamp, r2.fecha_reserva::timestamp)
                 + COALESCE(NULLIF(r2.hora_salida, '')::time,
                     r2.fecha_salida::time, TIME '00:00'))
           OR (COALESCE(r2.ida_finalizada, false) = false
             AND r2.fecha_regreso IS NOT NULL
             AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
               COALESCE(r2.fecha_salida, r2.fecha_servicio::timestamp, r2.fecha_reserva::timestamp)
                 + COALESCE(NULLIF(r2.hora_salida, '')::time,
                     r2.fecha_salida::time, TIME '00:00'))
           OR (COALESCE(r2.ida_finalizada, false) = true
             AND r2.fecha_regreso IS NOT NULL
             AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
               r2.fecha_regreso::timestamp
                 + COALESCE(NULLIF(r2.hora_regreso, '')::time, TIME '00:00'))
         )
     ) due
     WHERE r.id = due.id
       AND COALESCE(r.estado_operativo, '') <> 'en_curso'`,
  );

  await pool.query(
    `UPDATE operaciones o
     SET estado = 'en_curso',
         hora_inicio_real = COALESCE(hora_inicio_real, CURRENT_TIMESTAMP),
         actualizado_en = CURRENT_TIMESTAMP
     FROM reservas r
     WHERE o.reserva_id = r.id
       AND r.estado = 'confirmada'
       AND COALESCE(r.estado_pago, 'pendiente') = 'pagado'
       AND o.requerimiento_id IS NULL
       AND o.estado = 'asignada'
       AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
         o.fecha_programada::timestamp + COALESCE(o.hora_inicio, TIME '00:00')`,
  );

  await pool.query(
    `UPDATE operaciones o
     SET estado = 'en_curso',
         hora_inicio_real = COALESCE(hora_inicio_real, CURRENT_TIMESTAMP),
         actualizado_en = CURRENT_TIMESTAMP
     FROM reservas r
     WHERE o.reserva_id = r.id
       AND r.estado = 'confirmada'
       AND COALESCE(r.estado_pago, 'pendiente') = 'pagado'
       AND o.requerimiento_id IS NOT NULL
       AND o.estado = 'asignada'
       AND o.hora_inicio IS NOT NULL
       AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
         o.fecha_programada::timestamp + o.hora_inicio`,
  );

  await pool.query(
    `UPDATE operaciones o
     SET estado = 'completada',
         hora_fin_real = COALESCE(hora_fin_real, CURRENT_TIMESTAMP),
         actualizado_en = CURRENT_TIMESTAMP
     WHERE o.estado = 'en_curso'
       AND o.hora_fin IS NOT NULL
       AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
         COALESCE(o.fecha_fin_programada, o.fecha_programada)::timestamp + o.hora_fin`,
  );

  await pool.query(
    `WITH completed_custom AS (
       SELECT r.id
       FROM reservas r
       JOIN operaciones o ON o.reserva_id = r.id
       WHERE r.estado = 'confirmada'
         AND o.requerimiento_id IS NOT NULL
       GROUP BY r.id
       HAVING COUNT(*) > 0
          AND COUNT(*) FILTER (WHERE o.estado = 'completada') = COUNT(*)
     )
     UPDATE reservas r
     SET estado = 'finalizada',
         estado_operativo = 'finalizada'
     FROM completed_custom c
     WHERE r.id = c.id`,
  );

  await pool.query(
    `UPDATE operaciones o
     SET estado = 'completada',
         hora_fin_real = COALESCE(hora_fin_real, CURRENT_TIMESTAMP),
         actualizado_en = CURRENT_TIMESTAMP
     FROM reservas r
     WHERE o.reserva_id = r.id
       AND o.requerimiento_id IS NULL
       AND o.estado = 'en_curso'
       AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
         CASE
           WHEN r.fecha_regreso IS NOT NULL AND o.tipo_servicio = 'reserva_regreso'
             THEN COALESCE(r.fecha_fin, r.fecha_regreso, r.fecha_llegada)::timestamp
                  + COALESCE(r.duracion_estimada_minutos, 0) * INTERVAL '1 minute'
           ELSE COALESCE(r.fecha_llegada, r.fecha_fin, r.fecha_salida, r.fecha_servicio::timestamp, r.fecha_reserva::timestamp)
         END`,
  );

  await pool.query(
    `UPDATE reservas r
     SET ida_finalizada = true,
         estado_operativo = 'asignada',
         recogido = false
     WHERE r.estado = 'confirmada'
       AND COALESCE(r.ida_finalizada, false) = false
       AND r.fecha_regreso IS NOT NULL
       AND r.estado_operativo = 'en_curso'
       AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
         COALESCE(r.fecha_llegada, r.fecha_fin, r.fecha_salida, r.fecha_servicio::timestamp, r.fecha_reserva::timestamp)`,
  );

  await pool.query(
    `UPDATE reservas r
     SET estado = 'finalizada',
         estado_operativo = 'finalizada',
         recogido = false
     WHERE r.estado = 'confirmada'
       AND r.estado_operativo = 'en_curso'
       AND (
         (r.fecha_regreso IS NULL
           AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
             COALESCE(r.fecha_llegada, r.fecha_fin, r.fecha_salida, r.fecha_servicio::timestamp, r.fecha_reserva::timestamp)
         )
         OR (COALESCE(r.ida_finalizada, false) = true
           AND r.fecha_regreso IS NOT NULL
           AND timezone('America/Guayaquil', CURRENT_TIMESTAMP) >=
             COALESCE(r.fecha_fin,
               r.fecha_regreso::timestamp
                 + COALESCE(r.duracion_estimada_minutos, 0) * INTERVAL '1 minute',
               r.fecha_llegada)
         )
       )`,
  );
};

module.exports = {
  syncReservaEstadosAutomaticos,
};
