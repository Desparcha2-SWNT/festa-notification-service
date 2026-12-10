import { config } from '../config.js';
import { adminIds, formatCop, formatDate, notifyUsers } from '../notifications/notifier.js';

const EARTH_RADIUS_M = 6_378_100;

// Enlaces y dominios: el título, el lugar y el motivo de cancelación los escribe el organizador, y un
// push con la marca Festa no debe llevar un enlace suyo (phishing: «reclama tu boleta en …»).
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:xn--[a-z0-9-]+|[a-z]{2,})(?:\/\S*)?/giu;
// Controles y formatos invisibles (saltos de línea, RLO, ANSI).
const CONTROL = /[\p{Cc}\p{Cf}]/gu;

/** Texto plano y corto para un push: sin enlaces, sin caracteres de control y con un tope de largo. */
export function plain(text, max = 80) {
  const clean = String(text ?? '')
    .replace(CONTROL, ' ')
    .replace(LINK, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/**
 * De `userIds`, los que aún tienen cupo de push de cercanía hoy. Reserva el cupo de forma atómica por usuario:
 * un contador por (usuario, día UTC) que solo sube si está bajo el tope, con una escritura condicional. Así dos
 * consumidores a la vez no pueden pasar el tope. Un marcador por (usuario, evento) hace que un reenvío del mismo
 * evento no consuma cupo dos veces.
 */
async function reserveNearbyUsers(db, userIds, eventId) {
  const day = new Date().toISOString().slice(0, 10);
  const marks = db.collection('nearby_reserved');
  const quota = db.collection('nearby_quota');
  const allowed = [];
  for (const userId of userIds) {
    const mark = `${userId}|${eventId}`;
    try {
      await marks.insertOne({ _id: mark, day, createdAt: new Date() });
    } catch (err) {
      if (err.code !== 11000) throw err;
      allowed.push(userId); // ya reservado en un intento anterior del mismo evento
      continue;
    }
    if (await takeQuotaSlot(quota, `${userId}|${day}`, config.nearbyMaxPerUserPerDay)) {
      allowed.push(userId);
    } else {
      await marks.deleteOne({ _id: mark }); // sin cupo: no queda marcado, así un reintento puede pedirlo después
    }
  }
  return allowed;
}

/** Sube el contador si está bajo el tope. Si el documento aún no existe, lo crea; si la creación choca, reintenta. */
async function takeQuotaSlot(quota, key, max) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const updated = await quota.findOneAndUpdate({ _id: key, n: { $lt: max } }, { $inc: { n: 1 } }, { returnDocument: 'after' });
    if (updated) return true;
    try {
      await quota.insertOne({ _id: key, n: 1 });
      return true;
    } catch (err) {
      if (err.code !== 11000) throw err; // ya existe y está en el tope, o lo creó otro consumidor: se reintenta
    }
  }
  return false;
}

// Cada evento guarda la lista de causas por las que sus recordatorios están pausados (pauses): 'moderation'
// (ocultado), 'organizer_suspended' o 'event' (cancelado). Un recordatorio se envía solo si no tiene causas.
// Así reactivar una causa no reactiva un recordatorio que sigue pausado por otra.
async function pauseEvents(db, eventIds, cause) {
  for (const eventId of eventIds) {
    await db.collection('events').updateOne({ _id: eventId }, { $addToSet: { pauses: cause } }, { upsert: true });
  }
  await db.collection('reminders').updateMany({ eventId: { $in: eventIds } }, { $addToSet: { pauses: cause }, $set: { cancelled: true } });
}
async function resumeEvents(db, eventIds, cause) {
  await db.collection('events').updateMany({ _id: { $in: eventIds }, pauses: cause }, { $pull: { pauses: cause } });
  await db.collection('reminders').updateMany({ eventId: { $in: eventIds }, pauses: cause }, { $pull: { pauses: cause } });
  await db
    .collection('reminders')
    .updateMany({ eventId: { $in: eventIds }, pauses: { $exists: true, $size: 0 } }, { $set: { cancelled: false }, $unset: { pauses: '' } });
}
async function eventIdsOf(db, organizerId) {
  return (await db.collection('events').find({ organizerId }, { projection: { _id: 1 } }).toArray()).map((ev) => ev._id);
}

// Un handler por tipo de mensaje consumido (contracts/README.md § Qué consume cada servicio).
// Firma: (data, envelope, db). Todos son idempotentes: se pueden repetir sin efectos dobles.

const opts = (envelope, suffix = '') => ({
  dedupeKey: `${envelope.eventId}${suffix}`,
  causationId: envelope.eventId,
  correlationId: envelope.correlationId ?? null,
});

const upsertUser = (db, userId, set) =>
  db.collection('users').updateOne({ _id: userId }, { $set: { ...set, updatedAt: new Date() } }, { upsert: true });

async function attendeesOf(db, eventId) {
  const rows = await db.collection('attendees').find({ eventId }, { projection: { userId: 1 } }).toArray();
  return rows.map((r) => r.userId);
}

/** Programa (o reprograma) el recordatorio de una asistencia. */
async function scheduleReminder(db, { attendanceId, userId, eventId, title, startsAt }) {
  const sendAt = new Date(new Date(startsAt).getTime() - config.reminderHoursBefore * 3600_000);
  // Un recordatorio nuevo hereda las causas de pausa del evento (p. ej. ocultado por moderación): no se reactiva.
  const pauses = (await db.collection('events').findOne({ _id: eventId }, { projection: { pauses: 1 } }))?.pauses ?? [];
  await db.collection('reminders').updateOne(
    { _id: attendanceId },
    { $set: { userId, eventId, title, startsAt: new Date(startsAt), sendAt, sentAt: null, cancelled: pauses.length > 0, pauses } },
    { upsert: true },
  );
}

export const handlers = {
  // ---------------------------------------------------------------- cuentas y perfiles
  'account.registered': (d, e, db) => upsertUser(db, d.userId, { role: d.role, displayName: d.displayName }),
  'account.role_changed': (d, e, db) => upsertUser(db, d.userId, { role: d.newRole }),
  'profile.updated': (d, e, db) => upsertUser(db, d.userId, { displayName: d.displayName, interests: d.interests }),

  // Ley 1581: se borra todo lo del usuario (tokens, ubicación, bandeja, recordatorios).
  'account.deleted': async (d, e, db) => {
    await db.collection('users').deleteOne({ _id: d.userId });
    await db.collection('notifications').deleteMany({ userId: d.userId });
    await db.collection('reminders').deleteMany({ userId: d.userId });
    await db.collection('attendees').deleteMany({ userId: d.userId });
  },

  // RNF5: la ubicación solo se usa con consentimiento explícito.
  'location_consent.granted': (d, e, db) => upsertUser(db, d.userId, { locationConsent: true }),
  'location_consent.revoked': (d, e, db) =>
    db.collection('users').updateOne(
      { _id: d.userId },
      { $set: { locationConsent: false, updatedAt: new Date() }, $unset: { location: '', locationUpdatedAt: '' } },
      { upsert: true },
    ),

  // Suspender al organizador oculta sus eventos (event-service): sus asistentes dejan de recibir
  // recordatorios hasta que lo reactiven.
  'moderation.user_suspended': async (d, e, db) => {
    await upsertUser(db, d.userId, { suspended: true });
    await pauseEvents(db, await eventIdsOf(db, d.userId), 'organizer_suspended');
  },
  'moderation.user_reinstated': async (d, e, db) => {
    await upsertUser(db, d.userId, { suspended: false });
    await resumeEvents(db, await eventIdsOf(db, d.userId), 'organizer_suspended');
  },

  // RF14: un evento oculto por moderación no sigue mandando recordatorios; al restaurarlo vuelven.
  'moderation.event_hidden': (d, e, db) => pauseEvents(db, [d.eventId], 'moderation'),
  'moderation.event_restored': (d, e, db) => resumeEvents(db, [d.eventId], 'moderation'),

  // ---------------------------------------------------------------- comercios (RF3)
  'merchant.submitted': async (d, e, db) =>
    notifyUsers(
      await adminIds(db),
      { kind: 'admin', title: 'Comercio por verificar', body: `${d.businessName} envió su perfil para verificación.`, data: { merchantId: d.merchantId } },
      opts(e),
      db,
    ),
  'merchant.verified': (d, e, db) =>
    notifyUsers(
      [d.userId],
      { kind: 'merchant_status', title: '¡Tu comercio fue verificado!', body: `${d.businessName} ya puede publicar eventos con boletería.`, data: { merchantId: d.merchantId } },
      opts(e),
      db,
    ),
  'merchant.rejected': (d, e, db) =>
    notifyUsers(
      [d.userId],
      { kind: 'merchant_status', title: 'Tu verificación necesita cambios', body: `Motivo: ${d.reason}. Corrige los datos y vuelve a enviarla.`, data: { merchantId: d.merchantId } },
      opts(e),
      db,
    ),

  // ---------------------------------------------------------------- reportes (RF14)
  'report.created': async (d, e, db) =>
    notifyUsers(
      await adminIds(db),
      { kind: 'report', title: 'Nuevo reporte', body: `Reporte de ${d.targetType === 'event' ? 'evento' : 'usuario'} por ${d.reason}.`, data: { reportId: d.reportId } },
      opts(e),
      db,
    ),
  'report.resolved': (d, e, db) =>
    notifyUsers(
      [d.reporterId],
      {
        kind: 'report',
        title: 'Revisamos tu reporte',
        body: d.outcome === 'action_taken' ? 'Tomamos medidas. Gracias por ayudarnos a cuidar la comunidad.' : 'Lo revisamos y no encontramos una infracción.',
        data: { reportId: d.reportId },
      },
      opts(e),
      db,
    ),

  // ---------------------------------------------------------------- eventos (RF12)
  // Push a usuarios cercanos, con consentimiento de ubicación reciente e intereses afines.
  'event.published': async (d, e, db) => {
    await db.collection('events').updateOne(
      { _id: d.eventId },
      { $set: { title: d.title, startsAt: new Date(d.startsAt), category: d.category, organizerId: d.organizerId } },
      { upsert: true },
    );
    if (d.status !== 'published' || new Date(d.endsAt) <= new Date()) return;

    const since = new Date(Date.now() - config.locationMaxAgeHours * 3600_000);
    const nearby = await db
      .collection('users')
      .find(
        {
          _id: { $ne: d.organizerId },
          locationConsent: true,
          suspended: { $ne: true },
          locationUpdatedAt: { $gte: since },
          // Solo usuarios con esa categoría entre sus intereses: sin intereses no hay afinidad, no se avisa.
          interests: d.category,
          // $geoWithin (y no $near) por el criterio de geometría; el radio va en radianes.
          location: {
            $geoWithin: {
              $centerSphere: [[d.venue.location.lng, d.venue.location.lat], config.nearbyRadiusMeters / EARTH_RADIUS_M],
            },
          },
        },
        { projection: { _id: 1 } },
      )
      .limit(config.nearbyMaxRecipients)
      .toArray();

    await notifyUsers(
      await reserveNearbyUsers(db, nearby.map((u) => u._id), d.eventId),
      {
        kind: 'nearby_event',
        title: d.isLive ? `🔥 Parche en vivo cerca: ${plain(d.title)}` : `Nuevo plan cerca de ti: ${plain(d.title)}`,
        body: `${plain(d.venue.name, 60)} · ${formatDate(d.startsAt)}`,
        eventId: d.eventId,
      },
      // Un aviso por evento y usuario: el mismo evento republicado (otro sobre) no vuelve a avisar.
      { ...opts(e), dedupeKey: `nearby:${d.eventId}` },
      db,
    );
  },

  'event.rescheduled': async (d, e, db) => {
    const attendees = await attendeesOf(db, d.eventId);
    await db.collection('events').updateOne({ _id: d.eventId }, { $set: { title: d.title, startsAt: new Date(d.startsAt) } }, { upsert: true });
    const reminders = await db.collection('reminders').find({ eventId: d.eventId, cancelled: false }).toArray();
    for (const r of reminders) {
      await scheduleReminder(db, { attendanceId: r._id, userId: r.userId, eventId: d.eventId, title: plain(d.title), startsAt: d.startsAt });
    }
    await notifyUsers(
      attendees,
      { kind: 'event_rescheduled', title: `Cambio en ${plain(d.title)}`, body: `Ahora es el ${formatDate(d.startsAt)} en ${plain(d.venue.name, 60)}.`, eventId: d.eventId },
      opts(e),
      db,
    );
  },

  'event.cancelled': async (d, e, db) => {
    const attendees = await attendeesOf(db, d.eventId);
    // cancelledBy: 'event' para que restaurar una decisión de moderación no reactive un evento cancelado.
    await pauseEvents(db, [d.eventId], 'event');
    await notifyUsers(
      attendees,
      { kind: 'event_cancelled', title: `Se canceló ${plain(d.title)}`, body: plain(d.reason, 160), eventId: d.eventId },
      opts(e),
      db,
    );
  },

  // ---------------------------------------------------------------- asistencia (RF7, RF10)
  'attendance.confirmed': async (d, e, db) => {
    await db.collection('attendees').updateOne(
      { _id: d.attendanceId },
      { $set: { eventId: d.eventId, userId: d.userId } },
      { upsert: true },
    );
    await scheduleReminder(db, { attendanceId: d.attendanceId, userId: d.userId, eventId: d.eventId, title: plain(d.eventTitle), startsAt: d.eventStartsAt });
    const tickets = d.passIds.length;
    await notifyUsers(
      [d.userId],
      {
        kind: d.source === 'ticket' ? 'ticket' : 'other',
        title: d.source === 'ticket' ? `Tus boletas para ${plain(d.eventTitle)}` : `¡Vas a ${plain(d.eventTitle)}!`,
        body:
          d.source === 'ticket'
            ? `Tienes ${tickets} ${tickets === 1 ? 'boleta' : 'boletas'} con QR. Muéstralas en la entrada.`
            : `Tu asistencia quedó confirmada para el ${formatDate(d.eventStartsAt)}. Tu QR está en la app.`,
        eventId: d.eventId,
        data: { attendanceId: d.attendanceId },
      },
      opts(e),
      db,
    );
  },

  'attendance.cancelled': async (d, e, db) => {
    await db.collection('attendees').deleteOne({ _id: d.attendanceId });
    await db.collection('reminders').updateOne({ _id: d.attendanceId }, { $set: { cancelled: true, cancelledBy: 'attendance' } });
  },

  'pass.checked_in': async (d, e, db) => {
    const event = await db.collection('events').findOne({ _id: d.eventId });
    await notifyUsers(
      [d.userId],
      { kind: 'other', title: '¡Bienvenido!', body: event ? `Disfruta ${event.title}.` : 'Tu ingreso quedó registrado.', eventId: d.eventId },
      opts(e),
      db,
    );
  },

  // ---------------------------------------------------------------- pagos (RF11)
  'order.approved': (d, e, db) =>
    notifyUsers(
      [d.buyerId],
      {
        kind: 'ticket',
        title: 'Pago aprobado',
        body: `Pagaste ${formatCop(d.totalCents)} por ${d.quantity} ${d.quantity === 1 ? 'boleta' : 'boletas'}. En breve verás tu QR.`,
        eventId: d.eventId,
        data: { orderId: d.orderId },
      },
      opts(e),
      db,
    ),
  'order.failed': (d, e, db) =>
    notifyUsers(
      [d.buyerId],
      { kind: 'ticket', title: 'Pago no aprobado', body: d.reason ? `Wompi respondió: ${d.reason}.` : 'Tu pago no se pudo completar. Intenta de nuevo.', eventId: d.eventId, data: { orderId: d.orderId } },
      opts(e),
      db,
    ),
  'order.expired': (d, e, db) =>
    notifyUsers(
      [d.buyerId],
      { kind: 'ticket', title: 'Tu reserva venció', body: 'No recibimos el pago a tiempo y liberamos los cupos.', eventId: d.eventId, data: { orderId: d.orderId } },
      opts(e),
      db,
    ),
  'order.refund_requested': (d, e, db) =>
    notifyUsers(
      [d.buyerId],
      { kind: 'ticket', title: 'Reembolso en trámite', body: `Vamos a devolverte ${formatCop(d.amountCents)}. Te avisamos cuando esté listo.`, eventId: d.eventId, data: { orderId: d.orderId } },
      opts(e),
      db,
    ),
  'order.refunded': (d, e, db) =>
    notifyUsers(
      [d.buyerId],
      { kind: 'ticket', title: 'Reembolso realizado', body: `Te devolvimos ${formatCop(d.amountCents)}.`, eventId: d.eventId, data: { orderId: d.orderId } },
      opts(e),
      db,
    ),
  'payout.recorded': (d, e, db) =>
    notifyUsers(
      [d.organizerId],
      { kind: 'merchant_status', title: 'Recibiste una liquidación', body: `Transferimos ${formatCop(d.amountCents)} por ${d.orderCount} órdenes.`, data: { payoutId: d.payoutId } },
      opts(e),
      db,
    ),
};
