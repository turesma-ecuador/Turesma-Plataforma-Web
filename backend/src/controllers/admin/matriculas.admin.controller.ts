export {};

const pool = require("../../config/db");
const { notificarAdmins } = require("../../config/notificaciones");

const MESES_ES = [
  "", "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
  "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
];

const DIA_MS = 24 * 60 * 60 * 1000;

const parseLocalDate = (value: string | Date | null | undefined): Date | null => {
  if (!value) return null;
  const raw = value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
  const parts = raw.split("-").map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part))) return null;
  const [year, month, day] = parts;
  const parsed = new Date(year, month - 1, day);
  if (parsed.getFullYear() !== year || parsed.getMonth() !== month - 1 || parsed.getDate() !== day) return null;
  return parsed;
};

// Orden de visualización del calendario: dígitos 1..9 y al final el 0.
const ORDEN_DIGITOS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 0];

// ── Devuelve el mapa dígito→mes desde la tabla (con respaldo por si faltara) ──
const getCalendarioMap = async (): Promise<Record<number, number>> => {
  const fallback: Record<number, number> = { 1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 7, 7: 8, 8: 9, 9: 10, 0: 11 };
  try {
    const r = await pool.query("SELECT digito, mes FROM matricula_calendario");
    const map: Record<number, number> = {};
    for (const row of r.rows) map[Number(row.digito)] = Number(row.mes);
    return Object.keys(map).length ? map : fallback;
  } catch {
    return fallback;
  }
};

// Último dígito numérico de la placa (ignora letras y guiones).
const ultimoDigito = (placa: string | null): number | null => {
  if (!placa) return null;
  const soloNumeros = String(placa).replace(/[^0-9]/g, "");
  if (!soloNumeros) return null;
  return Number(soloNumeros[soloNumeros.length - 1]);
};

const notificarAdminsDesdeSistema = async (mensaje: string) => {
  const admins = await pool.query(
    "SELECT id FROM usuarios WHERE rol = 'admin' AND activo = true"
  );
  for (const admin of admins.rows) {
    await pool.query(
      `INSERT INTO mensajes_comunicacion
         (sender_user_id, recipient_user_id, mensaje, reserva_id, leido, link_type, link_id, tipo_registro)
       VALUES ($1, $1, $2, NULL, false, NULL, NULL, 'notificacion')`,
      [admin.id, mensaje]
    );
  }
};

// ── Calcula el estado de matriculación de un vehículo ────────────────────────
const computeEstado = (vehiculo: any, calMap: Record<number, number>, hoy: Date) => {
  const digito = ultimoDigito(vehiculo.placa);
  if (digito === null) {
    return {
      vehiculo_id: vehiculo.id,
      placa: vehiculo.placa || null,
      modelo: vehiculo.modelo || null,
      tipo: vehiculo.tipo || null,
      digito: null,
      mes: null,
      mes_nombre: null,
      target_year: hoy.getFullYear(),
      fecha_limite: null,
      dias_para_mes: null,
      matricula_registro_id: vehiculo.matricula_registro_id || null,
      registrada_este_anio: false,
      ultima_matricula: vehiculo.fecha_matricula
        ? new Date(vehiculo.fecha_matricula).toISOString().slice(0, 10)
        : null,
      estado: "sin_placa",
      en_alerta: false,
    };
  }
  const mes = calMap[digito];
  if (!mes) return null;

  const anioActual = hoy.getFullYear();
  const ultima = parseLocalDate(vehiculo.fecha_matricula);
  const hechoEsteAnio = !!ultima && ultima.getFullYear() >= anioActual;

  const targetYear = hechoEsteAnio ? anioActual + 1 : anioActual;
  const inicioMes = new Date(targetYear, mes - 1, 1);
  const finMes = new Date(targetYear, mes, 0); // día 0 del mes siguiente = último día del mes

  const diasParaMes = Math.ceil((inicioMes.getTime() - hoy.getTime()) / DIA_MS);
  const diasParaFin = Math.ceil((finMes.getTime() - hoy.getTime()) / DIA_MS);

  let estado: string;
  if (hechoEsteAnio) {
    estado = "al_dia";
  } else if (diasParaFin < 0) {
    estado = "vencido"; // rezagado: el mes ya pasó y no se matriculó
  } else if (diasParaMes <= 0) {
    estado = "pendiente"; // mes asignado, sin matrícula registrada para este año
  } else if (diasParaMes <= 30) {
    estado = "proximo"; // faltan 30 días o menos para su mes
  } else {
    estado = "al_dia";
  }

  const enAlerta = estado === "proximo" || estado === "pendiente" || estado === "vencido";

  return {
    vehiculo_id: vehiculo.id,
    placa: vehiculo.placa,
    modelo: vehiculo.modelo || null,
    tipo: vehiculo.tipo || null,
    digito,
    mes,
    mes_nombre: MESES_ES[mes],
    target_year: targetYear,
    fecha_limite: finMes.toISOString().slice(0, 10),
    dias_para_mes: diasParaMes,
    matricula_registro_id: vehiculo.matricula_registro_id || null,
    registrada_este_anio: hechoEsteAnio,
    ultima_matricula: ultima ? ultima.toISOString().slice(0, 10) : null,
    estado,
    en_alerta: enAlerta,
  };
};

// ── Crea avisos (campana + dedupe) para vehículos que entran en alerta ───────
const generarAvisos = async (senderId: number | null | undefined, items: any[]) => {
  for (const it of items) {
    if (!it.en_alerta) continue;
    try {
      const tipoAviso = it.estado === "pendiente" ? "pendiente" : it.estado;
      const ins = await pool.query(
        `INSERT INTO matricula_avisos (vehiculo_id, anio, tipo)
         VALUES ($1, $2, $3)
         ON CONFLICT (vehiculo_id, anio, tipo) DO NOTHING
         RETURNING id`,
        [it.vehiculo_id, it.target_year, tipoAviso]
      );
      if (ins.rowCount === 0) continue;

      let mensaje: string;
      if (it.estado === "vencido") {
        mensaje = `Matrícula ATRASADA: el vehículo ${it.placa} debía matricularse en ${it.mes_nombre}. Regularízalo cuanto antes.`;
      } else if (it.estado === "pendiente") {
        mensaje = `Matrícula PENDIENTE: este mes toca matricular el vehículo ${it.placa} (${it.mes_nombre}, por placa terminada en ${it.digito}).`;
      } else {
        mensaje = `Recordatorio: el vehículo ${it.placa} debe matricularse en ${it.mes_nombre} (faltan ${it.dias_para_mes} días).`;
      }
      if (senderId == null) await notificarAdminsDesdeSistema(mensaje);
      else await notificarAdmins(senderId, mensaje, null, null);
    } catch (e: any) {
      console.error("Error generando aviso de matrícula:", e.message);
    }
  }
};

const procesarAvisosMatricula = async () => {
  const calMap = await getCalendarioMap();
  const veh = await pool.query(
    `SELECT v.id, v.placa, v.modelo, v.tipo,
            mr.id AS matricula_registro_id, mr.fecha_matricula
     FROM vehiculos v
     LEFT JOIN LATERAL (
       SELECT id, fecha_matricula
       FROM matricula_registros
       WHERE vehiculo_id = v.id AND estado = 'registrada'
       ORDER BY fecha_matricula DESC, id DESC
       LIMIT 1
     ) mr ON true
     WHERE v.activo = true`
  );
  const items = veh.rows
    .map((item: any) => computeEstado(item, calMap, new Date()))
    .filter((item: any) => item !== null);
  await generarAvisos(null, items);
};

// ── Admin: lista el estado de matriculación de toda la flota ──────────────────
const listarMatriculas = async (req: any, res: any) => {
  try {
    const calMap = await getCalendarioMap();
    const veh = await pool.query(
      `SELECT v.id, v.placa, v.modelo, v.tipo,
              mr.id AS matricula_registro_id, mr.fecha_matricula
       FROM vehiculos v
       LEFT JOIN LATERAL (
         SELECT id, fecha_matricula
         FROM matricula_registros
         WHERE vehiculo_id = v.id AND estado = 'registrada'
         ORDER BY fecha_matricula DESC, id DESC
         LIMIT 1
       ) mr ON true
       WHERE v.activo = true
       ORDER BY v.placa ASC NULLS LAST, v.id DESC`
    );
    const hoy = new Date();
    const items = veh.rows
      .map((v: any) => computeEstado(v, calMap, hoy))
      .filter((x: any) => x !== null);

    // Dispara los avisos pendientes (best-effort, no bloquea la respuesta si falla).
    await generarAvisos(req.user?.id, items);

    const resumen = {
      al_dia: items.filter((i: any) => i.estado === "al_dia").length,
      proximos: items.filter((i: any) => i.estado === "proximo").length,
      pendientes: items.filter((i: any) => i.estado === "pendiente").length,
      vencidos: items.filter((i: any) => i.estado === "vencido").length,
      total: items.length,
    };

    // Orden: primero los que requieren atención (por días para el mes).
    const peso: Record<string, number> = { vencido: 0, pendiente: 1, proximo: 2, al_dia: 3, sin_placa: 4 };
    items.sort((a: any, b: any) => (peso[a.estado] - peso[b.estado]) || (a.dias_para_mes - b.dias_para_mes));

    return res.status(200).json({ success: true, data: items, resumen });
  } catch (error) {
    console.error("Error listando matrículas:", error);
    return res.status(500).json({ success: false, error: "Error interno del servidor" });
  }
};

// ── Admin: devuelve el calendario dígito→mes (editable) ──────────────────────
const getCalendario = async (_req: any, res: any) => {
  try {
    const calMap = await getCalendarioMap();
    const data = ORDEN_DIGITOS.map((d) => ({
      digito: d,
      mes: calMap[d] || null,
      mes_nombre: calMap[d] ? MESES_ES[calMap[d]] : null,
    }));
    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("Error obteniendo calendario:", error);
    return res.status(500).json({ success: false, error: "Error interno del servidor" });
  }
};

// ── Admin: actualiza el calendario (uno o varios dígitos) ────────────────────
const actualizarCalendario = async (req: any, res: any) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!items || items.length === 0) {
      return res.status(400).json({ success: false, error: "Debes enviar el calendario a guardar" });
    }
    for (const it of items) {
      const digito = Number(it.digito);
      const mes = Number(it.mes);
      if (!Number.isInteger(digito) || digito < 0 || digito > 9) {
        return res.status(400).json({ success: false, error: `Dígito inválido: ${it.digito}` });
      }
      if (!Number.isInteger(mes) || mes < 1 || mes > 12) {
        return res.status(400).json({ success: false, error: `Mes inválido para el dígito ${digito}` });
      }
      await pool.query(
        `INSERT INTO matricula_calendario (digito, mes)
         VALUES ($1, $2)
         ON CONFLICT (digito) DO UPDATE SET mes = EXCLUDED.mes`,
        [digito, mes]
      );
    }
    return res.status(200).json({ success: true, message: "Calendario actualizado" });
  } catch (error) {
    console.error("Error actualizando calendario:", error);
    return res.status(500).json({ success: false, error: "Error interno del servidor" });
  }
};

// ── Admin: marca un vehículo como matriculado (fija su última fecha) ─────────
const marcarMatriculado = async (req: any, res: any) => {
  const vehiculoId = Number(req.params.vehiculoId);
  if (!Number.isInteger(vehiculoId) || vehiculoId <= 0) {
    return res.status(400).json({ success: false, error: "ID inválido" });
  }
  const fecha = typeof req.body?.fecha === "string" && req.body.fecha
    ? req.body.fecha
    : (() => {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    })();
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? parseLocalDate(fecha) : null;
  if (!parsedDate) {
    return res.status(400).json({ success: false, error: "Fecha de matrícula inválida" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const vehicle = await client.query(
      "SELECT id, placa FROM vehiculos WHERE id = $1 AND activo = true FOR UPDATE",
      [vehiculoId]
    );
    if (!vehicle.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "Vehículo no encontrado" });
    }

    const existing = await client.query(
      `SELECT id FROM matricula_registros
       WHERE vehiculo_id = $1
         AND estado = 'registrada'
         AND EXTRACT(YEAR FROM fecha_matricula) = EXTRACT(YEAR FROM $2::date)
       LIMIT 1`,
      [vehiculoId, fecha]
    );
    if (existing.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        success: false,
        error: "Ya existe un registro de matrícula para este año. Anúlalo si fue un error antes de registrar otro.",
      });
    }

    const saved = await client.query(
      `INSERT INTO matricula_registros (vehiculo_id, fecha_matricula, registrado_por)
       VALUES ($1, $2, $3)
       RETURNING id, vehiculo_id, fecha_matricula`,
      [vehiculoId, fecha, req.user?.id || null]
    );
    await client.query("UPDATE vehiculos SET fecha_matricula = $1 WHERE id = $2", [fecha, vehiculoId]);
    await client.query("COMMIT");
    return res.status(200).json({
      success: true,
      message: "Matrícula registrada para el ciclo anual de la placa",
      data: saved.rows[0],
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error marcando matrícula:", error);
    return res.status(500).json({ success: false, error: "Error interno del servidor" });
  } finally {
    client.release();
  }
};

const anularMatricula = async (req: any, res: any) => {
  const registroId = Number(req.params.registroId);
  const motivo = typeof req.body?.motivo === "string" ? req.body.motivo.trim() : "";
  if (!Number.isInteger(registroId) || registroId <= 0) {
    return res.status(400).json({ success: false, error: "ID de registro inválido" });
  }
  if (motivo.length < 5 || motivo.length > 500) {
    return res.status(400).json({ success: false, error: "Indica un motivo de anulación de entre 5 y 500 caracteres" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const record = await client.query(
      `SELECT mr.id, mr.vehiculo_id, mr.estado
       FROM matricula_registros mr
       JOIN vehiculos v ON v.id = mr.vehiculo_id
       WHERE mr.id = $1
       FOR UPDATE OF mr, v`,
      [registroId]
    );
    if (!record.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "Registro de matrícula no encontrado" });
    }
    if (record.rows[0].estado !== "registrada") {
      await client.query("ROLLBACK");
      return res.status(409).json({ success: false, error: "Este registro ya fue anulado" });
    }

    const vehiculoId = Number(record.rows[0].vehiculo_id);
    await client.query(
      `UPDATE matricula_registros
       SET estado = 'anulada', anulado_por = $1, motivo_anulacion = $2, anulado_en = NOW()
       WHERE id = $3`,
      [req.user?.id || null, motivo, registroId]
    );
    const latest = await client.query(
      `SELECT fecha_matricula
       FROM matricula_registros
       WHERE vehiculo_id = $1 AND estado = 'registrada'
       ORDER BY fecha_matricula DESC, id DESC
       LIMIT 1`,
      [vehiculoId]
    );
    await client.query(
      "UPDATE vehiculos SET fecha_matricula = $1 WHERE id = $2",
      [latest.rows[0]?.fecha_matricula || null, vehiculoId]
    );
    await client.query("COMMIT");
    return res.status(200).json({
      success: true,
      message: "Registro anulado. El estado de matriculación se recalculará según el mes de la placa.",
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Error anulando matrícula:", error);
    return res.status(500).json({ success: false, error: "No se pudo anular el registro de matrícula" });
  } finally {
    client.release();
  }
};

module.exports = {
  listarMatriculas,
  getCalendario,
  actualizarCalendario,
  marcarMatriculado,
  anularMatricula,
  procesarAvisosMatricula,
  computeEstado,
  ultimoDigito,
  parseLocalDate,
};
