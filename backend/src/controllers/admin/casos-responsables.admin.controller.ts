export {};

const pool = require("../../config/db");
const { crearNotificacion } = require("../../config/notificaciones");

const CASES = {
  cotizacion: {
    table: "cotizaciones",
    historyColumn: "cotizacion_id",
    linkType: "cotizacion",
    label: "cotización",
    closedStates: ["rechazada"],
  },
  requerimiento: {
    table: "requerimientos_personalizados",
    historyColumn: "requerimiento_id",
    linkType: "requerimiento",
    label: "requerimiento",
    closedStates: ["cerrado", "rechazado"],
  },
} as const;

type CaseType = keyof typeof CASES;

const getCaseType = (raw: unknown): CaseType | null =>
  raw === "cotizacion" || raw === "requerimiento" ? raw : null;

const parseId = (raw: unknown): number | null => {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const listarResponsablesActivos = async (_req: any, res: any) => {
  try {
    const result = await pool.query(
      `SELECT id, nombre
       FROM usuarios
       WHERE rol IN ('admin', 'operativo') AND activo = true
       ORDER BY nombre, id`
    );
    return res.json(result.rows);
  } catch (error) {
    console.error("Error listando responsables de cotizaciones:", error);
    return res.status(500).json({ error: "No se pudieron cargar los administradores activos" });
  }
};

const guardarAsignacion = async (req: any, res: any, caseType: CaseType, isReassignment: boolean) => {
  const config = CASES[caseType];
  const caseId = parseId(req.params.id);
  const actorId = parseId(req.user?.id);
  const targetId = isReassignment ? parseId(req.body?.admin_id) : actorId;
  if (!caseId) return res.status(400).json({ error: "El identificador del caso no es válido" });
  if (!actorId || !targetId) return res.status(400).json({ error: "Selecciona un administrador válido" });

  const client = await pool.connect();
  let newAdmin: { id: number; nombre: string } | null = null;
  let previousAdminId: number | null = null;
  try {
    await client.query("BEGIN");
    const staffResult = await client.query(
      `SELECT id, nombre
       FROM usuarios
       WHERE id = $1 AND rol IN ('admin', 'operativo') AND activo = true`,
      [targetId]
    );
    if (!staffResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "El administrador seleccionado no está activo" });
    }
    newAdmin = staffResult.rows[0];

    const currentResult = await client.query(
      `SELECT id, estado, reserva_id, responsable_admin_id
       FROM ${config.table}
       WHERE id = $1
       FOR UPDATE`,
      [caseId]
    );
    if (!currentResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: `No se encontró el ${config.label}` });
    }
    const current = currentResult.rows[0];
    if ((config.closedStates as readonly string[]).includes(String(current.estado))) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `El ${config.label} está cerrado y no se puede asignar` });
    }

    previousAdminId = current.responsable_admin_id == null ? null : Number(current.responsable_admin_id);
    if (isReassignment && previousAdminId == null) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "El caso todavía no tiene responsable. Tómalo primero desde la cola." });
    }
    if (!isReassignment && previousAdminId != null) {
      const currentAdmin = await client.query("SELECT nombre FROM usuarios WHERE id = $1", [previousAdminId]);
      await client.query("ROLLBACK");
      return res.status(409).json({
        error: `Esta solicitud ya fue tomada por ${currentAdmin.rows[0]?.nombre || "otro administrador"}. Actualiza la lista.`,
        responsable_admin_id: previousAdminId,
        responsable_admin_nombre: currentAdmin.rows[0]?.nombre || null,
      });
    }
    if (isReassignment && previousAdminId === targetId) {
      await client.query("COMMIT");
      return res.json({
        message: "El responsable no cambió.",
        responsable_admin_id: targetId,
        responsable_admin_nombre: newAdmin.nombre,
      });
    }

    const updated = await client.query(
      `UPDATE ${config.table}
       SET responsable_admin_id = $1, actualizado_en = NOW()
       WHERE id = $2${isReassignment ? " AND responsable_admin_id = $3" : " AND responsable_admin_id IS NULL"}
       RETURNING id, reserva_id`,
      isReassignment ? [targetId, caseId, previousAdminId] : [targetId, caseId]
    );
    if (!updated.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "El responsable cambió mientras procesabas la solicitud. Actualiza la lista." });
    }

    await client.query(
      `INSERT INTO asignaciones_comerciales_historial
         (${config.historyColumn}, actor_admin_id, admin_anterior_id, admin_nuevo_id)
       VALUES ($1, $2, $3, $4)`,
      [caseId, actorId, previousAdminId, targetId]
    );
    if (updated.rows[0].reserva_id) {
      await client.query(
        "UPDATE reservas SET responsable_admin_id = $1 WHERE id = $2",
        [targetId, updated.rows[0].reserva_id]
      );
    }
    await client.query("COMMIT");

    if (isReassignment) {
      await crearNotificacion(
        actorId,
        targetId,
        `Te asignaron el ${config.label} #${caseId}.`,
        null,
        config.linkType,
        caseId
      );
      if (previousAdminId !== actorId) {
        await crearNotificacion(
          actorId,
          previousAdminId,
          `El ${config.label} #${caseId} fue reasignado a ${newAdmin.nombre}.`,
          null,
          config.linkType,
          caseId
        );
      }
    }

    return res.json({
      message: isReassignment ? "Caso reasignado correctamente." : "Caso asignado a tu nombre.",
      responsable_admin_id: targetId,
      responsable_admin_nombre: newAdmin.nombre,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(`Error ${isReassignment ? "reasignando" : "tomando"} ${config.label}:`, error);
    return res.status(500).json({ error: `No se pudo ${isReassignment ? "reasignar" : "tomar"} el caso` });
  } finally {
    client.release();
  }
};

const crearControladorAsignacion = (caseType: unknown) => {
  const normalizedType = getCaseType(caseType);
  if (!normalizedType) throw new Error("Tipo de caso no válido");
  return {
    tomar: (req: any, res: any) => guardarAsignacion(req, res, normalizedType, false),
    reasignar: (req: any, res: any) => guardarAsignacion(req, res, normalizedType, true),
  };
};

const historialAsignacionesCaso = async (req: any, res: any) => {
  const caseType = getCaseType(req.params.tipo);
  const caseId = parseId(req.params.id);
  if (!caseType || !caseId) return res.status(400).json({ error: "El caso solicitado no es válido" });
  const config = CASES[caseType];
  try {
    const result = await pool.query(
      `SELECT h.creado_en,
              actor.nombre AS actor_nombre,
              anterior.nombre AS admin_anterior_nombre,
              nuevo.nombre AS admin_nuevo_nombre
       FROM asignaciones_comerciales_historial h
       LEFT JOIN usuarios actor ON actor.id = h.actor_admin_id
       LEFT JOIN usuarios anterior ON anterior.id = h.admin_anterior_id
       LEFT JOIN usuarios nuevo ON nuevo.id = h.admin_nuevo_id
       WHERE h.${config.historyColumn} = $1
       ORDER BY h.creado_en DESC, h.id DESC`,
      [caseId]
    );
    return res.json(result.rows);
  } catch (error) {
    console.error(`Error consultando historial de asignación del ${config.label}:`, error);
    return res.status(500).json({ error: "No se pudo consultar el historial de asignación" });
  }
};

module.exports = {
  listarResponsablesActivos,
  crearControladorAsignacion,
  historialAsignacionesCaso,
};
