const assert = require("node:assert/strict");
const test = require("node:test");

const queries = [];
const welcomeEmails = [];

const pool = {
  async query(sql, params = []) {
    const query = sql.replace(/\s+/g, " ").trim().toLowerCase();
    queries.push({ query, params });
    if (query.startsWith("select id from usuarios where lower(email)")) {
      return { rows: [], rowCount: 0 };
    }
    if (query.startsWith("select u.id, u.nombre, u.email")) {
      return {
        rows: [{ id: 501, nombre: "Conductor activo", email: "activo@example.invalid" }],
        rowCount: 1,
      };
    }
    if (query.startsWith("insert into usuarios")) {
      return {
        rows: [{
          id: 501,
          nombre: params[0],
          email: params[1],
          rol: "vehiculo",
          telefono: params[3],
          imagen_url: params[4],
          activo: true,
        }],
        rowCount: 1,
      };
    }
    if (query.startsWith("insert into conductores")) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected query: ${query}`);
  },
};

const installMock = (specifier, exports) => {
  const id = require.resolve(specifier);
  require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
};

installMock("../dist/config/db", pool);
installMock("bcrypt", { async hash() { return "hashed-password"; } });
installMock("../dist/config/anonymizeUser", { async anonymizeUser() {} });
installMock("../dist/config/usuarioMailer", {
  async enviarCorreoBienvenidaConductor(details) {
    welcomeEmails.push({ details, queryCount: queries.length });
  },
});

const {
  listarConductores,
  registrarConductor,
} = require("../dist/controllers/admin/vehiculos-conductores.admin.controller");

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("al registrar un conductor, envía bienvenida después de crear su perfil", async () => {
  queries.length = 0;
  welcomeEmails.length = 0;
  const res = response();

  await registrarConductor({
    body: {
      nombre: "Luis Conductor",
      email: "luis@example.invalid",
      password: "secure-password",
      telefono: "0991234567",
      licencia: "LIC-501",
    },
  }, res);

  assert.equal(res.statusCode, 201);
  assert.equal(welcomeEmails.length, 1);
  assert.deepEqual(welcomeEmails[0].details, { email: "luis@example.invalid", nombre: "Luis Conductor" });
  assert.equal(welcomeEmails[0].queryCount, 3);
  assert.deepEqual(queries.map(({ query }) => query.startsWith("insert into")), [false, true, true]);
});

test("el listado puede excluir conductores inactivos para opciones de asignación", async () => {
  queries.length = 0;
  const res = response();

  await listarConductores({ query: { solo_activos: "true" } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, [{ id: 501, nombre: "Conductor activo", email: "activo@example.invalid" }]);
  assert.deepEqual(queries[0].params, [true]);
  assert.match(queries[0].query, /u\.activo = true/);
  assert.match(queries[0].query, /coalesce\(c\.estado, ''\) <> 'inactivo'/);
});
