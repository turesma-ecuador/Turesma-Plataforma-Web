const assert = require("node:assert/strict");
const test = require("node:test");

const normalize = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();
let state;

const client = {
  async query(sql, params = []) {
    const query = normalize(sql);
    state.queries.push({ query, params });
    if (["begin", "commit", "rollback"].includes(query)) return { rows: [], rowCount: 0 };
    if (query.startsWith("select id, usuario_id, estado, total, coalesce(monto_pagado, 0) as monto_pagado from reservas")) {
      if (!state.reservation || state.reservation.id !== Number(params[0])
        || state.reservation.usuario_id !== Number(params[1])) return { rows: [], rowCount: 0 };
      return { rows: [{ ...state.reservation }], rowCount: 1 };
    }
    if (query.startsWith("select id from pagos_reserva where reserva_id = $1 and estado = 'pendiente'")) {
      const pending = state.payments.find(payment =>
        payment.reserva_id === Number(params[0]) && payment.estado === "pendiente"
      );
      return { rows: pending ? [{ id: pending.id }] : [], rowCount: pending ? 1 : 0 };
    }
    if (query.startsWith("insert into pagos_reserva")) {
      const payment = {
        id: state.payments.length + 1,
        reserva_id: Number(params[0]),
        usuario_id: Number(params[1]),
        monto: Number(params[2]),
        metodo: params[3],
        comprobante_url: params[4],
        estado: "pendiente",
      };
      state.payments.push(payment);
      return { rows: [{ ...payment }], rowCount: 1 };
    }
    throw new Error(`Unexpected query: ${query}`);
  },
  release() {},
};

const pool = { connect: async () => client };
const installMock = (specifier, exports) => {
  const id = require.resolve(specifier);
  require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
};

installMock("../dist/config/db", pool);
installMock("../dist/config/notificaciones", {
  async notificarAdminsPorReserva(...args) { state.notifications.push(args); },
  async crearNotificacion() {},
});
installMock("../dist/config/reservaMailer", { async notificarClienteReserva() {} });
installMock("../dist/config/payphone", {
  async createPayphonePayment() { return {}; },
  async confirmPayphonePayment() { return {}; },
});
installMock("../dist/config/reciboPago", {
  async obtenerPagoAprobado() { return null; },
  async enviarReciboPago() {},
});
installMock("../dist/config/sriFacturacion", { async obtenerFactura() {} });
installMock("../dist/config/ordenCompra", {
  async buildOrdenCompraDataDeReserva() { return null; },
  async generarOrdenCompraPDF() { return Buffer.alloc(0); },
});
installMock("../dist/config/comprobanteAcceso", { crearUrlAccesoComprobante() { return null; } });
installMock("../dist/config/proforma", {
  async buildProformaDataDeReserva() { return null; },
  async generarProformaPDF() { return Buffer.alloc(0); },
});
installMock("../dist/config/requerimientosDespacho", { async prepararDespachoRequerimiento() {} });
installMock("../dist/config/storage", { resolveStoredUploadPath() { return null; } });
installMock("../dist/controllers/cambios-destino.controller", { async aplicarCambioDestinoTrasPago() {} });

const { crearPagoReserva } = require("../dist/controllers/pagos.controller");

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const setup = ({ reservationState = "pendiente_pago", ownerId = 7, paid = 0 } = {}) => {
  state = {
    reservation: {
      id: 17,
      usuario_id: ownerId,
      estado: reservationState,
      total: 100,
      monto_pagado: paid,
    },
    payments: [],
    queries: [],
    notifications: [],
  };
};

const makeRequest = ({ userId = 7, reservationId = "17", body = {} } = {}) => ({
  user: userId == null ? undefined : { id: userId },
  params: { id: reservationId },
  body: { monto: 100, metodo: "transferencia", comprobante_url: "/api/usuarios/comprobantes/comprobante-prueba.jpg", ...body },
});

test("registra un comprobante válido dentro de una transacción y notifica a administración", async () => {
  setup();
  const res = response();
  await crearPagoReserva(makeRequest(), res);

  assert.equal(res.statusCode, 201);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].estado, "pendiente");
  assert.equal(state.payments[0].metodo, "transferencia");
  assert.ok(state.queries.some(({ query }) => query === "begin"));
  assert.ok(state.queries.some(({ query }) => query === "commit"));
  assert.equal(state.notifications.length, 1);
});

test("acepta el método link_pago cuando incluye comprobante", async () => {
  setup();
  const res = response();
  await crearPagoReserva(makeRequest({ body: { metodo: "link_pago" } }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(state.payments[0].metodo, "link_pago");
});

test("permite volver a enviar comprobante después de que el anterior fue rechazado", async () => {
  setup();
  state.payments.push({
    id: 9, reserva_id: 17, usuario_id: 7, monto: 100, metodo: "transferencia",
    comprobante_url: "/comprobante-anterior.jpg", estado: "rechazado",
  });
  const res = response();
  await crearPagoReserva(makeRequest(), res);

  assert.equal(res.statusCode, 201);
  assert.equal(state.payments.filter(payment => payment.estado === "pendiente").length, 1);
  assert.equal(state.payments.length, 2);
});

test("no acepta un segundo comprobante mientras el primero sigue pendiente", async () => {
  setup();
  state.payments.push({
    id: 9, reserva_id: 17, usuario_id: 7, monto: 100, metodo: "transferencia",
    comprobante_url: "/comprobante-pendiente.jpg", estado: "pendiente",
  });
  const res = response();
  await crearPagoReserva(makeRequest(), res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /ya hay un comprobante pendiente/i);
  assert.equal(state.payments.length, 1);
  assert.equal(state.queries.some(({ query }) => query.startsWith("insert into pagos_reserva")), false);
  assert.ok(state.queries.some(({ query }) => query === "rollback"));
});

test("rechaza datos de pago incompletos o métodos que no presentan comprobante", async (t) => {
  const cases = [
    ["sin sesión", { userId: null }, /no autenticado/i],
    ["id de reserva inválido", { reservationId: "0" }, /id de reserva inválido/i],
    ["monto cero", { body: { monto: 0 } }, /monto válido/i],
    ["monto negativo", { body: { monto: -1 } }, /monto válido/i],
    ["monto no numérico", { body: { monto: "incorrecto" } }, /monto válido/i],
    ["más de dos decimales", { body: { monto: 100.005 } }, /dos decimales/i],
    ["método PayPhone por ruta de comprobante", { body: { metodo: "payphone", comprobante_url: "" } }, /método de pago inválido/i],
    ["método desconocido", { body: { metodo: "efectivo" } }, /método de pago inválido/i],
    ["sin imagen", { body: { comprobante_url: "" } }, /adjuntar una imagen/i],
  ];

  for (const [name, overrides, expectedError] of cases) {
    await t.test(name, async () => {
      setup();
      const res = response();
      await crearPagoReserva(makeRequest(overrides), res);
      assert.equal(res.statusCode, name === "sin sesión" ? 401 : 400);
      assert.match(res.body.error, expectedError);
      assert.equal(state.queries.some(({ query }) => query.startsWith("insert into pagos_reserva")), false);
    });
  }
});

test("solo el titular puede enviar el comprobante y la reserva debe admitir pagos", async (t) => {
  const cases = [
    ["reserva de otro cliente", { ownerId: 99, reservationState: "pendiente_pago" }, { userId: 7 }, 404],
    ["reserva cancelada", { ownerId: 7, reservationState: "cancelada" }, {}, 400],
    ["reserva finalizada", { ownerId: 7, reservationState: "finalizada" }, {}, 400],
  ];

  for (const [name, fixture, request, statusCode] of cases) {
    await t.test(name, async () => {
      setup(fixture);
      const res = response();
      await crearPagoReserva(makeRequest(request), res);
      assert.equal(res.statusCode, statusCode);
      assert.equal(state.payments.length, 0);
      assert.equal(state.queries.some(({ query }) => query.startsWith("insert into pagos_reserva")), false);
    });
  }
});

test("requiere pagar el saldo dentro de la tolerancia de un centavo", async (t) => {
  const cases = [
    ["monto insuficiente", 79.98, /debes pagar el total pendiente/i],
    ["monto superior", 80.02, /no puede superar el saldo/i],
  ];

  for (const [name, amount, expectedError] of cases) {
    await t.test(name, async () => {
      setup({ paid: 20 });
      const res = response();
      await crearPagoReserva(makeRequest({ body: { monto: amount } }), res);
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, expectedError);
      assert.equal(state.payments.length, 0);
      assert.ok(state.queries.some(({ query }) => query === "rollback"));
    });
  }
});

test("acepta únicamente la tolerancia configurada de un centavo alrededor del saldo", async (t) => {
  for (const amount of [79.99, 80.01]) {
    await t.test(`monto ${amount.toFixed(2)}`, async () => {
      setup({ paid: 20 });
      const res = response();
      await crearPagoReserva(makeRequest({ body: { monto: amount } }), res);
      assert.equal(res.statusCode, 201);
      assert.equal(state.payments[0].monto, amount);
    });
  }
});
