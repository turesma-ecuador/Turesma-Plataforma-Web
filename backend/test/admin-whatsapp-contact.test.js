const assert = require("node:assert/strict");
const test = require("node:test");

let queryHandler;
const pool = {
  query(sql, params) {
    return queryHandler(sql, params);
  },
};

const dbId = require.resolve("../dist/config/db");
require.cache[dbId] = {
  id: dbId,
  filename: dbId,
  loaded: true,
  exports: pool,
  children: [],
  paths: [],
};

const { editarUsuarioAdmin } = require("../dist/controllers/admin/usuarios.admin.controller");
const { listarMisReservas } = require("../dist/controllers/usuarios.controller");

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

test("guarda el WhatsApp laboral separado del teléfono personal del administrador", async () => {
  const calls = [];
  queryHandler = async (sql, params) => {
    calls.push({ sql, params });
    if (/^SELECT id, nombre, email, rol, activo/i.test(sql)) {
      return {
        rowCount: 1,
        rows: [{
          id: 8,
          nombre: "Kevin",
          email: "kevin@example.com",
          rol: "admin",
          activo: true,
          password_hash: "hash",
          whatsapp_laboral: null,
        }],
      };
    }
    return {
      rowCount: 1,
      rows: [{ id: 8, whatsapp_laboral: "099 086 1287" }],
    };
  };
  const res = response();

  await editarUsuarioAdmin({
    params: { id: "8" },
    body: { nombre: "Kevin", email: "kevin@example.com", whatsapp_laboral: "099 086 1287" },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.match(calls[1].sql, /whatsapp_laboral = CASE WHEN \$8::boolean THEN \$9/);
  assert.equal(calls[1].params[4], null);
  assert.equal(calls[1].params[7], true);
  assert.equal(calls[1].params[8], "099 086 1287");
});

test("incluye en las reservas del cliente el WhatsApp laboral del responsable asignado", async () => {
  queryHandler = async (sql, params) => {
    assert.match(sql, /responsable\.whatsapp_laboral[\s\S]*END AS responsable_admin_whatsapp/);
    assert.deepEqual(params, [42]);
    return {
      rowCount: 1,
      rows: [{ id: 24, responsable_admin_nombre: "Kevin", responsable_admin_whatsapp: "099 086 1287" }],
    };
  };
  const res = response();

  await listarMisReservas({ user: { id: 42 } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body[0].responsable_admin_whatsapp, "099 086 1287");
});
