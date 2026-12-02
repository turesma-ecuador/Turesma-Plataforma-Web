const assert = require("node:assert/strict");
const test = require("node:test");

const normalize = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();
let state;

const client = {
  async query(sql, params = []) {
    const query = normalize(sql);
    state.queries.push({ query, params });
    if (["begin", "commit", "rollback"].includes(query)) return { rows: [], rowCount: 0 };

    if (query.startsWith("select * from pagos_reserva where id = $1 limit 1")) {
      return state.payment && Number(params[0]) === state.payment.id
        ? { rows: [{ ...state.payment }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (query.startsWith("update pagos_reserva set estado = 'rechazado'")) {
      if (state.concurrentPaymentState) state.payment.estado = state.concurrentPaymentState;
      if (state.payment.estado !== "pendiente") return { rows: [], rowCount: 0 };
      state.payment.estado = "rechazado";
      state.payment.notas_admin = params[0];
      return { rows: [{ id: state.payment.id }], rowCount: 1 };
    }
    if (query.startsWith("update pagos_reserva set estado = 'aprobado'")) {
      if (state.concurrentPaymentState) state.payment.estado = state.concurrentPaymentState;
      if (state.payment.estado !== "pendiente") return { rows: [], rowCount: 0 };
      state.payment.estado = "aprobado";
      return { rows: [{ id: state.payment.id }], rowCount: 1 };
    }
    if (query.startsWith("select total, estado, conductor_id, origen, destino from reservas where id = $1")) {
      return { rows: [{ ...state.reservation }], rowCount: state.reservation ? 1 : 0 };
    }
    if (query.startsWith("select p.id, p.reserva_id, p.usuario_id, p.monto, p.estado, r.total, r.estado as reserva_estado")) {
      if (!state.payment || Number(params[0]) !== state.payment.id) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          ...state.payment,
          total: state.reservation.total,
          reserva_estado: state.reservation.estado,
          estado_operativo: state.reservation.estado_operativo || null,
        }],
        rowCount: 1,
      };
    }
    if (query.startsWith("select id from operaciones")) {
      return state.operations.some(operation => ["en_curso", "completada"].includes(operation.estado))
        ? { rows: [{ id: state.operations.find(operation => ["en_curso", "completada"].includes(operation.estado)).id }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (query.startsWith("select id from reserva_historial")) {
      return state.driverStarted ? { rows: [{ id: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (query.startsWith("select coalesce(sum(monto), 0) as total from reembolsos_reserva where pago_id")) {
      const total = state.refunds
        .filter(refund => refund.pago_id === Number(params[0]) && ["pendiente", "completado"].includes(refund.estado))
        .reduce((sum, refund) => sum + refund.monto, 0);
      return { rows: [{ total }], rowCount: 1 };
    }
    if (query.startsWith("select coalesce((select sum(monto) from pagos_reserva where reserva_id")) {
      const approved = state.payments
        .filter(payment => payment.reserva_id === Number(params[0]) && payment.estado === "aprobado")
        .reduce((sum, payment) => sum + payment.monto, 0);
      const completed = state.refunds
        .filter(refund => refund.reserva_id === Number(params[0]) && refund.estado === "completado")
        .reduce((sum, refund) => sum + refund.monto, 0);
      const pending = state.refunds
        .filter(refund => refund.reserva_id === Number(params[0]) && refund.estado === "pendiente")
        .reduce((sum, refund) => sum + refund.monto, 0);
      if (query.includes("as suma")) return { rows: [{ suma: approved - completed, reembolsado: completed }], rowCount: 1 };
      if (query.includes("as pendiente")) return { rows: [{ neto: approved - completed, pendiente: pending }], rowCount: 1 };
      return { rows: [{ neto: approved - completed, devuelto: completed }], rowCount: 1 };
    }
    if (query.startsWith("insert into reembolsos_reserva")) {
      const refund = {
        id: state.refunds.length + 1,
        pago_id: Number(params[0]),
        reserva_id: Number(params[1]),
        monto: Number(params[2]),
        motivo: params[3],
        referencia_externa: null,
        estado: "pendiente",
      };
      state.refunds.push(refund);
      return { rows: [{ ...refund }], rowCount: 1 };
    }
    if (query.startsWith("select rr.id, rr.pago_id, rr.reserva_id, rr.monto, rr.estado")) {
      const refund = state.refunds.find(item => item.id === Number(params[0]));
      if (!refund) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          ...refund,
          usuario_id: state.payment.usuario_id,
          pago_estado: state.payment.estado,
          reserva_estado: state.reservation.estado,
          total: state.reservation.total,
        }],
        rowCount: 1,
      };
    }
    if (query.startsWith("update reembolsos_reserva set estado = 'completado'")) {
      if (state.duplicateReference) {
        const duplicateError = new Error("duplicate external refund reference");
        duplicateError.code = "23505";
        throw duplicateError;
      }
      const refund = state.refunds.find(item => item.id === Number(params[2]));
      if (refund) {
        refund.estado = "completado";
        refund.referencia_externa = params[0];
      }
      return { rows: [], rowCount: refund ? 1 : 0 };
    }
    if (query.startsWith("update reservas set monto_pagado = $1, estado_pago = $2")) {
      state.reservation.monto_pagado = Number(params[0]);
      state.reservation.estado_pago = params[1];
      state.reservationUpdates.push({ monto_pagado: Number(params[0]), estado_pago: params[1] });
      return { rows: [], rowCount: 1 };
    }
    if (query.startsWith("update reservas set monto_pagado = greatest")) {
      state.reservation.monto_pagado = Math.max(0, Math.min(Number(params[0]), Number(state.reservation.total)));
      state.reservation.estado_pago = params[1];
      state.reservationUpdates.push({ monto_pagado: state.reservation.monto_pagado, estado_pago: params[1] });
      return { rows: [], rowCount: 1 };
    }
    if (query.startsWith("update reservas set estado = 'confirmada'")) {
      state.reservation.estado = "confirmada";
      return { rows: [], rowCount: 1 };
    }
    if (query.startsWith("insert into reserva_historial")) return { rows: [], rowCount: 1 };
    if (query.startsWith("insert into operacion_historial")) {
      state.operationHistory.push({ operacion_id: Number(params[0]), estado_anterior: params[2] });
      return { rows: [], rowCount: 1 };
    }
    if (query.startsWith("update reservas set estado = 'cancelada'")) {
      state.reservation.estado = "cancelada";
      state.reservation.estado_operativo = "cancelada";
      return { rows: [], rowCount: 1 };
    }
    if (query.startsWith("with affected as (") && query.includes("update operaciones o set estado = 'cancelada'")) {
      const affected = state.operations.filter(operation => ["programada", "asignada", "incidencia"].includes(operation.estado));
      affected.forEach(operation => { operation.estado = "cancelada"; });
      return {
        rows: affected.map(operation => ({ id: operation.id, estado_anterior: "asignada" })),
        rowCount: affected.length,
      };
    }
    throw new Error(`Unexpected query: ${query}`);
  },
  release() {},
};

const pool = {
  query: (...args) => client.query(...args),
  connect: async () => client,
};

const installMock = (specifier, exports) => {
  const id = require.resolve(specifier);
  require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
};

installMock("../dist/config/db", pool);
installMock("../dist/config/notificaciones", {
  async crearNotificacion(...args) { state.notifications.push(args); },
  async usuarioIdDeConductor() { return null; },
});
installMock("../dist/config/reservaMailer", {
  async notificarClienteReserva() { state.customerNotifications += 1; },
});
installMock("../dist/config/sriFacturacion", {
  async emitirFacturaPorReserva() {},
  async obtenerFactura() {},
  async reenviarFacturaPorReserva() {},
});
installMock("../dist/config/requerimientosDespacho", {
  async prepararDespachoRequerimiento() { return null; },
});
installMock("../dist/config/storage", {
  resolveStoredUploadPath() { return null; },
});
installMock("../dist/config/comprobanteAcceso", {
  crearUrlAccesoComprobante() { return null; },
});
installMock("../dist/config/reciboPago", {
  async obtenerPagoAprobado() { return null; },
  async enviarReciboPago() {},
});
installMock("../dist/controllers/cambios-destino.controller", {
  async aplicarCambioDestinoTrasPago() {},
});

const { rechazarPago, aprobarPago, registrarReembolso, completarReembolso } =
  require("../dist/controllers/admin/pagos.admin.controller");

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const setup = ({ paymentState = "pendiente", reservationState = "pendiente_pago" } = {}) => {
  state = {
    payment: {
      id: 61,
      reserva_id: 17,
      usuario_id: 7,
      monto: 100,
      estado: paymentState,
      notas_admin: null,
    },
    payments: [],
    reservation: {
      id: 17,
      total: 100,
      estado: reservationState,
      estado_pago: "pendiente",
      monto_pagado: 0,
      conductor_id: null,
      origen: "Manta",
      destino: "Quito",
    },
    refunds: [],
    queries: [],
    notifications: [],
    reservationUpdates: [],
    operations: [],
    operationHistory: [],
    driverStarted: false,
    customerNotifications: 0,
    concurrentPaymentState: null,
    duplicateReference: false,
  };
  state.payments = [state.payment];
};

test("rechazar un comprobante no pagado no confirma la reserva ni permite aprobarlo después", async () => {
  setup();
  const rejected = response();
  await rechazarPago({
    params: { id: "61" },
    user: { id: 11 },
    body: { notas: "El comprobante no confirma el pago" },
  }, rejected);

  assert.equal(rejected.statusCode, 200);
  assert.equal(state.payment.estado, "rechazado");
  assert.equal(state.payment.notas_admin, "El comprobante no confirma el pago");
  assert.equal(state.reservation.estado, "pendiente_pago");
  assert.equal(state.reservation.estado_pago, "pendiente");
  assert.equal(state.reservation.monto_pagado, 0);
  assert.equal(state.queries.some(({ query }) => query.startsWith("update reservas")), false);
  assert.equal(state.notifications.length, 1);

  const approvalAttempt = response();
  await aprobarPago({ params: { id: "61" }, user: { id: 11 } }, approvalAttempt);
  assert.equal(approvalAttempt.statusCode, 400);
  assert.match(approvalAttempt.body.error, /ya fue revisado/i);
  assert.equal(state.payment.estado, "rechazado");
});

test("aprobar un pago parcial actualiza el saldo sin confirmar la reserva", async () => {
  setup();
  state.payment.monto = 40;
  state.payments[0].monto = 40;
  const res = response();
  await aprobarPago({ params: { id: "61" }, user: { id: 11 } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.estado_pago, "parcial");
  assert.equal(res.body.reserva_confirmada, false);
  assert.equal(state.payment.estado, "aprobado");
  assert.equal(state.reservation.monto_pagado, 40);
  assert.equal(state.reservation.estado, "pendiente_pago");
  assert.equal(state.customerNotifications, 0);
});

test("aprobar el último pago confirma la reserva una sola vez", async () => {
  setup();
  const res = response();
  await aprobarPago({ params: { id: "61" }, user: { id: 11 } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.estado_pago, "pagado");
  assert.equal(res.body.reserva_confirmada, true);
  assert.equal(state.reservation.monto_pagado, 100);
  assert.equal(state.reservation.estado_pago, "pagado");
  assert.equal(state.reservation.estado, "confirmada");
  assert.equal(state.customerNotifications, 1);
  assert.equal(state.reservationUpdates.length, 1);
});

test("un pago inexistente o ya revisado no cambia el saldo", async (t) => {
  const cases = [
    ["ID inexistente", "999", "pendiente", 404],
    ["ID inválido", "no-id", "pendiente", 400],
    ["pago ya aprobado", "61", "aprobado", 400],
    ["pago ya rechazado", "61", "rechazado", 400],
  ];
  for (const [name, id, paymentState, statusCode] of cases) {
    await t.test(name, async () => {
      setup({ paymentState });
      const res = response();
      await aprobarPago({ params: { id }, user: { id: 11 } }, res);
      assert.equal(res.statusCode, statusCode);
      assert.equal(state.reservation.estado, "pendiente_pago");
      assert.equal(state.reservationUpdates.length, 0);
    });
  }
});

test("una revisión concurrente del mismo comprobante no sobrescribe la primera decisión", async (t) => {
  for (const [action, concurrentState] of [["aprobar", "rechazado"], ["rechazar", "aprobado"]]) {
    await t.test(`${action} contra ${concurrentState}`, async () => {
      setup();
      state.concurrentPaymentState = concurrentState;
      const res = response();
      if (action === "aprobar") {
        await aprobarPago({ params: { id: "61" }, user: { id: 11 } }, res);
      } else {
        await rechazarPago({
          params: { id: "61" },
          user: { id: 11 },
          body: { notas: "Comprobante observado" },
        }, res);
      }

      assert.equal(res.statusCode, 409);
      assert.equal(state.payment.estado, concurrentState);
      assert.equal(state.reservationUpdates.length, 0);
      assert.equal(state.notifications.length, 0);
    });
  }
});

test("no registra reembolsos para comprobantes pendientes o rechazados", async (t) => {
  for (const paymentState of ["pendiente", "rechazado"]) {
    await t.test(`pago ${paymentState}`, async () => {
      setup({ paymentState, reservationState: "cancelada" });
      const res = response();
      await registrarReembolso({
        params: { id: "61" },
        user: { id: 11 },
        body: { monto: 100, motivo: "Pago no aprobado" },
      }, res);

      assert.equal(res.statusCode, 409);
      assert.match(res.body.error, /pagos aprobados/i);
      assert.equal(state.refunds.length, 0);
      assert.equal(state.queries.some(({ query }) => query.startsWith("insert into reembolsos_reserva")), false);
      assert.equal(state.notifications.length, 0);
    });
  }
});

test("responde correctamente cuando no existe el pago o la devolución", async (t) => {
  setup({ paymentState: "aprobado", reservationState: "cancelada" });
  state.payment = null;
  state.payments = [];
  const missingPayment = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 10, motivo: "Pago no encontrado" },
  }, missingPayment);
  assert.equal(missingPayment.statusCode, 404);
  assert.equal(state.refunds.length, 0);

  const missingRefund = response();
  await completarReembolso({
    params: { id: "404" },
    user: { id: 11 },
    body: { referencia_externa: "REF-404" },
  }, missingRefund);
  assert.equal(missingRefund.statusCode, 404);
});

test("requiere confirmación explícita y cancela la reserva junto con la solicitud de devolución total", async () => {
  setup({ paymentState: "aprobado", reservationState: "confirmada" });
  state.reservation.monto_pagado = 100;
  state.operations = [{ id: 91, estado: "asignada" }];
  const withoutConfirmation = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 100, motivo: "Devolución total solicitada" },
  }, withoutConfirmation);

  assert.equal(withoutConfirmation.statusCode, 409);
  assert.match(withoutConfirmation.body.error, /confirma la cancelación/i);
  assert.equal(state.refunds.length, 0);
  assert.equal(state.queries.some(({ query }) => query.startsWith("insert into reembolsos_reserva")), false);
  assert.equal(state.reservation.estado, "confirmada");

  const res = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 100, motivo: "Devolución total solicitada", cancelar_reserva: true },
  }, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.reserva_cancelada, true);
  assert.equal(state.refunds.length, 1);
  assert.equal(state.refunds[0].estado, "pendiente");
  assert.equal(state.reservation.estado, "cancelada");
  assert.equal(state.operations[0].estado, "cancelada");
  assert.deepEqual(state.operationHistory, [{ operacion_id: 91, estado_anterior: "asignada" }]);
  assert.ok(state.queries.some(({ query }) => query.startsWith("update reservas set estado = 'cancelada'")));
});

test("no cancela ni registra devolución total si el servicio ya comenzó", async () => {
  setup({ paymentState: "aprobado", reservationState: "confirmada" });
  state.reservation.monto_pagado = 100;
  state.reservation.estado_operativo = "en_curso";
  const res = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 100, motivo: "Devolución total solicitada", cancelar_reserva: true },
  }, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /ya comenzó o terminó/i);
  assert.equal(state.reservation.estado, "confirmada");
  assert.equal(state.refunds.length, 0);
});

test("reserva una devolución parcial sin afirmar que el dinero ya fue transferido", async () => {
  setup({ paymentState: "aprobado", reservationState: "confirmada" });
  state.reservation.monto_pagado = 100;
  const res = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 40, motivo: "Devolución parcial acordada" },
  }, res);

  assert.equal(res.statusCode, 201);
  assert.equal(state.refunds.length, 1);
  assert.equal(state.refunds[0].estado, "pendiente");
  assert.match(res.body.message, /No se transfirió dinero/);
  assert.equal(state.reservationUpdates.length, 0);
  assert.equal(state.notifications.length, 1);
});

test("impide comprometer el mismo saldo con solicitudes de devolución pendientes", async () => {
  setup({ paymentState: "aprobado", reservationState: "confirmada" });
  state.reservation.monto_pagado = 100;
  const first = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 40, motivo: "Primera devolución parcial" },
  }, first);
  assert.equal(first.statusCode, 201);

  const overpayment = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 61, motivo: "Excede el saldo restante" },
  }, overpayment);
  assert.equal(overpayment.statusCode, 409);
  assert.match(overpayment.body.error, /disponible para devolver/i);
  assert.equal(state.refunds.length, 1);

  const fullBalance = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 60, motivo: "Devolver todo lo restante", cancelar_reserva: true },
  }, fullBalance);
  assert.equal(fullBalance.statusCode, 201);
  assert.equal(fullBalance.body.reserva_cancelada, true);
  assert.equal(state.refunds.length, 2);
  assert.equal(state.reservation.estado, "cancelada");
});

test("completa un reembolso parcial y recalcula el saldo pagado", async () => {
  setup({ paymentState: "aprobado", reservationState: "confirmada" });
  state.reservation.monto_pagado = 100;
  const requested = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 40, motivo: "Devolución parcial acordada" },
  }, requested);
  assert.equal(requested.statusCode, 201);

  const completed = response();
  await completarReembolso({
    params: { id: "1" },
    user: { id: 11 },
    body: { referencia_externa: "BANK-REF-001" },
  }, completed);
  assert.equal(completed.statusCode, 200);
  assert.equal(state.refunds[0].estado, "completado");
  assert.equal(state.reservation.monto_pagado, 60);
  assert.equal(state.reservation.estado_pago, "parcial");
  assert.equal(state.reservationUpdates.length, 1);

  const duplicate = response();
  await completarReembolso({
    params: { id: "1" },
    user: { id: 11 },
    body: { referencia_externa: "BANK-REF-002" },
  }, duplicate);
  assert.equal(duplicate.statusCode, 409);
  assert.equal(state.reservationUpdates.length, 1);
});

test("rechaza una referencia externa duplicada sin marcar la devolución completada", async () => {
  setup({ paymentState: "aprobado", reservationState: "confirmada" });
  state.refunds.push({
    id: 1, pago_id: 61, reserva_id: 17, monto: 40,
    motivo: "Devolución parcial", estado: "pendiente", referencia_externa: null,
  });
  state.duplicateReference = true;
  const res = response();
  await completarReembolso({
    params: { id: "1" },
    user: { id: 11 },
    body: { referencia_externa: "BANK-REF-DUP" },
  }, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /ya está registrada/i);
  assert.equal(state.refunds[0].estado, "pendiente");
  assert.equal(state.reservationUpdates.length, 0);
});

test("permite devolver el total cancelado una sola vez y marca el saldo como reembolsado", async () => {
  setup({ paymentState: "aprobado", reservationState: "cancelada" });
  state.reservation.monto_pagado = 100;
  const requested = response();
  await registrarReembolso({
    params: { id: "61" },
    user: { id: 11 },
    body: { monto: 100, motivo: "Devolución total por cancelación" },
  }, requested);
  assert.equal(requested.statusCode, 201);
  assert.equal(state.refunds[0].estado, "pendiente");

  const completed = response();
  await completarReembolso({
    params: { id: "1" },
    user: { id: 11 },
    body: { referencia_externa: "BANK-REF-FULL" },
  }, completed);
  assert.equal(completed.statusCode, 200);
  assert.equal(state.refunds[0].estado, "completado");
  assert.equal(state.reservation.monto_pagado, 0);
  assert.equal(state.reservation.estado_pago, "reembolsado");

  const duplicate = response();
  await completarReembolso({
    params: { id: "1" },
    user: { id: 11 },
    body: { referencia_externa: "BANK-REF-DUP" },
  }, duplicate);
  assert.equal(duplicate.statusCode, 409);
  assert.equal(state.reservationUpdates.length, 1);
});

test("rechaza montos y referencias de devolución mal formados antes de consultar la base", async (t) => {
  const invalidCases = [
    ["monto cero", "request", { params: { id: "61" }, body: { monto: 0, motivo: "Motivo válido" } }],
    ["monto con más de dos decimales", "request", { params: { id: "61" }, body: { monto: 10.001, motivo: "Motivo válido" } }],
    ["motivo corto", "request", { params: { id: "61" }, body: { monto: 10, motivo: "no" } }],
    ["referencia corta", "complete", { params: { id: "1" }, body: { referencia_externa: "x" } }],
  ];

  for (const [name, action, req] of invalidCases) {
    await t.test(name, async () => {
      setup({ paymentState: "aprobado", reservationState: "cancelada" });
      const res = response();
      if (action === "request") {
        await registrarReembolso({ ...req, user: { id: 11 } }, res);
      } else {
        await completarReembolso({ ...req, user: { id: 11 } }, res);
      }
      assert.equal(res.statusCode, 400);
      assert.equal(state.queries.length, 0);
    });
  }
});
