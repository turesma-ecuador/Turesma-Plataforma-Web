const assert = require("node:assert/strict");
const test = require("node:test");

const queries = [];
const pool = {
  async query(sql, params = []) {
    queries.push({ sql: sql.replace(/\s+/g, " ").trim().toLowerCase(), params });
    return {
      rows: [{ cotizaciones: "4", pagos: "3", verificaciones: "2", matriculas: "1" }],
      rowCount: 1,
    };
  },
};

const dbModule = require.resolve("../dist/config/db");
require.cache[dbModule] = {
  id: dbModule,
  filename: dbModule,
  loaded: true,
  exports: pool,
  children: [],
  paths: [],
};

const { getBadgesSidebar } = require("../dist/controllers/admin/inteligencia.admin.controller");

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("obtiene todos los badges del sidebar con una consulta", async () => {
  queries.length = 0;
  const res = response();

  await getBadgesSidebar({ user: { id: 8 } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    "/admin/cotizaciones": 4,
    "/admin/pagos": 3,
    "/admin/verificaciones": 2,
    "/admin/cumplimiento": 1,
  });
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].params, [8]);
  assert.match(queries[0].sql, /from pagos_reserva/);
  assert.match(queries[0].sql, /from matricula_calendario/);
});
