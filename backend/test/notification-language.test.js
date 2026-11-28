const assert = require("node:assert/strict");
const test = require("node:test");

const calls = [];
let reservationResponsible = { responsable_admin_id: 3, active_responsable_admin_id: 3 };
const pool = {
  async query(sql, params) {
    calls.push({ sql, params });
    if (/FROM reservas r/i.test(sql)) {
      return { rows: [{ ...reservationResponsible }], rowCount: 1 };
    }
    if (/SELECT id FROM usuarios WHERE rol = 'admin'/i.test(sql)) {
      return { rows: [{ id: 9 }], rowCount: 1 };
    }
    return { rowCount: 1 };
  },
};

const id = require.resolve("../dist/config/db");
require.cache[id] = { id, filename: id, loaded: true, exports: pool, children: [], paths: [] };
const { crearNotificacion, notificarAdminsPorReserva } = require("../dist/config/notificaciones");

test("guarda el texto en inglés solo si el destinatario lo prefiere", async () => {
  const sent = await crearNotificacion(1, 2, "Texto en español", 7, "reserva", 7, "English text");

  assert.equal(sent, true);
  assert.match(calls[0].sql, /preferred_language/i);
  assert.match(calls[0].sql, /WHEN[\s\S]*= 'en'[\s\S]*THEN \$7[\s\S]*ELSE \$3/i);
  assert.match(calls[0].sql, /tipo_registro[\s\S]*'notificacion'/i);
  assert.deepEqual(calls[0].params, [1, 2, "Texto en español", 7, "reserva", 7, "English text"]);
});

test("mantiene el texto español como alternativa si no hay traducción", async () => {
  await crearNotificacion(1, 2, "Texto en español");

  assert.equal(calls[1].params[2], "Texto en español");
  assert.equal(calls[1].params[6], null);
});

test("dirige las notificaciones de una reserva al responsable asignado", async () => {
  calls.length = 0;
  const sent = await notificarAdminsPorReserva(1, "Nuevo comprobante", "pago", 88, 7);

  assert.equal(sent, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].params, [7]);
  assert.deepEqual(calls[1].params, [1, 3, "Nuevo comprobante", 7, "pago", 88, null]);
});

test("avisa a los administradores activos si el responsable de la reserva está inactivo", async () => {
  calls.length = 0;
  reservationResponsible = { responsable_admin_id: 3, active_responsable_admin_id: null };
  await notificarAdminsPorReserva(1, "Nuevo comprobante", "pago", 88, 7);

  assert.equal(calls.length, 3);
  assert.match(calls[1].sql, /WHERE rol = 'admin' AND activo = true/i);
  assert.equal(calls[2].params[1], 9);
});
