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

const verificationId = require.resolve("../dist/config/emailVerification");
require.cache[verificationId] = {
  id: verificationId,
  filename: verificationId,
  loaded: true,
  exports: {
    createEmailVerification: async () => {},
    createEmailVerificationToken: async () => {},
    sendEmailVerification: async () => {},
  },
  children: [],
  paths: [],
};

const {
  crearUsuarioAdmin,
  editarUsuarioAdmin,
} = require("../dist/controllers/admin/usuarios.admin.controller");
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

test("al crear un administrador usa su teléfono como WhatsApp de contacto", async () => {
  const calls = [];
  queryHandler = async (sql, params) => {
    calls.push({ sql, params });
    if (/SELECT rol FROM catalogo_roles_alias/i.test(sql)) {
      return { rowCount: 1, rows: [{ rol: "admin" }] };
    }
    if (/SELECT id FROM usuarios WHERE LOWER\(email\)/i.test(sql)) {
      return { rowCount: 0, rows: [] };
    }
    if (/INSERT INTO usuarios/i.test(sql)) {
      return {
        rowCount: 1,
        rows: [{ id: 8, nombre: "Kevin", email: "kevin@example.com", telefono: "099 086 1287" }],
      };
    }
    throw new Error(`Consulta inesperada: ${sql}`);
  };
  const res = response();

  await crearUsuarioAdmin({
    body: {
      nombre: "Kevin",
      email: "kevin@example.com",
      password: "example-password",
      rol: "admin",
      telefono: "099 086 1287",
    },
  }, res);

  assert.equal(res.statusCode, 201);
  const insert = calls.find(({ sql }) => /INSERT INTO usuarios/i.test(sql));
  assert.ok(insert);
  assert.equal(insert.params[6], "099 086 1287");
  assert.equal(insert.params[7], "099 086 1287");
});

test("sincroniza el WhatsApp laboral del administrador con su teléfono de contacto", async () => {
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
          telefono: "099 086 1287",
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
    body: { nombre: "Kevin", email: "kevin@example.com", telefono: "099 086 1287" },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.match(calls[0].sql, /telefono, whatsapp_laboral from usuarios/i);
  assert.match(calls[1].sql, /whatsapp_laboral = CASE WHEN \$8::boolean THEN \$9/);
  assert.equal(calls[1].params[4], "099 086 1287");
  assert.equal(calls[1].params[7], true);
  assert.equal(calls[1].params[8], "099 086 1287");
});

test("incluye en las reservas del cliente el WhatsApp laboral del responsable asignado", async () => {
  queryHandler = async (sql, params) => {
    assert.match(sql, /COALESCE\(NULLIF\(responsable\.telefono, ''\), responsable\.whatsapp_laboral\)[\s\S]*END AS responsable_admin_whatsapp/);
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
