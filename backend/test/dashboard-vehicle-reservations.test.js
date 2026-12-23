const test = require("node:test");
const assert = require("node:assert/strict");

process.env.DB_USER = process.env.DB_USER || "postgres";
process.env.DB_HOST = process.env.DB_HOST || "localhost";
process.env.DB_NAME = process.env.DB_NAME || "turesma_db";
process.env.DB_PASSWORD = process.env.DB_PASSWORD || "test";
process.env.DB_PORT = process.env.DB_PORT || "5432";

const pool = require("../dist/config/db");
const { getDashboardData } = require("../dist/controllers/admin/dashboard.admin.controller");

test("agrupa todas las reservas no canceladas por vehículo e incluye las no asignadas", async () => {
  const originalQuery = pool.query;
  const queries = [];
  let responseBody;
  const vehicleRows = [
    { vehiculo_id: null, placa: "Sin vehículo asignado", ingresos: "1000", gasto: "0", ganancias: "1000", reservas: 8 },
    { vehiculo_id: 17, placa: "GSK-2228", ingresos: "1300", gasto: "100", ganancias: "1200", reservas: 6 },
    { vehiculo_id: 23, placa: "MAA-3716", ingresos: "700", gasto: "400", ganancias: "300", reservas: 5 },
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
    if (sql.includes("WITH reservas_por_vehiculo AS")) {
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
    query.includes("WITH reservas_por_vehiculo AS")
  );
  assert.match(vehicleQuery, /COUNT\(\*\) FILTER \(WHERE r\.estado <> 'cancelada'\)/);
  assert.match(vehicleQuery, /GROUP BY r\.vehiculo_id/);
  assert.match(vehicleQuery, /LEFT JOIN mantenimiento_por_vehiculo/);
  assert.match(vehicleQuery, /UNION ALL/);
  assert.match(vehicleQuery, /WHERE NOT EXISTS/);
  assert.doesNotMatch(vehicleQuery, /FULL OUTER JOIN|IS NOT DISTINCT FROM/);
  assert.doesNotMatch(vehicleQuery, /v\.activo = true|LIMIT 8|BETWEEN/);
  assert.equal(responseBody.vehiculos.length, 3);
  assert.equal(responseBody.vehiculoMasUsado.placa, "GSK-2228");
  assert.ok(responseBody.vehiculos.some((vehicle) => vehicle.vehiculo_id === null));
  assert.equal(responseBody.vehiculos.reduce((total, vehicle) => total + Number(vehicle.ingresos), 0), responseBody.kpi.ingresos);
  assert.equal(responseBody.vehiculos.reduce((total, vehicle) => total + Number(vehicle.gasto), 0), responseBody.kpi.gastos);
  assert.equal(responseBody.vehiculos.reduce((total, vehicle) => total + Number(vehicle.ganancias), 0), responseBody.kpi.ganancias);
});
