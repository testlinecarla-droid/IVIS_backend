/**
 * Local mock for the two external systems IVIS talks to (ROP + Tajdeed), so the
 * integration cases can be tested on one machine. Matches the local .env URLs:
 *
 *   ROP      GET  /rop-api?plateNumber=X            ROP_API_URL=http://localhost:3400/rop-api
 *   Tajdeed       /tajdeed/api/v1/vis/...           APPOINTMENT_API_BASE_URL=http://localhost:3400/tajdeed/api/v1/vis
 *   Control       /mock/...  + dashboard at  http://localhost:3400/
 *
 * Zero dependencies — from ivis-backend run:  node apis/tajdeed/mock-server.mjs
 * (or `npm run tajdeed` inside apis/). It listens on 3400, the same port as
 * apis/server.js — run only one of the two at a time.
 *
 * Per-plate ROP rules (dashboard "ROP behaviour per plate", or POST /mock/rop)
 * can force a scenario, vehicle type, make and model — e.g. pin a plate to a
 * MAHINDRA SCORPIO to match what the camera read.
 *
 * State is kept in mock-data.json next to this file (git-ignored) so it survives restarts.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MOCK_PORT || 3400);
const API_KEY = process.env.MOCK_TAJDEED_KEY || 'local-mock-key';
const DATA_FILE = path.join(HERE, 'mock-data.json');
const TAJDEED_PREFIX = '/tajdeed/api/v1/vis';

// ─── State ────────────────────────────────────────────────────────────────

const BRANCHES = [
  {
    branch_code: 'SBX',
    name: 'Sandbox Integration Branch',
    timezone: 'Asia/Muscat',
    lanes: [
      { lane_id: 'L1', name: 'Lane 1' },
      { lane_id: 'L2', name: 'Lane 2' },
    ],
  },
  {
    branch_code: 'MSC',
    name: 'Muscat (live — never write here)',
    timezone: 'Asia/Muscat',
    lanes: [{ lane_id: 'L1', name: 'Lane 1' }],
  },
];

const DEFAULT_STATE = {
  settings: {
    // Real contract: a result only matches a booking that is CHECKED_IN or
    // IN_PROGRESS. Turn off to skip the manual check-in step.
    require_checkin: true,
    // One-shot fault injection for the next POST /events: none | 500 | reject
    next_event_fault: 'none',
  },
  rop: {}, // plate -> { scenario, vehicleType, make, model }
  bookings: [],
  events: [],
  lanes: {}, // `${branch}:${lane}` -> last LANE_STATUS entry
  ropLog: [],
};

let state = load();

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return { ...structuredClone(DEFAULT_STATE), ...raw, settings: { ...DEFAULT_STATE.settings, ...raw.settings } };
  } catch {
    return structuredClone(DEFAULT_STATE);
  }
}

function save() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}

// ─── Helpers ──────────────────────────────────────────────────────────────

const normPlate = (p) => String(p ?? '').replace(/[\s-]/g, '').toUpperCase();

function omanToday(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Muscat',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function omanNowTime() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Muscat',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date());
}

/** Deterministic pseudo-random picker so a plate always gets the same ROP data. */
function seeded(plate) {
  const h = crypto.createHash('sha256').update(normPlate(plate)).digest();
  let i = 0;
  return {
    int: (max) => h.readUInt16BE((i++ * 2) % 30) % max,
    pick(arr) {
      return arr[this.int(arr.length)];
    },
    digits(n) {
      let s = '';
      for (let k = 0; k < n; k++) s += String(h[(i++ + k) % 32] % 10);
      return s;
    },
  };
}

function vinFor(plate) {
  const chars = 'ABCDEFGHJKLMNPRSTUVWXYZ0123456789';
  const h = crypto.createHash('md5').update('vin' + normPlate(plate)).digest();
  let v = 'JT';
  for (let k = 0; v.length < 17; k++) v += chars[h[k % 16] % chars.length];
  return v;
}

function envelope(extra = {}, status = 'E0000', message = 'Success') {
  return {
    status,
    message,
    transaction_id: null,
    timestamp: new Date().toISOString(),
    ...extra,
  };
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  });
  res.end(type === 'application/json' ? JSON.stringify(body, null, 2) : body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { __invalid: text };
  }
}

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}

// ─── ROP ──────────────────────────────────────────────────────────────────

const MAKES = [
  ['TOYOTA', ['CAMRY', 'COROLLA', 'LAND CRUISER', 'HILUX']],
  ['NISSAN', ['PATROL', 'SUNNY', 'ALTIMA']],
  ['HYUNDAI', ['ELANTRA', 'TUCSON', 'ACCENT']],
  ['KIA', ['SPORTAGE', 'CERATO']],
  ['MITSUBISHI', ['PAJERO', 'LANCER']],
];
const OWNERS = [
  'Ahmed Al Balushi',
  'Salim Al Harthy',
  'Fatma Al Rawahi',
  'Khalid Al Siyabi',
  'Mariam Al Busaidi',
  'Said Al Hinai',
];
const COLOURS = ['WHITE', 'SILVER', 'BLACK', 'GREY', 'RED', 'BLUE'];

function ropRecord(plate, override = {}) {
  const r = seeded(plate);
  const [make, models] = r.pick(MAKES);
  const nextYear = Number(omanToday().slice(0, 4)) + 1;
  const scenario = override.scenario ?? 'ok';
  return {
    plateNumber: scenario === 'mismatch' ? normPlate(plate) + 'X' : normPlate(plate),
    vinNumber: scenario === 'nochassis' ? '' : vinFor(plate),
    ownerName: r.pick(OWNERS),
    ownerPhone: '+9689' + r.digits(7),
    mulkiyaId: 'MLK' + r.digits(8),
    // A per-plate rule can pin the car (e.g. a Mahindra) — the pick still runs
    // so the rest of the record stays the same as without the override.
    ...((m) => ({ make: override.make || make, model: override.model || (override.make ? '' : m) }))(r.pick(models)),
    year: 2015 + r.int(10),
    plateColour: 'YELLOW',
    vehicleColor: r.pick(COLOURS),
    vehicleType: override.vehicleType || 'sedan',
    vehicleCategory: 'PRIVATE',
    insurance: scenario === 'expired' ? 'Expired' : 'Valid',
    insurancePolicyNo: 'POL' + r.digits(9),
    insuranceExpiry: scenario === 'expired' ? `${nextYear - 2}-01-31` : `${nextYear}-06-30`,
    regExpiry: scenario === 'expired' ? `${nextYear - 2}-01-31` : `${nextYear}-03-31`,
  };
}

function handleRop(req, res, url) {
  const plate = url.searchParams.get('plateNumber') ?? '';
  const override = state.rop[normPlate(plate)] ?? {};
  const scenario = override.scenario ?? 'ok';
  state.ropLog.unshift({ at: new Date().toISOString(), plate: normPlate(plate), scenario });
  state.ropLog = state.ropLog.slice(0, 50);
  save();
  log(`ROP lookup ${plate} → ${scenario}`);

  if (!plate) return send(res, 400, { success: false, message: 'plateNumber is required' });
  if (scenario === 'notfound') return send(res, 404, { success: false, message: 'No record for plate' });
  if (scenario === 'error') return send(res, 500, { success: false, message: 'ROP internal error (mock)' });
  if (scenario === 'slow') {
    return setTimeout(() => send(res, 200, { success: true, data: ropRecord(plate, override) }), 20_000);
  }
  return send(res, 200, { success: true, data: ropRecord(plate, override) });
}

// ─── Tajdeed ──────────────────────────────────────────────────────────────

function newBooking(input) {
  const branch = (input.branch_code || 'SBX').toUpperCase();
  const plate = normPlate(input.plate_number);
  const rop = ropRecord(plate, state.rop[plate]);
  const paid = (input.payment_status || 'PAID').toUpperCase();
  const booking = {
    booking_id: `TJ-${branch}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    branch_code: branch,
    status: input.status || 'CONFIRMED',
    appointment_date: input.appointment_date || omanToday(),
    appointment_time: input.appointment_time || omanNowTime(),
    checked_in_at: null,
    assigned_lane: input.assigned_lane || null,
    is_reinspection: Boolean(input.is_reinspection),
    payment_status: paid,
    fee_amount: input.fee_amount || (paid === 'FREE' ? '0.000' : '12.600'),
    currency: 'OMR',
    payment_method: paid === 'PAID' ? input.payment_method || 'CARD' : null,
    payment_reference:
      paid === 'PAID' ? `PAY-${crypto.randomBytes(3).toString('hex').toUpperCase()}` : null,
    vehicle: {
      plate_number: plate,
      plate_type: (input.plate_type || 'PRIVATE').toUpperCase(),
      category: input.category || 'PVT-LIGHT',
      vin: rop.vinNumber || null,
      chassis_number: rop.vinNumber || null,
      make: rop.make,
      model: rop.model,
      year: rop.year,
      color: rop.vehicleColor,
    },
    customer: {
      name: input.customer_name || rop.ownerName,
      phone: input.customer_phone || rop.ownerPhone,
      email: input.customer_email || 'customer@example.com',
    },
  };
  // IVIS reads driver details off the raw booking when present; without them
  // auto-convert is blocked with "Driver name and phone are missing".
  if (input.include_driver !== false) {
    booking.driver_name = input.driver_name || booking.customer.name;
    booking.driver_phone = input.driver_phone || booking.customer.phone;
  }
  return booking;
}

/** The public shape — internal fields stripped. */
const publicBooking = ({ branch_code, ...b }) => b;

function requireAuth(req, res) {
  const auth = req.headers.authorization ?? '';
  if (!/^Bearer\s+\S+/.test(auth)) {
    send(res, 401, envelope({}, 'E0001', 'Missing or malformed Authorization header'));
    return false;
  }
  if (auth.replace(/^Bearer\s+/, '').trim() !== API_KEY) {
    send(res, 401, envelope({}, 'E0002', 'Invalid API key'));
    return false;
  }
  return true;
}

function processInspectionResult(event) {
  const p = event.payload ?? {};
  if (!p.plate_number || !p.overall_result) {
    return { ok: false, error: 'payload.plate_number and payload.overall_result are required' };
  }
  const candidates = state.bookings.filter(
    (b) =>
      b.branch_code === event.branch_code &&
      normPlate(b.vehicle.plate_number) === normPlate(p.plate_number) &&
      (!p.plate_type || b.vehicle.plate_type === String(p.plate_type).toUpperCase()) &&
      b.status !== 'COMPLETED',
  );
  const live = state.settings.require_checkin
    ? candidates.filter((b) => b.status === 'CHECKED_IN' || b.status === 'IN_PROGRESS')
    : candidates;
  if (live.length === 0) {
    return {
      ok: false,
      error: state.settings.require_checkin && candidates.length
        ? 'Booking found but not checked in (status CONFIRMED) — check it in, then retry'
        : `No open booking for plate ${p.plate_number} at ${event.branch_code}`,
    };
  }
  if (live.length > 1) return { ok: false, error: 'Plate matches more than one booking — send plate_type' };
  const b = live[0];
  b.status = 'COMPLETED';
  b.result = p.overall_result;
  b.result_payload = p;
  return { ok: true, booking_id: b.booking_id };
}

async function handleTajdeed(req, res, url) {
  if (!requireAuth(req, res)) return;
  const sub = url.pathname.slice(TAJDEED_PREFIX.length) || '/';
  const q = url.searchParams;
  const method = req.method;

  // Directory
  if (method === 'GET' && sub === '/branches') {
    return send(res, 200, envelope({ branches: BRANCHES, total: BRANCHES.length }));
  }

  // Bookings for one branch/day
  if (method === 'GET' && sub === '/appointments') {
    const branch = (q.get('branch_code') || '').toUpperCase();
    if (!branch) return send(res, 400, envelope({}, 'E0003', 'branch_code is required'));
    const date = q.get('date') || omanToday();
    const list = state.bookings.filter((b) => b.branch_code === branch && b.appointment_date === date);
    return send(res, 200, envelope({ branch_code: branch, date, appointments: list.map(publicBooking), total: list.length }));
  }

  // Lane lookup by plate
  let m = sub.match(/^\/appointments\/by-plate\/([^/]+)\/([^/]+)$/);
  if (method === 'GET' && m) {
    const branch = (q.get('branch_code') || '').toUpperCase();
    if (!branch) return send(res, 400, envelope({}, 'E0003', 'branch_code is required'));
    const date = q.get('date') || omanToday();
    const b = state.bookings.find(
      (x) =>
        x.branch_code === branch &&
        x.appointment_date === date &&
        x.vehicle.plate_type === decodeURIComponent(m[1]).toUpperCase() &&
        normPlate(x.vehicle.plate_number) === normPlate(decodeURIComponent(m[2])) &&
        (x.status === 'CHECKED_IN' || x.status === 'IN_PROGRESS'),
    );
    if (!b) return send(res, 404, envelope({}, 'E0005', 'No vehicle at the lane for this plate'));
    return send(res, 200, envelope({ appointment: publicBooking(b) }));
  }

  // One booking
  m = sub.match(/^\/appointments\/([^/]+)$/);
  if (method === 'GET' && m) {
    const b = state.bookings.find((x) => x.booking_id === decodeURIComponent(m[1]));
    if (!b) return send(res, 404, envelope({}, 'E0005', 'Booking not found'));
    return send(res, 200, envelope({ appointment: publicBooking(b) }));
  }

  // Push an event
  if (method === 'POST' && sub === '/events') {
    const body = await readBody(req);
    const fault = state.settings.next_event_fault;
    if (fault !== 'none') {
      state.settings.next_event_fault = 'none';
      save();
      log(`POST /events → injected fault ${fault}`);
      if (fault === '500') return send(res, 500, envelope({}, 'E9999', 'Injected provider outage (mock)'));
      return send(res, 400, envelope({}, 'E0003', 'Injected validation rejection (mock)'));
    }
    const missing = ['event_type', 'transaction_id', 'branch_code', 'timestamp', 'payload'].filter((k) => !body[k]);
    if (missing.length) return send(res, 400, envelope({}, 'E0003', `Missing field(s): ${missing.join(', ')}`));
    if (state.events.some((e) => e.transaction_id === body.transaction_id)) {
      return send(res, 409, envelope({ transaction_id: body.transaction_id }, 'E0007', 'Duplicate transaction_id'));
    }
    if (!BRANCHES.some((b) => b.branch_code === body.branch_code)) {
      return send(res, 400, envelope({}, 'E0004', `Unknown branch_code ${body.branch_code}`));
    }

    const ev = {
      transaction_id: body.transaction_id,
      event_type: body.event_type,
      branch_code: body.branch_code,
      received_at: new Date().toISOString(),
      processed_at: null,
      event_status: 'RECEIVED',
      error_message: null,
      payload: body.payload,
    };

    if (body.event_type === 'LANE_STATUS') {
      const entries = body.payload.heartbeat ? body.payload.lanes ?? [] : [body.payload];
      for (const e of entries) state.lanes[`${body.branch_code}:${e.lane_id}`] = { ...e, at: ev.received_at };
      ev.event_status = 'PROCESSED';
    } else if (body.event_type === 'INSPECTION_RESULT') {
      const r = processInspectionResult(body);
      ev.event_status = r.ok ? 'PROCESSED' : 'FAILED';
      ev.error_message = r.ok ? null : r.error;
      ev.booking_id = r.booking_id ?? null;
    } else {
      return send(res, 400, envelope({}, 'E0003', `Unknown event_type ${body.event_type}`));
    }
    ev.processed_at = new Date().toISOString();
    state.events.unshift(ev);
    state.events = state.events.slice(0, 300);
    save();
    if (!(body.event_type === 'LANE_STATUS' && body.payload.heartbeat)) {
      log(`EVENT ${body.event_type} ${body.branch_code} → ${ev.event_status}${ev.error_message ? ' (' + ev.error_message + ')' : ''}`);
    }
    return send(res, 202, envelope({ transaction_id: body.transaction_id }, 'E0000', 'Event accepted'));
  }

  // Event status
  m = sub.match(/^\/events\/([^/]+)\/status$/);
  if (method === 'GET' && m) {
    const ev = state.events.find((e) => e.transaction_id === decodeURIComponent(m[1]));
    if (!ev) return send(res, 200, envelope({ transaction_id: m[1], event_status: 'NOT_FOUND' }));
    const { payload, booking_id, branch_code, ...rest } = ev;
    return send(res, 200, envelope(rest));
  }

  // Bulk reconcile
  if (method === 'POST' && sub === '/reconcile') {
    const body = await readBody(req);
    const ids = body.transaction_ids ?? [];
    if (ids.length > 100) return send(res, 400, envelope({}, 'E0004', 'At most 100 transaction_ids'));
    const results = ids.map((id) => {
      const ev = state.events.find((e) => e.transaction_id === id);
      return ev
        ? { transaction_id: id, event_status: ev.event_status, event_type: ev.event_type, received_at: ev.received_at, processed_at: ev.processed_at }
        : { transaction_id: id, event_status: 'NOT_FOUND' };
    });
    return send(res, 200, envelope({ results, total: results.length }));
  }

  // Sandbox fixture endpoints (used by npm run tajdeed:e2e)
  if (sub === '/sandbox' || sub.startsWith('/sandbox/')) {
    const id = sub.split('/')[2];
    if (method === 'GET') {
      return send(res, 200, envelope({ appointments: state.bookings.filter((b) => b.branch_code === 'SBX').map(publicBooking) }));
    }
    if (method === 'POST') {
      const b = newBooking({ ...(await readBody(req)), branch_code: 'SBX' });
      state.bookings.push(b);
      save();
      return send(res, 201, envelope({ appointment: publicBooking(b) }));
    }
    const b = state.bookings.find((x) => x.booking_id === id);
    if (!b) return send(res, 404, envelope({}, 'E0005', 'Booking not found'));
    if (method === 'PATCH') {
      applyPatch(b, await readBody(req));
      save();
      return send(res, 200, envelope({ appointment: publicBooking(b) }));
    }
    if (method === 'DELETE') {
      state.bookings = state.bookings.filter((x) => x !== b);
      save();
      return send(res, 200, envelope());
    }
  }

  return send(res, 404, envelope({}, 'E0005', `No route ${method} ${sub}`));
}

function applyPatch(b, body) {
  if (body.status) {
    b.status = body.status;
    if (body.status === 'CHECKED_IN' && !b.checked_in_at) b.checked_in_at = new Date().toISOString();
  }
  if (body.payment_status) {
    b.payment_status = body.payment_status;
    if (body.payment_status === 'PAID') {
      b.payment_method ??= 'CARD';
      b.payment_reference ??= `PAY-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      if (Number(b.fee_amount) === 0) b.fee_amount = '12.600';
    }
  }
  for (const k of ['appointment_date', 'appointment_time', 'assigned_lane']) if (body[k]) b[k] = body[k];
}

// ─── Control API (tester-facing) ─────────────────────────────────────────

async function handleControl(req, res, url) {
  const sub = url.pathname.slice('/mock'.length);
  const method = req.method;

  if (method === 'GET' && sub === '/state') {
    return send(res, 200, { ...state, today: omanToday(), branches: BRANCHES, api_key: API_KEY });
  }
  if (method === 'POST' && sub === '/settings') {
    Object.assign(state.settings, await readBody(req));
    save();
    return send(res, 200, state.settings);
  }
  if (method === 'POST' && sub === '/rop') {
    const { plate, scenario = 'ok', vehicleType, make, model } = await readBody(req);
    if (!plate) return send(res, 400, { error: 'plate is required' });
    if (scenario === 'ok' && !vehicleType && !make && !model) delete state.rop[normPlate(plate)];
    else state.rop[normPlate(plate)] = { scenario, vehicleType: vehicleType || undefined, make: make || undefined, model: model || undefined };
    save();
    return send(res, 200, { plate: normPlate(plate), ...state.rop[normPlate(plate)], preview: ropRecord(plate, state.rop[normPlate(plate)]) });
  }
  if (method === 'GET' && sub.startsWith('/rop/')) {
    const plate = decodeURIComponent(sub.slice(5));
    return send(res, 200, ropRecord(plate, state.rop[normPlate(plate)]));
  }
  if (method === 'POST' && sub === '/bookings') {
    const body = await readBody(req);
    if (!body.plate_number) return send(res, 400, { error: 'plate_number is required' });
    const b = newBooking(body);
    state.bookings.push(b);
    save();
    log(`Booking ${b.booking_id} created for ${b.vehicle.plate_number} (${b.payment_status})`);
    return send(res, 201, b);
  }
  let m = sub.match(/^\/bookings\/([^/]+)$/);
  if (m) {
    const b = state.bookings.find((x) => x.booking_id === decodeURIComponent(m[1]));
    if (!b) return send(res, 404, { error: 'not found' });
    if (method === 'PATCH') {
      applyPatch(b, await readBody(req));
      save();
      log(`Booking ${b.booking_id} → ${b.status}/${b.payment_status}`);
      return send(res, 200, b);
    }
    if (method === 'DELETE') {
      state.bookings = state.bookings.filter((x) => x !== b);
      save();
      return send(res, 200, { deleted: b.booking_id });
    }
  }
  if (method === 'POST' && sub === '/reset') {
    state = structuredClone(DEFAULT_STATE);
    save();
    return send(res, 200, { reset: true });
  }
  return send(res, 404, { error: `No control route ${method} ${sub}` });
}

// ─── Server ───────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return send(res, 200, fs.readFileSync(path.join(HERE, 'mock-dashboard.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/rop-api' || url.pathname === '/rop-api/') return handleRop(req, res, url);
    if (url.pathname.startsWith(TAJDEED_PREFIX)) return await handleTajdeed(req, res, url);
    if (url.pathname.startsWith('/mock/')) return await handleControl(req, res, url);
    return send(res, 404, { error: 'not found' });
  } catch (err) {
    log('ERROR', err);
    return send(res, 500, { error: String(err?.message ?? err) });
  }
});

server.listen(PORT, () => {
  console.log(`IVIS external-systems mock on http://localhost:${PORT}`);
  console.log(`  Dashboard : http://localhost:${PORT}/`);
  console.log(`  ROP       : ROP_API_URL=http://localhost:${PORT}/rop-api`);
  console.log(`  Tajdeed   : APPOINTMENT_API_BASE_URL=http://localhost:${PORT}${TAJDEED_PREFIX}`);
  console.log(`              APPOINTMENT_API_KEY=${API_KEY}`);
});
