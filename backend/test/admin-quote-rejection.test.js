const assert = require("node:assert/strict");
const test = require("node:test");

const normalize = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();
let quote;
let queries;
let notifications;

const client = {
  async query(sql, params = []) {
    const query = normalize(sql);
    queries.push({ query, params });
    if (["begin", "commit", "rollback"].includes(query)) return { rows: [], rowCount: 0 };
    if (query.startsWith("select *, fecha_servicio::text as fecha_servicio_calendario")) {
      return {
        rows: quote ? [{
          ...quote,
          fecha_servicio_calendario: quote.fecha_servicio,
          fecha_fin_calendario: quote.fecha_fin,
          fecha_regreso_calendario: quote.fecha_regreso,
        }] : [],
        rowCount: quote ? 1 : 0,
      };
    }
    if (query.startsWith("select * from cotizaciones where id = $1 for update")) {
      return { rows: quote ? [{ ...quote }] : [], rowCount: quote ? 1 : 0 };
    }
    if (query.startsWith("select nombre from usuarios where id = $1")) {
      return { rows: [{ nombre: "Otra administradora" }], rowCount: 1 };
    }
    if (query.startsWith("insert into reservas")) return { rows: [{ id: 81 }], rowCount: 1 };
    if (query.startsWith("update cotizaciones")) {
      if (query.includes("set estado = 'aprobada'")) {
        quote.estado = "aprobada";
        quote.reserva_id = Number(params[2]);
        quote.precio_final = Number(params[0]);
        return { rows: [], rowCount: 1 };
      }
      if (!quote || !["pendiente", "negociacion"].includes(quote.estado)) return { rows: [], rowCount: 0 };
      quote.estado = "rechazada";
      quote.respuesta_admin = params[0];
      return { rows: [{ id: quote.id }], rowCount: 1 };
    }
    if (query.startsWith("insert into cotizacion_negociacion")) return { rows: [], rowCount: 1 };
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
  async crearNotificacion(...args) { notifications.push(args); },
  async notificarAdminsPorReserva() {},
});
installMock("../dist/config/pricing", {
  async getPricing() { return {}; },
  async roadDistanceKm() { return 0; },
  calculateQuote() { return { total: 0 }; },
});

const { aprobarCotizacion, rechazarCotizacion } = require("../dist/controllers/admin/cotizaciones.admin.controller");

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const setup = (estado = "pendiente", responsableAdminId = 11) => {
  quote = {
    id: 44,
    usuario_id: 7,
    responsable_admin_id: responsableAdminId,
    estado,
    fecha_servicio: "2026-12-10",
    fecha_fin: null,
    fecha_regreso: null,
    hora_salida: "11:30",
    hora_llegada_estimada: "13:30",
    hora_regreso: null,
    modalidad_servicio: "dia",
    duracion_horas: null,
    num_viajes: 1,
    duracion_estimada_minutos: 120,
    origen: "Manta",
    destino: "Quito",
    num_personas: 3,
    tipo_vehiculo: "van",
    notas: null,
    origen_lat: null,
    origen_lng: null,
    destino_lat: null,
    destino_lng: null,
    itinerario: [],
    respuesta_admin: null,
    reserva_id: estado === "aprobada" ? 81 : null,
  };
  queries = [];
  notifications = [];
};

test("rechaza una cotización no pagada con la fecha y hora vigentes, sin crear pagos ni reembolsos", async () => {
  setup("pendiente");
  const res = response();
  await rechazarCotizacion({
    params: { id: "44" },
    user: { id: 11 },
    body: { respuesta_admin: "No hay disponibilidad para la fecha solicitada" },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(quote.estado, "rechazada");
  assert.equal(quote.respuesta_admin, "No hay disponibilidad para la fecha solicitada");
  assert.equal(quote.fecha_servicio, "2026-12-10");
  assert.equal(quote.hora_salida, "11:30");
  assert.ok(queries.some(({ query }) => query.startsWith("insert into cotizacion_negociacion")));
  assert.equal(queries.some(({ query }) => /insert into (reservas|pagos_reserva|reembolsos_reserva)/.test(query)), false);
  assert.equal(notifications.length, 1);
});

test("no permite rechazar nuevamente una cotización ya procesada", async () => {
  setup("aprobada");
  const res = response();
  await rechazarCotizacion({
    params: { id: "44" },
    user: { id: 11 },
    body: { respuesta_admin: "Intento duplicado" },
  }, res);

  assert.equal(res.statusCode, 404);
  assert.match(res.body.error, /ya procesada/i);
  assert.equal(quote.estado, "aprobada");
  assert.equal(queries.some(({ query }) => query.startsWith("insert into cotizacion_negociacion")), false);
  assert.equal(queries.some(({ query }) => /insert into (reservas|pagos_reserva|reembolsos_reserva)/.test(query)), false);
});

test("no permite rechazar una cotización asignada a otro administrador", async () => {
  setup("negociacion", 22);
  const res = response();
  await rechazarCotizacion({
    params: { id: "44" },
    user: { id: 11 },
    body: { respuesta_admin: "No disponible" },
  }, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /asignada a otra administradora/i);
  assert.equal(quote.estado, "negociacion");
  assert.equal(queries.some(({ query }) => query.startsWith("update cotizaciones")), false);
  assert.equal(queries.some(({ query }) => query.startsWith("insert into cotizacion_negociacion")), false);
});

test("aprobar una cotización crea una reserva pendiente de pago que no puede rechazarse como cotización", async () => {
  setup("pendiente");
  quote.fecha_servicio = "2026-12-01";
  quote.hora_salida = "22:25";
  quote.hora_llegada_estimada = "04:28";
  quote.duracion_estimada_minutos = 363;
  const approval = response();
  await aprobarCotizacion({
    params: { id: "44" },
    user: { id: 11 },
    body: { precio_final: 250, respuesta_admin: "Servicio disponible" },
  }, approval);

  assert.equal(approval.statusCode, 200);
  assert.equal(approval.body.reserva_id, 81);
  assert.equal(quote.estado, "aprobada");
  assert.equal(quote.reserva_id, 81);
  const reservationInsert = queries.find(({ query }) => query.startsWith("insert into reservas"));
  assert.ok(reservationInsert);
  assert.equal(reservationInsert.params[18], "pendiente_pago");
  assert.equal(reservationInsert.params[19], "Manta");
  assert.equal(reservationInsert.params[20], "Quito");
  assert.equal(reservationInsert.params[1], "2026-12-01");
  assert.equal(reservationInsert.params[5], "2026-12-01 22:25:00");
  assert.equal(reservationInsert.params[6], "2026-12-02 04:28:00");

  const rejection = response();
  await rechazarCotizacion({
    params: { id: "44" },
    user: { id: 11 },
    body: { respuesta_admin: "Ya no disponible" },
  }, rejection);
  assert.equal(rejection.statusCode, 404);
  assert.equal(quote.estado, "aprobada");
  assert.equal(queries.filter(({ query }) => query.startsWith("insert into reservas")).length, 1);
  assert.equal(queries.some(({ query }) => /insert into (pagos_reserva|reembolsos_reserva)/.test(query)), false);
});
