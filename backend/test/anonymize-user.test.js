const assert = require("node:assert/strict");
const test = require("node:test");

const { anonymizeUser } = require("../dist/config/anonymizeUser");

const createClient = ({ id = 12, email = "same@example.com", role = "cliente" } = {}) => {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();
      queries.push({ sql: normalized, params });
      if (normalized.startsWith("select id, email, rol from usuarios")) {
        return { rows: [{ id, email, rol: role }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
};

test("anonymizes client profile while retaining reservation and payment history", async () => {
  const client = createClient();
  const result = await anonymizeUser(client, 12);

  assert.deepEqual(result, { id: 12, rol: "cliente" });
  const userUpdate = client.queries.find(({ sql }) => sql.startsWith("update usuarios"));
  assert.ok(userUpdate);
  assert.equal(userUpdate.params[1], "eliminado+12@anonimizado.invalid");
  assert.notEqual(userUpdate.params[2], "same@example.com");
  assert.ok(client.queries.some(({ sql }) => sql.includes("update operaciones")));
  assert.ok(client.queries.some(({ sql }) => sql.includes("update rutas_conductor_reportes")));
  assert.ok(client.queries.some(({ sql }) => sql.startsWith("delete from mensajes_comunicacion")));
  assert.equal(client.queries.some(({ sql }) => sql.startsWith("delete from reservas")), false);
  assert.equal(client.queries.some(({ sql }) => sql.startsWith("delete from pagos_reserva")), false);
});

test("anonymizes driver profile and releases driver-specific assignments", async () => {
  const client = createClient({ id: 42, email: "driver@example.com", role: "vehiculo" });
  await anonymizeUser(client, 42);

  assert.ok(client.queries.some(({ sql }) => sql.startsWith("update conductores")));
  assert.ok(client.queries.some(({ sql }) => sql.startsWith("update asignacion_vehiculos")));
  assert.ok(client.queries.some(({ sql }) => sql.startsWith("delete from disponibilidad_externa")));
  assert.ok(client.queries.some(({ sql }) => sql.startsWith("delete from vehiculo_ubicacion")));
  assert.equal(client.queries.some(({ sql }) => sql.startsWith("delete from reservas")), false);
  assert.equal(client.queries.some(({ sql }) => sql.startsWith("delete from pagos_reserva")), false);
});

test("returns null when the user does not exist", async () => {
  const client = {
    async query() {
      return { rows: [], rowCount: 0 };
    },
  };

  assert.equal(await anonymizeUser(client, 99), null);
});
