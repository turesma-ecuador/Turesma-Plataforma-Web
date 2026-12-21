export {};

const pool = require("../config/db");
const { crearNotificacion } = require("../config/notificaciones");
const { buildProformaDataRequerimiento, generarProformaPDF } = require("../config/proforma");
const { prepararDespachoRequerimiento } = require("../config/requerimientosDespacho");
const {
  notificarRespuestaRequerimiento,
  notificarPropuestaRequerimiento,
} = require("../config/requerimientoMailer");

const optionalText = (value: unknown, maxLength: number): string | null | undefined => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length > maxLength) return undefined;
  return text || null;
};

const getEcuadorDateTime = () => {
  const now = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Guayaquil",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const value = (type: Intl.DateTimeFormatPartTypes) => now.find((part) => part.type === type)?.value || "";
  const hour = value("hour") === "24" ? "00" : value("hour");
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    time: `${hour}:${value("minute")}`,
  };
};

const validDate = (value: unknown): string | null | undefined => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? value
    : undefined;
};

const normalizeGroupItinerary = (value: unknown) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10) return null;
  const itinerary = [];
  for (const rawStop of value) {
    if (!rawStop || typeof rawStop !== "object" || Array.isArray(rawStop)) return null;
    const stop = rawStop as Record<string, unknown>;
    const destination = optionalText(stop.destino, 300);
    const arrivalDate = validDate(stop.fecha_llegada);
    const departureTime = optionalText(stop.hora_salida, 10);
    const stayDays = Number(stop.dias_estadia);
    if (!destination || arrivalDate === undefined || departureTime === undefined) return null;
    if (!Number.isInteger(stayDays) || stayDays < 0 || stayDays > 365) return null;
    if (departureTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(departureTime)) return null;
    itinerary.push({
      destino: destination,
      fecha_llegada: arrivalDate,
      hora_salida: departureTime,
      dias_estadia: stayDays,
    });
  }
  return itinerary;
};

const normalizeServiceGroups = (value: unknown) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return null;
  const groups = [];
  for (const rawGroup of value) {
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) return null;
    const group = rawGroup as Record<string, unknown>;
    const count = Number(group.cantidad_vehiculos);
    const passengers = group.pasajeros_por_vehiculo === "" || group.pasajeros_por_vehiculo == null
      ? null
      : Number(group.pasajeros_por_vehiculo);
    const totalPassengers = group.pasajeros_totales === "" || group.pasajeros_totales == null
      ? null
      : Number(group.pasajeros_totales);
    const startDate = validDate(group.fecha_servicio);
    const endDate = validDate(group.fecha_fin);
    const departureTime = optionalText(group.hora_salida, 10);
    const origin = optionalText(group.origen, 300);
    const destination = optionalText(group.destino, 300);
    const vehicleType = optionalText(group.tipo_vehiculo, 100);
    const stops = optionalText(group.paradas, 1000);
    const details = optionalText(group.detalles, 2000);
    const itinerary = normalizeGroupItinerary(group.itinerario);

    if (!Number.isInteger(count) || count < 1 || count > 1000) return null;
    if (passengers !== null && (!Number.isInteger(passengers) || passengers < 1 || passengers > 1000)) return null;
    if (totalPassengers !== null && (!Number.isInteger(totalPassengers) || totalPassengers < 1 || totalPassengers > 100000)) return null;
    if ([startDate, endDate].includes(undefined) || [departureTime, origin, destination, vehicleType, stops, details].includes(undefined) || !itinerary) return null;
    if (departureTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(departureTime)) return null;
    if (typeof group.simultaneo !== "boolean") return null;

    groups.push({
      cantidad_vehiculos: count,
      tipo_vehiculo: vehicleType,
      pasajeros_por_vehiculo: passengers,
      pasajeros_totales: totalPassengers,
      fecha_servicio: startDate,
      fecha_fin: endDate,
      hora_salida: departureTime,
      origen: origin,
      destino: destination,
      paradas: stops,
      itinerario: itinerary,
      detalles: details,
      simultaneo: group.simultaneo,
    });
  }
  if (groups.reduce((total, group) => total + group.cantidad_vehiculos, 0) > 1000) return null;
  return groups;
};

const validateServiceGroupDates = (groups: NonNullable<ReturnType<typeof normalizeServiceGroups>>) => {
  const now = getEcuadorDateTime();
  for (const group of groups) {
    const { fecha_servicio: startDate, fecha_fin: endDate, hora_salida: startTime, itinerario } = group;
    if (startDate && startDate < now.date) {
      return "La fecha de inicio no puede ser anterior a la fecha actual.";
    }
    if (startDate === now.date && startTime && startTime < now.time) {
      return "La hora de salida no puede ser anterior a la hora actual.";
    }
    if (endDate && (!startDate || endDate < startDate)) {
      return "La fecha final del servicio no puede ser anterior a la fecha de inicio.";
    }

    for (const stop of itinerario) {
      if (stop.dias_estadia > 0 && (!startDate || !endDate || !stop.fecha_llegada)) {
        return `Para indicar una estadía en ${stop.destino}, completa las fechas de inicio y final del servicio y la fecha de llegada.`;
      }
      if (stop.fecha_llegada && startDate && stop.fecha_llegada < startDate) {
        return `La llegada a ${stop.destino} debe ser igual o posterior al inicio del servicio.`;
      }
      if (stop.fecha_llegada && endDate && stop.fecha_llegada > endDate) {
        return `La llegada a ${stop.destino} no puede ser posterior a la fecha final del servicio.`;
      }
      if (stop.fecha_llegada && endDate) {
        const lastStayDate = new Date(`${stop.fecha_llegada}T00:00:00.000Z`);
        lastStayDate.setUTCDate(lastStayDate.getUTCDate() + stop.dias_estadia);
        const requiredEndDate = lastStayDate.toISOString().slice(0, 10);
        if (requiredEndDate > endDate) {
          const [year, month, day] = requiredEndDate.split("-");
          return `La fecha final del servicio debe ser ${day}/${month}/${year} o posterior para cubrir la estadía en ${stop.destino}.`;
        }
      }
    }

    if (startDate && endDate) {
      const totalStayDays = itinerario.reduce((total, stop) => total + stop.dias_estadia, 0);
      const availableDays = (Date.parse(`${endDate}T00:00:00.000Z`)
        - Date.parse(`${startDate}T00:00:00.000Z`)) / 86400000;
      if (totalStayDays > availableDays) {
        return `Las estadías suman ${totalStayDays} días, pero el rango del servicio solo permite ${availableDays}. Amplía la fecha final.`;
      }
    }
  }
  return null;
};

const crearRequerimiento = async (req: any, res: any) => {
  const usuarioId = Number(req.user?.id);
  const body = req.body || {};
  const detalles = typeof body.detalles === "string" ? body.detalles.trim() : "";
  const organizacion = optionalText(body.organizacion, 200);
  const serviceGroups = normalizeServiceGroups(body.grupos_servicio);

  if (!Number.isInteger(usuarioId) || usuarioId <= 0) {
    return res.status(401).json({ error: "No se pudo identificar al cliente" });
  }
  if (organizacion === undefined) {
    return res.status(400).json({ error: "Revisa los textos: uno de los campos supera la longitud permitida o no es válido" });
  }
  if (!serviceGroups) {
    return res.status(400).json({
      error: "Revisa los campos de cada grupo: cantidad de vehículos, pasajeros, origen, destino y datos de cada destino intermedio.",
    });
  }
  const serviceGroupDateError = validateServiceGroupDates(serviceGroups);
  if (serviceGroupDateError) return res.status(400).json({ error: serviceGroupDateError });
  if (detalles.length < 10 || detalles.length > 5000) {
    return res.status(400).json({ error: "Describe el requerimiento con al menos 10 caracteres y máximo 5000" });
  }
  const totalVehiculos = serviceGroups.reduce((total, group) => total + group.cantidad_vehiculos, 0);
  const firstGroup = serviceGroups[0];
  const distinctTypes = Array.from(new Set(serviceGroups.map(group => group.tipo_vehiculo).filter(Boolean)));
  const legacyVehicleType = distinctTypes.length === 1 ? distinctTypes[0] : distinctTypes.length > 1 ? "Varios" : null;

  try {
    const result = await pool.query(
      `INSERT INTO requerimientos_personalizados
         (usuario_id, organizacion, cantidad_vehiculos, tipo_vehiculo, pasajeros_por_vehiculo,
          fecha_servicio, fecha_fin, hora_salida, origen, destino, detalles, service_groups)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id, estado, creado_en`,
      [
        usuarioId,
        organizacion,
        totalVehiculos,
        legacyVehicleType,
        serviceGroups.length === 1 ? firstGroup.pasajeros_por_vehiculo : null,
        firstGroup.fecha_servicio,
        firstGroup.fecha_fin,
        firstGroup.hora_salida,
        firstGroup.origen,
        firstGroup.destino,
        detalles,
        JSON.stringify(serviceGroups),
      ]
    );
    const requerimiento = result.rows[0];
    return res.status(201).json(requerimiento);
  } catch (error) {
    console.error("Error creando requerimiento personalizado:", error);
    return res.status(500).json({ error: "No se pudo enviar el requerimiento. Intenta nuevamente." });
  }
};

const listarMisRequerimientos = async (req: any, res: any) => {
  const usuarioId = Number(req.user?.id);
  if (!Number.isInteger(usuarioId) || usuarioId <= 0) {
    return res.status(401).json({ error: "No se pudo identificar al cliente" });
  }
  try {
    const result = await pool.query(
      `SELECT r.id, r.organizacion, r.cantidad_vehiculos, r.tipo_vehiculo, r.pasajeros_por_vehiculo, r.service_groups,
              r.fecha_servicio, r.fecha_fin, r.hora_salida, r.origen, r.destino, r.detalles, r.estado,
              r.precio_final, r.reserva_id, r.respuesta_admin, r.estado_despacho,
              r.responsable_admin_id, responsable.nombre AS responsable_admin_nombre,
              CASE
                WHEN responsable.activo = true AND responsable.rol IN ('admin', 'operativo')
                THEN COALESCE(NULLIF(responsable.telefono, ''), responsable.whatsapp_laboral)
                ELSE NULL
              END AS responsable_admin_whatsapp,
              r.aceptado_en,
              b.estado_pago AS reserva_estado_pago,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'grupo_numero', o.grupo_numero,
                  'unidad_numero', o.unidad_numero,
                  'estado', o.estado,
                  'fecha_programada', o.fecha_programada,
                  'fecha_fin_programada', o.fecha_fin_programada,
                  'vehiculo_placa', v.placa
                ) ORDER BY o.grupo_numero, o.unidad_numero)
                FROM operaciones o
                LEFT JOIN vehiculos v ON v.id = o.vehiculo_id
                WHERE o.requerimiento_id = r.id
              ), '[]'::json) AS unidades_despacho,
              r.creado_en, r.actualizado_en
       FROM requerimientos_personalizados r
       LEFT JOIN usuarios responsable ON responsable.id = r.responsable_admin_id
       LEFT JOIN reservas b ON b.id = r.reserva_id
       WHERE r.usuario_id = $1
       ORDER BY r.creado_en DESC
       LIMIT 100`,
      [usuarioId]
    );
    return res.json(result.rows);
  } catch (error) {
    console.error("Error listando requerimientos personalizados del cliente:", error);
    return res.status(500).json({ error: "No se pudieron cargar tus requerimientos" });
  }
};

const listarRequerimientosAdmin = async (_req: any, res: any) => {
  try {
    const result = await pool.query(
      `SELECT r.*, u.nombre AS cliente_nombre, u.email AS cliente_email, u.telefono AS cliente_telefono,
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
                WHERE ah.requerimiento_id = r.id
              ), '[]'::json) AS historial_asignaciones
       FROM requerimientos_personalizados r
       JOIN usuarios u ON u.id = r.usuario_id
       LEFT JOIN usuarios responsable ON responsable.id = r.responsable_admin_id
       ORDER BY CASE WHEN r.estado IN ('pendiente', 'en_revision') THEN 0 ELSE 1 END,
                r.creado_en DESC
       LIMIT 300`
    );
    return res.json(result.rows);
  } catch (error) {
    console.error("Error listando requerimientos personalizados para administración:", error);
    return res.status(500).json({ error: "No se pudieron cargar los requerimientos personalizados" });
  }
};

const actualizarRequerimientoAdmin = async (req: any, res: any) => {
  const id = Number(req.params.id);
  const usuarioAdminId = Number(req.user?.id);
  const requestedAction = String(req.body?.action || "").trim();
  const legacyState = String(req.body?.estado || "").trim();
  const respuesta = String(req.body?.respuesta_admin || "").trim();
  const action = requestedAction || (
    legacyState === "respondido" ? "send_response"
      : legacyState === "propuesta_enviada" ? "send_proposal"
        : "update_status"
  );
  const estado = action === "send_response" ? "respondido"
    : action === "send_proposal" ? "propuesta_enviada"
      : legacyState;
  const estadosManuales = ["pendiente", "en_revision", "cerrado", "rechazado"];

  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Requerimiento inválido" });
  if (!["send_response", "send_proposal", "update_status"].includes(action)) {
    return res.status(400).json({ error: "Selecciona una acción válida" });
  }
  if (action === "update_status" && !estadosManuales.includes(estado)) {
    return res.status(400).json({ error: "Selecciona un estado de seguimiento válido" });
  }
  if (respuesta.length > 5000) return res.status(400).json({ error: "La respuesta no puede superar 5000 caracteres" });
  if (action === "send_response" && !respuesta) {
    return res.status(400).json({ error: "Escribe la respuesta que verá el cliente antes de enviarla" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const currentResult = await client.query(
      "SELECT * FROM requerimientos_personalizados WHERE id = $1 FOR UPDATE",
      [id]
    );
    if (!currentResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "No se encontró el requerimiento" });
    }
    const current = currentResult.rows[0];
    if (current.reserva_id) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "La propuesta ya fue aceptada y no puede modificarse" });
    }
    if (Number(current.responsable_admin_id) !== usuarioAdminId) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: current.responsable_admin_id
          ? "Este requerimiento está asignado a otra persona. Solicita que te lo reasignen."
          : "Este requerimiento todavía no tiene responsable. Tómalo desde la cola antes de gestionarlo.",
      });
    }

    const groups = Array.isArray(current.service_groups) ? current.service_groups : [];
    let updatedGroups = groups;
    if (req.body?.grupos_servicio !== undefined) {
      const normalizedGroups = normalizeServiceGroups(req.body.grupos_servicio);
      if (!normalizedGroups || normalizedGroups.length !== groups.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Los grupos del servicio no son válidos o no coinciden con la solicitud original" });
      }
      updatedGroups = normalizedGroups.map((group: Record<string, unknown>, index: number) => ({
        ...group,
        ...(groups[index].precio_total === undefined ? {} : { precio_total: groups[index].precio_total }),
      }));
    }
    let price: number | null = current.precio_final == null ? null : Number(current.precio_final);
    if (req.body?.precios_grupo !== undefined) {
      if (!Array.isArray(req.body.precios_grupo) || req.body.precios_grupo.length !== updatedGroups.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Asigna un precio válido a cada grupo de servicio" });
      }
    }
    if (action === "send_proposal") {
      const requestedIncluded: unknown = req.body?.grupos_incluidos;
      const rawIncluded = requestedIncluded === undefined
        ? updatedGroups.map((_group: Record<string, unknown>, index: number) => index + 1)
        : requestedIncluded;
      if (!Array.isArray(rawIncluded) || !rawIncluded.length
        || rawIncluded.some(groupNumber => !Number.isInteger(groupNumber) || Number(groupNumber) < 1 || Number(groupNumber) > updatedGroups.length)
        || new Set(rawIncluded).size !== rawIncluded.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Selecciona al menos un grupo para incluir en la propuesta" });
      }
      const includedGroupNumbers = rawIncluded as number[];
      const includedSet = new Set(includedGroupNumbers);
      const prices = req.body?.precios_grupo === undefined
        ? updatedGroups.map((group: Record<string, unknown>) => group.precio_total)
        : req.body.precios_grupo;
      if (!Array.isArray(prices) || prices.length !== updatedGroups.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Asigna un precio válido a cada grupo de servicio" });
      }
      const parsedPrices = prices.map((value: unknown) =>
        typeof value === "string" && value.trim() === "" ? NaN : Number(value)
      );
      if (includedGroupNumbers.some(groupNumber => {
        const groupPrice = parsedPrices[groupNumber - 1];
        return !Number.isFinite(groupPrice) || groupPrice <= 0 || groupPrice > 100000000;
      })) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Cada grupo incluido debe tener un precio mayor a cero" });
      }
      const sum = includedGroupNumbers.reduce((total, groupNumber) =>
        total + Math.round(parsedPrices[groupNumber - 1] * 100), 0
      ) / 100;
      if (sum > 100000000) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "El total de la propuesta supera el límite permitido" });
      }

      const rawReasons = req.body?.motivos_grupos_no_incluidos;
      if (rawReasons !== undefined && (!rawReasons || typeof rawReasons !== "object" || Array.isArray(rawReasons))) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Los motivos de exclusión de grupo no son válidos" });
      }
      const reasons = (rawReasons || {}) as Record<string, unknown>;
      const parsedReasons = updatedGroups.map((_group: Record<string, unknown>, index: number) => {
        const groupNumber = index + 1;
        return includedSet.has(groupNumber) ? null : optionalText(reasons[String(groupNumber)], 500);
      });
      if (parsedReasons.some((reason, index) => !includedSet.has(index + 1) && reason === undefined)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Revisa los motivos de los grupos no incluidos" });
      }
      updatedGroups = updatedGroups.map((group: Record<string, unknown>, index: number) => {
        const groupNumber = index + 1;
        const included = includedSet.has(groupNumber);
        return {
          ...group,
          precio_total: included ? Math.round(parsedPrices[index] * 100) / 100 : null,
          incluido_en_propuesta: included,
          ...(included ? {} : { motivo_no_inclusion: parsedReasons[index] }),
        };
      });
      const offeredGroups = updatedGroups.filter((group: Record<string, unknown>) => group.incluido_en_propuesta === true);
      if (offeredGroups.some((group: Record<string, unknown>) => {
        const startDate = validDate(group.fecha_servicio);
        const endDate = validDate(group.fecha_fin);
        return Number(group.precio_total) <= 0
          || !Number.isInteger(Number(group.cantidad_vehiculos)) || Number(group.cantidad_vehiculos) < 1
          || !Number.isInteger(Number(group.pasajeros_por_vehiculo)) || Number(group.pasajeros_por_vehiculo) < 1
          || !startDate || !optionalText(group.origen, 300) || !optionalText(group.destino, 300)
          || endDate === undefined || Boolean(endDate && startDate && endDate < startDate);
      })) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Completa el precio y los datos de ruta, fecha y pasajeros de cada grupo incluido" });
      }
      price = Math.round(sum * 100) / 100;
    }
    const result = await client.query(
      `UPDATE requerimientos_personalizados
       SET estado = $1, precio_final = $2, service_groups = $3::jsonb,
           respuesta_admin = $4, respondido_por = $5, actualizado_en = NOW()
       WHERE id = $6
       RETURNING id, usuario_id, estado, precio_final, service_groups, respuesta_admin, actualizado_en`,
      [
        estado,
        price,
        JSON.stringify(updatedGroups),
        action === "update_status" ? current.respuesta_admin : respuesta || null,
        action === "update_status"
          ? current.respondido_por
          : Number.isInteger(usuarioAdminId) ? usuarioAdminId : null,
        id,
      ]
    );
    await client.query("COMMIT");
    const updated = result.rows[0];
    if (action === "update_status") return res.json(updated);

    const isProposal = action === "send_proposal";
    const notificationText = isProposal
      ? `Turesma envió una propuesta para tu requerimiento #${id}. Total: $${Number(updated.precio_final).toFixed(2)}. Revisa la proforma y los detalles en Mis requerimientos.`
      : `Turesma respondió a tu requerimiento personalizado #${id}: ${respuesta}`;
    const notificationTextEn = isProposal
      ? `Turesma sent a proposal for your request #${id}. Total: $${Number(updated.precio_final).toFixed(2)}. Review the invoice and details in My Requests.`
      : `Turesma replied to your custom request #${id}: ${respuesta}`;
    let inAppSent = false;
    try {
      inAppSent = await crearNotificacion(
        usuarioAdminId,
        Number(updated.usuario_id),
        notificationText,
        null,
        "requerimiento",
        Number(updated.id),
        notificationTextEn
      );
    } catch (error) {
      console.error("Error notificando al cliente sobre su requerimiento:", error);
    }

    let emailDelivery: { sent: boolean; reason?: string } = { sent: false, reason: "error" };
    try {
      emailDelivery = isProposal
        ? await notificarPropuestaRequerimiento(updated)
        : await notificarRespuestaRequerimiento(updated);
    } catch (error) {
      console.error("Error enviando correo sobre el requerimiento:", error);
    }

    return res.json({
      ...updated,
      delivery: {
        inApp: { sent: inAppSent },
        email: {
          sent: emailDelivery?.sent === true,
          ...(emailDelivery?.reason ? { reason: emailDelivery.reason } : {}),
        },
      },
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error actualizando requerimiento personalizado:", error);
    return res.status(500).json({ error: "No se pudo guardar la respuesta. Intenta nuevamente." });
  } finally {
    client.release();
  }
};

const aceptarPropuestaRequerimiento = async (req: any, res: any) => {
  const requerimientoId = Number(req.params.id);
  const usuarioId = Number(req.user?.id);
  if (!Number.isInteger(requerimientoId) || requerimientoId <= 0) {
    return res.status(400).json({ error: "Requerimiento inválido" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT * FROM requerimientos_personalizados
       WHERE id = $1 AND usuario_id = $2
       FOR UPDATE`,
      [requerimientoId, usuarioId]
    );
    if (!result.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "No se encontró el requerimiento" });
    }
    const request = result.rows[0];
    if (request.reserva_id) {
      await client.query("COMMIT");
      return res.json({ reserva_id: Number(request.reserva_id), message: "La propuesta ya fue aceptada." });
    }
    if (request.estado !== "propuesta_enviada") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "No hay una propuesta disponible para aceptar" });
    }
    const precio = Number(request.precio_final);
    if (!Number.isFinite(precio) || precio <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "La propuesta todavía no tiene un precio válido" });
    }
    const groups = Array.isArray(request.service_groups) ? request.service_groups : [];
    const includedGroups = groups
      .map((group: Record<string, unknown>, index: number) => ({ group, index }))
      .filter(({ group }) => group.incluido_en_propuesta !== false);
    if (!includedGroups.length || includedGroups.some(({ group }) =>
      !Number.isFinite(Number(group.precio_total)) || Number(group.precio_total) <= 0
    )) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "La propuesta no contiene precios válidos para todos los grupos incluidos" });
    }
    const offeredGroups = includedGroups.map(({ group }) => group);
    const fechaServicio = offeredGroups.map((group: Record<string, unknown>) => validDate(group.fecha_servicio))
      .filter(Boolean).sort()[0] || new Date().toISOString().slice(0, 10);
    const fechaFin = offeredGroups.map((group: Record<string, unknown>) => validDate(group.fecha_fin) || validDate(group.fecha_servicio))
      .filter(Boolean).sort().at(-1) || fechaServicio;
    const pasajerosTotal = offeredGroups.reduce((total: number, group: Record<string, unknown>) =>
      total + Number(group.cantidad_vehiculos || 0) * Number(group.pasajeros_por_vehiculo || 1), 0);
    const firstGroup = offeredGroups[0];
    const firstGroupDate = validDate(firstGroup.fecha_servicio) || fechaServicio;
    const salida = firstGroup.hora_salida ? `${firstGroupDate} ${firstGroup.hora_salida}` : null;
    const groupPriceTotal = offeredGroups.reduce((sum: number, group: Record<string, unknown>) =>
      sum + Math.round(Number(group.precio_total) * 100), 0);
    if (Math.abs(groupPriceTotal - Math.round(precio * 100)) > 1) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "El total de la propuesta no coincide con los subtotales" });
    }
    const notas = [
      `Requerimiento personalizado #${requerimientoId}`,
      request.detalles,
      `Pago único por los ${offeredGroups.length} grupos incluidos en la propuesta. Los grupos no incluidos no forman parte de esta reserva. Las unidades se prepararán individualmente en Despacho tras confirmar el pago.`,
    ].filter(Boolean).join("\n\n");
    const reservation = await client.query(
      `INSERT INTO reservas
         (usuario_id, fecha_reserva, fecha_fin, fecha_regreso, num_personas, total, estado,
          origen, destino, tipo_vehiculo, notas, monto_pagado, estado_pago, fecha_servicio, fecha_salida,
          responsable_admin_id)
       VALUES ($1, $2, $3, $3, $4, $5, 'pendiente_pago', $6, $7, 'Varios', $8, 0, 'pendiente', $9, $10::timestamp, $11)
       RETURNING id`,
      [
        usuarioId,
        fechaServicio,
        fechaFin,
        pasajerosTotal,
        precio,
        "Ver grupos de servicio",
        "Ver grupos de servicio",
        notas,
        fechaServicio,
        salida,
        request.responsable_admin_id,
      ]
    );
    const reservaId = Number(reservation.rows[0].id);
    await client.query(
      `UPDATE requerimientos_personalizados
       SET reserva_id = $1, estado = 'pago_pendiente',
           estado_despacho = 'pendiente', error_despacho = NULL,
           aceptado_en = COALESCE(aceptado_en, NOW()), actualizado_en = NOW()
       WHERE id = $2`,
      [reservaId, requerimientoId]
    );
    await client.query("COMMIT");
    if (request.responsable_admin_id) {
      await crearNotificacion(
        usuarioId,
        Number(request.responsable_admin_id),
        `El cliente aceptó la propuesta del requerimiento #${requerimientoId}. Reserva #${reservaId} pendiente de pago.`,
        reservaId,
        "reserva",
        reservaId
      );
    }
    return res.status(201).json({
      message: "Propuesta aceptada. Continúa con el pago del servicio completo.",
      reserva_id: reservaId,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error preparando pago del requerimiento personalizado:", error);
    return res.status(500).json({ error: "No se pudo preparar el pago. Intenta nuevamente." });
  } finally {
    client.release();
  }
};

const descargarProformaRequerimiento = async (req: any, res: any) => {
  const id = Number(req.params.id);
  const usuarioId = Number(req.user?.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Requerimiento inválido" });
  try {
    const data = await buildProformaDataRequerimiento(id, usuarioId);
    if (!data) return res.status(404).json({ error: "No se encontró una propuesta para este requerimiento" });
    const pdf = await generarProformaPDF(data);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="proforma_requerimiento_${id}.pdf"`,
      "Content-Length": String(pdf.length),
    });
    return res.send(pdf);
  } catch (error) {
    console.error("Error generando proforma del requerimiento:", error);
    return res.status(500).json({ error: "No se pudo generar la proforma" });
  }
};

const descargarProformaRequerimientoAdmin = async (req: any, res: any) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Requerimiento inválido" });
  try {
    const data = await buildProformaDataRequerimiento(id);
    if (!data) return res.status(404).json({ error: "No se encontró una propuesta para este requerimiento" });
    const pdf = await generarProformaPDF(data);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="proforma_requerimiento_${id}.pdf"`,
      "Content-Length": String(pdf.length),
    });
    return res.send(pdf);
  } catch (error) {
    console.error("Error generando proforma del requerimiento para administración:", error);
    return res.status(500).json({ error: "No se pudo generar la proforma" });
  }
};

const reintentarDespachoRequerimiento = async (req: any, res: any) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Requerimiento inválido" });
  try {
    const result = await pool.query(
      "SELECT reserva_id FROM requerimientos_personalizados WHERE id = $1",
      [id]
    );
    if (!result.rowCount || !result.rows[0].reserva_id) {
      return res.status(409).json({ error: "El requerimiento todavía no tiene una reserva pagada" });
    }
    const dispatch = await prepararDespachoRequerimiento(Number(result.rows[0].reserva_id), Number(req.user?.id));
    return res.json(dispatch);
  } catch (error) {
    console.error(`Error preparando despacho del requerimiento #${id}:`, error);
    return res.status(500).json({ error: "No se pudo generar el despacho. Revisa los datos de servicio y vuelve a intentar." });
  }
};

module.exports = {
  crearRequerimiento,
  listarMisRequerimientos,
  listarRequerimientosAdmin,
  actualizarRequerimientoAdmin,
  aceptarPropuestaRequerimiento,
  pagarRequerimiento: aceptarPropuestaRequerimiento,
  descargarProformaRequerimiento,
  descargarProformaRequerimientoAdmin,
  reintentarDespachoRequerimiento,
};
