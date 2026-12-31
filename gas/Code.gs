// Laundry+ order intake GAS
// Paste this into the spreadsheet's "Extensions → Apps Script".
// First-time setup: fill in the two TELEGRAM_ constants below, then run
// setupSheet() once from the editor (this also triggers the permission prompt),
// then run testTelegram() to confirm the notification arrives.
// To update an existing deployment WITHOUT changing its URL:
// Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy.
//
// NOTE: the column layout changed (FB / Contact Via / Pickup / Delivery /
// Separation / Add-ons / T&C Agreed / Promo Code / Discount / Assigned Rider /
// Rider ID / Distance (km) / Assigned At / City / Status Updated By /
// Status Updated At were added; the "FB" column is now labelled
// "Facebook URL", same position, just a text rename). If you already have an
// "Orders" sheet from an older version, rename it (e.g. "Orders-old") and
// run setupSheet() again so new orders land under the right headers.
// setupSheet() also creates the PromoCodes / Riders / RiderRoster /
// RiderSchedule sheets, and backfills the Riders sheet's 4th column header
// ("Capacity Override") if it's missing.
//
// Auto-assign setup: in the Apps Script editor, Project Settings → Script
// Properties → add GEOCODING_API_KEY (a Google Cloud API key with the
// Geocoding API enabled — the same project/key you use for Places is fine
// as long as Geocoding is enabled on it too). Then open admin.html's Riders
// panel to register riders (name, base address, Telegram chat ID) and mark
// who's on duty each day.

// ===== Telegram settings =====
const TELEGRAM_BOT_TOKEN = "PASTE_YOUR_BOT_TOKEN_HERE"; // from @BotFather
const TELEGRAM_CHAT_ID = "PASTE_YOUR_CHAT_ID_HERE";     // from getUpdates

// ===== Admin settings =====
// Shared secret for admin.html (the slot schedule dashboard).
// CHANGE THIS to your own secret, and enter the same value in admin.html's
// key prompt. Anyone who knows it can see bookings and block slots.
const ADMIN_KEY = "CHANGE_ME_ADMIN_KEY";

// ===== Sheet settings =====
const SHEET_NAME = "Orders";
const HEADERS = [
  "Receipt No", "Received At", "Status", "Name", "Phone", "Facebook URL", "Contact Via",
  "Address", "Pickup", "Delivery", "Loads", "Bango", "Separation", "Add-ons",
  "T&C Agreed", "Speed", "Notes", "Promo Code", "Discount", "Total (PHP)",
  "Assigned Rider", "Rider ID", "Distance (km)", "Assigned At",
  "City", "Status Updated By", "Status Updated At", "Barangay", "Photo URL",
];
// Legacy rows may still read WASHING / READY / CANCELLED. Those values are
// left untouched in the sheet; only the pick-list offered from here on is
// narrowed to these four.
const STATUSES = ["NEW", "ENCODED", "PICKED UP", "DELIVERED"];
const STATUS_COLORS = ["#fff3c4", "#cfe8ff", "#ffe0c4", "#d3f2d9"];

// Per-slot capacity is a flat SLOT_CAP of 5 bookings. Rider counts are still
// stored for admin.html, but they no longer change the cap. Manual +1/-1
// slot adjustments and the day-wide Slot Capacity Override still apply.
const DEFAULT_RIDERS = 2;
const SLOTS_PER_RIDER = 5;
const SLOT_CAP = 5;
const SLOTS_PER_RIDER_BY_SLOT = {};
function slotsPerRiderFor(slot) {
  const n = SLOTS_PER_RIDER_BY_SLOT[String(slot)];
  return n > 0 ? n : SLOTS_PER_RIDER;
}
const WEEKEND_SLOT_CAP = 5;
function isWeekendDate(date) {
  const day = new Date(String(date) + "T00:00:00").getDay();
  return day === 0 || day === 6;
}
function isSaturdayDate(date) {
  return new Date(String(date) + "T00:00:00").getDay() === 6;
}
function slotsPerRiderOn(date, slot) {
  return SLOT_CAP;
}
const RIDERS_SHEET = "Riders";

// Manually closed slots (managed from admin.html). Rows: Date, Slot.
const BLOCKED_SHEET = "BlockedSlots";

// Manual per-slot booking adjustments (managed from admin.html's +1/-1
// buttons). Used for bookings taken outside the form — walk-ins, phone
// orders — so they still consume slot capacity on the booking form.
// The stored number counts as EXTRA BOOKINGS, i.e. effective availability
// is `cap - formBookings - adjustment`: +1 consumes a slot, -1 gives one
// back. Never stored below 0 (you can only take back adjustments you
// yourself added; real cancellations are handled by the CANCELLED status).
const SLOT_ADJUST_SHEET = "SlotAdjustments";
const SLOT_ADJUST_HEADERS = ["Date", "Time Slot", "Adjustment", "Updated At"];

// Promo codes (managed from admin.html). Columns:
//   Code / Type / Value / Valid Until / Active / Notes /
//   Max Uses / Used Count / One Time Per Customer
// Type is "percent" (Value = % off) or "fixed" (Value = ₱ off). Valid Until
// is inclusive; blank = no expiry. Max Uses blank/0 = unlimited. Used Count
// is the running total (incremented on order submit). One Time Per Customer
// TRUE ⇒ a phone/email may use the code only once.
const PROMO_SHEET = "PromoCodes";
const PROMO_HEADERS = ["Code", "Type", "Value", "Valid Until", "Active", "Notes", "Max Uses", "Used Count", "One Time Per Customer"];

// ===== Rider roster + daily attendance (auto-assign feature) =====
// IMPORTANT: this is a *different* sheet from "Riders" above. "Riders"
// (RIDERS_SHEET) only stores a per-day headcount used to compute slot
// capacity (headcount × SLOTS_PER_RIDER). This roster/attendance system is
// about WHO the riders are and WHERE they start from, for distance-based
// order assignment — it's independent and uses its own sheet names so the
// two features never collide:
//   RiderRoster   — one row per rider (id, name, Telegram chat id, base
//                   address + geocoded coords, active flag)
//   RiderSchedule — one row per (date, rider) marking who's on duty that day
const RIDER_ROSTER_SHEET = "RiderRoster";
const RIDER_ROSTER_HEADERS = ["Rider ID", "Name", "Telegram Chat ID", "Base Address", "Base Lat", "Base Lng", "Active"];
const RIDER_SCHEDULE_SHEET = "RiderSchedule";
const RIDER_SCHEDULE_HEADERS = ["Date", "Rider ID", "Rider Name", "On Duty", "Registered At"];

// ===== Per-slot rider counts (slot capacity) =====
// IMPORTANT: this is a *different* sheet from "RiderSchedule" above, which
// holds daily rider ATTENDANCE (who is on duty) for the auto-assign feature.
// Reusing it for per-slot capacity would destroy that data, so per-slot
// counts live in their own sheet with the requested column layout.
const SLOT_RIDERS_SHEET = "SlotRiders";
const SLOT_RIDERS_HEADERS = ["Date", "Time Slot", "Riders", "Capacity", "Updated At"];
// Slot 1 (09:00) defaults to one rider; the other four default to two.
// Capacity itself is SLOT_CAP (5), not riders × a per-slot figure.
const ONE_RIDER_SLOTS = ["09:00"];
function defaultRidersForSlot(slot) {
  return ONE_RIDER_SLOTS.indexOf(String(slot)) !== -1 ? 1 : DEFAULT_RIDERS;
}

// Drive folder that laundry photos are filed under (Script Properties).
const DRIVE_FOLDER_PROP = "DRIVE_FOLDER_ID";

// ===== Pricing (server-side authority) =====
// Mirror of LOAD_TYPES / SPEEDS / ADDONS in index.html. The form shows a
// live estimate, but the figure written to the sheet is the one re-derived
// here, so a stale or tampered client can't set its own price.
// KEEP IN SYNC with index.html — the shapes are deliberately identical.
const PRICE_LOAD_TYPES = {
  assorted: { base: 240, includedKg: 7, extraPerKg: 45, feeLoadTable: true },
  blankets: { base: 240, loadKg: 5 },
  wdpress:  { rate: 210, perKg: true },
  washonly: { base: 150, includedKg: 7, extraPerKg: 30, extraUntilKg: 9, loadCapKg: 9 },
  dryonly:  { base: 150, includedKg: 7, extraPerKg: 30, extraUntilKg: 9, loadCapKg: 9 },
  foldonly: { base: 80,  loadKg: 7 },
  presskg:     { rate: 155, perKg: true },
  tops:        { rate: 40 },
  bottoms:     { rate: 55 },
  simpledress: { rate: 80 },
  longdress:   { rate: 105 },
  jacket:      { rate: 105 },
  hanger:      { rate: 25 },
};
const PRICE_SPEEDS = { standard: 0, "24hrs": 70, rush: 150, superrush: 200 };
// Minimum turnaround: the delivery slot must start at least this many hours
// after the pickup slot. Mirrors SPEEDS[].minHours in index.html. Standard
// has no hourly floor (it's day-based), so it's absent here.
const SPEED_MIN_HOURS = { "24hrs": 24, rush: 8, superrush: 5 };

// "YYYY-MM-DD HH:MM" -> Date, or null if it isn't in that shape.
function parseSlotStamp(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(v || ""));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
}

// Server-side guard for the Rush / Super Rush / 24 Hours turnaround rule.
// Returns null when the combination is fine, or an error string when the
// delivery slot lands before `pickup + minHours`. Lalamove deliveries and
// anything we can't parse are left alone.
function deliveryWindowError(data) {
  const minHours = SPEED_MIN_HOURS[data.speed];
  if (!minHours) return null;
  const delivery = parseSlotStamp(data.delivery);
  const pickup = parseSlotStamp(data.pickup);
  if (!pickup || !delivery) return null; // Lalamove / unparseable — not our call
  const earliest = new Date(pickup.getTime() + minHours * 3600 * 1000);
  if (delivery.getTime() < earliest.getTime()) {
    return "Delivery must be at least " + minHours + " hours after pickup for this speed.";
  }
  return null;
}

// Regular-customer shop pickup/delivery must use one of the five slots and
// cannot land on Saturday. Lalamove strings are left alone.
function shopSlotError(data) {
  const legs = [["Pickup", data.pickup], ["Delivery", data.delivery]];
  for (let i = 0; i < legs.length; i++) {
    const label = legs[i][0];
    const stamp = String(legs[i][1] || "");
    if (stamp.indexOf("Via Lalamove") === 0) continue;
    const parsed = parseSlotStamp(stamp);
    if (!parsed) continue;
    const date = stamp.slice(0, 10);
    const slot = stamp.slice(11, 16);
    if (isSaturdayDate(date)) {
      return label + " on Saturday is for partners only. Please use Lalamove or choose Sunday onward.";
    }
    if (slotsForDate(date).indexOf(slot) === -1) {
      return label + " must use Slot 1–5 (9:00–10:30, 11:00–12:30, 13:00–14:30, 15:00–16:30, or 17:00–18:30).";
    }
  }
  return null;
}

// Free pickup/delivery area confirmed by shop staff. BGC is free city-wide.
// Any other city, or a barangay outside these lists, must use Lalamove.
const FREE_AREA_BARANGAYS = {
  Taguig: ["West Rembo", "East Rembo", "Cembo", "South Cembo", "Pitogo", "Pembo", "Comembo", "Rizal", "Fort Bonifacio", "Post Proper Northside", "Post Proper Southside"],
  Makati: ["Guadalupe Nuevo", "Guadalupe Viejo", "Pinagkaisahan", "Poblacion", "Bel-Air", "Urdaneta", "Forbes Park", "Dasmariñas", "Dasmarinas"],
  Mandaluyong: ["Barangka Ilaya", "Barangka Itaas", "Barangka Drive", "Malamig", "Buayang Bato", "Highway Hills"],
  Pasig: ["Kapitolyo", "Pineda", "Bagong Ilog", "Buting", "Sumilang", "Santa Rosa", "Oranbo"],
  Pateros: ["Aguho", "Poblacion", "San Pedro", "Martires del 96", "Santo Rosario-Kanluran", "Santo Rosario-Silangan", "Tabacalera", "Magtanggol"],
};
function isFreeArea(city, barangay) {
  const c = String(city || "");
  if (c === "BGC") return true;
  const list = FREE_AREA_BARANGAYS[c];
  if (!list) return false;
  return list.indexOf(String(barangay || "")) !== -1;
}
function areaLalamoveError(data) {
  if (isFreeArea(data.city, data.barangay)) return null;
  const pickup = String(data.pickup || "");
  const delivery = String(data.delivery || "");
  if (pickup.indexOf("Via Lalamove") !== 0 || delivery.indexOf("Via Lalamove") !== 0) {
    return "Addresses outside the free pickup and delivery area must use Lalamove at the actual rate.";
  }
  return null;
}
// Separation options that add a machine load. Mixed washes everything
// together so it adds none; Per Bag adds one per EXTRA bag (N bags = N
// loads = N-1 extra). Mirrors SEPARATION in index.html.
const PRICE_SEPARATION = {
  whites:     { addsLoad: true },
  bedclothes: { addsLoad: true },
  bedtowels:  { addsLoad: true },
  perbag:     { addsLoad: true, perBag: true },
  mixed:      { addsLoad: false },
};
const PRICE_ADDONS = {
  bleach:          { fee: 20,  per: "load" },
  colorsafebleach: { fee: 20,  per: "load" },
  detergent:       { fee: 10,  per: "load" },
  fabcon:          { fee: 10,  per: "load" },
  extrarinse:      { fee: 50,  per: "load" },
  bag:             { fee: 200, per: "order" },
};

// ₱base per full load (up to includedKg), then +extraPerKg per *started*
// excess kg, never above the price of the next full load, and never below
// one full load (the minimum charge).
// 7kg=₱240, 7.5kg=₱285, 13kg=₱480 (240+6×45=510 would exceed 2×240), 3kg=₱240.
function loadPriceFor(t, qty) {
  if (t.rate) return t.perKg ? t.rate * Math.ceil(qty) : Math.round(t.rate * qty);
  if (t.loadKg) return t.base * Math.ceil(qty / t.loadKg);
  // Wash Only / Dry Only: ₱150 up to 7kg; 7–9kg +₱30 per started kg;
  // above 9kg becomes another load at ₱150 (9.5kg = 2 loads = ₱300).
  if (t.extraUntilKg) {
    if (qty > t.extraUntilKg) {
      return t.base * Math.max(1, Math.ceil(qty / t.loadCapKg - 1e-9));
    }
    if (qty <= t.includedKg) return t.base;
    return t.base + Math.ceil(qty - t.includedKg - 1e-9) * t.extraPerKg;
  }
  if (t.extraPerKg) {
    const baseLoads = Math.floor(qty / t.includedKg);
    // 1e-9 absorbs float dust so an exact multiple (14 / 7) doesn't bill 1 excess kg
    const excessKg = Math.max(0, Math.ceil(qty - baseLoads * t.includedKg - 1e-9));
    const capLoads = Math.ceil(qty / t.includedKg - 1e-9);
    const price = Math.min(baseLoads * t.base + excessKg * t.extraPerKg, capLoads * t.base);
    return Math.max(t.base, price); // one full load is the minimum charge
  }
  return t.base;
}

// Assorted per-load fee count: <=9kg=1, 9.1–17=2, 17.1–24=3, 24.1–35=4.
// Orders above 35kg count as 5. Mirrors assortedFeeLoads() in index.html.
function assortedFeeLoads(qty) {
  if (qty <= 9) return 1;
  if (qty <= 17) return 2;
  if (qty <= 24) return 3;
  if (qty <= 35) return 4;
  return 5;
}
// Loads a row occupies for per-load fees. Assorted uses the staff weight
// table. Wash/Dry still use the 9kg washer cap.
function loadUnitsFor(t, qty) {
  if (t.feeLoadTable) return assortedFeeLoads(qty);
  if (t.loadKg) return Math.ceil(qty / t.loadKg);
  if (t.loadCapKg) return Math.max(1, Math.ceil(qty / t.loadCapKg - 1e-9));
  return 1;
}

// Re-derives the pre-discount total from the submitted line items.
// Returns null when the payload can't be fully accounted for (unknown load
// type / speed, or a legacy payload with no per-load type ids) — the caller
// then keeps the client's figure rather than risking an under-charge.
function recomputeGross(data) {
  const rows = data.loads || [];
  if (!rows.length) return null;

  let subLoads = 0, units = 0;
  for (let i = 0; i < rows.length; i++) {
    const t = PRICE_LOAD_TYPES[rows[i].type];
    const qty = Number(rows[i].qty);
    if (!t || !(qty > 0)) return null;
    subLoads += loadPriceFor(t, qty);
    units += loadUnitsFor(t, qty);
  }

  const speedFee = PRICE_SPEEDS[data.speed];
  if (speedFee === undefined) return null;

  // Separation: each choice is an extra machine load, charged at the
  // dearest base rate in the order. Speed upgrades and per-load add-ons
  // are charged per load, including those extra separation loads.
  let sepLoads = 0;
  const sepIds = data.separationIds;
  if (sepIds) {
    if (!Array.isArray(sepIds)) return null;
    for (let k = 0; k < sepIds.length; k++) {
      const sep = PRICE_SEPARATION[sepIds[k]];
      if (!sep) return null;
      if (!sep.addsLoad) continue;
      sepLoads += sep.perBag ? Math.max(0, (Number(data.bagCount) || 1) - 1) : 1;
    }
  } else if (String(data.separation || "").trim()) {
    return null; // separations were chosen but we have no ids to price them by
  }
  let sepRate = 0;
  for (let m = 0; m < rows.length; m++) {
    const t = PRICE_LOAD_TYPES[rows[m].type];
    if (t && t.base) sepRate = Math.max(sepRate, t.base);
  }
  const subSeparation = sepLoads * sepRate;
  const subSpeed = speedFee * (units + sepLoads);

  // addonIds is the machine-readable companion to the display strings in
  // `addons`; without it we can't price add-ons and must not guess.
  let subAddons = 0;
  if (data.addonIds) {
    if (!Array.isArray(data.addonIds)) return null;
    for (let j = 0; j < data.addonIds.length; j++) {
      const a = PRICE_ADDONS[data.addonIds[j]];
      if (!a) return null;
      subAddons += a.per === "load" ? a.fee * (units + sepLoads) : a.fee;
    }
  } else if ((data.addons || []).length) {
    return null; // add-ons were chosen but we have no ids to price them by
  }

  return { subLoads: subLoads, subSpeed: subSpeed, subAddons: subAddons,
           subSeparation: subSeparation, sepLoads: sepLoads, units: units,
           gross: subLoads + subSpeed + subAddons + subSeparation };
}

function doPost(e) {
  const data = JSON.parse(e.postData.contents);
  if (data.action === "block") return handleBlock(data); // from admin.html
  if (data.action === "promo") return handlePromo(data); // from admin.html
  if (data.action === "riders") return handleRiders(data); // from admin.html (slot-capacity headcount)
  if (data.action === "riderRoster") return handleRiderRoster(data); // from admin.html (roster CRUD)
  if (data.action === "riderSchedule") return handleRiderSchedule(data); // from admin.html (daily attendance)
  if (data.action === "reassignRider") return handleReassignRider(data); // from admin.html (manual reassignment)
  if (data.action === "updateStatus") return handleUpdateStatus(data); // from admin.html (order status dropdown)
  if (data.action === "slotAdjust") return handleSlotAdjust(data); // from admin.html (+1/-1 slot buttons)
  if (data.action === "slotRiders") return handleSlotRiders(data); // from admin.html (per-slot rider count)
  if (data.action === "reschedule") return handleReschedule(data); // from admin.html (move a booking to another slot)
  if (data.action === "orderPhoto") return handleOrderPhoto(data); // from the Thank You screen

  // Reject an impossible pickup/delivery pair before recording anything.
  // The form already prevents this; a stale tab or a tampered payload can't.
  const windowErr = deliveryWindowError(data);
  if (windowErr) return jsonOut({ ok: false, error: windowErr, reload: true });
  const slotErr = shopSlotError(data);
  if (slotErr) return jsonOut({ ok: false, error: slotErr, reload: true });
  const areaErr = areaLalamoveError(data);
  if (areaErr) return jsonOut({ ok: false, error: areaErr, reload: true });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS);

  // Human-readable summary of the loads (unit is "kg" or "pc")
  const loadsText = (data.loads || [])
    .map(function (l) { return l.label + " " + (l.qty || l.kg) + (l.unit || "kg") + " = P" + l.amount; })
    .join("\n");
  const addonsText = (data.addons || []).join("\n");

  // Re-derive the pre-discount total from the line items — the client's own
  // figure is only a fallback for payloads we can't fully account for.
  let gross = Number(data.total) || 0;
  let discount = Number(data.discount) || 0;
  gross = gross + discount; // client `total` is post-discount; work from gross
  let recomputed = null;
  try {
    recomputed = recomputeGross(data);
  } catch (err) {
    console.error("recomputeGross failed: " + err);
  }
  if (recomputed) {
    if (recomputed.gross !== gross) {
      console.warn("Client gross P" + gross + " != server P" + recomputed.gross
        + " for " + data.receiptNo + " — using the server figure.");
    }
    gross = recomputed.gross;
  } else {
    console.warn("Could not re-derive a total for " + data.receiptNo + "; keeping the client figure.");
  }

  // Re-validate the promo server-side (authoritative). If it no longer holds
  // — used up, already used by this customer, expired — drop the discount so
  // it can't be reused. The customer's own order isn't in the sheet yet, so
  // customerUsedPromo won't self-match.
  let promoCode = data.promoCode || "";
  let promoOk = false;
  if (promoCode) {
    const v = validatePromo(promoCode, data.phone, data.email);
    if (v.ok) {
      promoOk = true;
      // recompute the discount off the server gross, same rule as the form
      discount = v.type === "fixed" ? Number(v.value) : Math.round(gross * Number(v.value) / 100);
      discount = Math.min(discount, gross);
    } else {
      discount = 0;
      promoCode = "";
    }
  } else {
    discount = 0; // no code ⇒ no discount, whatever the client claimed
  }
  const total = gross - discount;

  // Auto-assign the nearest on-duty rider — best-effort, computed BEFORE the
  // row is appended so the result lands in the same write (no second pass).
  // Any failure here (bad API key, geocoding down, etc.) must never stop the
  // order from being recorded. Geocode Address + Barangay + City together —
  // City/Barangay alone aren't stored back into the Address column, but
  // leaving them out of the geocoding query would badly hurt accuracy (many
  // streets/barangays share names across different Metro Manila cities).
  const fullAddress = [data.address, data.barangay, data.city].filter(Boolean).join(", ");
  let assign = { ok: false, reason: "error" };
  try {
    const pickupISO = (data.pickup || "").slice(0, 10); // "YYYY-MM-DD HH:MM" -> date part
    assign = pickRiderForOrder(fullAddress, pickupISO || todayISODate());
  } catch (err) {
    console.error("pickRiderForOrder failed: " + err);
  }

  sheet.appendRow([
    data.receiptNo,
    new Date(data.receivedAt),
    "NEW",
    data.name,
    "'" + data.phone, // keep leading zero by storing as text
    data.fb || "",
    data.contactVia || "",
    data.address,
    // "'"-prefix keeps these as text "YYYY-MM-DD HH:00" — Sheets would
    // otherwise convert them to Date values and break the slot counting below
    data.pickup ? "'" + data.pickup : "",
    data.delivery ? "'" + data.delivery : "",
    loadsText,
    data.bango,
    data.separation || "",
    addonsText,
    data.tncAgreedAt ? new Date(data.tncAgreedAt) : "", // T&C agreement timestamp
    data.speed,
    data.notes,
    promoCode,
    discount,
    total,
    assign.ok ? assign.riderName : "未アサイン",
    assign.ok ? assign.riderId : "",
    assign.ok ? assign.distanceKm.toFixed(2) : "",
    assign.ok ? new Date() : "",
    data.city || "",
    "", // Status Updated By — blank until an admin changes the status
    "", // Status Updated At
    data.barangay || "",
    "", // Photo URL — filled in later if the customer uploads photos
  ]);

  // count the use only after the order is safely recorded
  if (promoOk) {
    try { incrementPromoUse(promoCode); } catch (err) { console.error("promo increment failed: " + err); }
  }

  // Telegram notification — an error here must not break order recording
  try {
    sendTelegram(
      "🧺 New order " + data.receiptNo + "\n" +
      "👤 " + data.name + " / " + data.phone +
      (data.fb ? " / FB: " + data.fb : "") + "\n" +
      "📱 Contact via: " + (data.contactVia || "-") + "\n" +
      "📍 " + data.address + ([data.barangay, data.city].filter(Boolean).length ? ", " + [data.barangay, data.city].filter(Boolean).join(", ") : "") + "\n" +
      "🚚 Pickup: " + (data.pickup || "-") + "\n" +
      "🏠 Delivery: " + (data.delivery || "-") + "\n\n" +
      loadsText + "\n\n" +
      "🌸 Bango: " + data.bango + " / ⏱ " + data.speed + "\n" +
      "🧦 Separation: " + (data.separation || "-") +
      (addonsText ? "\n➕ " + (data.addons || []).join(", ") : "") +
      (data.notes ? "\n📝 " + data.notes : "") +
      (promoCode ? "\n🎟 Promo: " + promoCode + " (−P" + discount + ")" : "") + "\n" +
      "💰 Total: P" + total + " (estimate)"
    );
  } catch (err) {
    console.error("Telegram notify failed: " + err);
  }

  // Rider assignment notification (or a "no one on duty" alert to the
  // owner) — separate try/catch so it can never affect order recording or
  // the owner notification above.
  try {
    if (assign.ok) {
      // Fill the rider message's "Address" placeholder with Address+City
      // (riders need the city to actually find the place) — the message's
      // fixed wording/emoji structure in riderAssignmentMessage() itself is
      // untouched, only the address value passed into it is enriched.
      sendTelegramTo(assign.chatId, riderAssignmentMessage(Object.assign({}, data, { address: fullAddress }), assign, loadsText));
    } else if (assign.reason === "no_riders_on_duty") {
      sendTelegramTo(TELEGRAM_CHAT_ID, "⚠️ No riders on duty today!");
    }
  } catch (err) {
    console.error("rider assignment notify failed: " + err);
  }

  return jsonOut({ ok: true });
}

// GET ?action=slots&date=YYYY-MM-DD  (public, used by the booking form)
//   → { cap, counts: { "08:00": 1, ... } } — cap = riders that day; counts are
//     pickups + deliveries per slot (cancelled excluded). Blocked slots report full.
// GET ?action=day&date=YYYY-MM-DD&key=ADMIN_KEY  (admin.html)
//   → { ok, cap, riders, blocked: ["08:00"], bookings: [{slot, type, receipt,
//     name, phone, speed, status}] }
// GET ?action=riders&date=YYYY-MM-DD&key=ADMIN_KEY → { ok, date, riders, cap, perRider, def }
function doGet(e) {
  const p = (e && e.parameter) || {};

  if (p.action === "slots" && p.date) {
    const caps = capacitiesForDate(p.date);
    const cap = capacityForDate(p.date);
    const counts = {};
    forEachBookingOn(p.date, function (slot, type, row, idx) {
      if (String(row[idx.status]) === "CANCELLED") return;
      counts[slot] = (counts[slot] || 0) + 1;
    });
    // Manual adjustments count as extra bookings, so off-form bookings
    // (walk-ins, phone orders) consume capacity on the booking form too.
    const adjustments = slotAdjustmentsForDate(p.date);
    Object.keys(adjustments).forEach(function (slot) {
      counts[slot] = (counts[slot] || 0) + adjustments[slot];
    });
    getBlocked(p.date).forEach(function (slot) {
      counts[slot] = Math.max(counts[slot] || 0, caps[slot] != null ? caps[slot] : cap); // report as full
    });
    return jsonOut({ cap: cap, caps: caps, counts: counts });
  }

  if (p.action === "day" && p.date) {
    if (p.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
    const bookings = [];
    forEachBookingOn(p.date, function (slot, type, row, idx) {
      bookings.push({
        slot: slot,
        type: type,
        receipt: String(row[idx.receipt]),
        name: String(row[idx.name]),
        phone: String(row[idx.phone]),
        fb: String(row[idx.fb] || ""),
        speed: String(row[idx.speed]),
        status: String(row[idx.status]),
        assignedRider: String(row[idx.assignedRider] || ""),
        riderId: String(row[idx.riderId] || ""),
        statusUpdatedBy: String(row[idx.statusUpdatedBy] || ""),
        statusUpdatedAt: (row[idx.statusUpdatedAt] instanceof Date) ? row[idx.statusUpdatedAt].toISOString() : "",
      });
    });
    return jsonOut({
      ok: true, cap: capacityForDate(p.date), riders: ridersForDate(p.date),
      capOverride: capacityOverrideForDate(p.date), blocked: getBlocked(p.date), bookings: bookings,
      adjustments: slotAdjustmentsForDate(p.date),
      caps: capacitiesForDate(p.date), slotRiders: slotRidersForDate(p.date),
      defaultSlotRiders: (function () {
        const d = {}; slotsForDate(p.date).forEach(function (sl) { d[sl] = defaultRidersForSlot(sl); }); return d;
      })(),
      slotsPerRider: (function () {
        const d = {}; slotsForDate(p.date).forEach(function (sl) { d[sl] = slotsPerRiderOn(p.date, sl); }); return d;
      })(),
      weekend: isWeekendDate(p.date), weekendCap: WEEKEND_SLOT_CAP,
    });
  }

  // Admin: read the rider count for a date.
  if (p.action === "riders" && p.date) {
    if (p.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
    return jsonOut({
      ok: true, date: p.date, riders: ridersForDate(p.date), cap: capacityForDate(p.date),
      perRider: SLOTS_PER_RIDER, def: DEFAULT_RIDERS, capOverride: capacityOverrideForDate(p.date),
    });
  }

  // Admin: list the rider roster (name, base address, active, etc.) for admin.html.
  if (p.action === "riderRoster") {
    if (p.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
    return jsonOut({ ok: true, roster: readRiderRoster() });
  }

  // Admin: today's (or any date's) attendance — every roster rider plus
  // whether they're marked on-duty for that date.
  if (p.action === "riderSchedule" && p.date) {
    if (p.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
    const onDuty = onDutyRiderIdsForDate(p.date);
    const riders = readRiderRoster().map(function (r) {
      return { riderId: r.riderId, name: r.name, active: r.active, onDuty: onDuty.has(r.riderId) };
    });
    return jsonOut({ ok: true, date: p.date, riders: riders, onDutyCount: riders.filter(function (r) { return r.onDuty; }).length });
  }

  // Public: validate a promo code entered on the booking form. phone/email
  // (optional) enable the one-use-per-customer check.
  if (p.action === "promo" && p.code) {
    return jsonOut(validatePromo(p.code, p.phone, p.email));
  }

  // Admin: list all promo codes for admin.html.
  if (p.action === "promos") {
    if (p.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
    return jsonOut({ ok: true, promos: readPromos() });
  }

  return jsonOut({ ok: true });
}

// Calls cb(slot, "pickup"|"delivery", row, idx) for every booking on `date`.
function forEachBookingOn(date, cb) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return;
  const idx = {
    receipt: HEADERS.indexOf("Receipt No"),
    status: HEADERS.indexOf("Status"),
    name: HEADERS.indexOf("Name"),
    phone: HEADERS.indexOf("Phone"),
    fb: HEADERS.indexOf("Facebook URL"),
    pickup: HEADERS.indexOf("Pickup"),
    delivery: HEADERS.indexOf("Delivery"),
    speed: HEADERS.indexOf("Speed"),
    assignedRider: HEADERS.indexOf("Assigned Rider"),
    riderId: HEADERS.indexOf("Rider ID"),
    statusUpdatedBy: HEADERS.indexOf("Status Updated By"),
    statusUpdatedAt: HEADERS.indexOf("Status Updated At"),
  };
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).getValues();
  rows.forEach(function (r) {
    [["pickup", r[idx.pickup]], ["delivery", r[idx.delivery]]].forEach(function (pair) {
      const v = String(pair[1] || "");
      if (v.indexOf(date) === 0) cb(v.slice(11, 16), pair[0], r, idx);
    });
  });
}

function getBlockedSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(BLOCKED_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(BLOCKED_SHEET);
    sheet.appendRow(["Date", "Slot"]);
  }
  return sheet;
}

// ===== Riders (per-slot capacity per day) =====
function getRidersSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(RIDERS_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(RIDERS_SHEET);
    sheet.appendRow(["Date", "Count", "Updated At", "Capacity Override"]);
  }
  return sheet;
}

// Rider count for a date; DEFAULT_RIDERS if unset.
function ridersForDate(date) {
  const sheet = getRidersSheet();
  if (sheet.getLastRow() > 1) {
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][0]) === date) {
        const n = Number(rows[i][1]);
        return n > 0 ? n : DEFAULT_RIDERS;
      }
    }
  }
  return DEFAULT_RIDERS;
}

// Manual per-slot capacity override for a date (column 4 of the Riders
// sheet), set from admin.html's "Slot Capacity Override" control. Returns
// null if unset — capacityForDate() then falls back to riders × SLOTS_PER_RIDER.
function capacityOverrideForDate(date) {
  const sheet = getRidersSheet();
  if (sheet.getLastRow() > 1) {
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][0]) === date) {
        const n = Number(rows[i][3]);
        return n > 0 ? n : null;
      }
    }
  }
  return null;
}

// ===== Per-slot capacity =====
// Precedence, most specific first:
//   1. a per-slot rider count set for this exact (date, slot)  → riders × 4
//   2. a day-wide manual capacity override (Riders sheet col D)
//   3. the slot's default rider count (1 for the early/late slots, else 2) × 4
// The old day-wide rider count is no longer used for capacity: setting it
// applied to every slot at once, which is the behaviour this replaces.
function getSlotRidersSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SLOT_RIDERS_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(SLOT_RIDERS_SHEET);
    sheet.appendRow(SLOT_RIDERS_HEADERS);
  }
  return sheet;
}

// { "08:00": 1, ... } — explicitly configured rider counts for a date.
function slotRidersForDate(date) {
  const sheet = getSlotRidersSheet();
  const out = {};
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, SLOT_RIDERS_HEADERS.length).getValues().forEach(function (r) {
      if (String(r[0]) !== date) return;
      const n = Number(r[2]);
      if (n > 0) out[String(r[1])] = n;
    });
  }
  return out;
}

function capacityForSlot(date, slot, configured, dayOverride) {
  const override = dayOverride === undefined ? capacityOverrideForDate(date) : dayOverride;
  // Every slot is capped at SLOT_CAP (5). An explicit day-wide override is
  // still honoured, since that is an admin typing a number.
  if (override != null) return override;
  return SLOT_CAP;
}

// { slot: cap } for every slot the given day actually runs.
function capacitiesForDate(date) {
  const configured = slotRidersForDate(date);
  const dayOverride = capacityOverrideForDate(date);
  const out = {};
  slotsForDate(date).forEach(function (slot) {
    out[slot] = capacityForSlot(date, slot, configured, dayOverride);
  });
  return out;
}

// Coarse day-wide fallback for older clients that read a single `cap`.
// Per-slot capacities differ now, so `caps` from the same response is the
// authoritative figure — this is only a sane default when it's missing.
function capacityForDate(date) {
  const override = capacityOverrideForDate(date);
  if (override != null) return override;
  return SLOT_CAP;
}

// The slot list for a date — mirrors PD_SLOTS in index.html.
const PD_SLOT_VALUES = ["09:00", "11:00", "13:00", "15:00", "17:00"];
function slotsForDate(date) {
  return PD_SLOT_VALUES;
}

// POST { action:"slotRiders", key, date, slot, riders }
// Sets the rider count (and therefore capacity) for one slot on one date.
// riders of 0/blank clears the setting and restores the default.
function handleSlotRiders(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  if (!data.date || !data.slot) return jsonOut({ ok: false, error: "missing date/slot" });
  const riders = Math.max(0, Math.min(8, Math.round(Number(data.riders) || 0)));

  const sheet = getSlotRidersSheet();
  let rowNum = -1;
  if (sheet.getLastRow() > 1) {
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, SLOT_RIDERS_HEADERS.length).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][0]) === data.date && String(rows[i][1]) === data.slot) { rowNum = i + 2; break; }
    }
  }
  const now = new Date();
  // Column D records the capacity this setting actually produces. On weekends
  // that is the flat cap, not riders × the per-slot figure.
  const storedCapacity = SLOT_CAP;
  if (riders === 0) {
    if (rowNum > 0) sheet.deleteRow(rowNum); // back to the default
  } else if (rowNum > 0) {
    sheet.getRange(rowNum, 3, 1, 3).setValues([[riders, storedCapacity, now]]);
  } else {
    sheet.appendRow(["'" + data.date, "'" + data.slot, riders, storedCapacity, now]);
  }
  return jsonOut({
    ok: true, date: data.date, slot: data.slot,
    riders: riders || defaultRidersForSlot(data.slot),
    caps: capacitiesForDate(data.date),
  });
}

// POST { action:"riders", key, date, count?, capOverride? } — set the rider
// count and/or the manual slot-capacity override for a day. Either field can
// be omitted to leave it unchanged (e.g. the "Slot Capacity Override" UI only
// sends capOverride, the "1/2 Riders" buttons only send count). capOverride
// of 0/""/null clears the override and restores the riders×4 default.
function handleRiders(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  if (!data.date) return jsonOut({ ok: false, error: "missing date" });
  const sheet = getRidersSheet();

  let rowNum = -1, curCount = DEFAULT_RIDERS, curOverride = "";
  if (sheet.getLastRow() > 1) {
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][0]) === data.date) {
        rowNum = i + 2;
        curCount = Number(rows[i][1]) || DEFAULT_RIDERS;
        curOverride = rows[i][3];
        break;
      }
    }
  }

  const count = data.count !== undefined
    ? Math.max(0, Math.min(8, Math.round(Number(data.count))))
    : curCount;
  let override = curOverride;
  if (data.capOverride !== undefined) {
    const n = Number(data.capOverride);
    override = (n > 0) ? Math.round(n) : "";
  }

  // storing DEFAULT count with no override is fine, but keep the sheet tidy:
  // that combination removes the row entirely (nothing left to override)
  const now = new Date();
  if (count === DEFAULT_RIDERS && override === "") {
    if (rowNum > 0) sheet.deleteRow(rowNum);
  } else if (rowNum > 0) {
    sheet.getRange(rowNum, 2, 1, 3).setValues([[count, now, override]]);
  } else {
    sheet.appendRow(["'" + data.date, count, now, override]);
  }
  return jsonOut({
    ok: true, date: data.date, riders: ridersForDate(data.date),
    cap: capacityForDate(data.date), perRider: SLOTS_PER_RIDER, def: DEFAULT_RIDERS,
    capOverride: capacityOverrideForDate(data.date),
  });
}

function getBlocked(date) {
  const sheet = getBlockedSheet();
  const out = [];
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues().forEach(function (r) {
      if (String(r[0]) === date) out.push(String(r[1]));
    });
  }
  return out;
}

// POST { action: "block", key, date, slot, blocked: true|false }
function handleBlock(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  const sheet = getBlockedSheet();
  if (data.blocked) {
    if (getBlocked(data.date).indexOf(data.slot) === -1) {
      sheet.appendRow(["'" + data.date, "'" + data.slot]); // text, not Date/time values
    }
  } else {
    const rows = sheet.getDataRange().getValues();
    for (let i = rows.length - 1; i >= 1; i--) {
      if (String(rows[i][0]) === data.date && String(rows[i][1]) === data.slot) {
        sheet.deleteRow(i + 1);
      }
    }
  }
  return jsonOut({ ok: true, blocked: getBlocked(data.date) });
}

// ===== Manual slot adjustments (+1 / -1 from admin.html) =====

function getSlotAdjustSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SLOT_ADJUST_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(SLOT_ADJUST_SHEET);
    sheet.appendRow(SLOT_ADJUST_HEADERS);
  }
  return sheet;
}

// { "08:00": 2, ... } — manual extra-booking counts for a date. Slots with
// no adjustment (or an adjustment of 0) are simply absent from the map.
function slotAdjustmentsForDate(date) {
  const sheet = getSlotAdjustSheet();
  const out = {};
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, SLOT_ADJUST_HEADERS.length).getValues().forEach(function (r) {
      if (String(r[0]) !== date) return;
      const n = Number(r[2]) || 0;
      if (n > 0) out[String(r[1])] = n;
    });
  }
  return out;
}

// POST { action:"slotAdjust", key, date, slot, delta: 1|-1 }
//   or  { action:"slotAdjust", key, date, slot, adjustment: n }
// Bumps (delta) or sets (adjustment) the manual booking count for one slot.
// Clamped at 0 — "-1" only takes back an adjustment previously added here,
// it can never push the effective count below the real (form) bookings.
function handleSlotAdjust(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  if (!data.date || !data.slot) return jsonOut({ ok: false, error: "missing date/slot" });
  const absolute = data.adjustment !== undefined;
  let delta = 0;
  if (absolute) {
    if (!(Number(data.adjustment) >= 0)) return jsonOut({ ok: false, error: "adjustment must be >= 0" });
  } else {
    delta = Math.round(Number(data.delta) || 0);
    if (delta !== 1 && delta !== -1) return jsonOut({ ok: false, error: "delta must be 1 or -1" });
  }

  const sheet = getSlotAdjustSheet();
  let rowNum = -1, cur = 0;
  if (sheet.getLastRow() > 1) {
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, SLOT_ADJUST_HEADERS.length).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][0]) === data.date && String(rows[i][1]) === data.slot) {
        rowNum = i + 2;
        cur = Number(rows[i][2]) || 0;
        break;
      }
    }
  }
  const next = absolute ? Math.max(0, Math.round(Number(data.adjustment))) : Math.max(0, cur + delta);
  const now = new Date();
  if (next === 0) {
    if (rowNum > 0) sheet.deleteRow(rowNum); // keep the sheet tidy: 0 means "no adjustment"
  } else if (rowNum > 0) {
    sheet.getRange(rowNum, 3, 1, 2).setValues([[next, now]]);
  } else {
    sheet.appendRow(["'" + data.date, "'" + data.slot, next, now]);
  }
  return jsonOut({ ok: true, date: data.date, slot: data.slot, adjustment: next, adjustments: slotAdjustmentsForDate(data.date) });
}

// ===== Rider roster, attendance & auto-assignment =====
// See the constants block near the top for why this is a separate sheet
// pair from "Riders" (slot-capacity headcount).

function todayISODate() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
}

function getRiderRosterSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(RIDER_ROSTER_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(RIDER_ROSTER_SHEET);
    sheet.appendRow(RIDER_ROSTER_HEADERS);
  }
  return sheet;
}

function getRiderScheduleSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(RIDER_SCHEDULE_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(RIDER_SCHEDULE_SHEET);
    sheet.appendRow(RIDER_SCHEDULE_HEADERS);
  }
  return sheet;
}

// Returns [{ riderId, name, chatId, baseAddress, baseLat, baseLng, active }]
function readRiderRoster() {
  const sheet = getRiderRosterSheet();
  const out = [];
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, RIDER_ROSTER_HEADERS.length).getValues().forEach(function (r) {
      if (!String(r[0]).trim()) return;
      out.push({
        riderId: String(r[0]).trim(),
        name: String(r[1] || ""),
        chatId: String(r[2] || ""),
        baseAddress: String(r[3] || ""),
        baseLat: r[4] === "" ? null : Number(r[4]),
        baseLng: r[5] === "" ? null : Number(r[5]),
        active: promoTruthy(r[6]),
      });
    });
  }
  return out;
}

// "rider_1", "rider_2", ... — next unused id in the roster.
function nextRiderId() {
  const used = readRiderRoster().map(function (r) { return r.riderId; });
  let n = 1;
  while (used.indexOf("rider_" + n) !== -1) n++;
  return "rider_" + n;
}

// Geocode a free-text address via the Google Geocoding API.
// Returns { lat, lng } or null (missing key / no match / request failure).
function geocodeAddress(address) {
  const key = PropertiesService.getScriptProperties().getProperty("GEOCODING_API_KEY");
  if (!key || !address) return null;
  const url = "https://maps.googleapis.com/maps/api/geocode/json?address="
    + encodeURIComponent(address) + "&key=" + encodeURIComponent(key);
  try {
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    const json = JSON.parse(res.getContentText());
    if (json.status !== "OK" || !json.results || !json.results.length) {
      console.error("Geocoding failed for '" + address + "': " + json.status);
      return null;
    }
    const loc = json.results[0].geometry.location;
    return { lat: loc.lat, lng: loc.lng };
  } catch (err) {
    console.error("Geocoding request failed: " + err);
    return null;
  }
}

// Great-circle distance in km between two lat/lng points.
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371; // Earth radius, km
  const toRad = function (d) { return d * Math.PI / 180; };
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Rider IDs marked On Duty=TRUE for a given date (most recent row per
// rider/date wins, in case attendance was toggled more than once).
function onDutyRiderIdsForDate(date) {
  const sheet = getRiderScheduleSheet();
  const state = {}; // riderId -> boolean, last value seen wins
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, RIDER_SCHEDULE_HEADERS.length).getValues().forEach(function (r) {
      if (String(r[0]) !== date) return;
      state[String(r[1])] = promoTruthy(r[3]);
    });
  }
  const out = new Set();
  Object.keys(state).forEach(function (riderId) { if (state[riderId]) out.add(riderId); });
  return out;
}

// Core assignment logic: geocode the order address, then pick the nearest
// active + on-duty (for `dateISO`) rider with known base coordinates.
// Returns { ok:true, riderId, riderName, chatId, distanceKm, lat, lng }
// or { ok:false, reason: "no_geocode" | "no_riders_on_duty" }.
function pickRiderForOrder(address, dateISO) {
  const loc = geocodeAddress(address);
  if (!loc) return { ok: false, reason: "no_geocode" };

  const onDuty = onDutyRiderIdsForDate(dateISO);
  const candidates = readRiderRoster().filter(function (r) {
    return r.active && onDuty.has(r.riderId) && r.baseLat != null && r.baseLng != null;
  });
  if (!candidates.length) return { ok: false, reason: "no_riders_on_duty" };

  let best = null, bestKm = Infinity;
  candidates.forEach(function (r) {
    const km = haversineKm(loc.lat, loc.lng, r.baseLat, r.baseLng);
    if (km < bestKm) { bestKm = km; best = r; }
  });
  return { ok: true, riderId: best.riderId, riderName: best.name, chatId: best.chatId, distanceKm: bestKm, lat: loc.lat, lng: loc.lng };
}

// Telegram message sent to the assigned rider.
function riderAssignmentMessage(data, assign, loadsText) {
  return "🛵 New Order Assigned!\n" +
    "👤 Customer: " + data.name + "\n" +
    "📍 Address: " + data.address + "\n" +
    "📦 Order: " + loadsText + "\n" +
    "🕐 Pickup: " + (data.pickup || "-") + "\n" +
    "🕐 Delivery: " + (data.delivery || "-") + "\n" +
    "💰 Total: ₱" + data.total + "\n" +
    "📌 Map: https://maps.google.com/?q=" + assign.lat + "," + assign.lng;
}

// POST { action:"riderRoster", key, op:"save"|"toggle"|"delete", riderId,
//        name, chatId, baseAddress, active }
// "save" upserts (riderId omitted ⇒ new rider, auto-assigned an id); the
// base address is (re-)geocoded whenever it's provided on save.
function handleRiderRoster(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  const sheet = getRiderRosterSheet();

  let rowNum = -1;
  if (data.riderId && sheet.getLastRow() > 1) {
    const ids = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === data.riderId) { rowNum = i + 2; break; }
    }
  }

  if (data.op === "delete") {
    if (rowNum > 0) sheet.deleteRow(rowNum);
  } else if (data.op === "toggle") {
    if (rowNum > 0) {
      const cur = promoTruthy(sheet.getRange(rowNum, 7).getValue());
      sheet.getRange(rowNum, 7).setValue(!cur);
    }
  } else { // save (upsert)
    const riderId = data.riderId || nextRiderId();
    // keep existing coords if the address wasn't changed; re-geocode if it was
    let lat = "", lng = "";
    if (rowNum > 0) {
      const existing = sheet.getRange(rowNum, 1, 1, RIDER_ROSTER_HEADERS.length).getValues()[0];
      lat = existing[4]; lng = existing[5];
    }
    const addressChanged = rowNum < 0 || String(data.baseAddress || "") !== (rowNum > 0 ? String(sheet.getRange(rowNum, 4).getValue()) : "");
    if (data.baseAddress && addressChanged) {
      const loc = geocodeAddress(data.baseAddress);
      if (loc) { lat = loc.lat; lng = loc.lng; }
      else { lat = ""; lng = ""; } // couldn't geocode — leave blank rather than stale
    }
    const row = [
      riderId,
      data.name || "",
      data.chatId || "",
      data.baseAddress || "",
      lat,
      lng,
      data.active === false ? false : true,
    ];
    if (rowNum > 0) sheet.getRange(rowNum, 1, 1, RIDER_ROSTER_HEADERS.length).setValues([row]);
    else sheet.appendRow(row);
  }
  return jsonOut({ ok: true, roster: readRiderRoster() });
}

// Editor utility: bulk-geocode any roster rows missing coordinates (handy
// if base addresses were typed directly into the sheet instead of via
// admin.html). Run manually from the Apps Script editor.
function geocodeAllRiderBases() {
  const sheet = getRiderRosterSheet();
  if (sheet.getLastRow() < 2) return;
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, RIDER_ROSTER_HEADERS.length).getValues();
  rows.forEach(function (r, i) {
    const address = String(r[3] || "");
    const hasCoords = r[4] !== "" && r[5] !== "";
    if (!address || hasCoords) return;
    const loc = geocodeAddress(address);
    if (loc) sheet.getRange(i + 2, 5, 1, 2).setValues([[loc.lat, loc.lng]]);
  });
}

// POST { action:"riderSchedule", key, date, entries: [{riderId, onDuty}] }
// Replaces the day's attendance rows with the given entries.
function handleRiderSchedule(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  if (!data.date || !Array.isArray(data.entries)) return jsonOut({ ok: false, error: "missing date/entries" });

  const sheet = getRiderScheduleSheet();
  // drop any existing rows for this date, then write fresh ones — simplest
  // way to guarantee one row per rider per day with no stale duplicates
  if (sheet.getLastRow() > 1) {
    const all = sheet.getRange(2, 1, sheet.getLastRow() - 1, RIDER_SCHEDULE_HEADERS.length).getValues();
    for (let i = all.length - 1; i >= 0; i--) {
      if (String(all[i][0]) === data.date) sheet.deleteRow(i + 2);
    }
  }
  const roster = readRiderRoster();
  const now = new Date();
  const newRows = data.entries.map(function (en) {
    const r = roster.filter(function (x) { return x.riderId === en.riderId; })[0];
    return ["'" + data.date, en.riderId, r ? r.name : "", en.onDuty === true, now];
  });
  if (newRows.length) {
    sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, RIDER_SCHEDULE_HEADERS.length).setValues(newRows);
  }
  const onDuty = onDutyRiderIdsForDate(data.date);
  return jsonOut({ ok: true, date: data.date, onDutyCount: onDuty.size });
}

// POST { action:"reassignRider", key, receiptNo, riderId }
// Manually reassign an order to a different rider; re-geocodes the order's
// stored address (coordinates aren't persisted per-order) and re-sends the
// assignment Telegram message to the newly chosen rider.
function handleReassignRider(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  if (!data.receiptNo || !data.riderId) return jsonOut({ ok: false, error: "missing receiptNo/riderId" });

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return jsonOut({ ok: false, error: "no orders" });
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).getValues();
  let rowNum = -1, orderRow = null;
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][HEADERS.indexOf("Receipt No")]) === data.receiptNo) { rowNum = i + 2; orderRow = rows[i]; break; }
  }
  if (rowNum < 0) return jsonOut({ ok: false, error: "order not found" });

  const rider = readRiderRoster().filter(function (r) { return r.riderId === data.riderId; })[0];
  if (!rider) return jsonOut({ ok: false, error: "rider not found" });

  const address = String(orderRow[HEADERS.indexOf("Address")]);
  const city = String(orderRow[HEADERS.indexOf("City")] || "");
  const barangay = String(orderRow[HEADERS.indexOf("Barangay")] || "");
  const fullAddress = [address, barangay, city].filter(Boolean).join(", ");
  const loc = geocodeAddress(fullAddress);
  const distanceKm = (loc && rider.baseLat != null && rider.baseLng != null)
    ? haversineKm(loc.lat, loc.lng, rider.baseLat, rider.baseLng) : null;

  const iAssignedRider = HEADERS.indexOf("Assigned Rider");
  sheet.getRange(rowNum, iAssignedRider + 1, 1, 4).setValues([[
    rider.name,
    rider.riderId,
    distanceKm != null ? distanceKm.toFixed(2) : "",
    new Date(),
  ]]);

  // re-notify the newly assigned rider — best-effort
  try {
    if (rider.chatId && loc) {
      const fakeOrder = {
        name: String(orderRow[HEADERS.indexOf("Name")]),
        address: fullAddress,
        pickup: String(orderRow[HEADERS.indexOf("Pickup")]),
        delivery: String(orderRow[HEADERS.indexOf("Delivery")]),
        total: String(orderRow[HEADERS.indexOf("Total (PHP)")]),
      };
      const loadsText = String(orderRow[HEADERS.indexOf("Loads")]);
      sendTelegramTo(rider.chatId, riderAssignmentMessage(fakeOrder, { lat: loc.lat, lng: loc.lng }, loadsText));
    }
  } catch (err) {
    console.error("reassign notify failed: " + err);
  }

  return jsonOut({ ok: true, riderName: rider.name, riderId: rider.riderId, distanceKm: distanceKm });
}

// POST { action:"updateStatus", key, receiptNo, status, updatedBy }
// Changes an order's Status from admin.html and records who made the change
// and when. `status` must be one of STATUSES (unchanged in this feature —
// the 5-value list stays NEW/WASHING/READY/PICKED UP/CANCELLED for now).
function handleUpdateStatus(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  if (!data.receiptNo || !data.status) return jsonOut({ ok: false, error: "missing receiptNo/status" });
  if (STATUSES.indexOf(data.status) === -1) return jsonOut({ ok: false, error: "invalid status" });

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return jsonOut({ ok: false, error: "no orders" });
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).getValues();
  let rowNum = -1;
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][HEADERS.indexOf("Receipt No")]) === data.receiptNo) { rowNum = i + 2; break; }
  }
  if (rowNum < 0) return jsonOut({ ok: false, error: "order not found" });

  const now = new Date();
  const updatedBy = String(data.updatedBy || "").trim();
  sheet.getRange(rowNum, HEADERS.indexOf("Status") + 1).setValue(data.status);
  sheet.getRange(rowNum, HEADERS.indexOf("Status Updated By") + 1, 1, 2).setValues([[updatedBy, now]]);

  return jsonOut({ ok: true, receiptNo: data.receiptNo, status: data.status, updatedBy: updatedBy, updatedAt: now.toISOString() });
}

// ===== Reschedule (from admin.html) =====
// Standard / 24 Hours also carry a day floor — the delivery DATE must be at
// least this many days after the pickup date. Mirrors SPEEDS[].days in
// index.html (the hourly floor is SPEED_MIN_HOURS above).
const SPEED_MIN_DAYS = { standard: 2, "24hrs": 1 };

// The booking form's pickup → delivery rules, applied to a proposed pair of
// "YYYY-MM-DD HH:MM" stamps. Returns null when fine, else an error string.
// A Lalamove delivery has no slot, so there is nothing to compare.
function scheduleRuleError(speed, pickupStamp, deliveryStamp) {
  const pickup = parseSlotStamp(pickupStamp);
  const delivery = parseSlotStamp(deliveryStamp);
  if (!pickup || !delivery) return null;
  if (delivery.getTime() <= pickup.getTime()) return "Delivery must be after pickup.";
  const minDays = SPEED_MIN_DAYS[speed];
  if (minDays) {
    const pickupDay = new Date(pickup.getFullYear(), pickup.getMonth(), pickup.getDate());
    const deliveryDay = new Date(delivery.getFullYear(), delivery.getMonth(), delivery.getDate());
    if (Math.round((deliveryDay - pickupDay) / 86400000) < minDays) {
      return "Delivery must be at least " + minDays + " day" + (minDays === 1 ? "" : "s") + " after pickup for this speed.";
    }
  }
  return deliveryWindowError({ speed: speed, pickup: pickupStamp, delivery: deliveryStamp });
}

// Bookings held in one (date, slot): form orders that aren't cancelled plus
// manual adjustments — the same figure ?action=slots reports to the form.
function slotUsage(date, slot) {
  let used = slotAdjustmentsForDate(date)[slot] || 0;
  forEachBookingOn(date, function (s, type, row, idx) {
    if (s === slot && String(row[idx.status]) !== "CANCELLED") used++;
  });
  return used;
}

// POST { action:"reschedule", key, receiptNo, type:"pickup"|"delivery", date, slot, updatedBy? }
// Moves one leg of an existing order to another slot. Only that order's
// Pickup or Delivery cell is rewritten — every other column stays as it was.
// Slot usage is counted from the Orders sheet, so this one write both
// releases the old slot and takes the new one.
function handleReschedule(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  const type = data.type;
  const date = String(data.date || "");
  const slot = String(data.slot || "");
  if (!data.receiptNo) return jsonOut({ ok: false, error: "missing receiptNo" });
  if (type !== "pickup" && type !== "delivery") return jsonOut({ ok: false, error: "type must be pickup or delivery" });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || slotsForDate(date).indexOf(slot) === -1) {
    return jsonOut({ ok: false, error: "That isn't a time slot on " + date + "." });
  }
  const target = date + " " + slot;
  if (parseSlotStamp(target).getTime() <= Date.now()) {
    return jsonOut({ ok: false, error: "That slot has already started." });
  }

  // Held across the capacity check and the write, so two admins can't both
  // take the last place in the same slot.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return jsonOut({ ok: false, error: "The server is busy. Please try again." });
  let row, from;
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
    if (!sheet || sheet.getLastRow() < 2) return jsonOut({ ok: false, error: "no orders" });
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).getValues();
    const iReceipt = HEADERS.indexOf("Receipt No");
    let rowNum = -1;
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][iReceipt]) === data.receiptNo) { rowNum = i + 2; row = rows[i]; break; }
    }
    if (rowNum < 0) return jsonOut({ ok: false, error: "order not found" });

    const status = String(row[HEADERS.indexOf("Status")]);
    if (status === "CANCELLED" || status === "DELIVERED") {
      return jsonOut({ ok: false, error: "This order is " + status + " and can't be rescheduled." });
    }
    const iCol = HEADERS.indexOf(type === "pickup" ? "Pickup" : "Delivery");
    from = String(row[iCol] || "");
    if (from === target) return jsonOut({ ok: false, error: "The " + type + " is already in that slot." });

    // The order's speed (and price) don't change, so the new times must
    // still satisfy that speed's turnaround.
    const pickup = type === "pickup" ? target : String(row[HEADERS.indexOf("Pickup")] || "");
    const delivery = type === "delivery" ? target : String(row[HEADERS.indexOf("Delivery")] || "");
    const ruleErr = scheduleRuleError(String(row[HEADERS.indexOf("Speed")]), pickup, delivery);
    if (ruleErr) {
      return jsonOut({ ok: false, error: ruleErr + (type === "pickup"
        ? " The delivery is " + (delivery || "-") + " — move it first."
        : " The pickup is " + (pickup || "-") + ".") });
    }

    if (getBlocked(date).indexOf(slot) !== -1) return jsonOut({ ok: false, error: "That slot is blocked." });
    const cap = capacityForSlot(date, slot);
    const used = slotUsage(date, slot);
    if (used >= cap) return jsonOut({ ok: false, error: "That slot is full (" + used + " / " + cap + ")." });

    sheet.getRange(rowNum, iCol + 1).setValue("'" + target); // text, same as a new order
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  // Tell the shop and the assigned rider — best-effort, the move is saved.
  try {
    const by = String(data.updatedBy || "").trim();
    const msg = "🔁 Rescheduled " + data.receiptNo + "\n" +
      "👤 " + row[HEADERS.indexOf("Name")] + "\n" +
      (type === "pickup" ? "🚚 Pickup: " : "🏠 Delivery: ") + (from || "-") + " → " + target +
      (by ? "\n✏️ by " + by : "");
    sendTelegram(msg);
    const chatId = riderChatIdFor(String(row[HEADERS.indexOf("Rider ID")] || ""));
    if (chatId) sendTelegramTo(chatId, msg);
  } catch (err) {
    console.error("reschedule notify failed: " + err);
  }

  return jsonOut({ ok: true, receiptNo: data.receiptNo, type: type, from: from, to: target });
}

// ===== Laundry photos (optional, from the Thank You screen) =====
// POST { action:"orderPhoto", receiptNo, name, fileName, mimeType, data(base64) }
// One photo per request — base64 inflates a 10MB image to ~13MB and GAS
// rejects very large bodies, so batching them is unreliable.
// Files land in  <DRIVE_FOLDER_ID>/YYYY-MM/<receiptNo>_<customer name>/.
function handleOrderPhoto(data) {
  if (!data.receiptNo || !data.data) return jsonOut({ ok: false, error: "missing receiptNo/data" });
  const rootId = PropertiesService.getScriptProperties().getProperty(DRIVE_FOLDER_PROP);
  if (!rootId) return jsonOut({ ok: false, error: "photo uploads are not configured" });

  let url;
  try {
    const root = DriveApp.getFolderById(rootId);
    const month = String(data.receiptNo).slice(3, 7) + "-" + String(data.receiptNo).slice(7, 9); // LP-YYYYMMDD-...
    const monthFolder = childFolder(root, /^\d{4}-\d{2}$/.test(month) ? month : "unfiled");
    const safeName = String(data.name || "").replace(/[\\/:*?"<>|]/g, "").trim();
    const orderFolder = childFolder(monthFolder, data.receiptNo + (safeName ? "_" + safeName : ""));

    const blob = Utilities.newBlob(
      Utilities.base64Decode(data.data),
      data.mimeType || "image/jpeg",
      data.fileName || (data.receiptNo + ".jpg")
    );
    const file = orderFolder.createFile(blob);
    // The rider opens this from a Telegram message, so it needs to be readable
    // without a Google login. Nothing but the photo is exposed.
    try {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (err) {
      console.warn("could not relax sharing on the photo: " + err);
    }
    url = file.getUrl();
  } catch (err) {
    console.error("photo upload failed: " + err);
    return jsonOut({ ok: false, error: "could not save the photo" });
  }

  // Record it against the order — appended, so multiple photos accumulate.
  let orderRow = null;
  try {
    orderRow = appendPhotoUrl(data.receiptNo, url);
  } catch (err) {
    console.error("could not record the photo URL: " + err);
  }

  // Let the assigned rider know — best-effort, never fails the upload.
  try {
    if (orderRow) {
      const chatId = riderChatIdFor(String(orderRow[HEADERS.indexOf("Rider ID")] || ""));
      if (chatId) sendTelegramTo(chatId, "📷 Customer uploaded laundry photo(s): " + url);
    }
  } catch (err) {
    console.error("photo notify failed: " + err);
  }

  return jsonOut({ ok: true, url: url });
}

// Find (or create) a sub-folder by name.
function childFolder(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

// Append a URL to the order's Photo URL cell (comma-separated). Returns the
// order row, or null when the receipt isn't found.
function appendPhotoUrl(receiptNo, url) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return null;
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).getValues();
  const iReceipt = HEADERS.indexOf("Receipt No");
  const iPhoto = HEADERS.indexOf("Photo URL");
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][iReceipt]) !== receiptNo) continue;
    const cell = sheet.getRange(i + 2, iPhoto + 1);
    const existing = String(cell.getValue() || "").trim();
    cell.setValue(existing ? existing + ", " + url : url);
    return rows[i];
  }
  return null;
}

// Telegram chat id for a rider id, or "" when unknown.
function riderChatIdFor(riderId) {
  if (!riderId) return "";
  const rider = readRiderRoster().filter(function (r) { return r.riderId === riderId; })[0];
  return rider ? rider.chatId : "";
}

// ===== Promo codes =====
function getPromoSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(PROMO_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(PROMO_SHEET);
    sheet.appendRow(PROMO_HEADERS);
  }
  return sheet;
}

function promoToISO(v) {
  if (!v) return "";
  if (Object.prototype.toString.call(v) === "[object Date]") {
    return Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd");
  }
  return String(v).slice(0, 10); // already "YYYY-MM-DD"
}

function promoTruthy(v) {
  const s = String(v).toUpperCase();
  return v === true || s === "TRUE" || s === "YES" || s === "1" || s === "✓";
}

// Returns [{ code, type, value, validUntil, active, notes, maxUses, usedCount, oncePerCustomer }]
// (older 6-column sheets read maxUses/usedCount = 0 and oncePerCustomer = false.)
function readPromos() {
  const sheet = getPromoSheet();
  const out = [];
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, PROMO_HEADERS.length).getValues().forEach(function (r) {
      if (!String(r[0]).trim()) return;
      out.push({
        code: String(r[0]).trim().toUpperCase(),
        type: String(r[1]).trim().toLowerCase() === "fixed" ? "fixed" : "percent",
        value: Number(r[2]) || 0,
        validUntil: promoToISO(r[3]),
        active: promoTruthy(r[4]),
        notes: String(r[5] || ""),
        maxUses: Number(r[6]) || 0,          // 0 / blank = unlimited
        usedCount: Number(r[7]) || 0,
        oncePerCustomer: promoTruthy(r[8]),
      });
    });
  }
  return out;
}

// Normalise a phone (digits only) for customer matching.
function normPhone(p) { return String(p || "").replace(/\D/g, ""); }

// Has this customer (phone or email) already used this promo code? Scans Orders.
function customerUsedPromo(code, phone, email) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return false;
  const iPhone = HEADERS.indexOf("Phone");
  const iPromo = HEADERS.indexOf("Promo Code");
  const iEmail = HEADERS.indexOf("Email"); // -1 unless an Email column exists
  const wantPhone = normPhone(phone);
  const wantEmail = String(email || "").trim().toLowerCase();
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).getValues();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][iPromo]).trim().toUpperCase() !== code) continue;
    if (wantPhone && normPhone(rows[i][iPhone]) === wantPhone) return true;
    if (wantEmail && iEmail >= 0 && String(rows[i][iEmail]).trim().toLowerCase() === wantEmail) return true;
  }
  return false;
}

// Public validation used by the booking form. phone/email are optional; when
// present they enable the per-customer check.
function validatePromo(codeRaw, phone, email) {
  const code = String(codeRaw).trim().toUpperCase();
  const promo = readPromos().filter(function (p) { return p.code === code; })[0];
  if (!promo) return { ok: false, reason: "Code not found." };
  if (!promo.active) return { ok: false, reason: "This code is no longer active." };
  if (promo.validUntil) {
    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
    if (promo.validUntil < today) return { ok: false, reason: "This code has expired." };
  }
  // ① total usage cap (0 / blank = unlimited)
  if (promo.maxUses > 0 && promo.usedCount >= promo.maxUses) {
    return { ok: false, reason: "This promo code has already been used." };
  }
  // ② one use per customer (only checkable once we know phone/email)
  if (promo.oncePerCustomer && (phone || email) && customerUsedPromo(code, phone, email)) {
    return { ok: false, reason: "This code can only be used once per customer." };
  }
  return { ok: true, code: promo.code, type: promo.type, value: promo.value, validUntil: promo.validUntil };
}

// Increment the Used Count for a code (called on a valid order submit).
function incrementPromoUse(codeRaw) {
  const code = String(codeRaw).trim().toUpperCase();
  const sheet = getPromoSheet();
  if (sheet.getLastRow() < 2) return;
  const codes = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < codes.length; i++) {
    if (String(codes[i][0]).trim().toUpperCase() === code) {
      const cell = sheet.getRange(i + 2, 8); // Used Count column
      cell.setValue((Number(cell.getValue()) || 0) + 1);
      return;
    }
  }
}

// POST { action:"promo", key, op:"save"|"delete"|"toggle", code, type, value, validUntil, active }
function handlePromo(data) {
  if (data.key !== ADMIN_KEY) return jsonOut({ ok: false, error: "wrong key" });
  const sheet = getPromoSheet();
  const code = String(data.code || "").trim().toUpperCase();
  if (!code) return jsonOut({ ok: false, error: "missing code" });

  // find existing row (1-based, header on row 1)
  let rowNum = -1;
  if (sheet.getLastRow() > 1) {
    const codes = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
    for (let i = 0; i < codes.length; i++) {
      if (String(codes[i][0]).trim().toUpperCase() === code) { rowNum = i + 2; break; }
    }
  }

  if (data.op === "delete") {
    if (rowNum > 0) sheet.deleteRow(rowNum);
  } else if (data.op === "toggle") {
    if (rowNum > 0) {
      const cur = promoTruthy(sheet.getRange(rowNum, 5).getValue());
      sheet.getRange(rowNum, 5).setValue(!cur);
    }
  } else if (data.op === "reset") {
    if (rowNum > 0) sheet.getRange(rowNum, 8).setValue(0); // reset Used Count
  } else { // save (upsert)
    const type = String(data.type).toLowerCase() === "fixed" ? "fixed" : "percent";
    // preserve the running Used Count when editing an existing code
    const usedCount = rowNum > 0 ? (Number(sheet.getRange(rowNum, 8).getValue()) || 0) : 0;
    const row = [
      "'" + code,
      type,
      Number(data.value) || 0,
      data.validUntil ? "'" + String(data.validUntil).slice(0, 10) : "",
      data.active === false ? false : true,
      data.notes || "",
      Math.max(0, Math.round(Number(data.maxUses) || 0)),
      usedCount,
      data.oncePerCustomer === true,
    ];
    if (rowNum > 0) sheet.getRange(rowNum, 1, 1, PROMO_HEADERS.length).setValues([row]);
    else sheet.appendRow(row);
  }
  return jsonOut({ ok: true, promos: readPromos() });
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// Sends to the shop-owner chat (TELEGRAM_CHAT_ID) — unchanged behaviour.
function sendTelegram(text) {
  sendTelegramTo(TELEGRAM_CHAT_ID, text);
}

// Sends to an arbitrary chat id (e.g. a rider's Telegram chat), using the
// same bot. No-op if the bot token or the target chat id is unset/blank/
// still the placeholder value.
function sendTelegramTo(chatId, text) {
  if (TELEGRAM_BOT_TOKEN.indexOf("PASTE_") === 0) return;
  if (!chatId || String(chatId).indexOf("PASTE_") === 0) return;
  UrlFetchApp.fetch("https://api.telegram.org/bot" + TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "post",
    payload: { chat_id: chatId, text: text },
    muteHttpExceptions: true,
  });
}

// Run this once from the editor: creates the Orders sheet with headers,
// adds the Status dropdown (column C) and status colors, freezes the header row.
function setupSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS);
  sheet.setFrozenRows(1);
  getBlockedSheet();    // create the BlockedSlots sheet too
  getSlotAdjustSheet(); // and the SlotAdjustments sheet (manual +1/-1)
  getSlotRidersSheet(); // and the SlotRiders sheet (per-slot rider counts)
  const riders = getRidersSheet(); // create the Riders sheet too (slot-capacity headcount)
  // backfill the 4th header on a pre-existing Riders sheet from before the
  // Slot Capacity Override feature — safe no-op if it's already there
  if (String(riders.getRange(1, 4).getValue()) !== "Capacity Override") {
    riders.getRange(1, 4).setValue("Capacity Override");
  }

  // PromoCodes sheet — seed the FIRSTORDER code + a disabled example
  const promo = getPromoSheet();
  if (promo.getLastRow() === 1) {
    // Code, Type, Value, Valid Until, Active, Notes, Max Uses, Used Count, One Time Per Customer
    promo.appendRow(["'FIRSTORDER", "percent", 10, "'2026-08-31", true, "10% off, first order only", 1, 0, true]);
    promo.appendRow(["'WELCOME50", "fixed", 50, "", false, "Example: ₱50 off (inactive)", 0, 0, false]);
  }
  promo.setFrozenRows(1);

  // RiderRoster sheet — seed 2 placeholder riders (edit these in admin.html
  // or directly in the sheet; base address needs geocoding — either save it
  // once from admin.html, or type it in and run geocodeAllRiderBases()).
  const roster = getRiderRosterSheet();
  if (roster.getLastRow() === 1) {
    roster.appendRow(["rider_1", "Rider 1 (edit me)", "PASTE_RIDER1_CHAT_ID", "", "", "", true]);
    roster.appendRow(["rider_2", "Rider 2 (edit me)", "PASTE_RIDER2_CHAT_ID", "", "", "", true]);
  }
  roster.setFrozenRows(1);
  getRiderScheduleSheet(); // create the RiderSchedule sheet too

  // Dropdown of the four current statuses. allowInvalid stays TRUE on
  // purpose: legacy rows still holding WASHING / READY / CANCELLED keep
  // their value instead of being flagged or blocked.
  const statusRange = sheet.getRange("C2:C1000");
  statusRange.setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(STATUSES, true).setAllowInvalid(true).build()
  );

  sheet.setConditionalFormatRules(STATUSES.map(function (s, i) {
    return SpreadsheetApp.newConditionalFormatRule()
      .whenTextEqualTo(s)
      .setBackground(STATUS_COLORS[i])
      .setRanges([statusRange])
      .build();
  }));
}

// Run this once from the editor to check your Telegram settings.
function testTelegram() {
  sendTelegram("✅ Laundry+ notification test — it works!");
}
