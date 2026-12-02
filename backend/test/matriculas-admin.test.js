const assert = require("node:assert/strict");
const test = require("node:test");

let state;

const client = {
  async query(sql, params = []) {
    const query = sql.replace(/\s+/g, " ").trim().toLowerCase();
    state.queries.push({ query, params });
    if (["begin", "commit", "rollback"].includes(query)) return { rows: [], rowCount: 0 };
    if (query.startsWith("select id, placa from vehiculos")) {
      return state.vehicle ? { rows: [state.vehicle], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (query.startsWith("select id from matricula_registros")) {
      return state.duplicate ? { rows: [{ id: 8 }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (query.startsWith("insert into matricula_registros")) {
      return { rows: [{ id: 91, vehiculo_id: params[0], fecha_matricula: params[1] }], rowCount: 1 };
    }
    if (query.startsWith("select mr.id, mr.vehiculo_id, mr.estado")) {
      return state.record ? { rows: [state.record], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (query.startsWith("select fecha_matricula from matricula_registros")) {
      return { rows: state.previousDate ? [{ fecha_matricula: state.previousDate }] : [], rowCount: state.previousDate ? 1 : 0 };
    }
    return { rows: [], rowCount: 1 };
  },
  release() {},
};

const pool = {
  connect: async () => client,
  async query(sql, params = []) {
    const query = sql.replace(/\s+/g, " ").trim().toLowerCase();
    state.queries.push({ query, params });
    if (query.startsWith("select digito, mes from matricula_calendario")) {
      return { rows: [{ digito: 6, mes: new Date().getMonth() + 1 }], rowCount: 1 };
    }
    if (query.startsWith("select v.id, v.placa, v.modelo, v.tipo")) {
      return {
        rows: [{
          id: 5, placa: "ABC-1236", modelo: "Van", tipo: "van",
          matricula_registro_id: 3,
          fecha_matricula: `${new Date().getFullYear() - 1}-01-10`,
        }],
        rowCount: 1,
      };
    }
    if (query.startsWith("insert into matricula_avisos")) {
      const key = params.join(":");
      if (state.noticeKeys.has(key)) return { rows: [], rowCount: 0 };
      state.noticeKeys.add(key);
      return { rows: [{ id: 1 }], rowCount: 1 };
    }
    if (query.startsWith("select id from usuarios")) {
      return { rows: [{ id: 11 }], rowCount: 1 };
    }
    if (query.startsWith("insert into mensajes_comunicacion")) {
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected query: ${query}`);
  },
};
const installMock = (specifier, exports) => {
  const id = require.resolve(specifier);
  require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
};
installMock("../dist/config/db", pool);
installMock("../dist/config/notificaciones", { async notificarAdmins() {} });

const {
  anularMatricula,
  computeEstado,
  marcarMatriculado,
  parseLocalDate,
  procesarAvisosMatricula,
} = require("../dist/controllers/admin/matriculas.admin.controller");

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const setup = (overrides = {}) => {
  state = {
    queries: [],
    vehicle: { id: 5, placa: "ABC-1236" },
    duplicate: false,
    record: { id: 91, vehiculo_id: 5, estado: "registrada" },
    previousDate: "2025-07-10",
    noticeKeys: new Set(),
    ...overrides,
  };
};

test("calcula estado pendiente, próximo y atrasado usando el mes de la placa", () => {
  const calendar = { 6: 7 };
  const vehicle = { id: 5, placa: "ABC-1236", fecha_matricula: "2025-07-10" };
  assert.equal(computeEstado(vehicle, calendar, new Date(2026, 6, 1)).estado, "pendiente");
  assert.equal(computeEstado(vehicle, calendar, new Date(2026, 7, 1)).estado, "vencido");
  assert.equal(computeEstado(vehicle, calendar, new Date(2026, 5, 1)).estado, "proximo");
});

test("una matrícula registrada en el año desplaza el siguiente ciclo anual", () => {
  const item = computeEstado(
    { id: 5, placa: "ABC-1236", fecha_matricula: "2026-01-10" },
    { 6: 7 },
    new Date(2026, 6, 1)
  );
  assert.equal(item.estado, "al_dia");
  assert.equal(item.target_year, 2027);
  assert.equal(item.registrada_este_anio, true);
});

test("rechaza fechas inexistentes en la validación del calendario", () => {
  assert.equal(parseLocalDate("2026-02-30"), null);
  assert.equal(parseLocalDate("2026-02-28").getDate(), 28);
});

test("registra una matrícula dentro de una transacción e impide duplicarla el mismo año", async (t) => {
  await t.test("registra cuando no existe una matrícula del año", async () => {
    setup();
    const res = response();
    await marcarMatriculado({
      params: { vehiculoId: "5" },
      user: { id: 11 },
      body: { fecha: "2026-07-12" },
    }, res);

    assert.equal(res.statusCode, 200);
    assert.ok(state.queries.some(({ query }) => query.startsWith("insert into matricula_registros")));
    assert.ok(state.queries.some(({ query }) => query === "commit"));
    assert.equal(state.queries.some(({ query }) => query.startsWith("delete from matricula_registros")), false);
  });

  await t.test("rechaza un segundo registro para el mismo año", async () => {
    setup({ duplicate: true });
    const res = response();
    await marcarMatriculado({
      params: { vehiculoId: "5" },
      user: { id: 11 },
      body: { fecha: "2026-07-12" },
    }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /anúlalo si fue un error/i);
    assert.equal(state.queries.some(({ query }) => query.startsWith("insert into matricula_registros")), false);
    assert.ok(state.queries.some(({ query }) => query === "rollback"));
  });
});

test("anula el registro con motivo y restaura la fecha válida anterior sin borrar historial", async () => {
  setup();
  const res = response();
  await anularMatricula({
    params: { registroId: "91" },
    user: { id: 11 },
    body: { motivo: "Registro por error" },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.ok(state.queries.some(({ query }) => query.startsWith("update matricula_registros")));
  assert.ok(state.queries.some(({ query }) => query.startsWith("update vehiculos set fecha_matricula")));
  assert.equal(state.queries.some(({ query }) => query.startsWith("delete from matricula_registros")), false);
  assert.ok(state.queries.some(({ query }) => query === "commit"));
});

test("rechaza motivo incompleto al anular sin consultar la base", async () => {
  setup();
  const res = response();
  await anularMatricula({
    params: { registroId: "91" },
    user: { id: 11 },
    body: { motivo: "mal" },
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(state.queries.length, 0);
});

test("procesa avisos de matrícula en segundo plano y evita notificaciones duplicadas", async () => {
  setup();
  await procesarAvisosMatricula();
  await procesarAvisosMatricula();

  const alertInserts = state.queries.filter(({ query }) => query.startsWith("insert into matricula_avisos"));
  const notificationInserts = state.queries.filter(({ query }) => query.startsWith("insert into mensajes_comunicacion"));
  assert.equal(alertInserts.length, 2);
  assert.equal(alertInserts[0].params[2], "pendiente");
  assert.equal(notificationInserts.length, 1);
  assert.match(notificationInserts[0].params[1], /PENDIENTE/);
});
