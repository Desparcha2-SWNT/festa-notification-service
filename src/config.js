import path from 'node:path';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Falta la variable de entorno ${name}`);
  return value;
}

export function parseTrustProxy(value) {
  if (value === undefined || value === '') return 1;
  if (/^\d+$/.test(value)) return Number(value);
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}

const MIN_RETRY_KEY_LENGTH = 16;

/**
 * Clave que firma el origen de los reintentos de la inbox. Es OBLIGATORIA y estable: con otra en cada arranque, un
 * reintento que sobreviva a un reinicio (o que reciba otra réplica) llegaría con una firma que ya no vale y se iría a
 * la DLQ. No puede ser vacía, corta ni un valor de ejemplo (`change-me…`). Se genera con `openssl rand -hex 32`.
 */
export function resolveInboxRetryKey(value) {
  if (value === undefined) throw new Error('Falta la variable de entorno INBOX_RETRY_KEY (openssl rand -hex 32)');
  const key = value.trim();
  if (key.length < MIN_RETRY_KEY_LENGTH || /^change-?me/i.test(key)) {
    throw new Error(
      `INBOX_RETRY_KEY está vacía, tiene menos de ${MIN_RETRY_KEY_LENGTH} caracteres o es un valor de ejemplo: define una clave real (openssl rand -hex 32)`,
    );
  }
  return value;
}

export const config = {
  serviceName: 'notification-service',
  port: Number(process.env.PORT ?? 8087),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  logLevel: process.env.LOG_LEVEL ?? 'info',
  mongoUrl: required('MONGO_URL'),
  amqpUrl: required('AMQP_URL'),
  jwtIssuer: required('JWT_ISSUER'),
  jwtPublicKeyPath: required('JWT_PUBLIC_KEY_PATH'),
  inboxRetryKey: resolveInboxRetryKey(process.env.INBOX_RETRY_KEY),
  contractsDir: process.env.FESTA_CONTRACTS_DIR ?? path.resolve('../festa-infra/contracts'),
  // JSON de la cuenta de servicio de Firebase. Si no existe o es el placeholder `{}` que crea
  // festa-infra/scripts/gen-secrets.sh, el servicio funciona igual pero solo guarda las
  // notificaciones en la bandeja de la app (sin push).
  fcmServiceAccountPath: process.env.FCM_SERVICE_ACCOUNT_PATH ?? '',
  // RF12: radio para "eventos cercanos" y antigüedad máxima de la última ubicación conocida.
  nearbyRadiusMeters: Number(process.env.NEARBY_RADIUS_METERS ?? 3000),
  locationMaxAgeHours: Number(process.env.LOCATION_MAX_AGE_HOURS ?? 72),
  nearbyMaxRecipients: Number(process.env.NEARBY_MAX_RECIPIENTS ?? 500),
  // RF12: recordatorio de asistencia, cuántas horas antes del evento.
  reminderHoursBefore: Number(process.env.REMINDER_HOURS_BEFORE ?? 2),
};
