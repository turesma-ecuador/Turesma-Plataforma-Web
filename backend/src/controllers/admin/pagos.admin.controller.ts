export {};

const pool = require("../../config/db");
const { crearNotificacion, usuarioIdDeConductor } = require("../../config/notificaciones");
const { notificarClienteReserva } = require("../../config/reservaMailer");
const { emitirFacturaPorReserva, obtenerFactura, reenviarFacturaPorReserva } = require("../../config/sriFacturacion");
const { prepararDespachoRequerimiento } = require("../../config/requerimientosDespacho");
const { resolveStoredUploadPath } = require("../../config/storage");
const { crearUrlAccesoComprobante } = require("../../config/comprobanteAcceso");
const { obtenerPagoAprobado, enviarReciboPago } = require("../../config/reciboPago");
const { aplicarCambioDestinoTrasPago } = require("../cambios-destino.controller");

// Recalcula monto_pagado y estado_pago de una reserva a partir de sus pagos
// APROBADOS. La reserva solo se confirma cuando el total está pagado. Cuando
// eso ocurre y la reserva todavía está 'pendiente_pago', queda confirmada y
// disponible para que Despacho la prepare. Si ya tiene conductor, se le notifica.
const recalcularEstadoPago = async (reservaId: number, adminId: number | null | undefined) => {
  const reservaRes = await pool.query("SELECT total, estado, conductor_id, origen, destino FROM reservas WHERE id = $1", [reservaId]);
  const reserva = reservaRes.rows[0];
  const total = Number(reserva?.total) || 0;

  const sumaRes = await pool.query(
    `SELECT
       COALESCE((SELECT SUM(monto) FROM pagos_reserva WHERE reserva_id = $1 AND estado = 'aprobado'), 0)
       - COALESCE((SELECT SUM(monto) FROM reembolsos_reserva WHERE reserva_id = $1 AND estado = 'completado'), 0) AS suma,
       COALESCE((SELECT SUM(monto) FROM reembolsos_reserva WHERE reserva_id = $1 AND estado = 'completado'), 0) AS reembolsado`,
    [reservaId]
  );
  const montoPagado = Number(sumaRes.rows[0].suma) || 0;
  const estadoPago = montoPagado <= 0
    ? Number(sumaRes.rows[0].reembolsado) > 0 ? "reembolsado" : "pendiente"
    : montoPagado >= total - 0.01
      ? "pagado"
      : "parcial";

  await pool.query(
    "UPDATE reservas SET monto_pagado = GREATEST(0, LEAST($1::numeric, total)), estado_pago = $2 WHERE id = $3",
    [montoPagado, estadoPago, reservaId]
  );

  let reservaConfirmada = false;
  if (estadoPago === "pagado" && reserva?.estado === "pendiente_pago") {
    await pool.query("UPDATE reservas SET estado = 'confirmada' WHERE id = $1 AND estado = 'pendiente_pago'", [reservaId]);
    reservaConfirmada = true;
    const condUserId = await usuarioIdDeConductor(reserva.conductor_id);
    if (condUserId) {
      await crearNotificacion(adminId, condUserId, `Nueva reserva confirmada #${reservaId}: ${reserva.origen} → ${reserva.destino}.`, reservaId, "reserva", reservaId);
    }
    // Avisar al cliente (campanita + correo) que su reserva quedó confirmada.
    await notificarClienteReserva(reservaId, "confirmada", adminId);
  }

  if (estadoPago === "pagado") {
    await aplicarCambioDestinoTrasPago(reservaId, adminId);
  }

  let despacho = null;
  if (estadoPago === "pagado") {
    try {
      despacho = await prepararDespachoRequerimiento(reservaId, adminId);
    } catch (error) {
      console.error(`Error preparando despacho del requerimiento para reserva #${reservaId}:`, error);
      despacho = { pendiente: true };
    }
  }

  return { montoPagado, estadoPago, total, reservaConfirmada, despacho };
};

// ── Admin: lista todos los comprobantes de pago (filtrable por estado) ───────
const listarPagosAdmin = async (req: any, res: any) => {
  try {
    const { estado } = req.query;
    const cond = estado && estado !== "todos" ? "WHERE p.estado = $1" : "";
    const params = estado && estado !== "todos" ? [estado] : [];

    const result = await pool.query(
      `SELECT p.*,
              r.total AS reserva_total, r.origen, r.destino, r.estado AS reserva_estado,
              r.monto_pagado AS reserva_monto_pagado, r.estado_pago AS reserva_estado_pago,
              u.nombre AS cliente_nombre, u.email AS cliente_email,
              COALESCE((SELECT SUM(rr.monto) FROM reembolsos_reserva rr WHERE rr.pago_id = p.id AND rr.estado = 'completado'), 0) AS monto_reembolsado,
              COALESCE((SELECT SUM(rr.monto) FROM reembolsos_reserva rr WHERE rr.pago_id = p.id AND rr.estado = 'pendiente'), 0) AS monto_reembolso_pendiente,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', rr.id, 'monto', rr.monto, 'motivo', rr.motivo,
                  'referencia_externa', rr.referencia_externa, 'creado_en', rr.creado_en,
                  'procesado_por', COALESCE(ua.nombre, 'Usuario eliminado'),
                  'estado', rr.estado, 'completado_en', rr.completado_en
                ) ORDER BY rr.creado_en DESC)
                FROM reembolsos_reserva rr
                LEFT JOIN usuarios ua ON ua.id = rr.procesado_por
                WHERE rr.pago_id = p.id AND rr.estado IN ('pendiente', 'completado')
              ), '[]'::json) AS reembolsos
       FROM pagos_reserva p
       JOIN reservas r ON r.id = p.reserva_id
       JOIN usuarios u ON u.id = p.usuario_id
       ${cond}
       ORDER BY p.creado_en DESC`,
      params
    );
    const pagos = result.rows.map((pago: any) => ({
      ...pago,
      comprobante_url: pago.comprobante_url
        ? crearUrlAccesoComprobante(pago.comprobante_url, Number(req.user?.id))
        : null,
    }));
    return res.status(200).json(pagos);
  } catch (error) {
    console.error("Error listando pagos (admin):", error);
    return res.status(500).json({ error: "Error interno del servidor" });
  }
};

const registrarReembolso = async (req: any, res: any) => {
  const pagoId = Number(req.params.id);
  const monto = Number(req.body?.monto);
  const motivo = typeof req.body?.motivo === "string" ? req.body.motivo.trim() : "";
  if (!Number.isInteger(pagoId) || pagoId <= 0 || !Number.isFinite(monto) || monto <= 0
    || Math.round(monto * 100) !== monto * 100 || motivo.length < 5 || motivo.length > 500) {
    return res.status(400).json({ error: "Indica un monto válido y un motivo de entre 5 y 500 caracteres" });
  }

  const client = await pool.connect();
  let reservationId: number;
  let customerId: number;
  let saved: any;
  let reservationCancelled = false;
  try {
    await client.query("BEGIN");
    const paymentResult = await client.query(
      `SELECT p.id, p.reserva_id, p.usuario_id, p.monto, p.estado, r.total, r.estado AS reserva_estado,
              r.estado_operativo
       FROM pagos_reserva p JOIN reservas r ON r.id = p.reserva_id
       WHERE p.id = $1 FOR UPDATE OF p, r`,
      [pagoId]
    );
    if (!paymentResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Pago no encontrado" });
    }
    const payment = paymentResult.rows[0];
    if (payment.estado !== "aprobado") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Solo se pueden registrar devoluciones de pagos aprobados" });
    }
    const previousRefunds = await client.query(
      "SELECT COALESCE(SUM(monto), 0) AS total FROM reembolsos_reserva WHERE pago_id = $1 AND estado IN ('pendiente', 'completado')",
      [pagoId]
    );
    const remainingOnPayment = Number(payment.monto) - Number(previousRefunds.rows[0].total);
    if (monto > remainingOnPayment + 0.001) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `El pago solo tiene $${Math.max(0, remainingOnPayment).toFixed(2)} disponible para devolver` });
    }
    const balance = await client.query(
      `SELECT
         COALESCE((SELECT SUM(monto) FROM pagos_reserva WHERE reserva_id = $1 AND estado = 'aprobado'), 0)
         - COALESCE((SELECT SUM(monto) FROM reembolsos_reserva WHERE reserva_id = $1 AND estado = 'completado'), 0) AS neto,
         COALESCE((SELECT SUM(monto) FROM reembolsos_reserva WHERE reserva_id = $1 AND estado = 'pendiente'), 0) AS pendiente`,
      [payment.reserva_id]
    );
    const netAfterReservedRefunds = Number(balance.rows[0].neto) - Number(balance.rows[0].pendiente) - monto;
    if (netAfterReservedRefunds < -0.001) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "La devolución supera el monto neto pagado en la reserva" });
    }
    if (netAfterReservedRefunds <= 0.01 && payment.reserva_estado !== "cancelada") {
      if (req.body?.cancelar_reserva !== true) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Confirma la cancelación de la reserva para solicitar la devolución total" });
      }
      if (!["pendiente", "pendiente_pago", "confirmada"].includes(payment.reserva_estado)
        || payment.estado_operativo === "en_curso") {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "No se puede cancelar esta reserva porque ya comenzó o terminó el servicio" });
      }
      const startedOperation = await client.query(
        `SELECT id FROM operaciones
         WHERE reserva_id = $1 AND estado IN ('en_curso', 'completada')
         LIMIT 1`,
        [payment.reserva_id]
      );
      if (startedOperation.rowCount) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "El despacho indica que el viaje ya comenzó o terminó; no se puede cancelar esta reserva" });
      }
      const driverStarted = await client.query(
        `SELECT id FROM reserva_historial
         WHERE reserva_id = $1 AND accion = 'inicio_viaje_conductor'
         LIMIT 1`,
        [payment.reserva_id]
      );
      if (driverStarted.rowCount) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "El conductor ya registró el inicio; no se puede cancelar esta reserva" });
      }
      await client.query(
        "UPDATE reservas SET estado = 'cancelada', estado_operativo = 'cancelada' WHERE id = $1",
        [payment.reserva_id]
      );
      const operations = await client.query(
        `WITH affected AS (
           SELECT id, estado FROM operaciones
           WHERE reserva_id = $1 AND estado IN ('programada', 'asignada', 'incidencia')
           FOR UPDATE
         )
         UPDATE operaciones o SET estado = 'cancelada', actualizado_en = CURRENT_TIMESTAMP
         FROM affected a WHERE o.id = a.id
         RETURNING o.id, a.estado AS estado_anterior`,
        [payment.reserva_id]
      );
      for (const operation of operations.rows) {
        await client.query(
          `INSERT INTO operacion_historial (operacion_id, usuario_id, accion, estado_anterior, estado_nuevo, detalle)
           VALUES ($1, $2, 'cancelacion_reserva_admin', $3, 'cancelada', $4::jsonb)`,
          [operation.id, req.user?.id || null, operation.estado_anterior, JSON.stringify({ reserva_id: payment.reserva_id })]
        );
      }
      await client.query(
        `INSERT INTO reserva_historial (reserva_id, usuario_id, accion, estado_anterior, estado_nuevo, detalle)
         VALUES ($1, $2, 'cambio_estado_admin', $3, 'cancelada', $4::jsonb)`,
        [
          payment.reserva_id,
          req.user?.id || null,
          payment.reserva_estado,
          JSON.stringify({ motivo: "Cancelación asociada a una devolución total" }),
        ]
      );
      reservationCancelled = true;
    }

    const savedResult = await client.query(
      `INSERT INTO reembolsos_reserva (pago_id, reserva_id, monto, motivo, estado)
       VALUES ($1, $2, $3, $4, 'pendiente')
       RETURNING id, pago_id, reserva_id, monto, motivo, referencia_externa, estado, creado_en`,
      [pagoId, payment.reserva_id, monto, motivo]
    );
    await client.query(
      `INSERT INTO reserva_historial (reserva_id, usuario_id, accion, estado_anterior, estado_nuevo, detalle)
       VALUES ($1, $2, 'reembolso_solicitado', $3, $3, $4::jsonb)`,
      [
        payment.reserva_id,
        req.user?.id || null,
        payment.reserva_estado,
        JSON.stringify({ pago_id: pagoId, reembolso_id: savedResult.rows[0].id, monto, motivo, estado: "pendiente" }),
      ]
    );
    await client.query("COMMIT");
    reservationId = Number(payment.reserva_id);
    customerId = Number(payment.usuario_id);
    saved = savedResult.rows[0];
  } catch (error: any) {
    await client.query("ROLLBACK");
    console.error("Error solicitando reembolso de pago:", error);
    return res.status(500).json({ error: "No se pudo solicitar la devolución" });
  } finally {
    client.release();
  }

  await crearNotificacion(
    req.user?.id,
    customerId,
    `Se registró una solicitud de devolución por $${monto.toFixed(2)} para tu reserva #${reservationId}.${reservationCancelled ? " La reserva fue cancelada." : ""} El dinero aún no se ha transferido; recibirás otra notificación cuando se procese.`,
    reservationId,
    "reserva",
    reservationId,
    `A refund request of $${monto.toFixed(2)} has been recorded for reservation #${reservationId}.${reservationCancelled ? " The reservation was cancelled." : ""} The money has not been transferred yet; you'll receive another notification when it is processed.`
  );
  return res.status(201).json({
    message: `Solicitud de devolución registrada como pendiente.${reservationCancelled ? " Reserva cancelada." : ""} No se transfirió dinero.`,
    reembolso: saved,
    reserva_cancelada: reservationCancelled,
  });
};

const completarReembolso = async (req: any, res: any) => {
  const reembolsoId = Number(req.params.id);
  const referencia = typeof req.body?.referencia_externa === "string" ? req.body.referencia_externa.trim() : "";
  if (!Number.isInteger(reembolsoId) || reembolsoId <= 0 || referencia.length < 3 || referencia.length > 120) {
    return res.status(400).json({ error: "Indica un reembolso válido y una referencia externa de entre 3 y 120 caracteres" });
  }

  const client = await pool.connect();
  let reservationId: number;
  let customerId: number;
  let amount: number;
  try {
    await client.query("BEGIN");
    const refundResult = await client.query(
      `SELECT rr.id, rr.pago_id, rr.reserva_id, rr.monto, rr.estado,
              p.usuario_id, p.estado AS pago_estado, r.estado AS reserva_estado, r.total
       FROM reembolsos_reserva rr
       JOIN pagos_reserva p ON p.id = rr.pago_id
       JOIN reservas r ON r.id = rr.reserva_id
       WHERE rr.id = $1
       FOR UPDATE OF rr, p, r`,
      [reembolsoId]
    );
    if (!refundResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Solicitud de devolución no encontrada" });
    }
    const refund = refundResult.rows[0];
    if (refund.estado !== "pendiente" || refund.pago_estado !== "aprobado") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "La solicitud ya fue procesada o el pago no está aprobado" });
    }
    if (Number(refund.monto) >= Number(refund.total) - 0.01 && refund.reserva_estado !== "cancelada") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Para completar la devolución total, primero debe cancelarse la reserva" });
    }

    await client.query(
      `UPDATE reembolsos_reserva
       SET estado = 'completado', referencia_externa = $1, procesado_por = $2, completado_en = NOW()
       WHERE id = $3`,
      [referencia, req.user?.id || null, reembolsoId]
    );
    const balance = await client.query(
      `SELECT
         COALESCE((SELECT SUM(monto) FROM pagos_reserva WHERE reserva_id = $1 AND estado = 'aprobado'), 0)
         - COALESCE((SELECT SUM(monto) FROM reembolsos_reserva WHERE reserva_id = $1 AND estado = 'completado'), 0) AS neto,
         COALESCE((SELECT SUM(monto) FROM reembolsos_reserva WHERE reserva_id = $1 AND estado = 'completado'), 0) AS devuelto`,
      [refund.reserva_id]
    );
    const remaining = Math.max(0, Number(balance.rows[0].neto));
    const paymentState = remaining <= 0.01
      ? "reembolsado"
      : remaining >= Number(refund.total) - 0.01
        ? "pagado"
        : "parcial";
    await client.query(
      "UPDATE reservas SET monto_pagado = $1, estado_pago = $2 WHERE id = $3",
      [remaining, paymentState, refund.reserva_id]
    );
    await client.query(
      `INSERT INTO reserva_historial (reserva_id, usuario_id, accion, estado_anterior, estado_nuevo, detalle)
       VALUES ($1, $2, 'reembolso_completado', $3, $3, $4::jsonb)`,
      [
        refund.reserva_id,
        req.user?.id || null,
        refund.reserva_estado,
        JSON.stringify({ pago_id: refund.pago_id, reembolso_id: reembolsoId, monto: refund.monto, referencia_externa: referencia, estado: "completado" }),
      ]
    );
    await client.query("COMMIT");
    reservationId = Number(refund.reserva_id);
    customerId = Number(refund.usuario_id);
    amount = Number(refund.monto);
  } catch (error: any) {
    await client.query("ROLLBACK");
    if (error?.code === "23505") return res.status(409).json({ error: "La referencia de devolución ya está registrada" });
    console.error("Error completando reembolso de pago:", error);
    return res.status(500).json({ error: "No se pudo completar la devolución" });
  } finally {
    client.release();
  }

  await crearNotificacion(
    req.user?.id,
    customerId,
    `La devolución de $${amount.toFixed(2)} para tu reserva #${reservationId} fue marcada como realizada. Si aún no ves el dinero, consulta con el banco o medio de pago.`,
    reservationId,
    "reserva",
    reservationId,
    `The $${amount.toFixed(2)} refund for reservation #${reservationId} was marked as completed. If the money is not visible yet, check with your bank or payment provider.`
  );
  return res.status(200).json({ message: "Devolución marcada como completada. El dinero se procesó fuera de Turesma." });
};

const descargarReciboPagoAdmin = async (req: any, res: any) => {
  const pagoId = Number(req.params.id);
  if (!Number.isInteger(pagoId) || pagoId <= 0) {
    return res.status(400).json({ error: "ID de pago inválido" });
  }

  try {
    const pago = await obtenerPagoAprobado(pagoId);
    if (!pago) return res.status(404).json({ error: "Recibo no encontrado o pago aún no aprobado" });
    return await enviarReciboPago(res, pago);
  } catch (error) {
    console.error("Error descargando recibo desde pagos para administración:", error);
    return res.status(500).json({ error: "No se pudo descargar el recibo de pago" });
  }
};

const descargarFacturaAdmin = async (req: any, res: any) => {
  const reservaId = Number(req.params.id);
  if (!Number.isInteger(reservaId) || reservaId <= 0) return res.status(400).json({ error: "ID de reserva inválido" });
  try {
    const factura = await obtenerFactura(reservaId);
    if (!factura || factura.estado !== "autorizada") return res.status(404).json({ error: "La factura todavía no está autorizada" });
    const filePath = resolveStoredUploadPath(factura.pdf_url);
    if (!require("fs").existsSync(filePath)) return res.status(404).json({ error: "Archivo de factura no encontrado" });
    return res.download(filePath, `factura_${factura.clave_acceso}.pdf`);
  } catch (error) {
    console.error("Error descargando factura para administración:", error);
    return res.status(500).json({ error: "No se pudo descargar la factura" });
  }
};

const emitirFacturaAdmin = async (req: any, res: any) => {
  const reservaId = Number(req.params.id);
  if (!Number.isInteger(reservaId) || reservaId <= 0) return res.status(400).json({ error: "ID de reserva inválido" });
  try {
    const factura = await emitirFacturaPorReserva(reservaId);
    return res.status(200).json({ message: "Factura emitida y autorizada por el SRI", factura });
  } catch (error: any) {
    console.error(`Error reintentando factura SRI para reserva #${reservaId}:`, error?.message || error);
    return res.status(502).json({ error: error?.message || "No se pudo emitir la factura ante el SRI" });
  }
};

const reenviarFacturaAdmin = async (req: any, res: any) => {
  const reservaId = Number(req.params.id);
  if (!Number.isInteger(reservaId) || reservaId <= 0) return res.status(400).json({ error: "ID de reserva inválido" });
  try {
    const result = await reenviarFacturaPorReserva(reservaId);
    return res.status(200).json({ message: `Factura reenviada a ${result.email}` });
  } catch (error: any) {
    console.error(`Error reenviando factura de reserva #${reservaId}:`, error?.message || error);
    return res.status(502).json({ error: error?.message || "No se pudo reenviar la factura" });
  }
};

// ── Admin: aprueba un comprobante de pago ────────────────────────────────────
const aprobarPago = async (req: any, res: any) => {
  const pagoId = Number(req.params.id);
  if (!Number.isInteger(pagoId) || pagoId <= 0) return res.status(400).json({ error: "ID de pago inválido" });

  try {
    const pago = await pool.query("SELECT * FROM pagos_reserva WHERE id = $1 LIMIT 1", [pagoId]);
    if (pago.rowCount === 0) return res.status(404).json({ error: "Pago no encontrado" });
    if (pago.rows[0].estado !== "pendiente") return res.status(400).json({ error: "Este pago ya fue revisado" });

    const updated = await pool.query(
      "UPDATE pagos_reserva SET estado = 'aprobado', revisado_en = NOW() WHERE id = $1 AND estado = 'pendiente' RETURNING id",
      [pagoId]
    );
    if (!updated.rowCount) return res.status(409).json({ error: "Este pago ya fue revisado" });
    const { montoPagado, estadoPago, reservaConfirmada } = await recalcularEstadoPago(pago.rows[0].reserva_id, req.user?.id);

    const monto = Number(pago.rows[0].monto).toFixed(2);
    const mensaje = reservaConfirmada
      ? `Tu pago de $${monto} fue APROBADO. ¡Tu reserva #${pago.rows[0].reserva_id} quedó CONFIRMADA!`
      : estadoPago === "pagado"
        ? `Tu pago de $${monto} fue APROBADO. La reserva #${pago.rows[0].reserva_id} está pagada completamente.`
        : `Tu pago de $${monto} fue APROBADO para la reserva #${pago.rows[0].reserva_id}. Aún falta completar el pago total.`;
    const englishMessage = reservaConfirmada
      ? `Your payment of $${monto} was APPROVED. Reservation #${pago.rows[0].reserva_id} is CONFIRMED!`
      : estadoPago === "pagado"
        ? `Your payment of $${monto} was APPROVED. Reservation #${pago.rows[0].reserva_id} is fully paid.`
        : `Your payment of $${monto} was APPROVED for reservation #${pago.rows[0].reserva_id}. The remaining balance is still due.`;
    await crearNotificacion(req.user?.id, pago.rows[0].usuario_id, mensaje, pago.rows[0].reserva_id, "reserva", pago.rows[0].reserva_id, englishMessage);

    return res.status(200).json({ message: "Pago aprobado", monto_pagado: montoPagado, estado_pago: estadoPago, reserva_confirmada: reservaConfirmada });
  } catch (error) {
    console.error("Error aprobando pago:", error);
    return res.status(500).json({ error: "Error interno del servidor" });
  }
};

// ── Admin: rechaza un comprobante de pago (con nota opcional) ────────────────
const rechazarPago = async (req: any, res: any) => {
  const pagoId = Number(req.params.id);
  const notas = typeof req.body.notas === "string" ? req.body.notas.trim().slice(0, 500) : null;
  if (!Number.isInteger(pagoId) || pagoId <= 0) return res.status(400).json({ error: "ID de pago inválido" });

  try {
    const pago = await pool.query("SELECT * FROM pagos_reserva WHERE id = $1 LIMIT 1", [pagoId]);
    if (pago.rowCount === 0) return res.status(404).json({ error: "Pago no encontrado" });
    if (pago.rows[0].estado !== "pendiente") return res.status(400).json({ error: "Este pago ya fue revisado" });

    const updated = await pool.query(
      "UPDATE pagos_reserva SET estado = 'rechazado', notas_admin = $1, revisado_en = NOW() WHERE id = $2 AND estado = 'pendiente' RETURNING id",
      [notas, pagoId]
    );
    if (!updated.rowCount) return res.status(409).json({ error: "Este pago ya fue revisado" });
    await crearNotificacion(
      req.user?.id,
      pago.rows[0].usuario_id,
      `Tu comprobante de pago para la reserva #${pago.rows[0].reserva_id} fue RECHAZADO${notas ? ": " + notas : ""}. Puedes volver a intentarlo.`,
      pago.rows[0].reserva_id,
      "reserva",
      pago.rows[0].reserva_id,
      `Your payment receipt for reservation #${pago.rows[0].reserva_id} was REJECTED${notas ? `: ${notas}` : ""}. You can submit it again.`
    );

    return res.status(200).json({ message: "Pago rechazado" });
  } catch (error) {
    console.error("Error rechazando pago:", error);
    return res.status(500).json({ error: "Error interno del servidor" });
  }
};

// ── Admin: asigna/edita el link de pago de una reserva ───────────────────────
const actualizarLinkPago = async (req: any, res: any) => {
  const reservaId = Number(req.params.id);
  const linkPago = typeof req.body.link_pago === "string" ? req.body.link_pago.trim().slice(0, 500) : null;
  if (!Number.isInteger(reservaId) || reservaId <= 0) return res.status(400).json({ error: "ID de reserva inválido" });

  try {
    const result = await pool.query(
      "UPDATE reservas SET link_pago = $1 WHERE id = $2 RETURNING id, usuario_id",
      [linkPago || null, reservaId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: "Reserva no encontrada" });

    if (linkPago) {
      await crearNotificacion(
        req.user?.id,
        result.rows[0].usuario_id,
        `El administrador envió un link de pago para tu reserva #${reservaId}.`,
        reservaId,
        "reserva",
        reservaId,
        `The administrator sent a payment link for your reservation #${reservaId}.`
      );
    }

    return res.status(200).json({ message: "Link de pago actualizado" });
  } catch (error) {
    console.error("Error actualizando link de pago:", error);
    return res.status(500).json({ error: "Error interno del servidor" });
  }
};

// ── Admin: registra manualmente un saldo recibido ───────────────────────────
const registrarPagoManual = async (req: any, res: any) => {
  const reservaId = Number(req.params.id);
  const montoSolicitado = Number(req.body?.monto);
  const nota = typeof req.body?.nota === "string" ? req.body.nota.trim().slice(0, 500) : null;

  if (!Number.isInteger(reservaId) || reservaId <= 0 || !Number.isFinite(montoSolicitado) || montoSolicitado <= 0) {
    return res.status(400).json({ error: "Indica un monto válido para el pago" });
  }

  try {
    const reservaRes = await pool.query(
      "SELECT id, usuario_id, total, estado, COALESCE(monto_pagado, 0) AS monto_pagado FROM reservas WHERE id = $1 LIMIT 1",
      [reservaId]
    );
    if (reservaRes.rowCount === 0) return res.status(404).json({ error: "Reserva no encontrada" });

    const reserva = reservaRes.rows[0];
    const total = Number(reserva.total) || 0;
    const pagado = Number(reserva.monto_pagado) || 0;
    const monto = Math.min(montoSolicitado, Math.max(0, total - pagado));
    if (monto <= 0) return res.status(400).json({ error: "La reserva ya tiene el valor total pagado" });

    await pool.query(
      `INSERT INTO pagos_reserva
        (reserva_id, usuario_id, monto, metodo, estado, notas_admin, revisado_en)
       VALUES ($1, $2, $3, 'ajuste_admin', 'aprobado', $4, NOW())`,
      [reservaId, reserva.usuario_id, monto, nota || "Pago confirmado manualmente por el administrador"]
    );

    const resultado = await recalcularEstadoPago(reservaId, req.user?.id);
    await crearNotificacion(
      req.user?.id,
      reserva.usuario_id,
      `El administrador registró un pago de $${monto.toFixed(2)} para la reserva #${reservaId}.`,
      reservaId,
      "reserva",
      reservaId,
      `The administrator recorded a payment of $${monto.toFixed(2)} for reservation #${reservaId}.`
    );

    return res.status(200).json({
      message: "Pago registrado correctamente",
      ...resultado,
      saldo_pendiente: Math.max(0, resultado.total - resultado.montoPagado),
    });
  } catch (error) {
    console.error("Error registrando pago manual:", error);
    return res.status(500).json({ error: "Error interno del servidor" });
  }
};

module.exports = {
  listarPagosAdmin,
  descargarReciboPagoAdmin,
  descargarFacturaAdmin,
  emitirFacturaAdmin,
  reenviarFacturaAdmin,
  aprobarPago,
  rechazarPago,
  actualizarLinkPago,
  registrarPagoManual,
  registrarReembolso,
  completarReembolso,
};
