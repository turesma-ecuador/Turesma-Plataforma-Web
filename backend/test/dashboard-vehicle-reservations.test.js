const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DB_USER = process.env.DB_USER || "postgres";
process.env.DB_HOST = process.env.DB_HOST || "localhost";
process.env.DB_NAME = process.env.DB_NAME || "turesma_db";
process.env.DB_PASSWORD = process.env.DB_PASSWORD || "test";
process.env.DB_PORT = process.env.DB_PORT || "5432";

const pool = require("../dist/config/db");
const { getDashboardData } = require("../dist/controllers/admin/dashboard.admin.controller");

test("agrupa reservas no canceladas solo para vehículos actualmente asignados", async () => {
  const originalQuery = pool.query;
  const queries = [];
  let responseBody;
  const vehicleRows = [
    { vehiculo_id: 17, placa: "GSK-2228", reservas: 6 },
  ];

  pool.query = async (query) => {
    const sql = String(query).replace(/\s+/g, " ").trim();
    queries.push(sql);

    if (sql.includes("AS total_reservas") && sql.includes("FROM reservas")) {
      return {
        rows: [{
          ingresos: "3000",
          total_reservas: 19,
          pendientes: 0,
          confirmadas: 0,
          en_curso: 0,
          finalizadas: 0,
          canceladas: 0,
          pasajeros: 0,
        }],
      };
    }
    if (sql.includes("SELECT estado, COUNT(*)::int AS total")) return { rows: [] };
    if (sql.includes("JOIN vehiculos v ON v.id = r.vehiculo_id") && sql.includes("LIMIT 1")) {
      return { rows: vehicleRows };
    }
    if (sql.includes("FROM vehiculos v JOIN mantenimiento_vehiculos m")) return { rows: [] };
    if (sql.includes("AS total_gastos")) return { rows: [{ total_gastos: "500" }] };
    if (sql.includes("FROM vehiculos WHERE activo=true")) return { rows: [{ total: 0 }] };
    if (sql.includes("FROM conductores WHERE estado='disponible'")) return { rows: [{ total: 0 }] };
    if (sql.includes("FROM usuarios WHERE rol='cliente'")) return { rows: [{ total: 0 }] };
    if (sql.includes("WITH meses AS")) return { rows: [] };

    assert.fail(`Consulta inesperada del dashboard: ${sql}`);
  };

  const response = {
    json(body) {
      responseBody = body;
      return this;
    },
    status(code) {
      assert.equal(code, 200);
      return this;
    },
  };

  try {
    await getDashboardData({ query: {} }, response);
  } finally {
    pool.query = originalQuery;
  }

  const vehicleQuery = queries.find((query) =>
    query.includes("JOIN vehiculos v ON v.id = r.vehiculo_id") && query.includes("LIMIT 1")
  );
  assert.match(vehicleQuery, /COUNT\(\*\)::int AS reservas/);
  assert.match(vehicleQuery, /r\.estado <> 'cancelada'/);
  assert.match(vehicleQuery, /GROUP BY r\.vehiculo_id/);
  assert.match(vehicleQuery, /ORDER BY reservas DESC, v\.placa ASC\s+LIMIT 1/);
  assert.doesNotMatch(vehicleQuery, /monto_pagado|mantenimiento_vehiculos|ingresos|gasto|ganancias|activo = true/);
  assert.equal(responseBody.vehiculos.length, 1);
  assert.equal(responseBody.vehiculoMasUsado.placa, "GSK-2228");
  assert.deepEqual(responseBody.vehiculoMasUsado, { vehiculo_id: 17, placa: "GSK-2228", reservas: 6 });
});
