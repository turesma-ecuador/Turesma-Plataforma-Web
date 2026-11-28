const assert = require("node:assert/strict");
const test = require("node:test");

let reservation = {
  id: 42,
  origen: "Quito & Cumbayá",
  destino: "Otavalo",
  fecha_reserva: "2026-12-10",
  total: 180,
  usuario_id: 502,
  cliente_nombre: "Ana <img src=x onerror=alert(1)>",
  cliente_email: "ana@example.invalid",
  vehiculo_placa: "ABC-1234",
  vehiculo_modelo: "Van <ejecutiva>",
  vehiculo_imagen_url: "https://api.turesma.example/uploads/vehiculos/unit.webp?v=1&x=2",
  conductor_nombre: "Luis & Marco",
};
const sentEmails = [];
const inAppNotifications = [];
let failNextEmail = false;
const operation = {
  id: 70,
  reserva_id: 42,
  requerimiento_id: 901,
  grupo_numero: 2,
  unidad_numero: 1,
  fecha_programada: "2026-12-10",
  origen: "Quito",
  destino: "Otavalo",
  hora_inicio: "09:30:00",
  pasajeros: 5,
  estado: "asignada",
  usuario_id: 502,
  cliente_nombre: "Ana",
  cliente_email: "ana@example.invalid",
  vehiculo_placa: "XYZ-9876",
  vehiculo_modelo: "Van",
  vehiculo_imagen_url: "https://api.turesma.example/uploads/vehiculos/custom.webp",
  conductor_nombre: "Luis Pérez",
  conductor_usuario_id: 603,
  conductor_email: "luis@example.invalid",
  itinerario: [
    { label: "Quito", fecha_llegada: "2026-12-10", dias_estadia: 2 },
    { label: "Cuenca", fecha_llegada: "2026-12-12" },
    { label: "Manta", fecha_llegada: "2026-12-14", es_retorno: true },
  ],
};
const fakePool = {
  async query(sql, params) {
    const query = sql.toLowerCase();
    if (query.includes("from operaciones o") && query.includes("o.estado = 'asignada'")) {
      assert.equal(params[0], operation.id);
      return { rows: [operation], rowCount: 1 };
    }
    if (query.includes("from operaciones o")) {
      assert.equal(params[0], operation.id);
      return { rows: [operation], rowCount: 1 };
    }
    assert.equal(params[0], reservation.id);
    return { rows: [reservation], rowCount: 1 };
  },
};

const installMock = (specifier, exports) => {
  const id = require.resolve(specifier);
  require.cache[id] = {
    id,
    filename: id,
    loaded: true,
    exports,
    children: [],
    paths: [],
  };
};

installMock("../dist/config/db", fakePool);
installMock("../dist/config/mailer", {
  async enviarCorreo(email) {
    if (failNextEmail) {
      failNextEmail = false;
      throw new Error("SMTP unavailable");
    }
    sentEmails.push(email);
    return { sent: true };
  },
});
installMock("../dist/config/notificaciones", {
  async crearNotificacion(...args) {
    inAppNotifications.push(args);
  },
  async notificarAdmins() {},
  async notificarAdminsPorReserva() {},
});

const {
  notificarClienteReserva,
  notificarClienteOperacion,
  notificarConductorOperacion,
  notificarReprogramacion,
} = require("../dist/config/reservaMailer");

test("notifica la asignación y sus cambios con los datos del vehículo", async (t) => {
  const previousWebUrl = process.env.WEB_URL;
  process.env.WEB_URL = "https://turesma.example";
  t.after(() => {
    if (previousWebUrl === undefined) delete process.env.WEB_URL;
    else process.env.WEB_URL = previousWebUrl;
  });

  await notificarClienteReserva(42, "conductor_asignado", 99);

  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, "ana@example.invalid");
  assert.match(sentEmails[0].subject, /vehículo y conductor asignados/i);
  assert.match(sentEmails[0].html, /src="cid:turesma-logo"/);
  assert.equal(sentEmails[0].attachments[0].cid, "turesma-logo");
  assert.match(sentEmails[0].html, /src="https:\/\/api\.turesma\.example\/uploads\/vehiculos\/unit\.webp\?v=1&amp;x=2"/);
  assert.match(sentEmails[0].html, /ABC-1234 · Van &lt;ejecutiva&gt;/);
  assert.match(sentEmails[0].html, /Luis &amp; Marco/);
  assert.match(sentEmails[0].html, /https:\/\/turesma\.example\/cliente\/historial/);
  assert.match(sentEmails[0].html, /Ana &lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(sentEmails[0].html, /<img src=x onerror=alert\(1\)>/);
  assert.match(inAppNotifications[0][2], /ABC-1234.*Luis & Marco/);

  reservation = {
    ...reservation,
    vehiculo_placa: "XYZ-9876",
    vehiculo_modelo: "Bus ejecutivo",
    vehiculo_imagen_url: "https://api.turesma.example/uploads/vehiculos/replacement.webp",
    conductor_nombre: "María Pérez",
  };
  await notificarClienteReserva(42, "conductor_asignado", 99, true);

  assert.equal(sentEmails.length, 2);
  assert.match(sentEmails[1].subject, /actualizamos.*vehículo y conductor/i);
  assert.equal(sentEmails[1].attachments[0].cid, "turesma-logo");
  assert.match(sentEmails[1].html, /XYZ-9876 · Bus ejecutivo/);
  assert.match(sentEmails[1].html, /replacement\.webp/);
  assert.match(inAppNotifications[1][2], /Actualizamos la asignación/);
});

test("notifica al cliente y al conductor al asignar una unidad personalizada", async () => {
  sentEmails.length = 0;
  inAppNotifications.length = 0;
  await notificarClienteOperacion(operation.id, 99, "asignada");

  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, operation.cliente_email);
  assert.match(sentEmails[0].subject, /servicio personalizado asignada/i);
  assert.match(sentEmails[0].html, /src="cid:turesma-logo"/);
  assert.equal(sentEmails[0].attachments[0].cid, "turesma-logo");
  assert.match(sentEmails[0].html, /XYZ-9876 · Van/);
  assert.match(sentEmails[0].html, /custom\.webp/);
  assert.equal(inAppNotifications.length, 1);
  assert.equal(inAppNotifications[0][1], operation.usuario_id);

  await notificarConductorOperacion(operation.id, 99);

  assert.equal(sentEmails.length, 2);
  assert.equal(sentEmails[1].to, operation.conductor_email);
  assert.match(sentEmails[1].subject, /nuevo servicio asignado/i);
  assert.match(sentEmails[1].html, /Quito → Otavalo/);
  assert.match(sentEmails[1].html, /10 de diciembre de 2026/);
  assert.match(sentEmails[1].html, /09:30/);
  assert.match(sentEmails[1].html, /Quito/);
  assert.match(sentEmails[1].html, /Estadía: 2 día\(s\)/);
  assert.match(sentEmails[1].html, /Retorno al origen/);
  assert.match(sentEmails[1].html, /XYZ-9876 · Van/);
  assert.match(sentEmails[1].html, /Ver mis servicios/);
  assert.doesNotMatch(sentEmails[1].html, /confirmar recepción/i);
  assert.match(sentEmails[1].html, /\/vehiculo\/activas/);
  assert.equal(inAppNotifications.length, 2);
  assert.equal(inAppNotifications[1][1], operation.conductor_usuario_id);
  assert.match(inAppNotifications[1][2], /servicio asignado/i);
});

test("adjunta el logo inline sin reemplazar la proforma de una reserva confirmada", async () => {
  sentEmails.length = 0;
  inAppNotifications.length = 0;
  installMock("../dist/config/proforma", {
    async getCotizacionIdDeReserva() { return 22609; },
    async buildProformaData() { return { numero: "22609" }; },
    async generarProformaPDF() { return Buffer.from("proforma-pdf"); },
  });

  await notificarClienteReserva(42, "confirmada", 99);

  assert.equal(sentEmails.length, 1);
  assert.match(sentEmails[0].html, /src="cid:turesma-logo"/);
  assert.equal(sentEmails[0].attachments[0].cid, "turesma-logo");
  assert.equal(sentEmails[0].attachments[1].filename, "Proforma-22609.pdf");
});

test("envía la asignación en el idioma preferido del cliente", async () => {
  sentEmails.length = 0;
  inAppNotifications.length = 0;
  const previousLanguage = reservation.preferred_language;
  reservation = { ...reservation, preferred_language: "en" };

  try {
    await notificarClienteReserva(42, "conductor_asignado", 99);
  } finally {
    reservation = { ...reservation, preferred_language: previousLanguage };
  }

  assert.match(sentEmails[0].subject, /assigned vehicle and driver/i);
  assert.match(sentEmails[0].html, /Your trip is ready/);
  assert.match(sentEmails[0].html, />Origin</);
  assert.match(inAppNotifications[0][6], /Turesma assigned resources for reservation #42/);
});

test("localiza el correo de confirmación de reprogramación según la preferencia del cliente", async () => {
  sentEmails.length = 0;
  const previousLanguage = reservation.preferred_language;
  reservation = {
    ...reservation,
    preferred_language: "en",
    conductor_id: null,
    hora_salida: "10:00",
  };

  try {
    await notificarReprogramacion(42, 99);
  } finally {
    reservation = { ...reservation, preferred_language: previousLanguage };
  }

  assert.match(sentEmails[0].subject, /reservation date\/time has changed/i);
  assert.match(sentEmails[0].html, /Reservation updated/);
  assert.match(sentEmails[0].html, /Your new departure date and time is/);
});
