require('dotenv').config();
const mongoose = require('mongoose');
const Product = require('../src/models/Product');

/**
 * Exact dimensions (cm) & weights (kg) mapped from Aurex product specs, descriptions,
 * AU commercial hardware benchmarks, and material/section geometry.
 * Length/Width/Height are stored in centimetres; Weight in kilograms.
 */
const CATALOG_FREIGHT_DATA = {
  // Accessories & Body Panels
  'ATP-ACC-01': { lengthCm: 25, widthCm: 8, heightCm: 6, weightKg: 1.4, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (1.1-1.8kg dock bumper class)' },
  'ATP-ACC-02': { lengthCm: 120, widthCm: 45, heightCm: 40, weightKg: 32.0, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (30-39kg 1200mm AU steel toolbox)' },
  'ATP-ACC-03': { lengthCm: 20, widthCm: 15, heightCm: 6, weightKg: 0.3, shippingClass: 'PARCEL', weightSource: 'SPEC (25.5g x 10 = 0.255kg + bag)' },
  'ATP-ACC-04': { lengthCm: 20, widthCm: 15, heightCm: 6, weightKg: 0.3, shippingClass: 'PARCEL', weightSource: 'SPEC (26.1g x 10 = 0.261kg + bag)' },
  'ATP-ACC-05': { lengthCm: 28, widthCm: 8, heightCm: 7.5, weightKg: 1.7, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (280x80x75 D-section rubber buffer)' },
  'ATP-ACC-06': { lengthCm: 430, widthCm: 230, heightCm: 2, weightKg: 74.2, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (9.89 m2 x 7.5 kg/m2)' },
  'ATP-ACC-07': { lengthCm: 240, widthCm: 230, heightCm: 2, weightKg: 41.4, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~41.4 kg)' },
  'ATP-ACC-08': { lengthCm: 240, widthCm: 120, heightCm: 2, weightKg: 21.6, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~21.6 kg)' },
  'ATP-ACC-09': { lengthCm: 280, widthCm: 120, heightCm: 2, weightKg: 25.2, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~25.2 kg)' },
  'ATP-ACC-10': { lengthCm: 320, widthCm: 120, heightCm: 2, weightKg: 28.8, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~28.8 kg)' },
  'ATP-ACC-11': { lengthCm: 240, widthCm: 120, heightCm: 2, weightKg: 28.5, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (2.88m2 @ 9.9 kg/m2 from ACC-13)' },
  'ATP-ACC-12': { lengthCm: 280, widthCm: 120, heightCm: 2, weightKg: 33.3, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (3.36m2 @ 9.9 kg/m2 from ACC-13)' },
  'ATP-ACC-13': { lengthCm: 320, widthCm: 120, heightCm: 2, weightKg: 38.0, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~38 kg)' },
  'ATP-ACC-14': { lengthCm: 280, widthCm: 120, heightCm: 3, weightKg: 22.5, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (3.36m2 FRP+XPS 40kg/m3)' },
  'ATP-ACC-15': { lengthCm: 320, widthCm: 120, heightCm: 3, weightKg: 25.7, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (3.84m2 FRP+XPS 40kg/m3)' },
  'ATP-ACC-16': { lengthCm: 430, widthCm: 230, heightCm: 2, weightKg: 74.2, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (9.89 m2 x 7.5 kg/m2)' },

  // Tail Lifts & Power Unit
  'ATP-TL-01': { lengthCm: 245, widthCm: 240, heightCm: 45, weightKg: 450, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~450 kg complete assembly)' },
  'ATP-TL-02': { lengthCm: 245, widthCm: 220, heightCm: 45, weightKg: 435, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~435 kg)' },
  'ATP-TL-03': { lengthCm: 245, widthCm: 260, heightCm: 45, weightKg: 465, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~465 kg)' },
  'ATP-TL-04': { lengthCm: 245, widthCm: 240, heightCm: 45, weightKg: 410, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~410 kg tare)' },
  'ATP-TL-05': { lengthCm: 245, widthCm: 260, heightCm: 45, weightKg: 620, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (~620 kg)' },
  'ATP-TL-06': { lengthCm: 55, widthCm: 25, heightCm: 25, weightKg: 18.5, shippingClass: 'PARCEL', weightSource: 'SPEC (18.5 kg dry weight)' },

  // Door Hardware, Locks, Hinges, Retainers
  'ATP-TP-01': { lengthCm: 38, widthCm: 20, heightCm: 12, weightKg: 4.8, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (4.0-5.5kg 27mm cam kit less pipe)' },
  'ATP-TP-02': { lengthCm: 28, widthCm: 18, heightCm: 10, weightKg: 3.0, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (27mm cam sub-assembly less handle)' },
  'ATP-TP-03': { lengthCm: 38, widthCm: 20, heightCm: 12, weightKg: 4.8, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (27mm stainless cam kit)' },
  'ATP-TP-04': { lengthCm: 28, widthCm: 6, heightCm: 4, weightKg: 1.4, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (1.2-1.7kg 280mm forged hinge)' },
  'ATP-TP-05': { lengthCm: 28, widthCm: 6, heightCm: 4, weightKg: 1.4, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (1.2-1.7kg 280mm strap hinge)' },
  'ATP-TP-06': { lengthCm: 16, widthCm: 8, heightCm: 3, weightKg: 0.55, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (304 SS side door hinge)' },
  'ATP-TP-07': { lengthCm: 450, widthCm: 8, heightCm: 2, weightKg: 6.8, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (~1.51 kg/m x 4.5m steel Q-track)' },
  'ATP-TP-08': { lengthCm: 450, widthCm: 8, heightCm: 2, weightKg: 6.8, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (~1.51 kg/m x 4.5m 304 SS Q-track)' },
  'ATP-TP-09': { lengthCm: 305, widthCm: 13.2, heightCm: 1.5, weightKg: 5.0, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (3050x132x2mm steel F-track)' },
  'ATP-TP-10': { lengthCm: 22, widthCm: 14, heightCm: 10, weightKg: 3.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (3-6kg ductile slide post base)' },
  'ATP-TP-11': { lengthCm: 200, widthCm: 160, heightCm: 5, weightKg: 10.5, shippingClass: 'PALLET_HEAVY', weightSource: 'CALCULATED_GEOMETRY (32x2.5mm steel tube 1.82 kg/m)' },
  'ATP-TP-12': { lengthCm: 205, widthCm: 160, heightCm: 5, weightKg: 10.8, shippingClass: 'PALLET_HEAVY', weightSource: 'CALCULATED_GEOMETRY (32x2.5mm steel tube 1.82 kg/m)' },
  'ATP-TP-13': { lengthCm: 160, widthCm: 125, heightCm: 5, weightKg: 9.0, shippingClass: 'OVERSIZED_BULKY', weightSource: 'CALCULATED_GEOMETRY (32x2.5mm steel tube 1.82 kg/m)' },
  'ATP-TP-14': { lengthCm: 228, widthCm: 8, heightCm: 6, weightKg: 5.8, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (4.5-6.0kg AU shoring bar 2280-2640mm)' },
  'ATP-TP-15': { lengthCm: 18, widthCm: 6, heightCm: 4, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (Steel spring bolt hardware)' },
  'ATP-TP-16': { lengthCm: 18, widthCm: 8, heightCm: 5, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (F-track fitting + 50mm strap)' },
  'ATP-TP-17': { lengthCm: 24, widthCm: 8, heightCm: 5, weightKg: 0.6, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (E/Q fitting + forged snap hook)' },
  'ATP-TP-18': { lengthCm: 12, widthCm: 8, heightCm: 7, weightKg: 0.35, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (65x50mm pressed steel catch)' },
  'ATP-TP-20': { lengthCm: 14, widthCm: 11, heightCm: 5.5, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (400-450g 120x92mm flush paddle lock)' },
  'ATP-TP-21': { lengthCm: 34, widthCm: 7, heightCm: 5, weightKg: 0.75, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (335x63mm SS grab handle)' },
  'ATP-TP-22': { lengthCm: 33, widthCm: 6, heightCm: 5, weightKg: 0.75, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (330mm x 25mm OD tube)' },
  'ATP-TP-23': { lengthCm: 23, widthCm: 6, heightCm: 3, weightKg: 0.85, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (0.6-1.1kg 228mm steel hinge)' },
  'ATP-TP-24': { lengthCm: 23.5, widthCm: 6, heightCm: 3, weightKg: 0.9, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (0.6-1.1kg 235mm SS hinge)' },
  'ATP-TP-25': { lengthCm: 10, widthCm: 8, heightCm: 7, weightKg: 0.3, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (40x64mm SS door catch)' },
  'ATP-TP-26': { lengthCm: 10, widthCm: 6, heightCm: 2, weightKg: 0.1, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (Moulded nylon end cap)' },
  'ATP-TP-27': { lengthCm: 14, widthCm: 6, heightCm: 2, weightKg: 0.15, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (Moulded nylon end cap)' },
  'ATP-TP-28': { lengthCm: 16, widthCm: 8, heightCm: 6, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (Curtainsider roller carriage)' },
  'ATP-TP-29': { lengthCm: 36, widthCm: 36, heightCm: 6, weightKg: 1.85, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (~0.365 kg/m x 5m PVC seal)' },
  'ATP-TP-30': { lengthCm: 38, widthCm: 38, heightCm: 6, weightKg: 2.1, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (25mm x 5m PVC door seal)' },
  'ATP-TP-31': { lengthCm: 38, widthCm: 38, heightCm: 7, weightKg: 2.0, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (30mm x 4m PVC door seal)' },
  'ATP-TP-32': { lengthCm: 42, widthCm: 42, heightCm: 8, weightKg: 2.8, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (55mm x 4.2m wide-flange PVC seal)' },
  'ATP-TP-33': { lengthCm: 45, widthCm: 45, heightCm: 10, weightKg: 3.8, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (85mm x 5m multi-chamber PVC seal)' },
  'ATP-TP-34': { lengthCm: 40, widthCm: 40, heightCm: 7, weightKg: 2.3, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (25x30mm x 5m J-profile PVC seal)' },
  'ATP-TP-35': { lengthCm: 40, widthCm: 40, heightCm: 8, weightKg: 2.6, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (30x55mm EPDM rubber seal)' },
  'ATP-TP-36': { lengthCm: 12, widthCm: 10, heightCm: 3, weightKg: 0.15, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (100x20mm PVC corner tab)' },
  'ATP-TP-37': { lengthCm: 12, widthCm: 10, heightCm: 3, weightKg: 0.15, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (100x20mm rubber corner tab)' },
  'ATP-TP-42': { lengthCm: 23, widthCm: 8.5, heightCm: 3, weightKg: 0.95, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (0.6-1.1kg 206/228mm steel hinge)' },
  'ATP-TP-43': { lengthCm: 26, widthCm: 5, heightCm: 4, weightKg: 1.0, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (~1.0kg 260mm SS hinge)' },
  'ATP-TP-45': { lengthCm: 42, widthCm: 22, heightCm: 14, weightKg: 5.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (34mm heavy cam kit less pipe)' },
  'ATP-TP-47': { lengthCm: 32, widthCm: 18, heightCm: 10, weightKg: 2.6, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (22mm compact cam kit)' },
  'ATP-TP-48': { lengthCm: 20, widthCm: 14, heightCm: 10, weightKg: 2.2, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (1.8-2.6kg curtain tensioner)' },
  'ATP-TP-49': { lengthCm: 20, widthCm: 14, heightCm: 10, weightKg: 2.2, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (1.8-2.6kg curtain tensioner)' },
  'ATP-TP-50': { lengthCm: 300, widthCm: 8.5, heightCm: 1.5, weightKg: 4.2, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (3m x 85mm 2.5mm steel O-track)' },
  'ATP-TP-52': { lengthCm: 300, widthCm: 13.2, heightCm: 1.5, weightKg: 6.2, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (3m x 132mm 2.5mm steel I-track)' },
  'ATP-TP-54': { lengthCm: 300, widthCm: 13.2, heightCm: 1.5, weightKg: 7.5, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (16-17.2lb / 7.5kg 10ft 3mm E-track)' },
  'ATP-TP-58': { lengthCm: 15, widthCm: 8, heightCm: 9, weightKg: 0.7, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (75x50mm forged T-retainer)' },
  'ATP-TP-59': { lengthCm: 15, widthCm: 8, heightCm: 9, weightKg: 0.7, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (75x50mm SS T-retainer)' },
  'ATP-TP-60': { lengthCm: 55, widthCm: 12, heightCm: 8, weightKg: 2.0, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (545mm steel retainer)' },
  'ATP-TP-61': { lengthCm: 51, widthCm: 12, heightCm: 8, weightKg: 1.7, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (502mm steel retainer)' },
  'ATP-TP-62': { lengthCm: 49, widthCm: 12, heightCm: 8, weightKg: 1.2, shippingClass: 'PARCEL', weightSource: 'SPEC (< 1.2 kg unit weight)' },
  'ATP-TP-63': { lengthCm: 32, widthCm: 15.2, heightCm: 5, weightKg: 1.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (152x320mm recessed SS dish lock)' },
  'ATP-TP-64': { lengthCm: 22, widthCm: 12, heightCm: 5, weightKg: 0.9, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (105x25mm LH paddle lock kit)' },
  'ATP-TP-65': { lengthCm: 14, widthCm: 11, heightCm: 5, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (400-450g 120x92mm flush paddle lock)' },
  'ATP-TP-67': { lengthCm: 14, widthCm: 11, heightCm: 5, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (400-450g 120x92mm SS paddle lock)' },
  'ATP-TP-68': { lengthCm: 32, widthCm: 15.2, heightCm: 5, weightKg: 1.6, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (318x152mm T-handle paddle lock)' },
  'ATP-TP-69': { lengthCm: 27.5, widthCm: 8, heightCm: 6.5, weightKg: 0.85, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (275x65x5mm steel bracket)' },
  'ATP-TP-70': { lengthCm: 22, widthCm: 14, heightCm: 10, weightKg: 3.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (3-6kg curtainsider sliding post base)' },
  'ATP-TP-71': { lengthCm: 150, widthCm: 122, heightCm: 5, weightKg: 15.5, shippingClass: 'PALLET_HEAVY', weightSource: 'WEB_SPEC (15-20kg 1220x1500mm AU steel gate)' },
  'ATP-TP-72': { lengthCm: 14, widthCm: 12, heightCm: 8, weightKg: 1.2, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (5mm mild steel pocket)' },
  'ATP-TP-73': { lengthCm: 18, widthCm: 12, heightCm: 7, weightKg: 0.65, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (0.4-0.7kg 25mm gudgeon hinge)' },
  'ATP-TP-74': { lengthCm: 18, widthCm: 12, heightCm: 7, weightKg: 0.65, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (0.4-0.7kg 25mm gudgeon hinge)' },
  'ATP-TP-75': { lengthCm: 23, widthCm: 7, heightCm: 5, weightKg: 0.9, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (0.6-1.2kg heavy over-centre latch)' },
  'ATP-TP-76': { lengthCm: 18, widthCm: 6, heightCm: 4, weightKg: 0.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (168mm spring shoot bolt)' },
  'ATP-TP-77': { lengthCm: 12, widthCm: 6, heightCm: 4, weightKg: 0.35, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (12mm bolt-on anti-luce clip)' },
  'ATP-TP-78': { lengthCm: 16, widthCm: 8, heightCm: 4, weightKg: 0.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (160mm x 12mm spring latch)' },
  'ATP-TP-79': { lengthCm: 11, widthCm: 10, heightCm: 3, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (0.3-0.5kg recessed 2000kg D-ring)' },

  // Side Guards, Extrusions, Roof Coil & Corner Caps
  'ATP-TP-80': { lengthCm: 350, widthCm: 28, heightCm: 15, weightKg: 15.0, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (2x4.38kg rails @1.25kg/m + brackets)' },
  'ATP-TP-81': { lengthCm: 650, widthCm: 30, heightCm: 18, weightKg: 27.0, shippingClass: 'PALLET_HEAVY', weightSource: 'WEB_SPEC (2x8.13kg rails @1.25kg/m + 8 brackets)' },
  'ATP-TP-82': { lengthCm: 74, widthCm: 14, heightCm: 8, weightKg: 3.0, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (735mm 4mm galv steel bracket)' },
  'ATP-TP-83': { lengthCm: 650, widthCm: 10, heightCm: 3, weightKg: 8.2, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (~1.25kg/m x 6.5m alu 100x30mm rail)' },
  'ATP-TP-84': { lengthCm: 12, widthCm: 8, heightCm: 4, weightKg: 0.25, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (Die-cast alu end cap)' },
  'ATP-TP-85': { lengthCm: 20, widthCm: 20, heightCm: 4, weightKg: 0.6, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (Die-cast 90-deg alu corner joint)' },
  'ATP-TP-86': { lengthCm: 16, widthCm: 16, heightCm: 5, weightKg: 0.35, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (Formed alu corner cover cap)' },
  'ATP-TP-87': { lengthCm: 252, widthCm: 35, heightCm: 35, weightKg: 25.0, shippingClass: 'PALLET_HEAVY', weightSource: 'SPEC (2515mm alu coil, per-kg unit min parcel)' },
  'ATP-TP-88': { lengthCm: 500, widthCm: 15, heightCm: 5, weightKg: 11.0, shippingClass: 'OVERSIZED_BULKY', weightSource: 'CALCULATED_GEOMETRY (5m 6061-T6 44x147mm)' },
  'ATP-TP-89': { lengthCm: 430, widthCm: 12, heightCm: 6, weightKg: 9.2, shippingClass: 'OVERSIZED_BULKY', weightSource: 'CALCULATED_GEOMETRY (4.3m alu 60x112mm)' },
  'ATP-TP-90': { lengthCm: 430, widthCm: 21, heightCm: 5, weightKg: 12.0, shippingClass: 'OVERSIZED_BULKY', weightSource: 'CALCULATED_GEOMETRY (4.3m alu 210x43mm)' },
  'ATP-TP-91': { lengthCm: 500, widthCm: 9, heightCm: 3, weightKg: 4.2, shippingClass: 'OVERSIZED_BULKY', weightSource: 'CALCULATED_GEOMETRY (5m 87x26mm alu top-hat)' },
  'ATP-TP-92': { lengthCm: 16, widthCm: 16, heightCm: 16, weightKg: 0.65, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (Cast alu PTB corner cap)' },
  'ATP-TP-94': { lengthCm: 18, widthCm: 18, heightCm: 18, weightKg: 0.75, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (Cast alu ALLT 120mm cap)' },
  'ATP-TP-96': { lengthCm: 16, widthCm: 16, heightCm: 16, weightKg: 0.7, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (Cast alu 110mm 3-way cap)' },
  'ATP-TP-97': { lengthCm: 48, widthCm: 42, heightCm: 6, weightKg: 4.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (400mm cast alu grain door)' },
  'ATP-TP-98': { lengthCm: 210, widthCm: 38, heightCm: 10, weightKg: 8.5, shippingClass: 'OVERSIZED_BULKY', weightSource: 'WEB_SPEC (2100mm heavy alu tipper ladder)' },
  'ATP-TP-99': { lengthCm: 75, widthCm: 35, heightCm: 14, weightKg: 7.2, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (6-8kg 3-step slide-out steel ladder)' },
  'ATP-TP-100': { lengthCm: 64, widthCm: 39, heightCm: 12, weightKg: 5.4, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (5.2-5.4kg 2-step slide-out steel ladder)' },
  'ATP-TP-101': { lengthCm: 22, widthCm: 16, heightCm: 6, weightKg: 1.5, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (25mm steel bolt x 113mm + 160mm handle)' },
  'ATP-TP-102': { lengthCm: 20, widthCm: 14, heightCm: 5, weightKg: 0.85, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (Forged alu/steel 88mm grain lock)' },
  'ATP-TP-103': { lengthCm: 65, widthCm: 65, heightCm: 20, weightKg: 22.0, shippingClass: 'OVERSIZED_BULKY', weightSource: 'CALCULATED_GEOMETRY (175mm x 40m galv-spine brush)' },
  'ATP-TP-104': { lengthCm: 300, widthCm: 10, heightCm: 3, weightKg: 3.2, shippingClass: 'OVERSIZED_BULKY', weightSource: 'CALCULATED_GEOMETRY (3.0m x 75mm brush + alu F-clip)' },
  'ATP-TP-105': { lengthCm: 26, widthCm: 18, heightCm: 10, weightKg: 5.2, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (5-12kg range: 30mm GL-25300 kit)' },
  'ATP-TP-106': { lengthCm: 28, widthCm: 20, heightCm: 12, weightKg: 7.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (5-12kg range: 40mm GL-25300 kit)' },
  'ATP-TP-107': { lengthCm: 32, widthCm: 22, heightCm: 14, weightKg: 10.5, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (5-12kg range: 50mm GL-25300 kit)' },

  // Safety Signs, Stickers & Reflective Aluminium Plates
  'ATP-TP-108': { lengthCm: 36, widthCm: 36, heightCm: 2, weightKg: 1.4, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (1.3-1.48kg 350x350 alu 15-flip)' },
  'ATP-TP-109': { lengthCm: 36, widthCm: 36, heightCm: 2, weightKg: 1.0, shippingClass: 'PARCEL', weightSource: 'WEB_SPEC (350x350 ABS 15-flip placard)' },
  'ATP-TP-110': { lengthCm: 42, widthCm: 32, heightCm: 1, weightKg: 0.2, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (300x400 3M vinyl + mailer)' },
  'ATP-TP-111': { lengthCm: 42, widthCm: 32, heightCm: 1, weightKg: 0.2, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (300x400 3M vinyl + mailer)' },
  'ATP-TP-112': { lengthCm: 32, widthCm: 32, heightCm: 1, weightKg: 0.18, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (300x300 3M vinyl + mailer)' },
  'ATP-TP-113': { lengthCm: 32, widthCm: 32, heightCm: 1, weightKg: 0.18, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (300x300 3M vinyl + mailer)' },
  'ATP-TP-114': { lengthCm: 42, widthCm: 12, heightCm: 1, weightKg: 0.15, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (400x100 3M vinyl + mailer)' },
  'ATP-TP-115': { lengthCm: 42, widthCm: 12, heightCm: 1, weightKg: 0.15, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (400x100 3M vinyl + mailer)' },
  'ATP-TP-116': { lengthCm: 62, widthCm: 17, heightCm: 1, weightKg: 0.25, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (600x150 3M vinyl + mailer)' },
  'ATP-TP-117': { lengthCm: 62, widthCm: 17, heightCm: 1, weightKg: 0.25, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (600x150 3M vinyl + mailer)' },
  'ATP-TP-118': { lengthCm: 32, widthCm: 12, heightCm: 1, weightKg: 0.12, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (300x100 3M vinyl + mailer)' },
  'ATP-TP-119': { lengthCm: 52, widthCm: 26, heightCm: 1, weightKg: 0.65, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (510x250x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-120': { lengthCm: 52, widthCm: 26, heightCm: 1, weightKg: 0.65, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (510x250x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-121': { lengthCm: 62, widthCm: 46, heightCm: 1, weightKg: 1.25, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (600x450x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-130': { lengthCm: 42, widthCm: 32, heightCm: 1, weightKg: 0.6, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (300x400x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-131': { lengthCm: 32, widthCm: 32, heightCm: 1, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (300x300x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-132': { lengthCm: 32, widthCm: 12, heightCm: 1, weightKg: 0.2, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (300x100x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-133': { lengthCm: 42, widthCm: 12, heightCm: 1, weightKg: 0.25, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (400x100x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-134': { lengthCm: 42, widthCm: 12, heightCm: 1, weightKg: 0.25, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (400x100x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-137': { lengthCm: 62, widthCm: 17, heightCm: 1, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (600x150x1.6mm alu 2.68g/cm3)' },
  'ATP-TP-138': { lengthCm: 62, widthCm: 17, heightCm: 1, weightKg: 0.45, shippingClass: 'PARCEL', weightSource: 'CALCULATED_GEOMETRY (600x150x1.6mm alu 2.68g/cm3)' }
};

async function run() {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI is required');
  }

  await mongoose.connect(process.env.MONGO_URI);
  const products = await Product.find({}).select('sku name status dimensions shippingClass shippingInfo').sort({ sku: 1 }).lean();

  let matched = 0;
  let updated = 0;
  const unmapped = [];
  const countsBySource = { SPEC: 0, WEB_SPEC: 0, CALCULATED_GEOMETRY: 0 };

  for (const prod of products) {
    const sku = String(prod.sku || '').toUpperCase();
    const target = CATALOG_FREIGHT_DATA[sku];
    if (!target) {
      unmapped.push({ sku, name: prod.name, status: prod.status });
      continue;
    }

    matched++;
    if (String(target.weightSource).startsWith('SPEC')) countsBySource.SPEC++;
    else if (String(target.weightSource).startsWith('WEB_SPEC')) countsBySource.WEB_SPEC++;
    else countsBySource.CALCULATED_GEOMETRY++;

    const nextDims = {
      lengthCm: target.lengthCm,
      widthCm: target.widthCm,
      heightCm: target.heightCm,
      weightKg: target.weightKg
    };
    const nextClass = target.shippingClass;
    const isHeavy = nextClass === 'PALLET_HEAVY' || target.weightKg > 40 || target.lengthCm >= 300;

    if (apply) {
      await Product.updateOne(
        { _id: prod._id },
        {
          $set: {
            dimensions: nextDims,
            shippingClass: nextClass,
            'shippingInfo.heavyFreightOnly': isHeavy
          }
        }
      );
      updated++;
    }
  }

  console.log('Total DB products:', products.length);
  console.log('Matched in map:   ', matched);
  console.log('Weight sources:   ', countsBySource);
  console.log('Unmapped SKUs:    ', unmapped.length);
  if (unmapped.length) console.log(unmapped);
  console.log(apply ? `APPLIED updates to ${updated} products.` : 'DRY RUN ONLY (pass --apply to write).');

  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
