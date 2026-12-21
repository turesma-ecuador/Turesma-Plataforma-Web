export {};

const pool = require("../../config/db");
const { crearNotificacion, notificarAdmins, notificarAdminsPorReserva } = require("../../config/notificaciones");
const { getPricing, roadDistanceKm, calculateQuote } = require("../../config/pricing");

const validarResponsableCotizacion = async (client: any, cotizacion: any, adminId: number) => {
  if (Number(cotizacion.responsable_admin_id) === Number(adminId)) return null;
  if (cotizacion.responsable_admin_id) {
    const assigned = await client.query("SELECT nombre FROM usuarios WHERE id = $1", [cotizacion.responsable_admin_id]);
    return `La cotización está asignada a ${assigned.rows[0]?.nombre || "otro administrador"}. Solicita que te la reasignen.`;
  }
  return "Esta cotización todavía no tiene responsable. Tómala desde la cola antes de gestionarla.";
};

// PostgreSQL puede devolver columnas DATE como Date según la configuración del
// driver. Nunca se debe enviar Date.toString() a una columna DATE, porque
// produce valores como "Sun Nov 15" que PostgreSQL no puede interpretar.
const toDateOnly = (value: any, fallbackToday = false) => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  const text = String(value || "").trim();
  const isoDate = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoDate) return isoDate[1];

  return fallbackToday ? new Date().toISOString().slice(0, 10) : null;
};

const toServiceTimestamp = (date: string, time: any) => {
  const normalizedTime = typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time.trim())
    ? time.trim()
    : "00:00";
  return `${date} ${normalizedTime}:00`;
};

const getEcuadorDateTime = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Guayaquil",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || "";
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    time: `${value("hour") === "24" ? "00" : value("hour")}:${value("minute")}`,
  };
};

const toEstimatedArrivalTimestamp = (date: string, departureTime: any, arrivalTime: any) => {
  if (typeof arrivalTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(arrivalTime.trim())) return null;
  const normalizedDeparture = typeof departureTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(departureTime.trim())
    ? departureTime.trim()
    : "00:00";
  const [departureHour, departureMinute] = normalizedDeparture.split(":").map(Number);
  const [arrivalHour, arrivalMinute] = arrivalTime.trim().split(":").map(Number);
  const arrivalDate = new Date(`${date}T00:00:00.000Z`);
  if (arrivalHour * 60 + arrivalMinute <= departureHour * 60 + departureMinute) {
    arrivalDate.setUTCDate(arrivalDate.getUTCDate() + 1);
  }
  return `${arrivalDate.toISOString().slice(0, 10)} ${arrivalTime.trim()}:00`;
};

// Crea la reserva pendiente de pago sin comprometer recursos. La asignación
// definitiva de vehículo y conductor se realiza en el flujo de Despacho.
const crearReservaDesdeCotizacion = async (client: any, c: any, precioFinal: number) => {
  const estadoInicial = Number(precioFinal) > 0 ? "pendiente_pago" : "confirmada";
  const fechaServicio = toDateOnly(c.fecha_servicio_calendario || c.fecha_servicio);
  const fechaFin = toDateOnly(c.fecha_fin_calendario || c.fecha_fin);
  const fechaRegreso = toDateOnly(c.fecha_regreso_calendario || c.fecha_regreso);
  if (!fechaServicio) {
    throw new Error(`La cotización #${c.id} no tiene una fecha de servicio válida`);
  }
  const horaSalida = c.hora_salida || null;
  const fechaSalida = toServiceTimestamp(fechaServicio, horaSalida);
  const fechaLlegada = toEstimatedArrivalTimestamp(fechaServicio, horaSalida, c.hora_llegada_estimada);
  const numViajes = Math.max(1, Math.floor(Number(c.num_viajes) || 1));
  const modalidadServicio = String(c.modalidad_servicio || (fechaFin ? "varios_dias" : "dia")).trim().toLowerCase();
  const duracionHoras = modalidadServicio === "horas" && Number(c.duracion_horas) > 0
    ? Number(c.duracion_horas)
    : null;
  const reservaRes = await client.query(
    `INSERT INTO reservas
       (usuario_id, fecha_reserva, fecha_fin, fecha_regreso, hora_regreso, fecha_salida, fecha_llegada, fecha_servicio,
        hora_salida, duracion_estimada_minutos, num_viajes, modalidad_servicio, duracion_horas,
        origen_lat, origen_lng, destino_lat, destino_lng, num_personas, total, estado, origen, destino, tipo_vehiculo,
        vehiculo_id, conductor_id, itinerario, notas, responsable_admin_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $6, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, NULL, NULL, $23::jsonb, $24, $25)
     RETURNING id`,
    [
      c.usuario_id, fechaServicio, fechaFin, fechaRegreso, c.hora_regreso || null,
      fechaSalida, fechaLlegada, horaSalida, c.duracion_estimada_minutos || null,
      numViajes, modalidadServicio, duracionHoras,
      c.origen_lat || null, c.origen_lng || null, c.destino_lat || null, c.destino_lng || null,
      c.num_personas, precioFinal, estadoInicial, c.origen, c.destino, c.tipo_vehiculo || null,
      JSON.stringify(c.itinerario || []),
      [
        c.notas,
        ...(Array.isArray(c.itinerario) && c.itinerario.length
          ? [`Itinerario continuo:\n${c.itinerario.map((point: any, index: number) => `${index + 1}. ${point.label}${point.fecha_llegada ? ` · llegada ${point.fecha_llegada}` : ""}${point.dias_estadia ? ` · estadía ${point.dias_estadia} día(s)` : ""}${point.hora_salida ? ` · salida ${point.hora_salida}` : ""}`).join("\n")}`]
          : []),
      ].filter(Boolean).join("\n"),
      c.responsable_admin_id || null,
    ]
  );
  return reservaRes.rows[0].id;
};

// ── Admin: listar todas las cotizaciones ────────────────────────────────────
const listarCotizaciones = async (req: any, res: any) => {
  try {
    const { estado } = req.query;
    const cond = estado && estado !== "todas"
      ? estado === "pendiente" ? `WHERE c.estado IN ('pendiente', 'negociacion')` : `WHERE c.estado = $1`
      : "";
    const params = estado && estado !== "todas" && estado !== "pendiente" ? [estado] : [];

    const result = await pool.query(
      `SELECT c.*,
              CASE WHEN c.estado = 'negociacion' THEN 'pendiente' ELSE c.estado END AS estado,
              u.nombre AS cliente_nombre,
              u.email  AS cliente_email,
              u.telefono AS cliente_telefono,
              c.responsable_admin_id,
              responsable.nombre AS responsable_admin_nombre,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'actor_nombre', actor.nombre,
                  'admin_anterior_nombre', anterior.nombre,
                  'admin_nuevo_nombre', nuevo.nombre,
                  'creado_en', ah.creado_en
                ) ORDER BY ah.creado_en DESC, ah.id DESC)
                FROM asignaciones_comerciales_historial ah
                LEFT JOIN usuarios actor ON actor.id = ah.actor_admin_id
                LEFT JOIN usuarios anterior ON anterior.id = ah.admin_anterior_id
                LEFT JOIN usuarios nuevo ON nuevo.id = ah.admin_nuevo_id
                WHERE ah.cotizacion_id = c.id
              ), '[]'::json) AS historial_asignaciones,
              v.placa AS vehiculo_placa,
              v.modelo AS vehiculo_modelo,
              v.tipo AS vehiculo_tipo_real,
              vc.id AS vehiculo_conductor_id,
              vu.nombre AS vehiculo_conductor_nombre
       FROM cotizaciones c
       JOIN usuarios u ON u.id = c.usuario_id
       LEFT JOIN usuarios responsable ON responsable.id = c.responsable_admin_id
       LEFT JOIN vehiculos v ON v.id = c.vehiculo_id
       LEFT JOIN usuarios vu ON vu.id = v.usuario_id
       LEFT JOIN conductores vc ON vc.usuario_id = v.usuario_id
       ${cond}
       ORDER BY c.creado_en DESC`,
      params
    );
    return res.json(result.rows);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Error al listar cotizaciones" });
  }
};

// Cliente: crea una reserva pendiente de pago sin pasar por la bandeja de cotizaciones.
const crearReservaDirecta = async (req: any, res: any) => {
  const usuarioId = req.user?.id;
  const { origen, destino, fecha_servicio, fecha_fin, num_personas, vehiculo_id, tipo_vehiculo,
    origen_lat, origen_lng, destino_lat, destino_lng, num_viajes, modalidad_servicio, duracion_horas, hora_salida, notas } = req.body;
  if (!usuarioId || !origen || !destino || !fecha_servicio || !num_personas) {
    return res.status(400).json({ error: "Faltan datos para crear la reserva" });
  }

  const client = await pool.connect();
  try {
    const verified = await client.query("SELECT COALESCE(estado_verificacion, 'no_verificado') AS estado FROM usuarios WHERE id = $1", [usuarioId]);
    if (verified.rows[0]?.estado !== "verificado") {
      return res.status(403).json({ error: "Debes verificar tu identidad antes de reservar.", requiere_verificacion: true });
    }
    const vehicle = vehiculo_id ? await client.query("SELECT id, tipo FROM vehiculos WHERE id = $1 AND activo = true", [Number(vehiculo_id)]) : { rowCount: 0, rows: [] };
    if (vehiculo_id && vehicle.rowCount === 0) {
      return res.status(400).json({ error: "El vehículo seleccionado ya no está disponible" });
    }
    const tipoVehiculo = String(vehicle.rows[0]?.tipo || tipo_vehiculo || "van").trim().toLowerCase();
    if (!vehiculo_id) {
      const category = await client.query(
        `SELECT MAX(capacidad)::int AS capacidad
         FROM vehiculos
         WHERE activo = true AND LOWER(tipo) = LOWER($1)`,
        [tipoVehiculo]
      );
      if (category.rows[0]?.capacidad == null) {
        return res.status(400).json({ error: "La categoría seleccionada ya no está disponible" });
      }
      if (Number(num_personas) > Number(category.rows[0].capacidad)) {
        return res.status(400).json({ error: `La categoría seleccionada admite hasta ${category.rows[0].capacidad} pasajeros` });
      }
    }
    const fechaFin = typeof fecha_fin === "string" && /^\d{4}-\d{2}-\d{2}$/.test(fecha_fin) && fecha_fin > String(fecha_servicio) ? fecha_fin : null;
    const days = fechaFin ? Math.max(1, Math.round((new Date(fechaFin).getTime() - new Date(String(fecha_servicio).slice(0, 10)).getTime()) / 86400000) + 1) : 1;
    const trips = Math.max(1, Math.floor(Number(num_viajes) || 1));
    const coordinates = [origen_lat, origen_lng, destino_lat, destino_lng].every((value) =>
      value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value))
    );
    const distanceKm = coordinates ? await roadDistanceKm(Number(origen_lat), Number(origen_lng), Number(destino_lat), Number(destino_lng)) : 0;
    const pricing = await getPricing();
    const serviceMode = String(modalidad_servicio || (fechaFin ? "varios_dias" : "dia")).trim().toLowerCase();
    const hours = duracion_horas === null || duracion_horas === undefined || duracion_horas === ""
      ? 1
      : Number(duracion_horas);
    if (!["dia", "horas", "varios_dias"].includes(serviceMode)) {
      return res.status(400).json({ error: "La modalidad del servicio no es válida" });
    }
    if (serviceMode === "horas" && (!Number.isFinite(hours) || hours <= 0)) {
      return res.status(400).json({ error: "Indica una duración válida en horas" });
    }
    const estimatedDurationMinutes = Math.round(hours * 60);
    const breakdown = calculateQuote({ pricing, distanceKm, days, trips, vehicleType: tipoVehiculo, serviceMode, hours });
    await client.query("BEGIN");
    const reservation = await client.query(
      `INSERT INTO reservas
         (usuario_id, fecha_reserva, fecha_fin, num_personas, total, estado, origen, destino, vehiculo_id,
          tipo_vehiculo, notas, monto_pagado, estado_pago, hora_salida, duracion_estimada_minutos,
          origen_lat, origen_lng, destino_lat, destino_lng, num_viajes, modalidad_servicio, duracion_horas)
       VALUES ($1, $2, $3, $4, $5, 'pendiente_pago', $6, $7, $8, $9, $10, 0, 'pendiente', $11, $12, $13, $14, $15, $16, $17, $18, $19)
       RETURNING id, total`,
      [
        usuarioId, fecha_servicio, fechaFin, Number(num_personas), breakdown.total,
        origen, destino, vehiculo_id ? Number(vehiculo_id) : null, tipoVehiculo, notas || null,
        hora_salida || null, estimatedDurationMinutes,
        coordinates ? Number(origen_lat) : null,
        coordinates ? Number(origen_lng) : null,
        coordinates ? Number(destino_lat) : null,
        coordinates ? Number(destino_lng) : null,
        trips, serviceMode, serviceMode === "horas" ? hours : null,
      ]
    );
    await client.query("COMMIT");
    const reservaId = Number(reservation.rows[0].id);
    await notificarAdminsPorReserva(usuarioId, `Nueva reserva directa #${reservaId} pendiente de pago por $${Number(breakdown.total).toFixed(2)}.`, "reserva", reservaId);
    return res.status(201).json({ message: "Solicitud de reserva creada. Continúa con el pago; administración confirmará la reserva después de verificarlo.", reserva_id: reservaId, total: breakdown.total, pago_minimo: Number(breakdown.total) * 0.5 });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error creando reserva directa:", error);
    return res.status(500).json({ error: "No se pudo crear la reserva" });
  } finally { client.release(); }
};

// ── Admin: aprobar cotización y crear reserva ────────────────────────────────
const aprobarCotizacion = async (req: any, res: any) => {
  const { id } = req.params;
  const { precio_final, respuesta_admin } = req.body;

  const precio = Number(precio_final);
  if (!Number.isFinite(precio) || precio <= 0) {
    return res.status(400).json({ error: "Se requiere un precio_final mayor que cero para aprobar" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const cot = await client.query(
      `SELECT *, fecha_servicio::text AS fecha_servicio_calendario,
              fecha_fin::text AS fecha_fin_calendario,
              fecha_regreso::text AS fecha_regreso_calendario
       FROM cotizaciones WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (cot.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Cotización no encontrada" });
    }
    const assignmentError = await validarResponsableCotizacion(client, cot.rows[0], Number(req.user?.id));
    if (assignmentError) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: assignmentError });
    }
    if (!["pendiente", "negociacion"].includes(cot.rows[0].estado)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "La cotización ya fue procesada" });
    }
    if (cot.rows[0].estado === "negociacion" && cot.rows[0].turno === "cliente") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Espera la respuesta del cliente antes de aprobar la cotización" });
    }

    const c = cot.rows[0];
    const reservaId = await crearReservaDesdeCotizacion(client, c, precio);

    await client.query(
      `UPDATE cotizaciones
       SET estado = 'aprobada', precio_final = $1, respuesta_admin = $2,
           reserva_id = $3, vehiculo_id = NULL, turno = 'admin', actualizado_en = NOW()
       WHERE id = $4`,
      [precio, respuesta_admin || "Cotización aprobada", reservaId, id]
    );
    await client.query(
      `INSERT INTO cotizacion_negociacion (cotizacion_id, actor, precio, mensaje) VALUES ($1, 'admin', $2, $3)`,
      [id, precio, respuesta_admin || "Cotización aprobada"]
    );

    await client.query("COMMIT");

    // La reserva se asignará desde Despacho solo después de confirmar el pago.
    await crearNotificacion(req.user?.id, c.usuario_id, `Tu cotización fue aprobada por $${precio}. Reserva #${reservaId} creada: completa el pago para confirmarla y luego asignaremos el vehículo desde Despacho.`, reservaId, "reserva", reservaId, `Your quote was approved for $${precio}. Reservation #${reservaId} has been created: complete the payment to confirm it, then we'll assign a vehicle.`);

    return res.json({ message: "Cotización aprobada y reserva creada sin asignación, pendiente de pago", reserva_id: reservaId });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    const message = e instanceof Error ? e.message : "Error al aprobar cotización";
    return res.status(500).json({ error: message });
  } finally {
    client.release();
  }
};

// ── Admin: contraofertar (proponer un precio distinto) ───────────────────────
const contraofertarCotizacion = async (req: any, res: any) => {
  const { id } = req.params;
  const { precio_propuesto, mensaje } = req.body;

  const precio = Number(precio_propuesto);
  if (!Number.isFinite(precio) || precio <= 0) {
    return res.status(400).json({ error: "Se requiere un precio_propuesto mayor que cero" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cot = await client.query("SELECT estado, usuario_id, turno, responsable_admin_id FROM cotizaciones WHERE id = $1 FOR UPDATE", [id]);
    if (cot.rowCount === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Cotización no encontrada" }); }
    const assignmentError = await validarResponsableCotizacion(client, cot.rows[0], Number(req.user?.id));
    if (assignmentError) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: assignmentError });
    }
    if (!["pendiente", "negociacion"].includes(cot.rows[0].estado)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "La cotización ya fue procesada" });
    }
    if (cot.rows[0].estado === "negociacion" && cot.rows[0].turno === "cliente") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "El cliente debe responder la propuesta vigente antes de recibir otra" });
    }
    await client.query(
      `UPDATE cotizaciones
       SET estado = 'negociacion', precio_propuesto = $1, respuesta_admin = $2,
           turno = 'cliente', actualizado_en = NOW()
       WHERE id = $3`,
      [precio, mensaje || null, id]
    );
    await client.query(
      `INSERT INTO cotizacion_negociacion (cotizacion_id, actor, precio, mensaje) VALUES ($1, 'admin', $2, $3)`,
      [id, precio, mensaje || null]
    );
    await client.query("COMMIT");
    await crearNotificacion(req.user?.id, cot.rows[0].usuario_id, `El administrador te propone $${precio} por tu cotización #${id}. Revisa y responde.`, null, "cotizacion", Number(id), `The administrator is offering $${precio} for your quote #${id}. Review and respond.`);
    return res.json({ message: "Contraoferta enviada al cliente" });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    return res.status(500).json({ error: "Error al enviar contraoferta" });
  } finally {
    client.release();
  }
};

// ── Cliente: responder a una contraoferta (aceptar / contraofertar / rechazar) ─
const responderCotizacion = async (req: any, res: any) => {
  const { id } = req.params;
  const accion = String(req.body.accion || "").toLowerCase();
  const userId = req.user?.id;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cot = await client.query(
      `SELECT *, fecha_servicio::text AS fecha_servicio_calendario,
              fecha_fin::text AS fecha_fin_calendario,
              fecha_regreso::text AS fecha_regreso_calendario
       FROM cotizaciones WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (cot.rowCount === 0) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Cotización no encontrada" }); }
    const c = cot.rows[0];
    if (Number(c.usuario_id) !== Number(userId)) { await client.query("ROLLBACK"); return res.status(403).json({ error: "No autorizado" }); }
    if (c.estado !== "negociacion" || c.turno !== "cliente") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "No hay una propuesta pendiente por responder" });
    }

    if (accion === "aceptar") {
      const precioFinal = Number(c.precio_propuesto);
      const reservaId = await crearReservaDesdeCotizacion(client, c, precioFinal);
      await client.query(
        `UPDATE cotizaciones SET estado = 'aprobada', precio_final = $1, reserva_id = $2, vehiculo_id = NULL, turno = 'admin', actualizado_en = NOW() WHERE id = $3`,
        [precioFinal, reservaId, id]
      );
      await client.query(
        `INSERT INTO cotizacion_negociacion (cotizacion_id, actor, precio, mensaje) VALUES ($1, 'cliente', $2, 'Aceptó la propuesta')`,
        [id, precioFinal]
      );
      await client.query("COMMIT");
      if (c.responsable_admin_id) {
        await crearNotificacion(
          userId,
          Number(c.responsable_admin_id),
          `El cliente aceptó la propuesta de la cotización #${id}. Reserva #${reservaId} pendiente de pago.`,
          reservaId,
          "reserva",
          reservaId
        );
      }
      return res.json({ message: "¡Acuerdo alcanzado! Tu reserva fue creada, paga el total para confirmarla y luego será asignada desde Despacho.", reserva_id: reservaId });
    }

    if (accion === "contraoferta") {
      const nuevoValor = Number(req.body.valor);
      if (!Number.isFinite(nuevoValor) || nuevoValor <= 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "La contrapropuesta debe ser un valor mayor que cero" });
      }
      await client.query(
        `UPDATE cotizaciones SET estado = 'pendiente', valor_ofrecido = $1, turno = 'admin', actualizado_en = NOW() WHERE id = $2`,
        [nuevoValor, id]
      );
      await client.query(
        `INSERT INTO cotizacion_negociacion (cotizacion_id, actor, precio, mensaje) VALUES ($1, 'cliente', $2, $3)`,
        [id, nuevoValor, req.body.mensaje || null]
      );
      await client.query("COMMIT");
      if (c.responsable_admin_id) {
        await crearNotificacion(
          userId,
          Number(c.responsable_admin_id),
          `El cliente contraofertó $${nuevoValor} en la cotización #${id}.`,
          null,
          "cotizacion",
          Number(id)
        );
      }
      return res.json({ message: "Tu contrapropuesta fue enviada al administrador" });
    }

    if (accion === "rechazar") {
      await client.query(`UPDATE cotizaciones SET estado = 'rechazada', actualizado_en = NOW() WHERE id = $1`, [id]);
      await client.query(
        `INSERT INTO cotizacion_negociacion (cotizacion_id, actor, precio, mensaje) VALUES ($1, 'cliente', NULL, 'Canceló la negociación')`,
        [id]
      );
      await client.query("COMMIT");
      return res.json({ message: "Cotización cancelada" });
    }

    await client.query("ROLLBACK");
    return res.status(400).json({ error: "Acción inválida" });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    return res.status(500).json({ error: "Error al responder la cotización" });
  } finally {
    client.release();
  }
};

// ── Historial de negociación (admin u dueño) ─────────────────────────────────
const obtenerNegociacion = async (req: any, res: any) => {
  const { id } = req.params;
  try {
    const cot = await pool.query("SELECT usuario_id FROM cotizaciones WHERE id = $1", [id]);
    if (cot.rowCount === 0) return res.status(404).json({ error: "Cotización no encontrada" });
    const rol = String(req.user?.rol || "").toLowerCase();
    const esStaff = rol === "admin" || rol === "operativo";
    if (!esStaff && Number(cot.rows[0].usuario_id) !== Number(req.user?.id)) {
      return res.status(403).json({ error: "No autorizado" });
    }
    const hist = await pool.query(
      `SELECT actor, precio, mensaje, creado_en FROM cotizacion_negociacion WHERE cotizacion_id = $1 ORDER BY creado_en ASC`,
      [id]
    );
    return res.json(hist.rows);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Error al obtener la negociación" });
  }
};

// ── Admin: rechazar cotización ───────────────────────────────────────────────
const rechazarCotizacion = async (req: any, res: any) => {
  const { id } = req.params;
  const { respuesta_admin } = req.body;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cot = await client.query("SELECT * FROM cotizaciones WHERE id = $1 FOR UPDATE", [id]);
    if (!cot.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Cotización no encontrada o ya procesada" });
    }
    const assignmentError = await validarResponsableCotizacion(client, cot.rows[0], Number(req.user?.id));
    if (assignmentError) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: assignmentError });
    }
    const result = await client.query(
      `UPDATE cotizaciones
       SET estado = 'rechazada', respuesta_admin = $1, actualizado_en = NOW()
       WHERE id = $2 AND estado IN ('pendiente', 'negociacion')
       RETURNING id`,
      [respuesta_admin || "Cotización no disponible", id]
    );
    if (result.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Cotización no encontrada o ya procesada" });
    }
    await client.query(
      `INSERT INTO cotizacion_negociacion (cotizacion_id, actor, precio, mensaje) VALUES ($1, 'admin', NULL, $2)`,
      [id, respuesta_admin || "Cotización no disponible"]
    );
    await client.query("COMMIT");
    await crearNotificacion(req.user?.id, cot.rows[0]?.usuario_id, `Tu cotización #${id} fue rechazada. ${respuesta_admin || ""}`.trim(), null, "cotizacion", Number(id), `Your quote #${id} was declined. ${respuesta_admin || ""}`.trim());
    return res.json({ message: "Cotización rechazada" });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    return res.status(500).json({ error: "Error al rechazar cotización" });
  } finally {
    client.release();
  }
};

// ── Cliente: crear cotización ────────────────────────────────────────────────
const crearCotizacion = async (req: any, res: any) => {
  const usuario_id = req.user?.id || req.body.usuario_id;
  const {
    origen, destino, fecha_servicio, fecha_fin, num_personas, tipo_vehiculo, notas,
    vehiculo_id, valor_ofrecido, duracion_valor, duracion_unidad, hora_salida,
    hora_llegada_estimada, duracion_estimada_minutos, fecha_regreso, hora_regreso,
    origen_lat, origen_lng, destino_lat, destino_lng,
    num_viajes, modalidad_servicio, duracion_horas, itinerario, modo_itinerario,
  } = req.body;

  if (!usuario_id || !origen || !destino || !fecha_servicio
    || num_personas === undefined || num_personas === null || num_personas === "") {
    return res.status(400).json({ error: "Faltan campos requeridos (origen, destino, fecha_servicio, num_personas)" });
  }

  const dUnidad = duracion_unidad === "dias" ? "dias" : "horas";
  const num = (v: any) => (v !== undefined && v !== null && v !== "" ? Number(v) : null);
  const horaSalida = typeof hora_salida === "string" && hora_salida.trim() ? hora_salida.trim() : null;
  // Reserva de varios días: la fecha fin solo se guarda si es una fecha válida
  // POSTERIOR a la de inicio; si no, es un servicio de un solo día (null).
  const esFecha = (v: any) => {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return false;
    const value = v.trim();
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  const fechaServicio = typeof fecha_servicio === "string" ? fecha_servicio.trim() : "";
  const pasajeros = Number(num_personas);
  if (!esFecha(fechaServicio)) {
    return res.status(400).json({ error: "Selecciona una fecha de inicio válida para el servicio" });
  }
  if (!Number.isInteger(pasajeros) || pasajeros < 1 || pasajeros > 1000) {
    return res.status(400).json({ error: "Indica entre 1 y 1000 pasajeros" });
  }
  if (typeof fecha_fin === "string" && fecha_fin.trim() && !esFecha(fecha_fin.trim())) {
    return res.status(400).json({ error: "Selecciona una fecha final válida para el servicio" });
  }
  const fechaFin = esFecha(fecha_fin) && fecha_fin.trim() > fechaServicio ? fecha_fin.trim() : null;
  const fechaRegreso = fecha_regreso == null || fecha_regreso === "" ? null : esFecha(fecha_regreso) ? fecha_regreso.trim() : null;
  const horaRegreso = typeof hora_regreso === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(hora_regreso.trim()) ? hora_regreso.trim() : null;
  const modalidadServicio = String(modalidad_servicio || (fechaFin ? "varios_dias" : "dia")).trim().toLowerCase();
  const itineraryMode = modo_itinerario === true;
  const normalizedItinerary = (() => {
    if (!itineraryMode) return [];
    if (!Array.isArray(itinerario) || itinerario.length < 1 || itinerario.length > 11) return null;
    const points = [];
    for (const rawPoint of itinerario) {
      if (!rawPoint || typeof rawPoint !== "object" || Array.isArray(rawPoint)) return null;
      const point = rawPoint as Record<string, unknown>;
      const label = typeof point.label === "string" ? point.label.trim() : "";
      const lat = Number(point.lat);
      const lng = Number(point.lng);
      const arrivalDate = point.fecha_llegada == null || point.fecha_llegada === ""
        ? null
        : esFecha(point.fecha_llegada) ? String(point.fecha_llegada).trim() : undefined;
      const departureTime = typeof point.hora_salida === "string" ? point.hora_salida.trim() : "";
      const stayDays = Number(point.dias_estadia);
      if (!label || label.length > 300 || !Number.isFinite(lat) || lat < -90 || lat > 90
        || !Number.isFinite(lng) || lng < -180 || lng > 180
        || arrivalDate === undefined
        || !Number.isInteger(stayDays) || stayDays < 0 || stayDays > 365
        || (departureTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(departureTime))
        || (point.es_retorno !== undefined && typeof point.es_retorno !== "boolean")) return null;
      points.push({
        label,
        lat,
        lng,
        fecha_llegada: arrivalDate,
        hora_salida: departureTime || null,
        dias_estadia: stayDays,
        es_retorno: point.es_retorno === true,
      });
    }
    if (points.filter(point => point.es_retorno).length > 1
      || points.some((point, index) => point.es_retorno && index !== points.length - 1)) return null;
    return points;
  })();
  if (itineraryMode && (!normalizedItinerary
    || normalizedItinerary.some((point: { dias_estadia: number }) => point.dias_estadia > 0) && !fechaFin)) {
    return res.status(400).json({ error: "Completa un itinerario válido y selecciona varios días si necesitas estadías" });
  }
  const itineraryEndDate = fechaFin || fechaServicio;
  if (itineraryMode && normalizedItinerary.some((point: { fecha_llegada: string | null }) =>
    point.fecha_llegada && (point.fecha_llegada < fechaServicio || point.fecha_llegada > itineraryEndDate)
  )) {
    return res.status(400).json({ error: "Las fechas de llegada del itinerario deben estar dentro del período del viaje" });
  }
  if (itineraryMode && normalizedItinerary.some((point: { fecha_llegada: string | null; dias_estadia: number }) => {
    if (!point.fecha_llegada) return false;
    const lastStayDate = new Date(`${point.fecha_llegada}T00:00:00.000Z`);
    lastStayDate.setUTCDate(lastStayDate.getUTCDate() + point.dias_estadia);
    return lastStayDate.toISOString().slice(0, 10) > itineraryEndDate;
  })) {
    return res.status(400).json({ error: "La estadía de cada destino debe finalizar dentro del período del viaje" });
  }
  if (itineraryMode && normalizedItinerary.reduce((total: number, point: { dias_estadia: number }) => total + point.dias_estadia, 0)
    > (Date.parse(`${itineraryEndDate}T00:00:00.000Z`) - Date.parse(`${fechaServicio}T00:00:00.000Z`)) / 86400000) {
    return res.status(400).json({ error: "La duración total de las estadías excede el período del viaje" });
  }
  if (itineraryMode && normalizedItinerary[normalizedItinerary.length - 1]?.es_retorno) {
    const returnPoint = normalizedItinerary[normalizedItinerary.length - 1];
    const originLat = Number(origen_lat);
    const originLng = Number(origen_lng);
    if (!Number.isFinite(originLat) || !Number.isFinite(originLng)
      || Math.abs(returnPoint.lat - originLat) > 0.0001
      || Math.abs(returnPoint.lng - originLng) > 0.0001) {
      return res.status(400).json({ error: "El punto de retorno debe coincidir con el origen del viaje" });
    }
  }
  const duracionHoras = duracion_horas === null || duracion_horas === undefined || duracion_horas === ""
    ? null
    : Number(duracion_horas);
  if (!["dia", "horas", "varios_dias"].includes(modalidadServicio)) {
    return res.status(400).json({ error: "La modalidad del servicio no es válida" });
  }
  if (modalidadServicio === "varios_dias" && !fechaFin) {
    return res.status(400).json({ error: "Indica la fecha final del servicio de varios días" });
  }
  if (modalidadServicio !== "varios_dias" && fechaFin) {
    return res.status(400).json({ error: "La fecha final solo se usa en servicios de varios días" });
  }
  if (modalidadServicio === "horas" && (!Number.isFinite(duracionHoras) || duracionHoras <= 0)) {
    return res.status(400).json({ error: "Indica una duración válida en horas" });
  }
  const horaLlegadaEstimada = typeof hora_llegada_estimada === "string"
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(hora_llegada_estimada.trim())
    ? hora_llegada_estimada.trim()
    : null;
  if (horaSalida && !/^([01]\d|2[0-3]):[0-5]\d$/.test(horaSalida)) {
    return res.status(400).json({ error: "Indica una hora válida para la salida" });
  }
  let duracionEstimada = Number(duracion_estimada_minutos);
  if (horaSalida && horaLlegadaEstimada) {
    const [startHour, startMinute] = horaSalida.slice(0, 5).split(":").map(Number);
    const [endHour, endMinute] = horaLlegadaEstimada.split(":").map(Number);
    duracionEstimada = endHour * 60 + endMinute - (startHour * 60 + startMinute);
    if (duracionEstimada < 0) duracionEstimada += 24 * 60;
  }
  if (hora_llegada_estimada && !horaLlegadaEstimada) {
    return res.status(400).json({ error: "Indica una hora estimada de llegada válida" });
  }
  if (horaLlegadaEstimada && (!horaSalida || !Number.isInteger(duracionEstimada) || duracionEstimada <= 0 || duracionEstimada > 24 * 60)) {
    return res.status(400).json({ error: "La llegada estimada debe ser posterior a la salida y no exceder 24 horas" });
  }
  if (fecha_regreso && (!fechaRegreso || fechaRegreso <= fechaServicio)) {
    return res.status(400).json({ error: "La fecha de regreso debe ser posterior a la fecha de salida" });
  }
  if (fechaRegreso && !horaRegreso) {
    return res.status(400).json({ error: "Indica una hora válida para la recogida de regreso" });
  }
  if (!fechaRegreso && hora_regreso) {
    return res.status(400).json({ error: "La hora de regreso requiere una fecha de regreso" });
  }
  if (fechaRegreso && fechaFin) {
    return res.status(400).json({ error: "El regreso en otra fecha no se combina con un servicio de varios días" });
  }
  try {
    // Candado de identidad: un cliente solo puede solicitar servicios si su
    // cédula fue verificada por el administrador. El staff (admin/operativo)
    // que crea cotizaciones a nombre de un cliente no pasa por este candado.
    const rol = String(req.user?.rol || "").toLowerCase();
    if (rol === "cliente") {
      const now = getEcuadorDateTime();
      if (fechaServicio < now.date) {
        return res.status(400).json({ error: "La fecha de inicio no puede ser anterior a la fecha actual." });
      }
      if (fechaServicio === now.date && horaSalida && horaSalida < now.time) {
        return res.status(400).json({ error: "La hora de salida no puede ser anterior a la hora actual." });
      }
      const v = await pool.query("SELECT COALESCE(estado_verificacion, 'no_verificado') AS estado FROM usuarios WHERE id = $1", [usuario_id]);
      if ((v.rows[0]?.estado || "no_verificado") !== "verificado") {
        return res.status(403).json({
          error: "Debes verificar tu identidad (cédula) antes de solicitar un servicio.",
          requiere_verificacion: true,
        });
      }
    }

    const trips = Math.max(1, Math.floor(Number(num_viajes) || 1));
    let tipoVehiculo = String(tipo_vehiculo || "").trim().toLowerCase() || null;
    if (vehiculo_id) {
      const vehicleResult = await pool.query("SELECT tipo FROM vehiculos WHERE id = $1", [Number(vehiculo_id)]);
      if (vehicleResult.rows[0]?.tipo) tipoVehiculo = String(vehicleResult.rows[0].tipo).trim().toLowerCase();
    }
    const result = await pool.query(
      `INSERT INTO cotizaciones
         (usuario_id, origen, destino, fecha_servicio, fecha_fin, num_personas, tipo_vehiculo, notas,
          vehiculo_id, valor_ofrecido, precio_estimado, num_viajes, distancia_km, precio_desglose,
          duracion_valor, duracion_unidad, turno,
           origen_lat, origen_lng, destino_lat, destino_lng, hora_salida, hora_llegada_estimada, duracion_estimada_minutos, fecha_regreso, hora_regreso,
           modalidad_servicio, duracion_horas, itinerario)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'admin', $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28::jsonb)
       RETURNING *`,
      [
        usuario_id, origen, destino, fechaServicio, fechaFin, pasajeros, tipoVehiculo, notas || null,
        vehiculo_id ? Number(vehiculo_id) : null, num(valor_ofrecido), null, trips, null, null,
         num(duracion_valor), dUnidad, num(origen_lat), num(origen_lng), num(destino_lat), num(destino_lng), horaSalida, horaLlegadaEstimada, Number.isInteger(duracionEstimada) && duracionEstimada > 0 ? duracionEstimada : null, fechaRegreso, horaRegreso, modalidadServicio, modalidadServicio === "horas" ? duracionHoras : null, JSON.stringify(normalizedItinerary || []),
      ]
    );
    const cotizacion = result.rows[0];
    if (cotizacion.valor_ofrecido) {
      await pool.query(
        `INSERT INTO cotizacion_negociacion (cotizacion_id, actor, precio, mensaje) VALUES ($1, 'cliente', $2, 'Solicitud inicial')`,
        [cotizacion.id, cotizacion.valor_ofrecido]
      );
    }
    await notificarAdmins(
      Number(usuario_id),
      `Nueva cotización #${cotizacion.id}: ${origen} → ${destino}.`,
      "cotizacion",
      Number(cotizacion.id)
    );
    return res.status(201).json(cotizacion);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Error al crear cotización" });
  }
};

// ── Cliente: listar mis cotizaciones ────────────────────────────────────────
const listarMisCotizaciones = async (req: any, res: any) => {
  const rol = String(req.user?.rol || "").toLowerCase();
  const esStaff = rol === "admin" || rol === "operativo";
  const usuario_id = esStaff && req.params.usuario_id ? req.params.usuario_id : req.user?.id;

  if (!usuario_id) return res.status(401).json({ error: "No autenticado" });

  try {
    const result = await pool.query(
      `SELECT c.*,
              responsable.nombre AS responsable_admin_nombre,
             CASE
               WHEN responsable.activo = true AND responsable.rol IN ('admin', 'operativo')
               THEN COALESCE(NULLIF(responsable.telefono, ''), responsable.whatsapp_laboral)
               ELSE NULL
             END AS responsable_admin_whatsapp,
              r.estado AS reserva_estado,
              v.placa AS vehiculo_placa,
              v.modelo AS vehiculo_modelo
       FROM cotizaciones c
       LEFT JOIN reservas r ON r.id = c.reserva_id
       LEFT JOIN usuarios responsable ON responsable.id = c.responsable_admin_id
       LEFT JOIN vehiculos v ON v.id = c.vehiculo_id
       WHERE c.usuario_id = $1
       ORDER BY c.creado_en DESC`,
      [usuario_id]
    );
    return res.json(result.rows);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Error al listar cotizaciones" });
  }
};

// ── Admin: resumen de cotizaciones (KPIs) ────────────────────────────────────
const resumenCotizaciones = async (_req: any, res: any) => {
  try {
    const result = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE estado IN ('pendiente', 'negociacion')) AS pendientes,
         COUNT(*) FILTER (WHERE estado = 'aprobada')    AS aprobadas,
         COUNT(*) FILTER (WHERE estado = 'rechazada')   AS rechazadas,
         COUNT(*) AS total,
         COALESCE(SUM(precio_final) FILTER (WHERE estado = 'aprobada'), 0) AS ingresos_generados
       FROM cotizaciones`
    );
    return res.json(result.rows[0]);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Error al obtener resumen" });
  }
};

module.exports = {
  listarCotizaciones,
  aprobarCotizacion,
  contraofertarCotizacion,
  responderCotizacion,
  obtenerNegociacion,
  rechazarCotizacion,
  crearCotizacion,
  listarMisCotizaciones,
  resumenCotizaciones,
  crearReservaDirecta,
};
