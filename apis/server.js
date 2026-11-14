// Local mock for the third-party APIs IVIS calls. No dependencies: `node apis/server.js`
//
//   ROP lookup        GET  /rop-api?plateNumber=XXXX
//   Payment status    GET  /payment-api?plate=XXXX
//   Appointment (Tajdeed VIS) under /appointment-api :
//        GET  /branches
//        GET  /appointments?branch_code=&date=
//        GET  /appointments/:bookingId
//        GET  /appointments/by-plate/:plateType/:plateNumber?branch_code=&date=
//        POST /events                 (inspection results / lane status pushed by IVIS)
//        GET  /events/:transactionId/status
//        POST /reconcile
//   Control panel     GET  /docs
//
// Env: PORT (3400)
//      MOCK_AUTOGEN   (default "true") unknown plates get a generated ROP record + paid status
//      MOCK_BRANCH    (default "SBX")  branch code served by the appointment mock. Keep SBX:
//                     outside production IVIS only pushes results to SBX.
//      MOCK_LANES     (default 3)      number of lanes on that branch (L1..Ln, matched to lines in order)

const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3400;
const AUTOGEN = (process.env.MOCK_AUTOGEN || 'true').toLowerCase() !== 'false';
const BRANCH = (process.env.MOCK_BRANCH || 'SBX').toUpperCase();
const LANE_COUNT = Number(process.env.MOCK_LANES) || 3;
const APPT = '/appointment-api';

const norm = (p) => String(p || '').toUpperCase().replace(/\s+/g, '');
const omanToday = () => new Date(Date.now() + 4 * 3600 * 1000).toISOString().slice(0, 10);
const omanTime = () => new Date(Date.now() + 4 * 3600 * 1000).toISOString().slice(11, 16);

const rop = new Map(); // plate -> ROP data
const pay = new Map(); // plate -> { advance, paid }
const bookings = new Map(); // booking_id -> booking
const events = new Map(); // transaction_id -> { envelope, received_at, processed_at }
let bookingSeq = 1000;

// Same plate → same car on every call, so a lookup and a booking for one plate
// agree. Override per plate from the control panel (Make / Model).
const CARS = [
  ['Toyota', ['Corolla', 'Camry', 'Land Cruiser', 'Hilux']],
  ['Nissan', ['Patrol', 'Sunny', 'Altima']],
  ['Hyundai', ['Elantra', 'Tucson', 'Accent']],
  ['Kia', ['Sportage', 'Cerato']],
  ['Mitsubishi', ['Pajero', 'Lancer']],
  ['Mahindra', ['Scorpio', 'XUV700', 'Thar']],
];
const plateHash = (salt, plate) => crypto.createHash('sha256').update(salt + plate).digest();
const carFor = (plate) => {
  const h = plateHash('car', plate);
  const [make, models] = CARS[h[0] % CARS.length];
  return { make, model: models[h[1] % models.length] };
};
// A real-format VIN: 17 characters, letters and digits, never I, O or Q
// (ISO 3779 — those three are banned because they read as 1 and 0).
const VIN_CHARS = 'ABCDEFGHJKLMNPRSTUVWXYZ0123456789';
const vinFor = (plate) => {
  const h = plateHash('vin', plate);
  let v = '';
  for (let k = 0; v.length < 17; k++) v += VIN_CHARS[h[k] % VIN_CHARS.length];
  return v;
};

const makeRop = (plate) => ({
  plateNumber: plate,
  vinNumber: vinFor(plate),
  ownerName: 'Test Owner ' + plate,
  ownerPhone: '91234567',
  driverName: 'Test Driver ' + plate,
  driverPhone: '92345678',
  mulkiyaId: 'MUL' + plate.replace(/\W/g, '').padEnd(8, '0').slice(0, 8),
  ...carFor(plate),
  year: 2020,
  color: 'White',
  plateColour: 'White',
  vehicleColor: 'White',
  vehicleType: 'Private',
  vehicleCategory: 'Light',
  insurance: 'Test Insurance Co',
  insurancePolicyNo: 'POL-' + plate,
  insuranceExpiry: '2030-12-31',
  regExpiry: '2030-12-31',
});

const lanes = () => Array.from({ length: LANE_COUNT }, (_, i) => ({ lane_id: 'L' + (i + 1), name: 'Lane ' + (i + 1) }));

const makeBooking = (b) => {
  const plate = norm(b.plate);
  const id = 'BK' + ++bookingSeq;
  const status = b.status || 'CHECKED_IN';
  // The booking describes the same car ROP has on file for this plate.
  const car = rop.get(plate) || { vinNumber: vinFor(plate), ...carFor(plate) };
  const booking = {
    booking_id: id,
    status,
    appointment_date: b.date || omanToday(),
    appointment_time: b.time || omanTime(),
    checked_in_at: status === 'CONFIRMED' ? null : new Date().toISOString(),
    assigned_lane: status === 'CONFIRMED' ? null : (b.lane || 'L1'),
    is_reinspection: false,
    payment_status: b.paymentStatus === 'FREE' ? 'FREE' : 'PAID',
    fee_amount: b.paymentStatus === 'FREE' ? '0.000' : '15.000',
    currency: 'OMR',
    payment_method: b.paymentStatus === 'FREE' ? null : 'ONLINE_CARD',
    payment_reference: b.paymentStatus === 'FREE' ? null : 'PAYREF-' + id,
    vehicle: {
      plate_number: plate,
      plate_type: b.plateType || 'PRIVATE',
      category: 'LIGHT',
      vin: car.vinNumber,
      chassis_number: car.vinNumber,
      make: car.make,
      model: car.model,
      year: 2020,
      color: 'White',
    },
    customer: {
      name: b.name || 'Online Customer ' + plate,
      phone: b.phone || '93456789',
      email: b.email || plate.toLowerCase() + '@example.test',
    },
  };
  bookings.set(id, booking);
  return booking;
};

const now = () => new Date().toISOString();
const ok = (extra = {}) => ({ status: 'E0000', message: 'Success', transaction_id: null, timestamp: now(), ...extra });
const err = (status, message) => ({ status, message, transaction_id: null, timestamp: now() });

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

const readBody = (req) =>
  new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => {
      try { resolve(s ? JSON.parse(s) : {}); } catch { resolve(null); }
    });
  });

const PAGE = `<!doctype html><meta charset=utf-8><title>IVIS Mock APIs</title>
<style>body{font:14px system-ui;max-width:980px;margin:24px auto;padding:0 16px}input,select,button{padding:6px;margin:2px}
table{border-collapse:collapse;width:100%;margin-bottom:8px}td,th{border:1px solid #ccc;padding:4px 8px;text-align:left;font-size:13px}code{background:#eee;padding:1px 4px}
h3{margin-top:28px;border-bottom:1px solid #ddd;padding-bottom:4px}.hint{color:#666;font-size:12px}</style>
<h2>IVIS Mock APIs</h2>
<p>ROP <code>/rop-api</code> &nbsp; Payment <code>/payment-api</code> &nbsp; Appointment <code>/appointment-api</code> (branch <b id=br></b>, lanes <b id=ln></b>) &nbsp; Autogen <b id=ag></b></p>

<h3>1. ROP + Payment by plate</h3>
<div>Plate <input id=plate placeholder="12345 AB">
Owner <input id=owner placeholder="optional">
Mulkiya ID <input id=mul placeholder="optional">
Make <input id=make placeholder="optional, e.g. Mahindra" style="width:150px">
Model <input id=model placeholder="optional, e.g. Scorpio" style="width:130px">
Payment <select id=paid><option value=true>Paid</option><option value=false>Unpaid</option></select>
Advance (OMR) <input id=adv type=number value=0 style="width:70px">
<button id=saveP>Save</button></div>
<table id=pt></table>

<h3>2. Online appointments (Cases 3-5)</h3>
<div class=hint>The plate lookup only finds a booking whose status is CHECKED_IN or IN_PROGRESS. Create it as CONFIRMED and use "Check in" to simulate the customer arriving.</div>
<div>Plate <input id=bplate placeholder="12345 AB">
Plate type <input id=btype value=PRIVATE style="width:90px">
Name <input id=bname placeholder="optional">
Phone <input id=bphone placeholder="optional">
Status <select id=bstatus><option>CHECKED_IN</option><option>CONFIRMED</option><option>IN_PROGRESS</option></select>
Fee <select id=bfee><option value=PAID>Paid</option><option value=FREE>Free</option></select>
<button id=saveB>Create booking</button></div>
<table id=bt></table>

<h3>3. Events received from IVIS (inspection results / lane status)</h3>
<table id=et></table>

<script>
const $=id=>document.getElementById(id);
const post=(u,b)=>fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
function fill(t,head,rows){t.innerHTML='';const h=t.insertRow();head.forEach(x=>{const c=document.createElement('th');c.textContent=x;h.appendChild(c)});
 rows.forEach(r=>{const tr=t.insertRow();r.forEach(v=>{const td=tr.insertCell();if(v instanceof Node)td.appendChild(v);else td.textContent=v==null?'-':v})})}
function btn(label,fn){const b=document.createElement('button');b.textContent=label;b.onclick=fn;return b}
async function load(){
 const r=await (await fetch('/mock/state')).json();
 $('ag').textContent=r.autogen?'ON':'OFF';$('br').textContent=r.branch;$('ln').textContent=r.lanes;
 fill($('pt'),['Plate','Owner','Mulkiya','Make / Model','VIN','Paid','Advance',''],r.plates.map(p=>[p.plate,p.rop&&p.rop.ownerName,p.rop&&p.rop.mulkiyaId,p.rop&&(p.rop.make+' '+p.rop.model),p.rop&&p.rop.vinNumber,p.pay&&p.pay.paid,p.pay&&p.pay.advance,btn('Delete',async()=>{await fetch('/mock/plates/'+encodeURIComponent(p.plate),{method:'DELETE'});load()})]));
 fill($('bt'),['Booking','Plate','Type','Customer','Status','Fee','Lane',''],r.bookings.map(b=>{const a=document.createElement('span');
  if(b.status==='CONFIRMED')a.appendChild(btn('Check in',async()=>{await post('/mock/bookings/'+b.booking_id+'/status',{status:'CHECKED_IN'});load()}));
  a.appendChild(btn('Delete',async()=>{await fetch('/mock/bookings/'+b.booking_id,{method:'DELETE'});load()}));
  return [b.booking_id,b.vehicle.plate_number,b.vehicle.plate_type,b.customer.name,b.status,b.payment_status+' '+b.fee_amount,b.assigned_lane,a]}));
 fill($('et'),['Received','Transaction','Type','Branch','Plate / result'],r.events.map(e=>{const p=e.envelope.payload||{};return [e.received_at,e.envelope.transaction_id,e.envelope.event_type,e.envelope.branch_code,(p.plate_number||'')+' '+(p.overall_result||p.status||'')]}));
}
$('saveP').onclick=async()=>{await post('/mock/plates',{plate:$('plate').value,ownerName:$('owner').value||undefined,mulkiyaId:$('mul').value||undefined,rop:Object.assign({},$('make').value&&{make:$('make').value},$('model').value&&{model:$('model').value}),paid:$('paid').value==='true',advance:Number($('adv').value)||0});load()};
$('saveB').onclick=async()=>{await post('/mock/bookings',{plate:$('bplate').value,plateType:$('btype').value||undefined,name:$('bname').value||undefined,phone:$('bphone').value||undefined,status:$('bstatus').value,paymentStatus:$('bfee').value});load()};
load();setInterval(load,5000);
</script>`;

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/$/, '') || '/';
    console.log(new Date().toISOString(), req.method, req.url);

    if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain');
    if (path === '/' || path === '/docs') return send(res, 200, PAGE, 'text/html');

    // ---------------- ROP ----------------
    if (path === '/rop-api' && req.method === 'GET') {
      const plate = norm(url.searchParams.get('plateNumber'));
      if (!plate) return send(res, 400, { success: false, message: 'plateNumber required' });
      let data = rop.get(plate);
      if (!data && AUTOGEN) { data = makeRop(plate); rop.set(plate, data); }
      if (!data) return send(res, 404, { success: false, message: 'No ROP record for plate' });
      return send(res, 200, { success: true, data });
    }

    // ---------------- Payment ----------------
    if (path === '/payment-api' && req.method === 'GET') {
      const plate = norm(url.searchParams.get('plate'));
      const p = pay.get(plate) || { advance: 0, paid: AUTOGEN };
      return send(res, 200, p);
    }

    // ---------------- Appointment provider ----------------
    if (path.startsWith(APPT)) {
      const sub = path.slice(APPT.length) || '/';
      const auth = req.headers['authorization'] || '';
      if (!/^Bearer\s+\S+/.test(auth)) return send(res, 401, err('E0001', 'Missing or invalid API key'));

      if (sub === '/branches' && req.method === 'GET') {
        return send(res, 200, ok({ branches: [{ branch_code: BRANCH, name: 'Mock Branch ' + BRANCH, timezone: 'Asia/Muscat', lanes: lanes() }], total: 1 }));
      }

      if (sub === '/appointments' && req.method === 'GET') {
        const code = norm(url.searchParams.get('branch_code'));
        if (!code) return send(res, 400, err('E0003', 'branch_code is required'));
        const date = url.searchParams.get('date') || omanToday();
        const list = code === BRANCH ? [...bookings.values()].filter((b) => b.appointment_date === date) : [];
        return send(res, 200, ok({ branch_code: code, date, appointments: list, total: list.length }));
      }

      const byPlate = sub.match(/^\/appointments\/by-plate\/([^/]+)\/([^/]+)$/);
      if (byPlate && req.method === 'GET') {
        const code = norm(url.searchParams.get('branch_code'));
        if (!code) return send(res, 400, err('E0003', 'branch_code is required'));
        const plate = norm(decodeURIComponent(byPlate[2]));
        const date = url.searchParams.get('date') || omanToday();
        // Plate TYPE is ignored here on purpose: the mock matches on plate number only.
        const hit = code === BRANCH && [...bookings.values()].find(
          (b) => b.vehicle.plate_number === plate && b.appointment_date === date && ['CHECKED_IN', 'IN_PROGRESS'].includes(b.status),
        );
        if (!hit) return send(res, 404, err('E0404', 'No live booking for plate'));
        return send(res, 200, ok({ appointment: hit }));
      }

      const one = sub.match(/^\/appointments\/([^/]+)$/);
      if (one && req.method === 'GET') {
        const b = bookings.get(decodeURIComponent(one[1]));
        if (!b) return send(res, 404, err('E0404', 'Booking not found'));
        return send(res, 200, ok({ appointment: b }));
      }

      if (sub === '/events' && req.method === 'POST') {
        const env = await readBody(req);
        const missing = env && ['event_type', 'transaction_id', 'branch_code', 'timestamp', 'payload'].filter((k) => env[k] == null);
        if (!env || missing.length) return send(res, 400, err('E0003', 'Missing fields: ' + (missing ? missing.join(', ') : 'invalid JSON')));
        if (events.has(env.transaction_id)) return send(res, 409, err('E0007', 'Duplicate transaction_id'));
        const rec = { envelope: env, received_at: now(), processed_at: now() };
        events.set(env.transaction_id, rec);
        if (env.event_type === 'INSPECTION_RESULT' && env.payload && env.payload.plate_number) {
          const plate = norm(env.payload.plate_number);
          for (const b of bookings.values()) if (b.vehicle.plate_number === plate && b.status !== 'COMPLETED') b.status = 'COMPLETED';
        }
        return send(res, 200, ok({ message: 'Event accepted', transaction_id: env.transaction_id }));
      }

      const evStatus = sub.match(/^\/events\/([^/]+)\/status$/);
      if (evStatus && req.method === 'GET') {
        const e = events.get(decodeURIComponent(evStatus[1]));
        if (!e) return send(res, 404, err('E0404', 'Event not found'));
        return send(res, 200, ok({ event_status: 'PROCESSED', event_type: e.envelope.event_type, received_at: e.received_at, processed_at: e.processed_at, error_message: null }));
      }

      if (sub === '/reconcile' && req.method === 'POST') {
        const b = (await readBody(req)) || {};
        const ids = Array.isArray(b.transaction_ids) ? b.transaction_ids : [];
        if (ids.length > 100) return send(res, 400, err('E0004', 'Max 100 transaction ids'));
        const results = ids.map((id) => {
          const e = events.get(id);
          return e ? { transaction_id: id, event_status: 'PROCESSED', event_type: e.envelope.event_type, received_at: e.received_at, processed_at: e.processed_at } : { transaction_id: id, event_status: 'NOT_FOUND' };
        });
        return send(res, 200, ok({ results, total: results.length }));
      }

      return send(res, 404, err('E0404', 'Not found'));
    }

    // ---------------- Control panel API ----------------
    if (path === '/mock/state' && req.method === 'GET') {
      const keys = new Set([...rop.keys(), ...pay.keys()]);
      return send(res, 200, {
        autogen: AUTOGEN, branch: BRANCH, lanes: LANE_COUNT,
        plates: [...keys].map((plate) => ({ plate, rop: rop.get(plate), pay: pay.get(plate) })),
        bookings: [...bookings.values()],
        events: [...events.values()].reverse().slice(0, 50),
      });
    }

    if (path === '/mock/plates' && req.method === 'POST') {
      const b = (await readBody(req)) || {};
      const plate = norm(b.plate);
      if (!plate) return send(res, 400, { success: false, message: 'plate required' });
      const base = rop.get(plate) || makeRop(plate);
      rop.set(plate, { ...base, ...(b.rop || {}), ...(b.ownerName && { ownerName: b.ownerName }), ...(b.mulkiyaId && { mulkiyaId: b.mulkiyaId }) });
      pay.set(plate, { advance: Number(b.advance) || 0, paid: b.paid !== false });
      return send(res, 200, { success: true });
    }
    if (path.startsWith('/mock/plates/') && req.method === 'DELETE') {
      const plate = norm(decodeURIComponent(path.slice('/mock/plates/'.length)));
      rop.delete(plate); pay.delete(plate);
      return send(res, 200, { success: true });
    }

    if (path === '/mock/bookings' && req.method === 'POST') {
      const b = (await readBody(req)) || {};
      if (!norm(b.plate)) return send(res, 400, { success: false, message: 'plate required' });
      return send(res, 200, { success: true, booking: makeBooking(b) });
    }
    const bStatus = path.match(/^\/mock\/bookings\/([^/]+)\/status$/);
    if (bStatus && req.method === 'POST') {
      const bk = bookings.get(bStatus[1]);
      const b = (await readBody(req)) || {};
      if (!bk) return send(res, 404, { success: false, message: 'Booking not found' });
      bk.status = b.status || bk.status;
      if (bk.status !== 'CONFIRMED' && !bk.checked_in_at) { bk.checked_in_at = now(); bk.assigned_lane = bk.assigned_lane || 'L1'; }
      return send(res, 200, { success: true, booking: bk });
    }
    if (path.startsWith('/mock/bookings/') && req.method === 'DELETE') {
      bookings.delete(path.slice('/mock/bookings/'.length));
      return send(res, 200, { success: true });
    }

    send(res, 404, { success: false, message: 'Not found' });
  })
  .listen(PORT, () => console.log(`IVIS mock APIs on http://localhost:${PORT}  (docs: /docs, autogen: ${AUTOGEN}, branch: ${BRANCH}, lanes: ${LANE_COUNT})`));
