const assert = require("node:assert/strict");
const test = require("node:test");

const calls = [];
const admins = new Map([
  [1, { id: 1, nombre: "Ana" }],
  [2, { id: 2, nombre: "Luis" }],
]);
let cotizacion = {
  id: 19,
  estado: "pendiente",
  reserva_id: null,
  responsable_admin_id: null,
};
let locked = false;
const lockWaiters = [];

const acquire = async () => {
  if (!locked) {
    locked = true;
    return;
  }
  await new Promise(resolve => lockWaiters.push(resolve));
};

const releaseLock = () => {
  const next = lockWaiters.shift();
  if (next) next();
  else locked = false;
};

const createClient = () => {
  let ownsLock = false;
  return {
    async query(sql, params = []) {
      const query = sql.replace(/\s+/g, " ").trim().toLowerCase();
      calls.push({ query, params });
      if (query === "begin") return { rows: [], rowCount: 0 };
      if (query === "commit" || query === "rollback") {
        if (ownsLock) {
          ownsLock = false;
          releaseLock();
        }
        return { rows: [], rowCount: 0 };
      }
      if (query.startsWith("select id, nombre from usuarios")) {
        const admin = admins.get(Number(params[0]));
        return { rows: admin ? [admin] : [], rowCount: admin ? 1 : 0 };
      }
      if (query.startsWith("select id, estado, reserva_id, responsable_admin_id from cotizaciones")) {
        await acquire();
        ownsLock = true;
        return { rows: [{ ...cotizacion }], rowCount: 1 };
      }
      if (query.startsWith("select nombre from usuarios")) {
        const admin = admins.get(Number(params[0]));
        return { rows: admin ? [{ nombre: admin.nombre }] : [], rowCount: admin ? 1 : 0 };
      }
      if (query.startsWith("update cotizaciones")) {
        const [targetId] = params;
        if (query.includes("responsable_admin_id is null") && cotizacion.responsable_admin_id !== null) {
          return { rows: [], rowCount: 0 };
        }
        cotizacion = { ...cotizacion, responsable_admin_id: Number(targetId) };
        return { rows: [{ id: cotizacion.id, reserva_id: cotizacion.reserva_id }], rowCount: 1 };
      }
      if (query.startsWith("insert into asignaciones_comerciales_historial")) {
        return { rows: [], rowCount: 1 };
      }
      if (query.startsWith("update reservas set responsable_admin_id")) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected query: ${query}`);
    },
    release() {},
  };
};

const pool = {
  async connect() {
    return createClient();
  },
  async query(sql, params = []) {
    const query = sql.replace(/\s+/g, " ").trim().toLowerCase();
    calls.push({ query, params });
    throw new Error(`Unexpected pool query: ${query}`);
  },
};

const dbId = require.resolve("../dist/config/db");
require.cache[dbId] = { id: dbId, filename: dbId, loaded: true, exports: pool, children: [], paths: [] };
const notificationsId = require.resolve("../dist/config/notificaciones");
require.cache[notificationsId] = {
  id: notificationsId,
  filename: notificationsId,
  loaded: true,
  exports: { async crearNotificacion() { return true; } },
  children: [],
  paths: [],
};
const { crearControladorAsignacion } = require("../dist/controllers/admin/casos-responsables.admin.controller");
const { tomar } = crearControladorAsignacion("cotizacion");

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("dos administradores que toman la misma cotización se resuelven de forma atómica", async () => {
  cotizacion = { id: 19, estado: "pendiente", reserva_id: null, responsable_admin_id: null };
  calls.length = 0;
  const first = response();
  const second = response();

  await Promise.all([
    tomar({ params: { id: "19" }, user: { id: 1 } }, first),
    tomar({ params: { id: "19" }, user: { id: 2 } }, second),
  ]);

  assert.deepEqual([first.statusCode, second.statusCode].sort(), [200, 409]);
  assert.ok([1, 2].includes(cotizacion.responsable_admin_id));
  assert.equal(calls.filter(call => call.query.includes("for update")).length, 2);
  assert.equal(calls.filter(call => call.query.startsWith("insert into asignaciones_comerciales_historial")).length, 1);
  assert.ok(calls.some(call => call.query.includes("responsable_admin_id is null")));
});

test("reasignar guarda el nuevo responsable y propaga el cambio a la reserva existente", async () => {
  cotizacion = { id: 19, estado: "aprobada", reserva_id: 501, responsable_admin_id: 1 };
  calls.length = 0;
  const res = response();
  const { reasignar } = crearControladorAsignacion("cotizacion");

  await reasignar({ params: { id: "19" }, user: { id: 1 }, body: { admin_id: 2 } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(cotizacion.responsable_admin_id, 2);
  assert.ok(calls.some(call => call.query.startsWith("update reservas set responsable_admin_id") && call.params[0] === 2 && call.params[1] === 501));
  assert.ok(calls.some(call => call.query.startsWith("insert into asignaciones_comerciales_historial") && call.params[2] === 1 && call.params[3] === 2));
});
