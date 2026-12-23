export {};

const pool = require("../../config/db");

const n = (v: any) => Number(v) || 0;

const getDashboardData = async (req: any, res: any) => {
  try {
    // ── FILTRO DE FECHAS (día / rango / mes) ──────────────────────────
    // ?desde=YYYY-MM-DD&hasta=YYYY-MM-DD  → aplica a KPIs, estados y vehículos.
    const desde = typeof req.query.desde === "string" && req.query.desde ? req.query.desde : null;
    const hasta = typeof req.query.hasta === "string" && req.query.hasta ? req.query.hasta : null;
    const hasRange = Boolean(desde && hasta);
    // Cláusula reutilizable: el llamador pasa el nombre de la columna de fecha.
    const rangeClause = (col: string) => (hasRange ? `AND ${col} BETWEEN $1 AND $2` : "");
    const rangeParams = hasRange ? [desde, hasta] : [];
    const monthStart = hasRange
      ? "date_trunc('month', $1::date)"
      : "date_trunc('month', CURRENT_DATE - INTERVAL '11 months')";
    const monthEnd = hasRange
      ? "date_trunc('month', $2::date)"
      : "date_trunc('month', CURRENT_DATE)";
    const periodClause = (col: string) => hasRange
      ? `${col} BETWEEN $1::date AND $2::date`
      : `${col} >= ${monthStart} AND ${col} < (${monthEnd} + INTERVAL '1 month')`;
    const recognizedMaintenanceCost = (alias: string) =>
      `(${alias}.fecha_realizada IS NOT NULL OR (${alias}.fecha_programada <= CURRENT_DATE AND ${alias}.estado IN ('programado','pendiente')))`;

    // ── KPIs PRINCIPALES ──────────────────────────────────────────────
    const [kpiRes, reservaEstadosRes, vehiculosRes, mantenimientoVehiculosRes, mantenimientoRes] =
      await Promise.all([
        pool.query(`
          SELECT
            COALESCE(SUM(monto_pagado), 0)::numeric AS ingresos,
            COUNT(*)::int AS total_reservas,
            COUNT(CASE WHEN estado = 'pendiente' THEN 1 END)::int AS pendientes,
            COUNT(CASE WHEN estado = 'confirmada' THEN 1 END)::int AS confirmadas,
            COUNT(CASE WHEN estado = 'en_curso' THEN 1 END)::int AS en_curso,
            COUNT(CASE WHEN estado = 'finalizada' THEN 1 END)::int AS finalizadas,
            COUNT(CASE WHEN estado = 'cancelada' THEN 1 END)::int AS canceladas,
            COALESCE(SUM(CASE WHEN estado IN ('finalizada','en_curso','confirmada') THEN num_personas ELSE 0 END), 0)::int AS pasajeros
          FROM reservas
          WHERE 1=1 ${rangeClause("fecha_reserva")}
        `, rangeParams),
        pool.query(`
          SELECT estado, COUNT(*)::int AS total
          FROM reservas
          WHERE 1=1 ${rangeClause("fecha_reserva")}
          GROUP BY estado
          ORDER BY total DESC
        `, rangeParams),
        pool.query(`
          WITH reservas_por_vehiculo AS (
            SELECT
              r.vehiculo_id,
              COALESCE(SUM(r.monto_pagado), 0)::numeric AS ingresos,
              COUNT(*) FILTER (WHERE r.estado <> 'cancelada')::int AS reservas
            FROM reservas r
            WHERE 1=1 ${rangeClause("r.fecha_reserva")}
            GROUP BY r.vehiculo_id
          ),
          mantenimiento_por_vehiculo AS (
            SELECT
              m.vehiculo_id,
              COALESCE(SUM(m.costo), 0)::numeric AS gasto
            FROM mantenimiento_vehiculos m
            WHERE ${recognizedMaintenanceCost("m")}
              ${rangeClause("COALESCE(m.fecha_realizada, m.fecha_programada)")}
            GROUP BY m.vehiculo_id
          ),
          resumen_vehiculos AS (
            SELECT
              r.vehiculo_id,
              COALESCE(r.ingresos, 0)::numeric AS ingresos,
              COALESCE(m.gasto, 0)::numeric AS gasto,
              (COALESCE(r.ingresos, 0) - COALESCE(m.gasto, 0))::numeric AS ganancias,
              COALESCE(r.reservas, 0)::int AS reservas
            FROM reservas_por_vehiculo r
            LEFT JOIN mantenimiento_por_vehiculo m ON m.vehiculo_id = r.vehiculo_id
            UNION ALL
            SELECT
              m.vehiculo_id,
              0::numeric AS ingresos,
              m.gasto,
              -m.gasto AS ganancias,
              0::int AS reservas
            FROM mantenimiento_por_vehiculo m
            WHERE NOT EXISTS (
              SELECT 1
              FROM reservas_por_vehiculo r
              WHERE r.vehiculo_id = m.vehiculo_id
            )
          )
          SELECT
            rv.vehiculo_id,
            CASE
              WHEN rv.vehiculo_id IS NULL THEN 'Sin vehículo asignado'
              WHEN v.id IS NULL THEN 'Vehículo no disponible'
              ELSE v.placa
            END AS placa,
            rv.ingresos,
            rv.gasto,
            rv.ganancias,
            rv.reservas
          FROM resumen_vehiculos rv
          LEFT JOIN vehiculos v ON v.id = rv.vehiculo_id
          ORDER BY rv.reservas DESC, rv.ganancias DESC, placa ASC
        `, rangeParams),
        pool.query(`
          SELECT
            v.placa,
            v.modelo,
            COALESCE(SUM(m.costo), 0)::numeric AS gasto,
            COUNT(m.id)::int AS servicios
          FROM vehiculos v
          JOIN mantenimiento_vehiculos m
            ON m.vehiculo_id = v.id
            AND ${recognizedMaintenanceCost("m")}
            ${rangeClause("COALESCE(m.fecha_realizada, m.fecha_programada)")}
          WHERE v.activo = true
          GROUP BY v.id, v.placa, v.modelo
          HAVING COALESCE(SUM(m.costo), 0) > 0
          ORDER BY gasto DESC
          LIMIT 8
        `, rangeParams),
        pool.query(`
          SELECT COALESCE(SUM(costo), 0)::numeric AS total_gastos
          FROM mantenimiento_vehiculos m
          WHERE ${recognizedMaintenanceCost("m")}
             ${rangeClause("COALESCE(m.fecha_realizada, m.fecha_programada)")}
        `, rangeParams),
      ]);

    const kpi = kpiRes.rows[0];
    const ingresos = n(kpi.ingresos);
    const gastos = n(mantenimientoRes.rows[0]?.total_gastos);
    const ganancias = ingresos - gastos;
    const margen = ingresos > 0 ? Math.round((ganancias / ingresos) * 100) : 0;

    // ── ESTADÍSTICAS ADICIONALES ──────────────────────────────────────
    const [totalVehiculosRes, totalConductoresRes, totalClientesRes] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total FROM vehiculos WHERE activo=true`),
      pool.query(`SELECT COUNT(*)::int AS total FROM conductores WHERE estado='disponible'`),
      pool.query(`SELECT COUNT(*)::int AS total FROM usuarios WHERE rol='cliente'`),
    ]);

    // ── INGRESOS, GASTOS Y GANANCIA NETA POR MES ──────────────────────
    const mensualRes = await pool.query(`
      WITH meses AS (
        SELECT generate_series(${monthStart}, ${monthEnd}, INTERVAL '1 month')::date AS mes_inicio
      ),
      reservas_mes AS (
        SELECT
          date_trunc('month', fecha_reserva)::date AS mes_inicio,
          COALESCE(SUM(monto_pagado), 0)::numeric AS ingresos,
          COUNT(*)::int AS reservas
        FROM reservas
        WHERE ${periodClause("fecha_reserva")}
        GROUP BY 1
      ),
      gastos_mes AS (
        SELECT
          date_trunc('month', COALESCE(m.fecha_realizada, m.fecha_programada))::date AS mes_inicio,
          COALESCE(SUM(m.costo), 0)::numeric AS gastos
        FROM mantenimiento_vehiculos m
        WHERE ${recognizedMaintenanceCost("m")}
          AND ${periodClause("COALESCE(m.fecha_realizada, m.fecha_programada)")}
        GROUP BY 1
      )
      SELECT
        TO_CHAR(m.mes_inicio, 'YYYY-MM') AS mes,
        COALESCE(r.ingresos, 0)::numeric AS ingresos,
        COALESCE(g.gastos, 0)::numeric AS gastos,
        (COALESCE(r.ingresos, 0) - COALESCE(g.gastos, 0))::numeric AS ganancias,
        COALESCE(r.reservas, 0)::int AS reservas
      FROM meses m
      LEFT JOIN reservas_mes r ON r.mes_inicio = m.mes_inicio
      LEFT JOIN gastos_mes g ON g.mes_inicio = m.mes_inicio
      ORDER BY m.mes_inicio
    `, rangeParams);

    res.json({
      kpi: {
        ingresos,
        ganancias,
        gastos,
        margen,
        total_reservas: n(kpi.total_reservas),
        pasajeros: n(kpi.pasajeros),
        pendientes: n(kpi.pendientes),
        confirmadas: n(kpi.confirmadas),
        en_curso: n(kpi.en_curso),
        finalizadas: n(kpi.finalizadas),
        canceladas: n(kpi.canceladas),
        total_vehiculos: n(totalVehiculosRes.rows[0]?.total),
        total_conductores: n(totalConductoresRes.rows[0]?.total),
        total_clientes: n(totalClientesRes.rows[0]?.total),
      },
      reservaEstados: reservaEstadosRes.rows,
      mensual: mensualRes.rows,
      vehiculos: vehiculosRes.rows,
      mantenimientoVehiculos: mantenimientoVehiculosRes.rows,
      ingresosVsGastos: mensualRes.rows,
      // Destacados del período
      vehiculoMasUsado: vehiculosRes.rows.find((v: any) => v.vehiculo_id !== null && n(v.reservas) > 0) || null,
      vehiculoMayorGasto: mantenimientoVehiculosRes.rows[0] || null,
      rango: hasRange ? { desde, hasta } : null,
    });
  } catch (err) {
    console.error("Dashboard error:", err);
    res.status(500).json({ error: "Error cargando dashboard" });
  }
};

module.exports = { getDashboardData };
